import os from "node:os";
import { auditAs } from "@lorzobase/audit";
import { headersFrom, type LorzAuth } from "@lorzobase/auth";
import { clampLimit, decodeCursor, encodeCursor, iso, LorzError } from "@lorzobase/core";
import { escapeLike, type Pools, withServiceTransaction } from "@lorzobase/database";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import type { Jobs } from "@lorzobase/jobs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

export interface AdminDeps {
  pools: Pools;
  auth: LorzAuth;
  jobs: Jobs | null;
  version: string;
  modules: string[];
  startedAt: number;
}

const tags = ["platform-admin"];
const listQuery = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().optional(),
  cursor: z.string().max(500).optional(),
});

let lastCpu = process.cpuUsage();
let lastCpuAt = Date.now();
function cpuPercent(): number {
  const now = Date.now();
  const cur = process.cpuUsage(lastCpu);
  // Normalised to the machine: 100 % = all cores busy (process time can exceed wall time on multi-core).
  const pct =
    ((cur.user + cur.system) / 1000 / Math.max(1, now - lastCpuAt) / os.availableParallelism()) * 100;
  lastCpu = process.cpuUsage();
  lastCpuAt = now;
  return Math.min(100, Math.round(pct * 10) / 10);
}

export function registerAdminRoutes(appRaw: FastifyInstance, deps: AdminDeps): void {
  const app = typed(appRaw);
  const service = () => deps.pools.get("service");
  const adminAudit = (
    req: FastifyRequest,
    action: string,
    targetType: string,
    targetId: string,
    metadata = {},
  ) => {
    const admin = requirePlatformAdmin(req);
    return withServiceTransaction(service(), (db) =>
      auditAs(db, {
        actorType: "platform_admin",
        actorId: admin.userId,
        action,
        targetType,
        targetId,
        metadata,
      }),
    );
  };

  app.get(
    "/api/v1/admin/overview",
    { schema: { tags, summary: "Platform metrics for the dashboard" } },
    async (req) => {
      requirePlatformAdmin(req);
      const { rows } = await service().query<Record<string, string>>(`select
        (select count(*) from auth.users) as users,
        (select count(*) from auth.users where "createdAt" > now() - interval '30 days') as users_30d,
        (select count(*) from auth.users where banned) as users_banned,
        (select count(*) from auth.sessions where "expiresAt" > now()) as active_sessions,
        (select count(*) from lorz.tenants) as tenants,
        (select count(*) from lorz.mail_log where status = 'failed' and created_at > now() - interval '24 hours') as mail_failed_24h,
        (select count(*) from lorz.audit_log where occurred_at > now() - interval '24 hours') as audit_24h,
        pg_database_size(current_database()) as db_bytes,
        (select count(*) from pg_stat_activity where datname = current_database()) as db_connections,
        current_setting('server_version') as pg_version`);
      const mem = process.memoryUsage();
      const jobs = deps.jobs ? await deps.jobs.stats().catch(() => []) : [];
      const r = rows[0] ?? {};
      return {
        version: deps.version,
        modules: deps.modules,
        uptimeSeconds: Math.round((Date.now() - deps.startedAt) / 1000),
        process: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          cpuPercent: cpuPercent(),
          node: process.version,
          arch: process.arch,
          loadAvg: os.loadavg(),
        },
        database: {
          sizeBytes: Number(r.db_bytes ?? 0),
          connections: Number(r.db_connections ?? 0),
          version: r.pg_version,
          pools: deps.pools.stats(),
        },
        counts: {
          users: Number(r.users ?? 0),
          usersLast30Days: Number(r.users_30d ?? 0),
          bannedUsers: Number(r.users_banned ?? 0),
          activeSessions: Number(r.active_sessions ?? 0),
          tenants: Number(r.tenants ?? 0),
          mailFailures24h: Number(r.mail_failed_24h ?? 0),
          auditEvents24h: Number(r.audit_24h ?? 0),
        },
        jobs: {
          queues: jobs,
          failed: jobs.filter((q) => !q.name.endsWith(".dlq")).reduce((a, q) => a + q.failed, 0),
          deadLetter: jobs.filter((q) => q.name.endsWith(".dlq")).reduce((a, q) => a + q.queued, 0),
        },
      };
    },
  );

  app.get("/api/v1/admin/users", { schema: { tags, querystring: listQuery } }, async (req) => {
    requirePlatformAdmin(req);
    const limit = clampLimit(req.query.limit);
    const [after, afterId] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
    const { rows } = await service().query<{ id: string; created_at: Date }>(
      `select u.id, u.email, u.name, u."emailVerified" as email_verified, coalesce(u.role, 'user') as role,
              coalesce(u.banned, false) as banned, u."banReason" as ban_reason, u."createdAt" as created_at,
              coalesce(u."twoFactorEnabled", false) as two_factor,
              (select count(*)::int from lorz.memberships m where m.user_id = u.id) as tenants,
              (select max(s."updatedAt") from auth.sessions s where s."userId" = u.id) as last_active
       from auth.users u
       where ($1::text is null or u.email ilike $1 or u.name ilike $1)
         and ($2::timestamptz is null or (u."createdAt", u.id) < ($2::timestamptz, $3::uuid))
       order by u."createdAt" desc, u.id desc limit $4`,
      [req.query.q ? `%${escapeLike(req.query.q)}%` : null, after, afterId, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor: rows.length > limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
    };
  });

  const userParam = z.object({ id: z.uuid() });

  app.post(
    "/api/v1/admin/users/:id/ban",
    {
      schema: {
        tags,
        params: userParam,
        body: z.object({
          reason: z.string().max(500).default(""),
          expiresInSeconds: z.number().int().positive().optional(),
        }),
      },
    },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      if (admin.userId === req.params.id) throw new LorzError("BAD_REQUEST", "you cannot ban yourself");
      await deps.auth.api.banUser({
        headers: headersFrom(req.headers),
        body: {
          userId: req.params.id,
          banReason: req.body.reason,
          ...(req.body.expiresInSeconds ? { banExpiresIn: req.body.expiresInSeconds } : {}),
        },
      });
      await adminAudit(req, "platform.user.banned", "user", req.params.id, { reason: req.body.reason });
      return reply.status(204).send();
    },
  );

  app.post("/api/v1/admin/users/:id/unban", { schema: { tags, params: userParam } }, async (req, reply) => {
    requirePlatformAdmin(req);
    await deps.auth.api.unbanUser({ headers: headersFrom(req.headers), body: { userId: req.params.id } });
    await adminAudit(req, "platform.user.unbanned", "user", req.params.id);
    return reply.status(204).send();
  });

  app.post(
    "/api/v1/admin/users/:id/revoke-sessions",
    { schema: { tags, params: userParam } },
    async (req, reply) => {
      requirePlatformAdmin(req);
      await service().query(`delete from auth.sessions where "userId" = $1`, [req.params.id]);
      await adminAudit(req, "platform.user.sessions_revoked", "user", req.params.id);
      return reply.status(204).send();
    },
  );

  app.get("/api/v1/admin/tenants", { schema: { tags, querystring: listQuery } }, async (req) => {
    requirePlatformAdmin(req);
    const limit = clampLimit(req.query.limit);
    const [after, afterId] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
    const { rows } = await service().query<{ id: string; created_at: Date }>(
      `select t.id, t.slug, t.name, t.kind, t.status, t.created_at, u.email as owner_email,
              (select count(*)::int from lorz.memberships m where m.tenant_id = t.id) as members
       from lorz.tenants t join auth.users u on u.id = t.owner_user_id
       where ($1::text is null or t.name ilike $1 or t.slug ilike $1)
         and ($2::timestamptz is null or (t.created_at, t.id) < ($2::timestamptz, $3::uuid))
       order by t.created_at desc, t.id desc limit $4`,
      [req.query.q ? `%${escapeLike(req.query.q)}%` : null, after, afterId, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor: rows.length > limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
    };
  });

  app.post(
    "/api/v1/admin/tenants/:id/status",
    { schema: { tags, params: userParam, body: z.object({ status: z.enum(["active", "suspended"]) }) } },
    async (req, reply) => {
      requirePlatformAdmin(req);
      const { rowCount } = await service().query("update lorz.tenants set status = $2 where id = $1", [
        req.params.id,
        req.body.status,
      ]);
      if (!rowCount) throw new LorzError("NOT_FOUND");
      await adminAudit(req, `platform.tenant.${req.body.status}`, "tenant", req.params.id);
      return reply.status(204).send();
    },
  );

  app.get(
    "/api/v1/admin/audit",
    {
      schema: {
        tags,
        querystring: z.object({
          limit: z.coerce.number().int().optional(),
          cursor: z.string().max(500).optional(),
          action: z.string().max(80).optional(),
          tenantId: z.uuid().optional(),
          actorId: z.string().max(80).optional(),
        }),
      },
    },
    async (req) => {
      requirePlatformAdmin(req);
      const limit = clampLimit(req.query.limit);
      const [at, id] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
      const { rows } = await service().query<{ id: string; occurred_at: Date }>(
        `select id::text, occurred_at, tenant_id, actor_type, actor_id, action, target_type, target_id, metadata
         from lorz.audit_log
         where ($1::text is null or action like $1 || '%') and ($2::uuid is null or tenant_id = $2) and ($3::text is null or actor_id = $3)
           and ($4::timestamptz is null or (occurred_at, id) < ($4::timestamptz, $5::bigint))
         order by occurred_at desc, id desc limit $6`,
        [
          req.query.action ? escapeLike(req.query.action) : null,
          req.query.tenantId ?? null,
          req.query.actorId ?? null,
          at,
          id,
          limit + 1,
        ],
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page,
        nextCursor: rows.length > limit && last ? encodeCursor([iso(last.occurred_at), last.id]) : null,
      };
    },
  );

  app.get("/api/v1/admin/jobs", { schema: { tags } }, async (req) => {
    requirePlatformAdmin(req);
    if (!deps.jobs) throw new LorzError("MODULE_DISABLED", "jobs module is disabled");
    return { items: await deps.jobs.stats() };
  });
}
