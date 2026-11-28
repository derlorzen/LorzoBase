import { ANONYMOUS, isUser, LorzError, type Principal } from "@lorzobase/core";
import { type DbContext, mapPgError, withContext } from "@lorzobase/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import { z } from "zod";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the authentication hook. Never derived from client-provided identity fields. */
    principal: Principal;
  }
  interface FastifyInstance {
    /** Platform security policy (set once by the server). */
    lorzPolicy?: { adminRequire2fa: boolean };
  }
}

export type ZodApp = FastifyInstance & ReturnType<FastifyInstance["withTypeProvider"]>;
export const typed = (app: FastifyInstance) => app.withTypeProvider<ZodTypeProvider>();

export function requireUser(req: FastifyRequest) {
  const p = req.principal ?? ANONYMOUS;
  if (!isUser(p)) throw new LorzError("UNAUTHENTICATED", "authentication required");
  return p;
}

export function requireAuthenticated(req: FastifyRequest): Exclude<Principal, { type: "anonymous" }> {
  const p = req.principal ?? ANONYMOUS;
  if (p.type === "anonymous") throw new LorzError("UNAUTHENTICATED", "authentication required");
  return p;
}

export function requirePlatformAdmin(req: FastifyRequest) {
  const u = requireUser(req);
  if (u.platformRole !== "admin") throw new LorzError("FORBIDDEN", "platform administrator required");
  if (req.server.lorzPolicy?.adminRequire2fa && !u.mfa) {
    throw new LorzError("FORBIDDEN", "enable two-factor authentication to use the admin area", {
      code: "two_factor_required",
    });
  }
  return u;
}

/** Runs a request-scoped transaction (RLS applies) and maps database errors. */
export async function requestTx<T>(
  pool: pg.Pool,
  req: FastifyRequest,
  fn: (db: pg.PoolClient) => Promise<T>,
  tenantId?: string | null,
): Promise<T> {
  const ctx: DbContext = { principal: req.principal ?? ANONYMOUS, tenantId: tenantId ?? null };
  try {
    return await withContext(pool, ctx, fn);
  } catch (err) {
    throw mapPgError(err) ?? err;
  }
}

/**
 * Runs a transaction bound to a tenant after verifying – inside the same
 * transaction – that the caller is an active member (or a key of that tenant).
 * The tenant id may come from the URL, but access is always proven server-side.
 */
export async function tenantTx<T>(
  pool: pg.Pool,
  req: FastifyRequest,
  tenantId: string,
  fn: (db: pg.PoolClient, permissions: readonly string[]) => Promise<T>,
): Promise<T> {
  const principal = requireAuthenticated(req);
  if (principal.type === "api_key" && principal.tenantId !== tenantId) {
    throw new LorzError("TENANT_ACCESS_DENIED", "API key does not belong to this tenant");
  }
  return requestTx(
    pool,
    req,
    async (db) => {
      const { rows } = await db.query<{ p: string[] }>("select lorz.tenant_permissions($1::uuid) as p", [
        tenantId,
      ]);
      const perms = rows[0]?.p ?? [];
      if (perms.length === 0) throw new LorzError("TENANT_ACCESS_DENIED", "no access to this tenant");
      return fn(db, perms);
    },
    tenantId,
  );
}

export const uuidParam = z.object({ id: z.uuid() });
export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
