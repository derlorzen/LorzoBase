import { audit } from "@lorzobase/audit";
import {
  clampLimit,
  decodeCursor,
  encodeCursor,
  iso,
  LorzError,
  randomToken,
  sha256Hex,
} from "@lorzobase/core";
import { escapeLike } from "@lorzobase/database";
import { requestTx, requireUser, tenantTx, typed } from "@lorzobase/http";
import type { Mailer } from "@lorzobase/mail";
import { type PermissionCatalog, requirePermission } from "@lorzobase/permissions";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { generateApiKey } from "./api-keys";

export interface TenantRouteDeps {
  apiPool: pg.Pool;
  mailer: Mailer;
  catalog: PermissionCatalog;
  publicUrl: string;
  appName: string;
  invitationTtlHours?: number;
}

const tenantId = z.object({ tenantId: z.uuid() });
const slug = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/, "3-48 chars: lowercase letters, digits, hyphens");
const tenantOut = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  kind: z.string(),
  ownerUserId: z.uuid(),
  status: z.string(),
  settings: z.record(z.string(), z.unknown()),
  featureFlags: z.record(z.string(), z.unknown()),
  limits: z.record(z.string(), z.unknown()),
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  role: z.string().optional(),
});
type TenantRow = {
  id: string;
  slug: string;
  name: string;
  kind: string;
  owner_user_id: string;
  status: string;
  settings: Record<string, unknown>;
  feature_flags: Record<string, unknown>;
  limits: Record<string, unknown>;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
  role_key?: string;
};
const mapTenant = (r: TenantRow) => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  kind: r.kind,
  ownerUserId: r.owner_user_id,
  status: r.status,
  settings: r.settings,
  featureFlags: r.feature_flags,
  limits: r.limits,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  ...(r.role_key ? { role: r.role_key } : {}),
});

const TENANT_COLS =
  "t.id, t.slug, t.name, t.kind, t.owner_user_id, t.status, t.settings, t.feature_flags, t.limits, t.version, t.created_at, t.updated_at";

