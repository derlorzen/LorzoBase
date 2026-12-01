import type { Principal } from "@lorzobase/core";
import type { AccessTokens } from "./jwt";
import { principalFromSession, type SessionStore } from "./sessions";

export * from "./admin";
export * from "./flows";
export * from "./jwt";
export * from "./redirects";
export * from "./routes";
export * from "./sessions";
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

/** Resolves a compat access token (JWT) into a principal; the session must still exist (revocation is immediate). */
export async function principalFromAccessToken(
  token: string,
  tokens: AccessTokens,
  sessions: SessionStore,
): Promise<Principal | null> {
  const claims = await tokens.verify(token);
  if (!claims) return null;
  const s = await sessions.byId(claims.session_id);
  if (!s || s.user_id !== claims.sub) return null;
  return principalFromSession(s);
}
