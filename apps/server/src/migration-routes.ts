import { randomUUID } from "node:crypto";
import type { LorzConfig } from "@lorzobase/config";
import { type Logger, LorzError } from "@lorzobase/core";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import type { SecretStore } from "@lorzobase/secrets";
import type { StorageService } from "@lorzobase/storage";
import {
  analyze,
  applicationSchemas,
  connectSource,
  copyData,
  copyStorage,
  generateCronFunctions,
  generateGrants,
  importSecrets,
  importUsers,
  importVault,
  renderReport,
  supabaseFetcher,
  targetHasVault,
} from "@lorzobase/supabase-migrator";
import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import { z } from "zod";

/**
 * Supabase migration wizard (admin UI). Credentials live only in memory, bound to the
 * admin who created the session, and expire after two hours. They are never stored,
 * logged or returned. The source database is opened read-only for every operation.
 */

interface Session {
  id: string;
  ownerId: string;
  sourceUrl: string;
  apiUrl: string | null;
  serviceKey: string | null;
  label: { host: string; database: string; version: string };
  expiresAt: number;
  run: Run | null;
  history: RunSummary[];
}

type Step = "users" | "data" | "storage" | "secrets";

interface Run {
  id: string;
  step: Step;
  status: "running" | "ok" | "failed";
  startedAt: string;
  finishedAt: string | null;
  dryRun: boolean;
  /** Progress items (tables, objects, users, secrets) as they complete. */
  items: Record<string, unknown>[];
  result: Record<string, unknown> | null;
  error: string | null;
}
type RunSummary = Pick<Run, "id" | "step" | "status" | "startedAt" | "finishedAt" | "dryRun" | "error"> & {
  summary: string;
};

const TTL_MS = 2 * 60 * 60 * 1000;
const MAX_ITEMS = 5000;

export interface MigrationDeps {
  cfg: LorzConfig;
  storage: StorageService | null;
  secrets: SecretStore | null;
  logger: Logger;
}

