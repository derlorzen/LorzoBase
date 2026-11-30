import type { Logger } from "@lorzobase/core";
import { CronExpressionParser } from "cron-parser";
import pg from "pg";

export interface CronRunnerOptions {
  /** Connection of the database owner (DATABASE_URL); jobs run with `ownerRole`, like "postgres" in Supabase. */
  url: string;
  ownerRole: string;
  logger: Logger;
  /** Jobs running at the same time per instance. */
  concurrency?: number;
  ssl?: pg.ClientConfig["ssl"];
  /** Clock (tests). */
  now?: () => Date;
}

interface Job {
  jobid: string;
  jobname: string | null;
  schedule: string;
  command: string;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const RELOAD_MS = 60_000;
const KEEP_DETAILS = "14 days";

/** Next run after `after` (UTC), or null for an unusable schedule. */
export function nextRun(schedule: string, after: Date): Date | null {
  const s = schedule.trim();
  const seconds = /^([1-5]?[0-9]) seconds?$/.exec(s);
  if (seconds) {
    const n = Number(seconds[1]);
    if (n < 1) return null;
    const ms = n * 1000;
    return new Date((Math.floor(after.getTime() / ms) + 1) * ms);
  }
  try {
    return CronExpressionParser.parse(MACROS[s] ?? s, { currentDate: after, tz: "UTC" })
      .next()
      .toDate();
  } catch {
    return null;
  }
}

/**
 * Executes the jobs in cron.job (module supabase-db). It sleeps until the next due run and is
 * woken by NOTIFY when jobs change – no polling. A run is claimed by inserting its
 * (jobid, scheduled_at) row into cron.job_run_details, so only one instance executes it, and a
 * job is skipped while its previous run is still going (pg_cron behaviour).
 */
export class CronRunner {
  private pool: pg.Pool;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private jobs: Job[] = [];
  private next = new Map<string, Date>();
  private running = new Set<string>();
  private stopped = true;
  private lastPrune = 0;
  private lastReload = 0;
  private readonly now: () => Date;

  constructor(private readonly opts: CronRunnerOptions) {
    this.now = opts.now ?? (() => new Date());
    this.pool = new pg.Pool({
      connectionString: opts.url,
      max: Math.max(1, opts.concurrency ?? 4) + 1,
      application_name: "lorzobase:cron",
      ssl: opts.ssl,
    });
    this.pool.on("error", (err) => opts.logger.warn({ err: err.message }, "cron: idle connection error"));
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.listen();
    await this.reload();
  }

  private async listen(): Promise<void> {
    const c = new pg.Client({
      connectionString: this.opts.url,
      application_name: "lorzobase:cron-listen",
      ssl: this.opts.ssl,
    });
    c.on("notification", () => void this.reload().catch((e: Error) => this.fail("reload", e)));
    c.on("error", (err) => {
      this.opts.logger.warn({ err: err.message }, "cron: listen connection lost, reconnecting");
      this.listener = null;
      if (!this.stopped)
        setTimeout(
          () =>
            void this.listen()
              .then(() => this.reload())
              .catch(() => undefined),
          2_000,
        ).unref();
    });
    await c.connect();
    await c.query("listen lorz_cron");
    this.listener = c;
  }

  /** Re-reads cron.job and reschedules (on start, on NOTIFY and every minute as a safety net). */
  async reload(): Promise<void> {
    if (this.stopped) return;
    const { rows } = await this.pool.query<Job>(
      "select jobid::text, jobname, schedule, command from cron.job where active order by jobid",
    );
    this.jobs = rows;
    this.lastReload = Date.now();
    const now = this.now();
    const next = new Map<string, Date>();
    for (const j of rows) {
      const prev = this.next.get(j.jobid);
      const at = prev && prev > now ? prev : nextRun(j.schedule, now);
      if (at) next.set(j.jobid, at);
      else if (!prev)
        this.opts.logger.warn({ job: j.jobname ?? j.jobid, schedule: j.schedule }, "cron: invalid schedule");
    }
    this.next = next;
    this.arm();
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped) return;
    const soonest = Math.min(
      ...[...this.next.values()].map((d) => d.getTime()),
      this.now().getTime() + RELOAD_MS,
    );
    this.timer = setTimeout(() => this.tick(), Math.max(0, soonest - this.now().getTime()));
    this.timer.unref();
  }

  private tick(): void {
    const now = this.now();
    for (const j of this.jobs) {
      const at = this.next.get(j.jobid);
      if (!at || at > now) continue;
      const following = nextRun(j.schedule, now);
      if (following) this.next.set(j.jobid, following);
      else this.next.delete(j.jobid);
      void this.run(j, at).catch((e: Error) => this.fail(j.jobname ?? j.jobid, e));
    }
    if (Date.now() - this.lastPrune > 3_600_000) {
      this.lastPrune = Date.now();
      void this.pool
        .query(`delete from cron.job_run_details where start_time < now() - interval '${KEEP_DETAILS}'`)
        .catch((e: Error) => this.fail("prune", e));
    }
    // Safety net: pick up changes even if a notification was lost.
    if (Date.now() - this.lastReload >= RELOAD_MS)
      void this.reload().catch((e: Error) => this.fail("reload", e));
    else this.arm();
  }

  /** Claims and executes one scheduled run. Returns false when another instance has it. */
  async run(job: Job, scheduledAt: Date): Promise<boolean> {
    if (this.running.has(job.jobid)) return false;
    const claim = await this.pool.query<{ runid: string }>(
      `insert into cron.job_run_details (jobid, scheduled_at, database, username, command, status, start_time)
       select $1, $2, current_database(), $3, $4, 'running', now()
       where not exists (select 1 from cron.job_run_details r where r.jobid = $1 and r.status in ('starting', 'running')
                           and r.start_time > now() - interval '1 day')
       on conflict (jobid, scheduled_at) do nothing returning runid::text`,
      [job.jobid, scheduledAt, this.opts.ownerRole, job.command],
    );
    const runid = claim.rows[0]?.runid;
    if (!runid) return false;
    this.running.add(job.jobid);
    const client = await this.pool.connect();
    let status = "succeeded";
    let message: string;
    let broken = false;
    try {
      await client.query(`begin; set local role "${this.opts.ownerRole.replace(/"/g, '""')}"`);
      // Simple protocol: the command may contain several statements, like in pg_cron.
      const res = await client.query(job.command);
      await client.query("commit");
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      message = last ? `${last.command ?? ""} ${last.rowCount ?? ""}`.trim() : "";
    } catch (err) {
      status = "failed";
      message = (err as Error).message.slice(0, 2000);
      await client.query("rollback").catch(() => {
        broken = true;
      });
      this.opts.logger.warn({ job: job.jobname ?? job.jobid, err: message }, "cron: job failed");
    } finally {
      client.release(broken);
      this.running.delete(job.jobid);
    }
    await this.pool.query(
      "update cron.job_run_details set status = $2, return_message = $3, end_time = now() where runid = $1",
      [runid, status, message],
    );
    return true;
  }

  private fail(what: string, err: Error): void {
    this.opts.logger.error({ what, err: err.message }, "cron: scheduler error");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const c = this.listener;
    this.listener = null;
    await c?.end().catch(() => undefined);
    await this.pool.end().catch(() => undefined);
  }
}
