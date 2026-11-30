import { createLogger } from "@lorzobase/core";
import { roleNames } from "@lorzobase/database";
import { CronRunner, nextRun } from "@lorzobase/supabase-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

/** pg_cron compatibility (module supabase-db): cron.schedule from SQL, executed by the worker. */
let t: TestContext;
const MODULES =
  "auth,tenants,data-api,jobs,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";

async function until<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 8_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  t = await createTestApp({
    start: true,
    env: { LORZ_MODULES: MODULES },
    setupSql: (p) => `set role ${p}_owner;
      create table public.cron_hits (id bigserial primary key, note text, at timestamptz not null default now());
      reset role;`,
  });
});
afterAll(async () => {
  await t?.close();
});

describe("supabase-db: pg_cron compatibility", () => {
  it("computes next runs like pg_cron (UTC, macros, seconds)", () => {
    const at = new Date("2026-11-30T10:07:30.500Z");
    expect(nextRun("*/10 * * * *", at)?.toISOString()).toBe("2026-11-30T10:10:00.000Z");
    expect(nextRun("@hourly", at)?.toISOString()).toBe("2026-11-30T11:00:00.000Z");
    expect(nextRun("30 4 * * 0", at)?.toISOString()).toBe("2026-12-06T04:30:00.000Z");
    expect(nextRun("5 seconds", at)?.toISOString()).toBe("2026-11-30T10:07:35.000Z");
    expect(nextRun("not a schedule", at)).toBeNull();
  });

  it("runs jobs scheduled with cron.schedule and records the runs", async () => {
    await t.admin.query(
      `select cron.schedule('hit', '1 seconds', $$insert into public.cron_hits (note) values ('a'); insert into public.cron_hits (note) values ('b')$$)`,
    );
    await until(
      async () => (await t.admin.query("select count(*)::int as n from public.cron_hits")).rows[0].n >= 2,
    );
    const run = await until(
      async () =>
        (
          await t.admin.query(
            `select r.status, r.return_message, r.username from cron.job_run_details r join cron.job j using (jobid)
             where j.jobname = 'hit' and r.status <> 'running' limit 1`,
          )
        ).rows[0],
    );
    expect(run).toMatchObject({ status: "succeeded", username: roleNames(t.prefix).owner });
    // Multi-statement commands run completely, in one transaction.
    const notes = (await t.admin.query("select note from public.cron_hits order by id limit 2")).rows;
    expect(notes).toEqual([{ note: "a" }, { note: "b" }]);
    await t.admin.query("select cron.unschedule('hit')");
  });

  it("records failures without stopping the scheduler", async () => {
    await t.admin.query(`select cron.schedule('broken', '1 seconds', 'select * from public.no_such_table')`);
    const run = await until(
      async () =>
        (
          await t.admin.query(
            `select r.status, r.return_message from cron.job_run_details r join cron.job j using (jobid)
             where j.jobname = 'broken' and r.status = 'failed' limit 1`,
          )
        ).rows[0],
    );
    expect(run.return_message).toMatch(/no_such_table/);
    await t.admin.query(
      "select cron.alter_job((select jobid from cron.job where jobname = 'broken'), active := false)",
    );
    expect((await t.admin.query("select active from cron.job where jobname = 'broken'")).rows[0].active).toBe(
      false,
    );
  });

  it("executes a scheduled run only once across instances", async () => {
    const job = (
      await t.admin.query(
        `select jobid::text, jobname, schedule, command from cron.job where jobname = 'broken'`,
      )
    ).rows[0];
    const make = () =>
      new CronRunner({
        url: t.databaseUrl,
        ownerRole: roleNames(t.prefix).owner,
        logger: createLogger({ level: "silent" }),
      });
    const [a, b] = [make(), make()];
    try {
      const slot = new Date("2030-01-01T00:00:00Z");
      const results = await Promise.all([a.run(job, slot), b.run(job, slot)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const n = (
        await t.admin.query(
          "select count(*)::int as n from cron.job_run_details where jobid = $1 and scheduled_at = $2",
          [job.jobid, slot],
        )
      ).rows[0].n;
      expect(n).toBe(1);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it("validates schedules and keeps job management away from clients", async () => {
    await expect(t.admin.query(`select cron.schedule('bad', 'every minute', 'select 1')`)).rejects.toThrow(
      /invalid schedule/,
    );
    const c = await t.admin.connect();
    try {
      await c.query("begin");
      await c.query("set local role authenticated");
      await expect(c.query(`select cron.schedule('x', '* * * * *', 'select 1')`)).rejects.toThrow(
        /permission denied/,
      );
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});
