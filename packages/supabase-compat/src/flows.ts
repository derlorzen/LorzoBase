import { createHash, randomBytes } from "node:crypto";
import type { LorzAuth } from "@lorzobase/auth";

/**
 * GoTrue's mail-link flows on top of Better Auth's verification table: PKCE flow state and
 * auth codes (supabase-js flowType "pkce", e.g. @supabase/ssr) and email-change tokens.
 * All values are single use (consumeVerificationValue) and expire.
 */
type Ctx = Awaited<LorzAuth["$context"]>;

export type LinkType = "signup" | "recovery" | "email_change";

export interface Pkce {
  challenge: string;
  method: "s256" | "plain";
}

const FLOW_TTL = { signup: 24 * 3600, recovery: 3600, email_change: 24 * 3600 } as const;
const CODE_TTL = 300;

const token = () => randomBytes(32).toString("base64url");
const expires = (seconds: number) => new Date(Date.now() + seconds * 1000);

/** code_challenge / code_challenge_method from a supabase-js request body; null without PKCE. */
export function readPkce(body: unknown): Pkce | null | "invalid" {
  const b = (body ?? {}) as { code_challenge?: unknown; code_challenge_method?: unknown };
  if (b.code_challenge === undefined || b.code_challenge === null || b.code_challenge === "") return null;
  const method = String(b.code_challenge_method ?? "").toLowerCase();
  if (
    typeof b.code_challenge !== "string" ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_challenge) ||
    (method !== "s256" && method !== "plain")
  )
    return "invalid";
  return { challenge: b.code_challenge, method };
}

export class LinkFlows {
  constructor(
    private readonly auth: LorzAuth,
    private readonly publicUrl: string,
  ) {}

  private ctx(): Promise<Ctx> {
    return this.auth.$context;
  }

  /** The URL Better Auth (or LorzoBase) sends the browser to after a mail link was checked. */
  verifyUrl(type: LinkType, redirectTo: string, extra: Record<string, string> = {}): string {
    const u = new URL("/auth/v1/verify", this.publicUrl);
    u.searchParams.set("type", type);
    u.searchParams.set("redirect_to", redirectTo);
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Remembers the PKCE challenge until the mail link is clicked; returns the flow id. */
  async startFlow(type: LinkType, pkce: Pkce): Promise<string> {
    const id = token();
    await (await this.ctx()).internalAdapter.createVerificationValue({
      identifier: `compat-flow:${id}`,
      value: JSON.stringify({ type, ...pkce }),
      expiresAt: expires(FLOW_TTL[type]),
    });
    return id;
  }

  async takeFlow(id: string): Promise<(Pkce & { type: LinkType }) | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(id)) return null;
    const row = await (await this.ctx()).internalAdapter.consumeVerificationValue(`compat-flow:${id}`);
    return row ? (JSON.parse(row.value) as Pkce & { type: LinkType }) : null;
  }

  /** Auth code for grant_type=pkce: bound to the session and the client's code challenge. */
  async issueCode(sessionToken: string, flow: Pkce & { type: LinkType }): Promise<string> {
    const code = token();
    await (await this.ctx()).internalAdapter.createVerificationValue({
      identifier: `compat-code:${code}`,
      value: JSON.stringify({ sessionToken, ...flow }),
      expiresAt: expires(CODE_TTL),
    });
    return code;
  }

  async redeemCode(code: string, verifier: string): Promise<{ sessionToken: string; type: LinkType } | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null;
    const row = await (await this.ctx()).internalAdapter.consumeVerificationValue(`compat-code:${code}`);
    if (!row) return null;
    const v = JSON.parse(row.value) as Pkce & { sessionToken: string; type: LinkType };
    const expected =
      v.method === "plain" ? verifier : createHash("sha256").update(verifier).digest("base64url");
    return expected === v.challenge ? { sessionToken: v.sessionToken, type: v.type } : null;
  }

  /**
   * Ticket inside the sign-up confirmation link: proves that the browser arriving at /verify
   * came from the mail sent to exactly this address.
   */
  async startSignup(email: string): Promise<string> {
    const t = token();
    await (await this.ctx()).internalAdapter.createVerificationValue({
      identifier: `compat-signup:${t}`,
      value: email,
      expiresAt: expires(FLOW_TTL.signup),
    });
    return t;
  }

  async takeSignup(t: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return null;
    const row = await (await this.ctx()).internalAdapter.consumeVerificationValue(`compat-signup:${t}`);
    return row?.value ?? null;
  }

  /** Token for the confirmation link sent to a new email address; replaces a pending change. */
  async startEmailChange(userId: string, email: string): Promise<string> {
    const ctx = await this.ctx();
    const t = token();
    await ctx.internalAdapter.deleteVerificationByIdentifier(`compat-email-change-pending:${userId}`);
    await ctx.internalAdapter.createVerificationValue({
      identifier: `compat-email-change-pending:${userId}`,
      value: JSON.stringify({ email, token: t }),
      expiresAt: expires(FLOW_TTL.email_change),
    });
    await ctx.internalAdapter.createVerificationValue({
      identifier: `compat-email-change:${t}`,
      value: JSON.stringify({ userId, email }),
      expiresAt: expires(FLOW_TTL.email_change),
    });
    return t;
  }

  /** The address a change is waiting for (resend type email_change, user JSON new_email). */
  async pendingEmailChange(userId: string): Promise<{ email: string; sentAt: Date } | null> {
    const row = await (await this.ctx()).internalAdapter.findVerificationValue(
      `compat-email-change-pending:${userId}`,
    );
    if (!row || new Date(row.expiresAt) < new Date()) return null;
    return { email: (JSON.parse(row.value) as { email: string }).email, sentAt: new Date(row.createdAt) };
  }

  async takeEmailChange(t: string): Promise<{ userId: string; email: string } | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return null;
    const ctx = await this.ctx();
    const row = await ctx.internalAdapter.consumeVerificationValue(`compat-email-change:${t}`);
    if (!row) return null;
    const v = JSON.parse(row.value) as { userId: string; email: string };
    // Only the newest link counts: a resent link invalidates the earlier ones.
    const pending = await ctx.internalAdapter.findVerificationValue(
      `compat-email-change-pending:${v.userId}`,
    );
    if (!pending || (JSON.parse(pending.value) as { token: string }).token !== t) return null;
    await ctx.internalAdapter.deleteVerificationByIdentifier(`compat-email-change-pending:${v.userId}`);
    return v;
  }
}

/** Session fragment GoTrue appends to the redirect URL (implicit flow). */
export function implicitRedirect(
  to: string,
  s: { access_token: string; refresh_token: string; expires_in: number; expires_at: number },
  type: LinkType,
): string {
  const u = new URL(to);
  u.hash = new URLSearchParams({
    access_token: s.access_token,
    expires_at: String(s.expires_at),
    expires_in: String(s.expires_in),
    refresh_token: s.refresh_token,
    token_type: "bearer",
    type,
  }).toString();
  return u.toString();
}

export function codeRedirect(to: string, code: string): string {
  const u = new URL(to);
  u.searchParams.set("code", code);
  return u.toString();
}

/** GoTrue's error redirect: in the query for PKCE flows, in the fragment otherwise. */
export function errorRedirect(to: string, pkce: boolean, code: string, description: string): string {
  const u = new URL(to);
  const params = { error: "access_denied", error_code: code, error_description: description };
  if (pkce) for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  else u.hash = new URLSearchParams(params).toString();
  return u.toString();
}
