import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieFrom, createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

/**
 * Access to the mailbox must never replace the second factor: every sign-in by mail link or
 * mail code of an account with TOTP ends in a challenge, never in a session.
 */
const KEY = { apikey: "sb_publishable_test_key_123456" };
const EMAIL = "root@example.com";
const PW = "Sup3r-Secret-Pw!";
let t: TestContext;
let secret = "";
let adminCookie = "";

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s). */
function totp(base32: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/=+$/, "")) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((b) => Number.parseInt(b, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = (h[h.length - 1] ?? 0) & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const post = (url: string, payload: object, headers: Record<string, string> = ORIGIN) =>
  t.lorz.app.inject({ method: "POST", url, headers, payload });
const lastMail = (to = EMAIL) => [...t.outbox].reverse().find((m) => m.to === to);
const lastLink = (to = EMAIL) => new URL(lastMail(to)?.text.match(/https?:\/\/\S+/)?.[0] ?? "");
const sessions = async () =>
  Number(
    (
      await t.admin.query(
        `select count(*) as n from auth.sessions s join auth.users u on u.id = s."userId" where u.email = $1`,
        [EMAIL],
      )
    ).rows[0].n,
  );
const isAdmin = async (cookie: string) =>
  (await t.lorz.app.inject({ method: "GET", url: "/api/v1/admin/users", headers: { cookie } })).statusCode;

/** Opens a mail link like a browser with an empty cookie jar; returns the last URL and cookies. */
async function open(link: URL, start = "") {
  let url = link;
  let cookie = start;
  for (let i = 0; i < 6; i++) {
    const res = await t.lorz.app.inject({
      method: "GET",
      url: url.pathname + url.search,
      headers: cookie ? { cookie } : {},
    });
    if (res.headers["set-cookie"]) cookie = cookieFrom(res.headers["set-cookie"]);
    if (!res.headers.location) return { url, cookie };
    url = new URL(String(res.headers.location), url);
    if (!url.pathname.startsWith("/auth/v1/") && !url.pathname.startsWith("/api/auth/"))
      return { url, cookie };
  }
  throw new Error("too many redirects");
}
const fragment = (u: URL) => Object.fromEntries(new URLSearchParams(u.hash.slice(1)));

beforeAll(async () => {
  t = await createTestApp({
    env: { AUTH_ADMIN_REQUIRE_2FA: "true", AUTH_EMAIL_OTP: "true", AUTH_MAGIC_LINK: "true" },
  });
  adminCookie = await createAdmin(t);
  const enable = await post(
    "/api/auth/two-factor/enable",
    { password: PW },
    { ...ORIGIN, cookie: adminCookie },
  );
  secret = new URL(enable.json().totpURI).searchParams.get("secret") ?? "";
  const verify = await post(
    "/api/auth/two-factor/verify-totp",
    { code: totp(secret) },
    { ...ORIGIN, cookie: adminCookie },
  );
  expect(verify.statusCode).toBe(200);
  adminCookie = cookieFrom(verify.headers["set-cookie"]);
  expect(await isAdmin(adminCookie)).toBe(200);
});
afterAll(async () => {
  await t?.close();
});

describe("two-factor accounts and sign-in by mail", () => {
  it("supabase-js recovery link: no session", async () => {
    const before = await sessions();
    await post("/auth/v1/recover", { email: EMAIL }, KEY);
    const { url } = await open(lastLink());
    expect(fragment(url)).toMatchObject({ error_code: "mfa_verification_required" });
    expect(fragment(url).access_token).toBeUndefined();
    expect(await sessions()).toBe(before);
  });

  it("supabase-js recovery link with PKCE: no code", async () => {
    await post(
      "/auth/v1/recover",
      { email: EMAIL, code_challenge: "a".repeat(43), code_challenge_method: "s256" },
      KEY,
    );
    const { url } = await open(lastLink());
    expect(url.searchParams.get("error_code")).toBe("mfa_verification_required");
    expect(url.searchParams.get("code")).toBeNull();
  });

  it("supabase-js mail code: 403, no session", async () => {
    const before = await sessions();
    await post("/auth/v1/otp", { email: EMAIL }, KEY);
    const token = lastMail()?.text.match(/\b\d{6}\b/)?.[0];
    const res = await post("/auth/v1/verify", { email: EMAIL, token, type: "email" }, KEY);
    expect(res.statusCode).toBe(403);
    expect(res.json().error_code).toBe("mfa_verification_required");
    expect(await sessions()).toBe(before);
  });

  it("mail code: TOTP challenge, then signed in", async () => {
    await post("/api/auth/email-otp/send-verification-otp", { email: EMAIL, type: "sign-in" });
    const otp = lastMail()?.text.match(/\b\d{6}\b/)?.[0];
    const res = await post("/api/auth/sign-in/email-otp", { email: EMAIL, otp });
    expect(res.json()).toMatchObject({ twoFactorRedirect: true });
    expect(res.json().token).toBeUndefined();
    expect(res.headers["set-auth-token"]).toBeUndefined();
    const cookie = cookieFrom(res.headers["set-cookie"]);
    expect(await isAdmin(cookie)).toBe(401);
    const done = await post(
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      { ...ORIGIN, cookie },
    );
    expect(done.statusCode).toBe(200);
    expect(await isAdmin(cookieFrom(done.headers["set-cookie"]))).toBe(200);
  });

  it("magic link: redirect announces the missing factor, TOTP completes the sign-in", async () => {
    await post("/api/auth/sign-in/magic-link", { email: EMAIL, callbackURL: "/app?x=1" });
    const { url, cookie } = await open(lastLink());
    expect(url.pathname).toBe("/app");
    expect(url.searchParams.get("twoFactorRedirect")).toBe("true");
    expect(url.searchParams.get("x")).toBe("1");
    expect(await isAdmin(cookie)).toBe(401);
    const done = await post(
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      { ...ORIGIN, cookie },
    );
    expect(done.statusCode).toBe(200);
  });

  it("address confirmation link: no session, but an existing session survives", async () => {
    const unconfirm = () =>
      t.admin.query(`update auth.users set "emailVerified" = false where email = $1`, [EMAIL]);
    await unconfirm();
    const before = await sessions();
    await post("/auth/v1/resend", { type: "signup", email: EMAIL }, KEY);
    const { url } = await open(lastLink());
    expect(fragment(url)).toMatchObject({ error_code: "mfa_verification_required" });
    expect(await sessions()).toBe(before);

    await unconfirm();
    await post("/api/auth/send-verification-email", { email: EMAIL, callbackURL: "/app" });
    const signedIn = await open(lastLink(), adminCookie);
    expect(signedIn.url.searchParams.get("twoFactorRedirect")).toBeNull();
    expect(await isAdmin(adminCookie)).toBe(200);
  });

  it("native password reset still works and leaves TOTP in place", async () => {
    await post("/api/auth/request-password-reset", { email: EMAIL, redirectTo: "/reset" });
    const { url } = await open(lastLink());
    const reset = await post("/api/auth/reset-password", {
      token: url.searchParams.get("token"),
      newPassword: "N3w-Secret-Pw!!",
    });
    expect(reset.statusCode).toBe(200);
    const signIn = await post("/api/auth/sign-in/email", { email: EMAIL, password: "N3w-Secret-Pw!!" });
    expect(signIn.json()).toMatchObject({ twoFactorRedirect: true });
  });
});
