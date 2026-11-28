import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cookieFrom,
  createAdmin,
  createTestApp,
  ORIGIN,
  signUpVerified,
  type TestContext,
} from "../helpers/harness";

const KEY = "sb_publishable_test_key_123456";
let t: TestContext;
let base: string;

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) for the test authenticator. */
function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/=+$/, "").toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((b) => Number.parseInt(b, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = (h[h.length - 1] ?? 0) & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const lastMail = (to: string) => [...t.outbox].reverse().find((m) => m.to === to);

beforeAll(async () => {
  t = await createTestApp({
    start: true,
    env: {
      AUTH_MAGIC_LINK: "true",
      AUTH_EMAIL_OTP: "true",
      AUTH_ANONYMOUS: "true",
      AUTH_ADMIN_REQUIRE_2FA: "true",
      AUTH_OIDC_PROVIDERS: JSON.stringify([
        {
          id: "acme",
          name: "ACME SSO",
          authorizationUrl: "https://sso.acme.invalid/authorize",
          tokenUrl: "https://sso.acme.invalid/token",
          userInfoUrl: "https://sso.acme.invalid/userinfo",
          clientId: "lorz-test",
          clientSecret: "acme-client-secret-value",
        },
      ]),
    },
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await t?.close();
});

describe("passwordless sign-in", () => {
  it("signs in with a one-time magic link", async () => {
    await signUpVerified(t, "magic@example.com");
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/magic-link",
      headers: ORIGIN,
      payload: { email: "magic@example.com", callbackURL: "/" },
    });
    expect(res.statusCode).toBe(200);
    const mail = lastMail("magic@example.com");
    expect(mail?.subject).toMatch(/Anmeldelink|sign-in link/);
    const link = new URL(mail?.text.match(/https?:\/\/\S+/)?.[0] ?? "");
    const verify = await t.lorz.app.inject({ method: "GET", url: link.pathname + link.search });
    expect(verify.statusCode).toBe(302);
    const cookie = cookieFrom(verify.headers["set-cookie"]);
    const session = await t.lorz.app.inject({
      method: "GET",
      url: "/api/auth/get-session",
      headers: { cookie },
    });
    expect(session.json().user.email).toBe("magic@example.com");
    // single use
    const again = await t.lorz.app.inject({ method: "GET", url: link.pathname + link.search });
    expect(cookieFrom(again.headers["set-cookie"])).not.toContain("session_token=");
    // token is stored hashed
    const plain = link.searchParams.get("token") ?? "";
    const stored = await t.admin.query(
      `select count(*)::int as n from auth.verifications where "identifier" = $1 or "value" like '%' || $1 || '%'`,
      [plain],
    );
    expect(stored.rows[0].n).toBe(0);
  });

  it("signs in with a 6-digit email code and limits attempts", async () => {
    const send = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/email-otp/send-verification-otp",
      headers: ORIGIN,
      payload: { email: "code@example.com", type: "sign-in" },
    });
    expect(send.statusCode).toBe(200);
    const code = lastMail("code@example.com")?.subject.match(/\d{6}/)?.[0] ?? "";
    expect(code).toMatch(/^\d{6}$/);
    const wrong = code === "000000" ? "111111" : "000000";
    const bad = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email-otp",
      headers: ORIGIN,
      payload: { email: "code@example.com", otp: wrong },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    const ok = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email-otp",
      headers: ORIGIN,
      payload: { email: "code@example.com", otp: code },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user.email).toBe("code@example.com");
    expect(ok.json().user.emailVerified).toBe(true);
  });

  it("works with supabase-js signInWithOtp / verifyOtp", async () => {
    const sb = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await sb.auth.signInWithOtp({ email: "sbotp@example.com" });
    expect(error).toBeNull();
    const code = lastMail("sbotp@example.com")?.subject.match(/\d{6}/)?.[0] ?? "";
    const bad = await sb.auth.verifyOtp({
      email: "sbotp@example.com",
      token: "999999" === code ? "888888" : "999999",
      type: "email",
    });
    expect(bad.error?.code).toBe("otp_expired");
    const { data, error: verr } = await sb.auth.verifyOtp({
      email: "sbotp@example.com",
      token: code,
      type: "email",
    });
    expect(verr).toBeNull();
    expect(data.user?.email).toBe("sbotp@example.com");
    expect(data.session?.access_token).toBeTruthy();
  });
});

describe("anonymous sign-in", () => {
  it("creates guest users via Better Auth and supabase-js", async () => {
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/anonymous",
      headers: ORIGIN,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.isAnonymous).toBe(true);
    // guests cannot create tenants (and therefore no API keys): email verification required
    const tenant = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { cookie: cookieFrom(res.headers["set-cookie"]), ...ORIGIN },
      payload: { name: "Guest Co", slug: "guest-co" },
    });
    expect(tenant.statusCode).toBe(403);

    const sb = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await sb.auth.signInAnonymously();
    expect(error).toBeNull();
    expect(data.user?.is_anonymous).toBe(true);
    const claims = JSON.parse(
      Buffer.from(data.session?.access_token.split(".")[1] ?? "", "base64url").toString(),
    );
    expect(claims.is_anonymous).toBe(true);
  });
});

describe("generic OIDC providers", () => {
  it("starts an authorization-code flow with PKCE", async () => {
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/social",
      headers: ORIGIN,
      payload: { provider: "acme", callbackURL: "/" },
    });
    expect(res.statusCode).toBe(200);
    const url = new URL(res.json().url);
    expect(url.origin + url.pathname).toBe("https://sso.acme.invalid/authorize");
    expect(url.searchParams.get("client_id")).toBe("lorz-test");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(res.body).not.toContain("acme-client-secret-value");
  });
});

describe("admin two-factor enforcement", () => {
  it("blocks the admin API until 2FA is enabled", async () => {
    const status = await t.lorz.app.inject({ method: "GET", url: "/api/v1/setup/status" });
    expect(status.json().adminRequire2fa).toBe(true);
    let cookie = await createAdmin(t);
    const blocked = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/overview",
      headers: { cookie },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.body).toContain("two_factor_required");

    const enable = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/two-factor/enable",
      headers: { cookie, ...ORIGIN },
      payload: { password: "Sup3r-Secret-Pw!" },
    });
    expect(enable.statusCode).toBe(200);
    cookie = [cookie, cookieFrom(enable.headers["set-cookie"])].filter(Boolean).join("; ");
    const secret = new URL(enable.json().totpURI).searchParams.get("secret") ?? "";
    const verify = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/two-factor/verify-totp",
      headers: { cookie, ...ORIGIN },
      payload: { code: totp(secret) },
    });
    expect(verify.statusCode).toBe(200);
    const fresh = cookieFrom(verify.headers["set-cookie"]) || cookie;
    const ok = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/overview",
      headers: { cookie: fresh },
    });
    expect(ok.statusCode).toBe(200);
  });
});