function describe(url: string) {
  const u = new URL(url);
  return { host: u.hostname, database: decodeURIComponent(u.pathname.replace(/^\//, "") || "postgres") };
}

export function registerMigrationRoutes(appRaw: FastifyInstance, deps: MigrationDeps): void {
  const app = typed(appRaw);
  const sessions = new Map<string, Session>();
  const tags = ["platform-admin"];

  const sweep = () => {
    const now = Date.now();
    for (const [id, s] of sessions) if (s.expiresAt < now && s.run?.status !== "running") sessions.delete(id);
  };

  const get = (req: FastifyRequest, id: string): Session => {
    const admin = requirePlatformAdmin(req);
    sweep();
    const s = sessions.get(id);
    if (!s || s.ownerId !== admin.userId)
      throw new LorzError("NOT_FOUND", "migration session not found or expired");
    s.expiresAt = Date.now() + TTL_MS;
    return s;
  };

  const withSource = async <T>(s: Session, fn: (db: pg.Client) => Promise<T>): Promise<T> => {
    const db = await connectSource(s.sourceUrl);
    try {
      return await fn(db);
    } finally {
      await db.end().catch(() => undefined);
    }
  };

  const view = (s: Session) => ({
    id: s.id,
    source: s.label,
    storageApi: s.apiUrl !== null && s.serviceKey !== null,
    apiHost: s.apiUrl ? new URL(s.apiUrl).host : null,
    expiresAt: new Date(s.expiresAt).toISOString(),
    run: s.run,
    history: s.history,
    target: {
      storage: deps.storage !== null,
      drivers: deps.storage?.driverNames() ?? [],
      secrets: deps.secrets !== null,
    },
  });

  app.post(
    "/api/v1/admin/migration/sessions",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags,
        body: z.object({
          sourceUrl: z
            .string()
            .regex(/^postgres(ql)?:\/\//, "postgres:// connection string expected")
            .max(2000),
          apiUrl: z.string().url().max(500).optional(),
          serviceKey: z.string().min(20).max(2000).optional(),
        }),
      },
    },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      const { sourceUrl, apiUrl, serviceKey } = req.body;
      if (Boolean(apiUrl) !== Boolean(serviceKey))
        throw new LorzError("VALIDATION_FAILED", "API URL and service key go together");
      if (apiUrl && !/^https:\/\//.test(apiUrl) && deps.cfg.isProduction)
        throw new LorzError("VALIDATION_FAILED", "the Supabase API URL must use https");
      let version = "";
      try {
        const db = await connectSource(sourceUrl);
        version =
          (await db.query<{ v: string }>("select current_setting('server_version') as v")).rows[0]?.v ?? "";
        await db.end();
      } catch (err) {
        // pg errors never contain the password; keep the message short.
        throw new LorzError(
          "VALIDATION_FAILED",
          `connection failed: ${(err as Error).message.slice(0, 200)}`,
        );
      }
      sweep();
      const mine = [...sessions.values()].filter((s) => s.ownerId === admin.userId);
      for (const s of mine) if (s.run?.status !== "running") sessions.delete(s.id);
      const s: Session = {
        id: randomUUID(),
        ownerId: admin.userId,
        sourceUrl,
        apiUrl: apiUrl ?? null,
        serviceKey: serviceKey ?? null,
        label: { ...describe(sourceUrl), version },
        expiresAt: Date.now() + TTL_MS,
        run: null,
        history: [],
      };
      sessions.set(s.id, s);
      deps.logger.info({ admin: admin.userId, host: s.label.host }, "migration session opened");
      return reply.status(201).send(view(s));
    },
  );

  app.get("/api/v1/admin/migration/sessions/current", { schema: { tags } }, async (req) => {
    const admin = requirePlatformAdmin(req);
    sweep();
    const s = [...sessions.values()].find((x) => x.ownerId === admin.userId);
    return { session: s ? view(s) : null };
  });

  app.get(
    "/api/v1/admin/migration/sessions/:id",
    { schema: { tags, params: z.object({ id: z.string().uuid() }) } },
    async (req) => view(get(req, req.params.id)),
  );

  app.delete(
    "/api/v1/admin/migration/sessions/:id",
    { schema: { tags, params: z.object({ id: z.string().uuid() }) } },
    async (req, reply) => {
      const s = get(req, req.params.id);
      if (s.run?.status === "running") throw new LorzError("CONFLICT", "a step is still running");
      sessions.delete(s.id);
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/v1/admin/migration/sessions/:id/analyze",
    {
      schema: {
        tags,
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async (req) => {
      const s = get(req, req.params.id);
      const report = await withSource(s, (db) => analyze(db));
      return { report, markdown: renderReport(report) };
    },
  );

  app.get(
    "/api/v1/admin/migration/sessions/:id/grants",
    {
      schema: {
        tags,
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          schema: z
            .string()
            .regex(/^[a-z_][a-z0-9_]{0,62}$/)
            .default("public"),
        }),
      },
    },
    async (req) => {
      const s = get(req, req.params.id);
      return { sql: await withSource(s, (db) => generateGrants(db, [req.query.schema])) };
    },
  );

  app.get(
    "/api/v1/admin/migration/sessions/:id/cron",
    { schema: { tags, params: z.object({ id: z.string().uuid() }) } },
    async (req) => {
      const s = get(req, req.params.id);
      return { modules: await withSource(s, (db) => generateCronFunctions(db)) };
    },
  );

  const runBody = z.discriminatedUnion("step", [
    z.object({ step: z.literal("users"), dryRun: z.boolean().default(true) }),
    z.object({
      step: z.literal("data"),
      schemas: z
        .array(z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/))
        .min(1)
        .max(10)
        .optional(),
      exclude: z.array(z.string().max(130)).max(200).default([]),
      truncate: z.boolean().default(false),
    }),
    z.object({
      step: z.literal("storage"),
      layout: z.enum(["personal", "tenant"]).default("personal"),
      allowOwnerless: z.boolean().default(false),
      driver: z
        .string()
        .regex(/^[a-z0-9]{2,16}$/)
        .default("local"),
      buckets: z.array(z.string().max(63)).max(100).optional(),
    }),
    z.object({ step: z.literal("secrets"), confirmSecretValues: z.literal(true) }),
  ]);

  app.post(
    "/api/v1/admin/migration/sessions/:id/runs",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: { tags, params: z.object({ id: z.string().uuid() }), body: runBody },
    },
    async (req, reply) => {
      const s = get(req, req.params.id);
      if (s.run?.status === "running") throw new LorzError("CONFLICT", "another step is still running");
      const body = req.body;
      if (body.step === "storage") {
        if (!deps.storage) throw new LorzError("SERVICE_UNAVAILABLE", "the storage module is not enabled");
        if (!s.apiUrl || !s.serviceKey)
          throw new LorzError(
            "VALIDATION_FAILED",
            "files need the Supabase API URL and service key (step 1)",
          );
      }
      // With the module supabase-db, Vault secrets go into its Vault (same ids, no master key needed).
      if (body.step === "secrets" && !deps.secrets && !deps.cfg.modules.has("supabase-db"))
        throw new LorzError("SERVICE_UNAVAILABLE", "the secrets module is not enabled (LORZ_MASTER_KEYS)");

      const run: Run = {
        id: randomUUID(),
        step: body.step,
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        dryRun: body.step === "users" ? body.dryRun : false,
        items: [],
        result: null,
        error: null,
      };
      s.run = run;
      const push = (item: Record<string, unknown>) => {
        if (run.items.length < MAX_ITEMS) run.items.push(item);
      };
      const finish = (
        ok: boolean,
        result: Record<string, unknown> | null,
        error: string | null,
        summary: string,
      ) => {
        run.status = ok ? "ok" : "failed";
        run.result = result;
        run.error = error;
        run.finishedAt = new Date().toISOString();
        s.history.unshift({
          id: run.id,
          step: run.step,
          status: run.status,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          dryRun: run.dryRun,
          error,
          summary,
        });
        s.history = s.history.slice(0, 30);
      };

      const work = async () => {
        if (body.step === "users" || body.step === "data") {
          const target = new pg.Client({
            connectionString: deps.cfg.DATABASE_URL,
            application_name: "lorz-migration",
          });
          await target.connect();
          try {
            await withSource(s, async (source) => {
              if (body.step === "users") {
                const r = await importUsers(source, target, { dryRun: body.dryRun });
                for (const c of r.conflicts) push({ kind: "conflict", ...c });
                for (const k of r.skipped) push({ kind: "skipped", ...k });
                const ok = r.verified && r.conflicts.length === 0;
                finish(
                  ok,
                  {
                    ...r,
                    conflicts: r.conflicts.length,
                    skipped: r.skipped.length,
                    withoutSignIn: r.withoutSignIn.length,
                  },
                  ok
                    ? null
                    : r.verified
                      ? "conflicts found – nothing was imported"
                      : "verification failed – nothing was imported",
                  `${r.inserted} ${body.dryRun ? "would be imported" : "imported"}, ${r.unchanged} unchanged`,
                );
              } else {
                const r = await copyData(source, target, {
                  // default: every application schema (public, private, …), not only public
                  schemas: body.schemas ?? (await applicationSchemas(source)),
                  exclude: body.exclude,
                  truncate: body.truncate,
                  onTable: (t) => push({ ...t }),
                });
                const copied = r.tables.filter((t) => t.status === "copied").length;
                finish(
                  r.ok,
                  { tables: r.tables.length, copied, cycles: r.cycles },
                  r.ok ? null : "some tables failed – see the list",
                  `${copied} copied, ${r.tables.length - copied} unchanged or failed`,
                );
              }
            });
          } finally {
            await target.end().catch(() => undefined);
          }
        } else if (body.step === "storage") {
          const storage = deps.storage as StorageService;
          await withSource(s, async (source) => {
            const r = await copyStorage(
              source,
              storage,
              supabaseFetcher(s.apiUrl as string, s.serviceKey as string),
              {
                driver: body.driver,
                layout: body.layout,
                allowOwnerless: body.allowOwnerless,
                ...(body.buckets?.length ? { buckets: body.buckets } : {}),
                onObject: (o) => push({ ...o }),
              },
            );
            const copied = r.objects.filter((o) => o.status === "copied").length;
            finish(
              r.ok,
              { buckets: r.buckets, objects: r.objects.length, copied },
              r.ok ? null : "some files failed – see the list",
              `${copied} files copied, ${r.buckets.filter((b) => b.created).length} buckets created`,
            );
          });
        } else {
          await withSource(s, async (source) => {
            const target = new pg.Client({
              connectionString: deps.cfg.DATABASE_URL,
              application_name: "lorz-migration",
            });
            await target.connect();
            const r = await (async () => {
              try {
                if (await targetHasVault(target)) return await importVault(source, target);
              } finally {
                await target.end();
              }
              return importSecrets(source, deps.secrets as SecretStore);
            })();
            for (const x of r.secrets) push({ ...x });
            finish(
              r.ok,
              { secrets: r.secrets.length },
              r.ok ? null : "some secrets failed – see the list",
              `${r.secrets.filter((x) => x.status === "imported").length} imported`,
            );
          });
        }
      };
      const admin = requirePlatformAdmin(req);
      deps.logger.info({ admin: admin.userId, step: body.step, session: s.id }, "migration step started");
      work().catch((err: Error) => {
        deps.logger.warn({ step: body.step, err: err.message }, "migration step failed");
        finish(false, null, err.message.slice(0, 500), "failed");
      });
      return reply.status(202).send({ run });
    },
  );
}
