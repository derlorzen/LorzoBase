import { LorzError } from "@lorzobase/core";
import { requirePlatformAdmin, requireUser, tenantTx, typed } from "@lorzobase/http";
import { requirePermission } from "@lorzobase/permissions";
import { SECRET_NAME_RE, type SecretStore } from "@lorzobase/secrets";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";

const name = z.string().regex(SECRET_NAME_RE, "UPPER_SNAKE_CASE");
const body = z.object({ value: z.string().min(1).max(65_536), description: z.string().max(500).optional() });
const tags = ["secrets"];

/**
 * Secret management. Values can be written and rotated but are never returned:
 * responses only contain metadata.
 */
export function registerSecretRoutes(appRaw: FastifyInstance, store: SecretStore, apiPool: pg.Pool): void {
  const app = typed(appRaw);

  // Global / application secrets (platform admins)
  app.get("/api/v1/admin/secrets", { schema: { tags } }, async (req) => {
    requirePlatformAdmin(req);
    return { items: await store.list(null) };
  });
  app.put(
    "/api/v1/admin/secrets/:name",
    { schema: { tags, params: z.object({ name }), body } },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      const version = await store.set(
        { name: req.params.name, tenantId: null },
        req.body.value,
        { type: "platform_admin", id: admin.userId },
        req.body.description,
      );
      return { name: req.params.name, version };
    },
  );
  app.delete(
    "/api/v1/admin/secrets/:name",
    { schema: { tags, params: z.object({ name }) } },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      if (
        !(await store.delete(
          { name: req.params.name, tenantId: null },
          { type: "platform_admin", id: admin.userId },
        ))
      ) {
        throw new LorzError("NOT_FOUND", "secret not found");
      }
      return reply.status(204).send();
    },
  );

  // Tenant secrets (bring your own key), requires secret.manage
  const tparams = z.object({ tenantId: z.uuid() });
  app.get("/api/v1/tenants/:tenantId/secrets", { schema: { tags, params: tparams } }, async (req) => {
    await tenantTx(apiPool, req, req.params.tenantId, async (_db, perms) =>
      requirePermission(perms, "secret.manage"),
    );
    return { items: await store.list(req.params.tenantId) };
  });
  app.put(
    "/api/v1/tenants/:tenantId/secrets/:name",
    { schema: { tags, params: tparams.extend({ name }), body } },
    async (req) => {
      const user = requireUser(req);
      await tenantTx(apiPool, req, req.params.tenantId, async (_db, perms) =>
        requirePermission(perms, "secret.manage"),
      );
      const version = await store.set(
        { name: req.params.name, tenantId: req.params.tenantId },
        req.body.value,
        { type: "user", id: user.userId },
        req.body.description,
      );
      return { name: req.params.name, version };
    },
  );
  app.delete(
    "/api/v1/tenants/:tenantId/secrets/:name",
    { schema: { tags, params: tparams.extend({ name }) } },
    async (req, reply) => {
      const user = requireUser(req);
      await tenantTx(apiPool, req, req.params.tenantId, async (_db, perms) =>
        requirePermission(perms, "secret.manage"),
      );
      if (
        !(await store.delete(
          { name: req.params.name, tenantId: req.params.tenantId },
          { type: "user", id: user.userId },
        ))
      ) {
        throw new LorzError("NOT_FOUND", "secret not found");
      }
      return reply.status(204).send();
    },
  );
}
