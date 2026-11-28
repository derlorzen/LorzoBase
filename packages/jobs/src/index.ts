import type { Logger } from "@lorzobase/core";
import { PgBoss } from "pg-boss";

export interface JobOptions {
  retryLimit?: number;
  retryDelaySeconds?: number;
  retryBackoff?: boolean;
  expireInSeconds?: number;
  /** Max concurrently running jobs of this type in this process. */
  concurrency?: number;
  /** Route exhausted jobs to "<name>.dlq" (default true). */
  deadLetter?: boolean;
  /** Keep completed jobs for monitoring (seconds, default 7 days). */
  retentionSeconds?: number;
}

export interface JobDefinition<T extends object = object> {
  name: string;
  handler: (data: T, ctx: { id: string; retryCount: number; signal: AbortSignal }) => Promise<void>;
  options?: JobOptions;
  /** Cron expression (UTC) for recurring execution. */
  cron?: string;
  cronData?: T;
}

export interface JobsSettings {
  connectionString: string;
  schema?: string;
  /** Database connections pg-boss may open (in addition to one LISTEN connection). */
  max: number;
  /** Default per-queue concurrency. */
  concurrency: number;
  /** Run workers and maintenance in this process (false for API-only instances). */
  runWorkers: boolean;
  ssl?: unknown;
  logger: Logger;
}

const NAME_RE = /^[a-z][a-z0-9_.-]{1,60}$/;

/**
 * PostgreSQL-backed job queue (pg-boss). No Redis or external broker.
 * In the minimal deployment the workers run inside the API process; with
 * LORZ_MODE=api / worker they are split and can be scaled horizontally.
 */
export class Jobs {
  private readonly boss: PgBoss;
  private readonly defs = new Map<string, JobDefinition<object>>();
  private started = false;

  constructor(private readonly s: JobsSettings) {
    this.boss = new PgBoss({
      connectionString: s.connectionString,
      schema: s.schema ?? "pgboss",
      max: s.max,
      ssl: s.ssl,
      application_name: "lorzobase:jobs",
      supervise: s.runWorkers,
      schedule: s.runWorkers,
      migrate: true,
      createSchema: false,
      useListenNotify: true,
    } as ConstructorParameters<typeof PgBoss>[0]);
    this.boss.on("error", (err) => s.logger.error({ err }, "job queue error"));
  }

  define<T extends object>(def: JobDefinition<T>): void {
    if (!NAME_RE.test(def.name)) throw new Error(`invalid job name "${def.name}"`);
    if (this.defs.has(def.name)) throw new Error(`job "${def.name}" already defined`);
    if (this.started) throw new Error("define jobs before start()");
    this.defs.set(def.name, def as unknown as JobDefinition<object>);
  }

  async start(): Promise<void> {
    await this.boss.start();
    for (const def of this.defs.values()) {
      const o = def.options ?? {};
      const dlq = o.deadLetter === false ? undefined : `${def.name}.dlq`;
      if (dlq) await this.boss.createQueue(dlq, { retentionSeconds: 30 * 86_400 } as never);
      await this.boss.createQueue(def.name, {
        retryLimit: o.retryLimit ?? 3,
        retryDelay: o.retryDelaySeconds ?? 30,
        retryBackoff: o.retryBackoff ?? true,
        expireInSeconds: o.expireInSeconds ?? 300,
        retentionSeconds: o.retentionSeconds ?? 7 * 86_400,
        notify: true,
        ...(dlq ? { deadLetter: dlq } : {}),
      } as never);
      if (def.cron && this.s.runWorkers) await this.boss.schedule(def.name, def.cron, def.cronData ?? {});
      if (this.s.runWorkers) {
        await this.boss.work<object>(
          def.name,
          { localConcurrency: o.concurrency ?? this.s.concurrency, pollingIntervalSeconds: 30 } as never,
          async (jobs) => {
            for (const job of jobs) {
              const started = Date.now();
              try {
                await def.handler(job.data, { id: job.id, retryCount: job.retryCount, signal: job.signal });
                this.s.logger.debug({ job: def.name, id: job.id, ms: Date.now() - started }, "job completed");
              } catch (err) {
                this.s.logger.warn({ job: def.name, id: job.id, retry: job.retryCount, err }, "job failed");
                throw err;
              }
            }
          },
        );
      }
    }
    this.started = true;
  }

  async send<T extends object>(
    name: string,
    data: T,
    opts: { startAfterSeconds?: number; singletonKey?: string; priority?: number } = {},
  ): Promise<string | null> {
    if (!this.defs.has(name)) throw new Error(`unknown job "${name}"`);
    return this.boss.send(name, data, {
      ...(opts.startAfterSeconds ? { startAfter: opts.startAfterSeconds } : {}),
      ...(opts.singletonKey ? { singletonKey: opts.singletonKey } : {}),
      ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
    });
  }

  async cancel(name: string, id: string): Promise<void> {
    await this.boss.cancel(name, id);
  }

  async stats(): Promise<{ name: string; queued: number; active: number; failed: number; total: number }[]> {
    const queues = await this.boss.getQueues();
    return queues.map((q) => ({
      name: q.name,
      queued: q.queuedCount,
      active: q.activeCount,
      failed: q.failedCount,
      total: q.totalCount,
    }));
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.boss.stop({ graceful: true, timeout: 20_000, close: true });
    this.started = false;
  }
}
