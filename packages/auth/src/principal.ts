import type { Principal } from "@lorzobase/core";
import type { LorzAuth } from "./auth";

/** Resolves a Better Auth session (cookie or bearer token) into a Principal. */
export async function sessionPrincipal(auth: LorzAuth, headers: Headers): Promise<Principal | null> {
  const result = await auth.api.getSession({ headers, query: { disableCookieCache: false } });
  if (!result) return null;
  const user = result.user as typeof result.user & {
    role?: string | null;
    banned?: boolean | null;
    twoFactorEnabled?: boolean | null;
    isAnonymous?: boolean | null;
  };
  if (user.banned) return null;
  return {
    type: "user",
    userId: user.id,
    sessionId: result.session.id,
    email: user.email,
    emailVerified: user.emailVerified,
    platformRole: user.role === "admin" ? "admin" : "user",
    mfa: Boolean(user.twoFactorEnabled),
    anonymous: Boolean(user.isAnonymous),
  };
}

export function headersFrom(raw: Record<string, string | string[] | undefined>): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) h.append(k, item);
    else h.set(k, v);
  }
  return h;
}
