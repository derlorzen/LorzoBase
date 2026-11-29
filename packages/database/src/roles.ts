import { hmacSha256 } from "@lorzobase/core";

/**
 * Database role model (see docs/adr/0004-database-roles-and-rls.md):
 *
 *  <prefix>_owner    NOLOGIN  owns all schema objects; migrations run as this role
 *  <prefix>_api      LOGIN    NOINHERIT; may only SET ROLE anon / authenticated per transaction
 *  <prefix>_auth     LOGIN    DML on the auth schema only (Better Auth storage)
 *  <prefix>_service  LOGIN    BYPASSRLS; background workers and explicit privileged system tasks
 *  <prefix>_inspect  LOGIN    read-only; SELECT on application schemas only (admin database browser).
 *                             Not a member of any other role, so it cannot switch to a privileged one.
 *
 *  anon, authenticated, service_role   NOLOGIN group roles (names compatible with Supabase)
 */
export interface RoleNames {
  owner: string;
  api: string;
  auth: string;
  service: string;
  inspect: string;
}

export const GROUP_ROLES = { anon: "anon", authenticated: "authenticated", service: "service_role" } as const;

export function roleNames(prefix: string): RoleNames {
  return {
    owner: `${prefix}_owner`,
    api: `${prefix}_api`,
    auth: `${prefix}_auth`,
    service: `${prefix}_service`,
    inspect: `${prefix}_inspect`,
  };
}

/** Deterministic per-role password derived from LORZ_DB_ROLE_SECRET. Rotating the secret + re-running bootstrap rotates all passwords. */
export function deriveRolePassword(secret: string, role: string): string {
  return hmacSha256(secret, `lorzobase:db-role:${role}`).toString("base64url");
}

export function connectionStringFor(baseUrl: string, user: string, password: string): string {
  const u = new URL(baseUrl);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}

export function quoteIdent(ident: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(ident) || ident.length > 63) {
    throw new Error(`refusing unsafe SQL identifier: ${JSON.stringify(ident)}`);
  }
  return `"${ident}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
