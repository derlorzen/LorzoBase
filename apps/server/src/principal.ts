import { headersFrom, type LorzAuth, sessionPrincipal } from "@lorzobase/auth";
import { ANONYMOUS, type Principal, SERVICE, safeEqual } from "@lorzobase/core";
import { withContext } from "@lorzobase/database";
import {
  type AccessTokens,
  looksLikeJwt,
  principalFromAccessToken,
  type SessionStore,
} from "@lorzobase/supabase-compat";
import { hashApiKey, looksLikeApiKey } from "@lorzobase/tenants";
import type { FastifyRequest } from "fastify";
import type pg from "pg";

export interface PrincipalResolverDeps {
  auth: LorzAuth;
  apiPool: pg.Pool;
  compat: { tokens: AccessTokens; sessions: SessionStore } | null;
  /** Supabase clients send the publishable (anon) key as bearer token when signed out. */
  publishableKey?: string | undefined;
  tenantsEnabled: boolean;
  /** Accepted Supabase service keys (module supabase-db). Constant-time comparison. */
  serviceRoleKeys?: readonly string[];
}

export type AuthMethod = "none" | "cookie" | "bearer-session" | "jwt" | "api-key" | "service-key";

/**
 * Derives the caller identity. Order: tenant API key → compat JWT → Better Auth
 * session (bearer or cookie). An invalid credential results in `null` (→ 401),
 * never in silently falling back to anonymous.
 */
export async function resolvePrincipal(
  req: FastifyRequest,
  deps: PrincipalResolverDeps,
): Promise<{ principal: Principal; method: AuthMethod } | null> {
  const authz = req.headers.authorization;
  const hasCookie = typeof req.headers.cookie === "string" && req.headers.cookie.includes("lorz.");
  if (authz) {
    if (!authz.startsWith("Bearer ")) return null;
    return principalFromBearer(authz.slice(7).trim(), deps);
  }
  if (hasCookie) {
    const p = await sessionPrincipal(deps.auth, headersFrom({ cookie: req.headers.cookie }));
    // An expired cookie simply means "not signed in" for cookie clients.
    return { principal: p ?? ANONYMOUS, method: p ? "cookie" : "none" };
  }
  return { principal: ANONYMOUS, method: "none" };
}

/**
 * Identity for a bearer credential (publishable key, tenant API key, Supabase-style JWT or
 * Better Auth session token). Also used for credentials sent inside WebSocket messages.
 */
export async function principalFromBearer(
  token: string,
  deps: PrincipalResolverDeps,
): Promise<{ principal: Principal; method: AuthMethod } | null> {
  if (deps.serviceRoleKeys?.some((k) => safeEqual(k, token)))
    return { principal: SERVICE, method: "service-key" };
  if (deps.publishableKey && token === deps.publishableKey) return { principal: ANONYMOUS, method: "none" };
  if (deps.tenantsEnabled && looksLikeApiKey(token)) {
    const rows = await withContext(
      deps.apiPool,
      { principal: ANONYMOUS },
      async (db) =>
        (
          await db.query<{
            id: string;
            tenant_id: string;
            kind: "server" | "device";
            permissions: string[];
            subject_id: string | null;
          }>("select * from lorz.authenticate_api_key($1)", [hashApiKey(token)])
        ).rows,
    );
    const k = rows[0];
    if (!k) return null;
    return {
      method: "api-key",
      principal: {
        type: "api_key",
        keyId: k.id,
        tenantId: k.tenant_id,
        kind: k.kind,
        permissions: k.permissions,
        subjectId: k.subject_id,
      },
    };
  }
  if (deps.compat && looksLikeJwt(token)) {
    const p = await principalFromAccessToken(token, deps.compat.tokens, deps.compat.sessions);
    return p ? { principal: p, method: "jwt" } : null;
  }
  const p = await sessionPrincipal(deps.auth, headersFrom({ authorization: `Bearer ${token}` }));
  return p ? { principal: p, method: "bearer-session" } : null;
}