export function registerTenantRoutes(appRaw: FastifyInstance, deps: TenantRouteDeps): void {
  const app = typed(appRaw);
  const pool = deps.apiPool;
  const ttlHours = deps.invitationTtlHours ?? 72;
  const tags = ["tenants"];

  app.get(
    "/api/v1/tenants",
    {
      schema: {
        tags,
        summary: "List tenants of the current user",
        response: { 200: z.object({ items: z.array(tenantOut) }) },
      },
    },
    async (req) => {
      const user = requireUser(req);
      const rows = await requestTx(
        pool,
        req,
        async (db) =>
          (
            await db.query<TenantRow>(
              `select ${TENANT_COLS}, r.key as role_key from lorz.tenants t
             join lorz.memberships m on m.tenant_id = t.id and m.user_id = $1
             join lorz.roles r on r.id = m.role_id
             order by t.name`,
              [user.userId],
            )
          ).rows,
      );
      return { items: rows.map(mapTenant) };
    },
  );

  app.post(
    "/api/v1/tenants",
    {
      schema: {
        tags,
        summary: "Create a tenant (caller becomes owner)",
        body: z.object({
          name: z.string().trim().min(1).max(120),
          slug,
          kind: z
            .string()
            .regex(/^[a-z][a-z_]{1,31}$/)
            .optional(),
        }),
        response: { 201: tenantOut },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      if (!user.emailVerified) throw new LorzError("EMAIL_NOT_VERIFIED", "verify your email address first");
      const row = await requestTx(pool, req, async (db) => {
        const { rows } = await db.query<TenantRow>(
          `select ${TENANT_COLS}, 'owner' as role_key from lorz.create_tenant($1, $2, $3) t`,
          [req.body.name, req.body.slug, req.body.kind ?? "organization"],
        );
        return rows[0] as TenantRow;
      });
      return reply.status(201).send(mapTenant(row));
    },
  );

  app.get(
    "/api/v1/tenants/:tenantId",
    {
      schema: {
        tags,
        params: tenantId,
        response: { 200: tenantOut.extend({ permissions: z.array(z.string()) }) },
      },
    },
    async (req) =>
      tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        const { rows } = await db.query<TenantRow>(
          `select ${TENANT_COLS} from lorz.tenants t where t.id = $1`,
          [req.params.tenantId],
        );
        if (!rows[0]) throw new LorzError("NOT_FOUND");
        return { ...mapTenant(rows[0]), permissions: [...perms] };
      }),
  );

  app.patch(
    "/api/v1/tenants/:tenantId",
    {
      schema: {
        tags,
        summary: "Update tenant (optimistic locking via version)",
        params: tenantId,
        body: z.object({
          version: z.number().int().positive(),
          name: z.string().trim().min(1).max(120).optional(),
          settings: z.record(z.string(), z.unknown()).optional(),
        }),
        response: { 200: tenantOut },
      },
    },
    async (req) =>
      tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, req.body.settings ? "settings.manage" : "tenant.update");
        if (req.body.name !== undefined) requirePermission(perms, "tenant.update");
        const { rows } = await db.query<TenantRow>(
          `update lorz.tenants t set name = coalesce($3, t.name), settings = coalesce($4::jsonb, t.settings)
           where t.id = $1 and t.version = $2 returning ${TENANT_COLS}`,
          [
            req.params.tenantId,
            req.body.version,
            req.body.name ?? null,
            req.body.settings ? JSON.stringify(req.body.settings) : null,
          ],
        );
        if (!rows[0])
          throw new LorzError("VERSION_CONFLICT", "tenant was modified concurrently; reload and retry");
        await audit(db, {
          action: "tenant.updated",
          targetType: "tenant",
          targetId: req.params.tenantId,
          tenantId: req.params.tenantId,
        });
        return mapTenant(rows[0]);
      }),
  );

  app.delete(
    "/api/v1/tenants/:tenantId",
    {
      schema: {
        tags,
        summary: "Delete tenant and all its data (owner only)",
        params: tenantId,
        body: z.object({ confirmSlug: z.string() }),
      },
    },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "tenant.delete");
        const { rows } = await db.query<{ slug: string }>("select slug from lorz.tenants where id = $1", [
          req.params.tenantId,
        ]);
        if (rows[0]?.slug !== req.body.confirmSlug) {
          throw new LorzError("VALIDATION_FAILED", "confirmation slug does not match");
        }
        await audit(db, { action: "tenant.deleted", targetType: "tenant", targetId: req.params.tenantId });
        await db.query("delete from lorz.tenants where id = $1", [req.params.tenantId]);
      });
      return reply.status(204).send();
    },
  );

  // --- Members ----------------------------------------------------------------
  const memberOut = z.object({
    userId: z.uuid(),
    email: z.string(),
    name: z.string(),
    role: z.string(),
    status: z.string(),
    joinedAt: z.string(),
  });

  app.get(
    "/api/v1/tenants/:tenantId/members",
    {
      schema: {
        tags,
        params: tenantId,
        querystring: z.object({
          q: z.string().max(100).optional(),
          limit: z.coerce.number().int().optional(),
          cursor: z.string().max(500).optional(),
        }),
        response: { 200: z.object({ items: z.array(memberOut), nextCursor: z.string().nullable() }) },
      },
    },
    async (req) =>
      tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "member.read");
        const limit = clampLimit(req.query.limit);
        const [afterCreated, afterUser] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
        // auth.users is not readable by `authenticated`; a definer function exposes only co-member profiles.
        const { rows } = await db.query<{
          user_id: string;
          email: string;
          name: string;
          role_key: string;
          status: string;
          created_at: Date;
        }>(`select * from lorz.tenant_members($1, $2, $3::timestamptz, $4::uuid, $5)`, [
          req.params.tenantId,
          req.query.q ? `%${escapeLike(req.query.q)}%` : null,
          afterCreated,
          afterUser,
          limit + 1,
        ]);
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          items: page.map((r) => ({
            userId: r.user_id,
            email: r.email,
            name: r.name,
            role: r.role_key,
            status: r.status,
            joinedAt: iso(r.created_at),
          })),
          nextCursor: rows.length > limit && last ? encodeCursor([iso(last.created_at), last.user_id]) : null,
        };
      }),
  );

  app.patch(
    "/api/v1/tenants/:tenantId/members/:userId",
    {
      schema: {
        tags,
        params: z.object({ tenantId: z.uuid(), userId: z.uuid() }),
        body: z.object({
          role: z
            .string()
            .regex(/^[a-z][a-z0-9_]{1,31}$/)
            .optional(),
          status: z.enum(["active", "suspended"]).optional(),
        }),
      },
    },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "member.manage");
        const { rowCount } = await db.query(
          `update lorz.memberships m set
             role_id = coalesce((select r.id from lorz.roles r where r.key = $3 and (r.tenant_id is null or r.tenant_id = $1)), case when $3::text is null then m.role_id end),
             status = coalesce($4, m.status)
           where m.tenant_id = $1 and m.user_id = $2`,
          [req.params.tenantId, req.params.userId, req.body.role ?? null, req.body.status ?? null],
        );
        if (!rowCount) throw new LorzError("NOT_FOUND", "member not found");
        await audit(db, {
          action: "tenant.member.updated",
          targetType: "user",
          targetId: req.params.userId,
          metadata: { ...req.body },
        });
      });
      return reply.status(204).send();
    },
  );

  app.delete(
    "/api/v1/tenants/:tenantId/members/:userId",
    {
      schema: {
        tags,
        summary: "Remove a member (or leave the tenant)",
        params: z.object({ tenantId: z.uuid(), userId: z.uuid() }),
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        if (req.params.userId !== user.userId) requirePermission(perms, "member.remove");
        const { rowCount } = await db.query(
          "delete from lorz.memberships where tenant_id = $1 and user_id = $2",
          [req.params.tenantId, req.params.userId],
        );
        if (!rowCount) throw new LorzError("NOT_FOUND", "member not found");
        await audit(db, { action: "tenant.member.removed", targetType: "user", targetId: req.params.userId });
      });
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/v1/tenants/:tenantId/transfer-ownership",
    { schema: { tags, params: tenantId, body: z.object({ userId: z.uuid() }) } },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "ownership.transfer");
        await db.query("select lorz.transfer_ownership($1, $2)", [req.params.tenantId, req.body.userId]);
      });
      return reply.status(204).send();
    },
  );

  // --- Invitations --------------------------------------------------------------
  app.post(
    "/api/v1/tenants/:tenantId/invitations",
    {
      schema: {
        tags,
        params: tenantId,
        body: z.object({
          email: z
            .email()
            .max(254)
            .transform((e) => e.toLowerCase()),
          role: z
            .string()
            .regex(/^[a-z][a-z0-9_]{1,31}$/)
            .default("member"),
          locale: z.enum(["de", "en"]).optional(),
          sendEmail: z.boolean().default(true),
        }),
        response: { 201: z.object({ id: z.uuid(), expiresAt: z.string(), inviteUrl: z.string() }) },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const token = randomToken(32);
      const result = await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "member.invite");
        const { rows } = await db.query<{ id: string; expires_at: Date; tenant_name: string }>(
          `insert into lorz.invitations (tenant_id, email, role_id, token_hash, invited_by, expires_at)
           select $1, $2, r.id, $4, $5, now() + make_interval(hours => $6)
           from lorz.roles r where r.key = $3 and r.key <> 'owner' and (r.tenant_id is null or r.tenant_id = $1)
           returning id, expires_at, (select name from lorz.tenants where id = $1) as tenant_name`,
          [req.params.tenantId, req.body.email, req.body.role, sha256Hex(token), user.userId, ttlHours],
        );
        if (!rows[0]) throw new LorzError("VALIDATION_FAILED", "unknown role");
        await audit(db, {
          action: "tenant.invitation.created",
          targetType: "invitation",
          targetId: rows[0].id,
          metadata: { role: req.body.role },
        });
        return rows[0];
      });
      const inviteUrl = new URL(`/invite?token=${encodeURIComponent(token)}`, deps.publicUrl).toString();
      if (req.body.sendEmail) {
        await deps.mailer.sendTemplate(
          "invitation",
          req.body.email,
          { url: inviteUrl, tenantName: result.tenant_name, inviterName: user.email },
          req.body.locale,
        );
      }
      return reply.status(201).send({ id: result.id, expiresAt: iso(result.expires_at), inviteUrl });
    },
  );

  app.get("/api/v1/tenants/:tenantId/invitations", { schema: { tags, params: tenantId } }, async (req) =>
    tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
      requirePermission(perms, "member.invite");
      const { rows } = await db.query(
        `select i.id, i.email, r.key as role, i.expires_at as "expiresAt", i.accepted_at as "acceptedAt",
                  i.revoked_at as "revokedAt", i.created_at as "createdAt"
           from lorz.invitations i join lorz.roles r on r.id = i.role_id
           where i.tenant_id = $1 order by i.created_at desc limit 200`,
        [req.params.tenantId],
      );
      return { items: rows };
    }),
  );

  app.delete(
    "/api/v1/tenants/:tenantId/invitations/:id",
    { schema: { tags, params: z.object({ tenantId: z.uuid(), id: z.uuid() }) } },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "member.invite");
        await db.query(
          "update lorz.invitations set revoked_at = now() where id = $1 and tenant_id = $2 and revoked_at is null",
          [req.params.id, req.params.tenantId],
        );
        await audit(db, {
          action: "tenant.invitation.revoked",
          targetType: "invitation",
          targetId: req.params.id,
        });
      });
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/v1/invitations/accept",
    {
      schema: {
        tags,
        summary: "Accept an invitation (email must match and be verified)",
        body: z.object({ token: z.string().min(20).max(200) }),
        response: { 200: z.object({ tenantId: z.uuid() }) },
      },
    },
    async (req) => {
      requireUser(req);
      const tenant = await requestTx(pool, req, async (db) => {
        const { rows } = await db.query<{ t: string }>("select lorz.accept_invitation($1) as t", [
          sha256Hex(req.body.token),
        ]);
        return rows[0]?.t as string;
      });
      return { tenantId: tenant };
    },
  );

  // --- Roles ----------------------------------------------------------------------
  app.get("/api/v1/tenants/:tenantId/roles", { schema: { tags, params: tenantId } }, async (req) =>
    tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
      requirePermission(perms, "role.read");
      const { rows } = await db.query(
        `select id, key, name, permissions, is_system as "isSystem" from lorz.roles
         where tenant_id is null or tenant_id = $1 order by is_system desc, name`,
        [req.params.tenantId],
      );
      return { items: rows, catalog: deps.catalog.list() };
    }),
  );

  app.post(
    "/api/v1/tenants/:tenantId/roles",
    {
      schema: {
        tags,
        params: tenantId,
        body: z.object({
          key: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
          name: z.string().trim().min(1).max(80),
          permissions: z.array(z.string().max(82)).max(100),
        }),
      },
    },
    async (req, reply) => {
      const permissions = deps.catalog.validateGrants(req.body.permissions);
      if (["owner", "admin", "member", "guest"].includes(req.body.key)) {
        throw new LorzError("ALREADY_EXISTS", "system role keys are reserved");
      }
      const row = await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "role.manage");
        const { rows } = await db.query(
          "insert into lorz.roles (tenant_id, key, name, permissions) values ($1, $2, $3, $4) returning id, key, name, permissions",
          [req.params.tenantId, req.body.key, req.body.name, permissions],
        );
        await audit(db, {
          action: "tenant.role.created",
          targetType: "role",
          targetId: req.body.key,
          metadata: { permissions },
        });
        return rows[0];
      });
      return reply.status(201).send(row);
    },
  );

  app.delete(
    "/api/v1/tenants/:tenantId/roles/:id",
    { schema: { tags, params: z.object({ tenantId: z.uuid(), id: z.uuid() }) } },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "role.manage");
        const { rowCount } = await db.query(
          "delete from lorz.roles where id = $1 and tenant_id = $2 and not is_system",
          [req.params.id, req.params.tenantId],
        );
        if (!rowCount) throw new LorzError("NOT_FOUND", "role not found");
        await audit(db, { action: "tenant.role.deleted", targetType: "role", targetId: req.params.id });
      });
      return reply.status(204).send();
    },
  );

  // --- API keys ---------------------------------------------------------------------
  app.post(
    "/api/v1/tenants/:tenantId/api-keys",
    {
      schema: {
        tags,
        summary: "Create a tenant API key. The secret is returned exactly once.",
        params: tenantId,
        body: z.object({
          name: z.string().trim().min(1).max(80),
          kind: z.enum(["server", "device"]).default("server"),
          permissions: z.array(z.string().max(82)).min(1).max(100),
          subjectId: z.string().max(200).optional(),
          expiresInDays: z.number().int().min(1).max(3650).optional(),
        }),
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const permissions = deps.catalog.validateGrants(req.body.permissions);
      const generated = generateApiKey(req.body.kind);
      const row = await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "api_key.manage");
        const { rows } = await db.query(
          `insert into lorz.api_keys (tenant_id, name, kind, prefix, key_hash, permissions, subject_id, created_by, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, case when $9::int is null then null else now() + make_interval(days => $9::int) end)
           returning id, name, kind, prefix, permissions, subject_id as "subjectId", expires_at as "expiresAt", created_at as "createdAt"`,
          [
            req.params.tenantId,
            req.body.name,
            req.body.kind,
            generated.prefix,
            generated.hash,
            permissions,
            req.body.subjectId ?? null,
            user.userId,
            req.body.expiresInDays ?? null,
          ],
        );
        await audit(db, {
          action: "tenant.api_key.created",
          targetType: "api_key",
          targetId: rows[0].id,
          metadata: { kind: req.body.kind, permissions },
        });
        return rows[0];
      });
      return reply.status(201).send({ ...row, key: generated.key });
    },
  );

  app.get("/api/v1/tenants/:tenantId/api-keys", { schema: { tags, params: tenantId } }, async (req) =>
    tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
      requirePermission(perms, "api_key.read");
      const { rows } = await db.query(
        `select id, name, kind, prefix, permissions, subject_id as "subjectId", expires_at as "expiresAt",
                last_used_at as "lastUsedAt", revoked_at as "revokedAt", created_at as "createdAt"
         from lorz.api_keys where tenant_id = $1 order by created_at desc limit 500`,
        [req.params.tenantId],
      );
      return { items: rows };
    }),
  );

  app.delete(
    "/api/v1/tenants/:tenantId/api-keys/:id",
    { schema: { tags, params: z.object({ tenantId: z.uuid(), id: z.uuid() }) } },
    async (req, reply) => {
      await tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "api_key.manage");
        const { rowCount } = await db.query(
          "update lorz.api_keys set revoked_at = now() where id = $1 and tenant_id = $2 and revoked_at is null",
          [req.params.id, req.params.tenantId],
        );
        if (!rowCount) throw new LorzError("NOT_FOUND", "api key not found or already revoked");
        await audit(db, { action: "tenant.api_key.revoked", targetType: "api_key", targetId: req.params.id });
      });
      return reply.status(204).send();
    },
  );

  // --- Audit ----------------------------------------------------------------------------
  app.get(
    "/api/v1/tenants/:tenantId/audit",
    {
      schema: {
        tags,
        params: tenantId,
        querystring: z.object({
          limit: z.coerce.number().int().optional(),
          cursor: z.string().max(500).optional(),
          action: z.string().max(80).optional(),
        }),
      },
    },
    async (req) =>
      tenantTx(pool, req, req.params.tenantId, async (db, perms) => {
        requirePermission(perms, "audit.read");
        const limit = clampLimit(req.query.limit);
        const [at, id] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
        const { rows } = await db.query<{ id: string; occurred_at: Date }>(
          `select id::text, occurred_at, actor_type, actor_id, action, target_type, target_id, metadata
           from lorz.audit_log
           where tenant_id = $1 and ($2::text is null or action = $2)
             and ($3::timestamptz is null or (occurred_at, id) < ($3::timestamptz, $4::bigint))
           order by occurred_at desc, id desc limit $5`,
          [req.params.tenantId, req.query.action ?? null, at, id, limit + 1],
        );
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          items: page,
          nextCursor: rows.length > limit && last ? encodeCursor([iso(last.occurred_at), last.id]) : null,
        };
      }),
  );
}
