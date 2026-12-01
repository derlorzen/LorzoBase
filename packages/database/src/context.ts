import { LorzError, type Principal } from "@lorzobase/core";
import type pg from "pg";

export type Queryable = Pick<pg.PoolClient, "query">;

export interface DbContext {
  principal: Principal;
  /** Tenant verified by the server (membership checked). Never taken from the client unverified. */
  tenantId?: string | null;
}

/** JWT-shaped claims exposed to SQL via request.jwt.claims (compatible with Supabase / PostgREST). */
export function claimsFor(ctx: DbContext): Record<string, unknown> {
  const p = ctx.principal;
  if (p.type === "user") {
    return {
      sub: p.userId,
      role: "authenticated",
      email: p.email,
      session_id: p.sessionId,
      app_metadata: { platform_role: p.platformRole },
      ...(ctx.tenantId ? { tenant_id: ctx.tenantId } : {}),
    };
  }
  if (p.type === "api_key") {
    return {
      sub: null,
      role: "authenticated",
      api_key_id: p.keyId,
      key_kind: p.kind,
      subject_id: p.subjectId,
      tenant_id: p.tenantId,
      permissions: p.permissions,
    };
  }
  if (p.type === "service") return { role: "service_role" };
  return { role: "anon" };
}

/**
 * Runs `fn` inside a transaction with the request identity applied via
 * transaction-local settings (`set_config(..., true)` == SET LOCAL).
 *
 * Because every setting is transaction-scoped, nothing leaks to the next user of the
 * pooled connection – even if the callback throws (ROLLBACK resets them as well).
 */
export async function withContext<T>(
  pool: pg.Pool,
  ctx: DbContext,
  fn: (db: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const claims = claimsFor(ctx);
    const role =
      ctx.principal.type === "anonymous"
        ? "anon"
        : ctx.principal.type === "service"
          ? "service_role"
          : "authenticated";
    await client.query(
      `select set_config('role', $1, true),
              set_config('request.jwt.claims', $2, true),
              set_config('request.jwt.claim.sub', $3, true),
              set_config('request.jwt.claim.role', $1, true),
              set_config('lorz.tenant_id', $4, true),
              set_config('lorz.api_key_id', $5, true)`,
      [
        role,
        JSON.stringify(claims),
        ctx.principal.type === "user" ? ctx.principal.userId : "",
        ctx.tenantId ?? (ctx.principal.type === "api_key" ? ctx.principal.tenantId : ""),
        ctx.principal.type === "api_key" ? ctx.principal.keyId : "",
      ],
    );
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    // A client whose rollback failed is destroyed instead of being returned to the pool.
    client.release(broken);
  }
}

/** Privileged transaction on the service pool (BYPASSRLS). Use only for explicit system tasks. */
export async function withServiceTransaction<T>(
  pool: pg.Pool,
  fn: (db: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ role: "service_role" }),
    ]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Maps PostgreSQL error codes to LorzErrors without leaking SQL details. */
export function mapPgError(err: unknown): LorzError | null {
  const e = err as { code?: string; message?: string; constraint?: string };
  switch (e?.code) {
    case "23505":
      return new LorzError(
        "ALREADY_EXISTS",
        "resource already exists",
        e.constraint ? { constraint: e.constraint } : undefined,
      );
    case "23503":
      return new LorzError("CONFLICT", "referenced resource missing or still in use");
    case "23514":
    case "23502":
    case "22P02":
    case "22023":
      return new LorzError("VALIDATION_FAILED", "invalid value");
    case "42501":
      return new LorzError("FORBIDDEN", "permission denied");
    case "40001":
    case "40P01":
      return new LorzError("CONFLICT", "concurrent modification, please retry");
    case "57014":
      return new LorzError("SERVICE_UNAVAILABLE", "query timeout");
    case "P0001":
      return new LorzError("BAD_REQUEST", e.message ?? "rejected");
    default:
      return null;
  }
}
