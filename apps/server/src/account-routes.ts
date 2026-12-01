import { auditAs } from "@lorzobase/audit";
import type { LorzAuth } from "@lorzobase/auth";
import { LorzError, randomToken, safeEqual, sha256Hex } from "@lorzobase/core";
import { type Pools, withServiceTransaction } from "@lorzobase/database";
import { requireAuthenticated, requireUser, typed } from "@lorzobase/http";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

const tags = ["account"];

/** Current identity, GDPR data export (Art. 15/20) and account deletion (Art. 17). */
export function registerAccountRoutes(appRaw: FastifyInstance, deps: { pools: Pools }): void {
  const app = typed(appRaw);
  const service = () => deps.pools.get("service");

  app.get("/api/v1/me", { schema: { tags, summary: "Current principal" } }, async (req) => {
    const p = requireAuthenticated(req);
    if (p.type === "service") return { type: p.type };
    if (p.type === "api_key")
      return { type: p.type, keyId: p.keyId, tenantId: p.tenantId, kind: p.kind, permissions: p.permissions };
    return {
      type: p.type,
      userId: p.userId,
      email: p.email,
      emailVerified: p.emailVerified,
      platformRole: p.platformRole,
      sessionId: p.sessionId,
    };
  });

  app.get(
    "/api/v1/me/export",
    { schema: { tags, summary: "Export all personal data (JSON)" } },
    async (req, reply) => {
      const u = requireUser(req);
      const db = service();
      const [profile, accounts, sessions, memberships, auditRows] = await Promise.all([
        db.query(
          `select id, name, email, "emailVerified", image, "createdAt", "updatedAt", "twoFactorEnabled", role from auth.users where id = $1`,
          [u.userId],
        ),
        db.query(
          `select "providerId", "accountId", "createdAt", scope from auth.accounts where "userId" = $1`,
          [u.userId],
        ),
        db.query(
          `select id, "createdAt", "expiresAt", "ipAddress", "userAgent" from auth.sessions where "userId" = $1`,
          [u.userId],
        ),
        db.query(
          `select t.id as tenant_id, t.name, r.key as role, m.status, m.created_at from lorz.memberships m
         join lorz.tenants t on t.id = m.tenant_id join lorz.roles r on r.id = m.role_id where m.user_id = $1`,
          [u.userId],
        ),
        db.query(
          `select occurred_at, action, target_type, target_id, tenant_id from lorz.audit_log
         where actor_id = $1 order by occurred_at desc limit 10000`,
          [u.userId],
        ),
      ]);
      await withServiceTransaction(db, (tx) =>
        auditAs(tx, { actorType: "user", actorId: u.userId, action: "account.data_exported" }),
      );
      reply.header("content-disposition", `attachment; filename="account-export-${u.userId}.json"`);
      return {
        exportedAt: new Date().toISOString(),
        profile: profile.rows[0] ?? null,
        linkedAccounts: accounts.rows,
        sessions: sessions.rows,
        memberships: memberships.rows,
        activity: auditRows.rows,
      };
    },
  );

  app.delete(
    "/api/v1/me",
    {
      schema: {
        tags,
        summary: "Delete own account. Requires a recent sign-in and no owned tenants.",
        body: z.object({ confirm: z.literal("DELETE") }),
      },
    },
    async (req, reply) => {
      const u = requireUser(req);
      await withServiceTransaction(service(), async (db) => {
        const recent = await db.query(
          `select 1 from auth.sessions where id = $1 and "createdAt" > now() - interval '15 minutes'`,
          [u.sessionId],
        );
        if (!recent.rowCount)
          throw new LorzError("FORBIDDEN", "please sign in again before deleting your account", {
            code: "reauthentication_required",
          });
        const owned = await db.query<{ n: number }>(
          "select count(*)::int as n from lorz.tenants where owner_user_id = $1",
          [u.userId],
        );
        if ((owned.rows[0]?.n ?? 0) > 0) {
          throw new LorzError("CONFLICT", "transfer or delete the tenants you own first", {
            code: "owns_tenants",
          });
        }
        const pseudonym = `deleted:${sha256Hex(`${u.userId}:${randomToken(8)}`).slice(0, 16)}`;
        // Keep the audit trail but pseudonymize the actor (legitimate interest / legal retention).
        await db.query("update lorz.audit_log set actor_id = $2, ip_hash = null where actor_id = $1", [
          u.userId,
          pseudonym,
        ]);
        await db.query(
          "update lorz.audit_log set target_id = $2 where target_type = 'user' and target_id = $1",
          [u.userId, pseudonym],
        );
        await db.query("delete from auth.users where id = $1", [u.userId]);
        await auditAs(db, { actorType: "user", actorId: pseudonym, action: "account.deleted" });
      });
      return reply.status(204).send();
    },
  );
}

/** First-run setup: creates the first platform administrator. Protected by a one-time setup token. */
export function registerSetupRoutes(
  appRaw: FastifyInstance,
  deps: {
    pools: Pools;
    auth: LorzAuth;
    setupToken: string;
    passwordCheck: (pw: string, email: string) => void;
    /** Installation diagnostics, only exposed while no administrator exists. */
    diagnostics?: () => unknown;
  },
): void {
  const app = typed(appRaw);
  const service = () => deps.pools.get("service");
  const required = async () =>
    ((await service().query("select 1 from auth.users where role = 'admin' limit 1")).rowCount ?? 0) === 0;

  app.get("/api/v1/setup/status", { schema: { tags: ["setup"] } }, async () => {
    const req = await required();
    return {
      mode: "normal",
      required: req,
      adminRequire2fa: appRaw.lorzPolicy?.adminRequire2fa ?? false,
      // Before the first admin exists the assistant needs to know what is still missing.
      ...(req && deps.diagnostics ? { diagnostics: deps.diagnostics() } : {}),
    };
  });

  app.post(
    "/api/v1/setup",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      schema: {
        tags: ["setup"],
        body: z.object({
          token: z.string().min(16).max(200),
          email: z.email().max(254),
          name: z.string().trim().min(1).max(120),
          password: z.string().min(8).max(128),
        }),
      },
    },
    async (req, reply) => {
      if (!safeEqual(req.body.token, deps.setupToken))
        throw new LorzError("FORBIDDEN", "invalid setup token");
      if (!(await required())) throw new LorzError("SETUP_ALREADY_COMPLETED", "setup was already completed");
      const email = req.body.email.toLowerCase();
      deps.passwordCheck(req.body.password, email);
      const created = await deps.auth.api.createUser({
        body: { email, password: req.body.password, name: req.body.name, role: "admin" },
      });
      await withServiceTransaction(service(), async (db) => {
        await db.query(`update auth.users set "emailVerified" = true where id = $1`, [created.user.id]);
        await auditAs(db, {
          actorType: "system",
          action: "platform.setup.completed",
          targetType: "user",
          targetId: created.user.id,
        });
      });
      return reply.status(201).send({ userId: created.user.id });
    },
  );
}
