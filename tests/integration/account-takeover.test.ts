import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

/** Ways to get into someone else's account through /auth/v1 that 0.7.1 left open. */
const KEY = "sb_publishable_test_key_123456";
const SERVICE_KEY = "test-service-role-key-0123456789abcdefghij";
const APP = "http://localhost:5173";
const PW = "Sup3r-Secret-Pw!";
let t: TestContext;
let base: string;

const client = (key = KEY) =>
  createClient(base, key, { auth: { persistSession: false, autoRefreshToken: false } });
const local = (url: string) => url.replace("http://localhost:3000", base);
const linkTo = (to: string) =>
  [...t.outbox]
    .reverse()
    .find((m) => m.to === to && /https?:\/\//.test(m.text))
    ?.text.match(/https?:\/\/\S+/)?.[0] as string;
const mailsTo = (to: string, subject: RegExp) =>
  t.outbox.filter((m) => m.to === to && subject.test(m.subject)).length;
async function until(ok: () => boolean) {
  for (let i = 0; i < 60 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(ok()).toBe(true);
}

beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES: "auth,data-api,mail,supabase-compat,supabase-db",
      COMPAT_SERVICE_ROLE_KEYS: SERVICE_KEY,
      CORS_ORIGINS: APP,
      COMPAT_REDIRECT_URLS: "https://*.example.com/**",
    },
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await t?.close();
});

describe("sign-up confirmation link", () => {
  const visit = (cookie: string, params: Record<string, string>) =>
    fetch(
      `${base}/auth/v1/verify?${new URLSearchParams({ type: "signup", redirect_to: `${APP}/x`, ...params })}`,
      {
        redirect: "manual",
        headers: { cookie },
      },
    );

  it("never hands out the session of someone who signed in moments ago", async () => {
    const admin = await createAdmin(t);
    for (const redirect_to of [`${APP}/x`, "https://evil%2ecom?.example.com/x"]) {
      const res = await visit(admin, { redirect_to });
      const target = new URL(res.headers.get("location") as string);
      expect(target.origin).toBe(APP);
      expect(target.hash).toContain("error_code=otp_expired");
      expect(target.hash).not.toContain("token");
      expect(res.headers.getSetCookie()).toEqual([]); // and does not sign them out either
    }
    const me = await t.lorz.app.inject({ url: "/api/auth/get-session", headers: { cookie: admin } });
    expect(me.json().user.email).toBe("root@example.com");
  });

  it("a ticket from the attacker's own mail does not work with the victim's session", async () => {
    await client().auth.signUp({ email: "attacker@example.net", password: PW });
    const callback = new URL(
      new URL(linkTo("attacker@example.net")).searchParams.get("callbackURL") as string,
    );
    const ticket = callback.searchParams.get("ticket") as string;
    expect(ticket).toBeTruthy();
    const victim = await signUpVerified(t, "victim@example.com");
    const res = await visit(victim.cookie, { ticket });
    expect(res.headers.get("location")).toContain("error_code=otp_expired");
    expect(res.headers.get("location")).not.toContain("refresh_token");
  });
});

describe("sign-up metadata", () => {
  it("cannot be planted for someone else's address", async () => {
    const planted = await fetch(`${base}/auth/v1/signup`, {
      method: "POST",
      headers: { apikey: KEY, "content-type": "application/json" },
      body: JSON.stringify({ email: "later@example.com", password: "x", data: { role: "trainer" } }),
    });
    expect(planted.status).toBe(422);
    await signUpVerified(t, "later@example.com");
    const own = await client().auth.signUp({
      email: "own@example.com",
      password: PW,
      options: { data: { team: "A" } },
    });
    expect(own.error).toBeNull();
    const meta = async (email: string) =>
      (await t.admin.query("select id, raw_user_meta_data as m from auth.users where email = $1", [email]))
        .rows[0];
    expect((await meta("later@example.com")).m.role).toBeUndefined();
    expect((await meta("own@example.com")).m.team).toBe("A");
  });

  it("the internal user id header is ignored from outside", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    for (const [url, email] of [
      ["/api/auth/sign-up/email", "h1@example.com"],
      ["/auth/v1/signup", "h2@example.com"],
    ] as const)
      await t.lorz.app.inject({
        method: "POST",
        url,
        headers: { ...ORIGIN, apikey: KEY, "x-lorz-signup-user-id": id },
        payload: { email, password: PW, name: "x" },
      });
    const { rows } = await t.admin.query("select id from auth.users where email like 'h_@example.com'");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.id)).not.toContain(id);
  });
});

describe("service key", () => {
  it("cannot take over, lock out or delete a platform admin; other changes are audited", async () => {
    const id = (await t.admin.query("select id from auth.users where role = 'admin'")).rows[0].id;
    const { admin } = client(SERVICE_KEY).auth;
    for (const change of [
      { password: "Taken-0ver-Pw!!" },
      { email: "x@example.net" },
      { ban_duration: "24h" },
      { email_confirm: false },
    ])
      expect((await admin.updateUserById(id, change)).error?.status).toBe(403);
    expect((await admin.deleteUser(id)).error?.status).toBe(403);
    const signIn = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "root@example.com", password: PW },
    });
    expect(signIn.statusCode).toBe(200);
    // Application data about the same person may still be written.
    expect((await admin.updateUserById(id, { app_metadata: { club: "HSG" } })).error).toBeNull();

    const made = await admin.createUser({ email: "made@example.com", password: PW, user_metadata: { a: 1 } });
    expect(made.data.user?.user_metadata.a).toBe(1);
    const madeId = made.data.user?.id as string;
    await admin.updateUserById(madeId, { password: "An0ther-Pw-123!" });
    await admin.deleteUser(madeId);
    const { rows } = await t.admin.query(
      "select action, metadata from lorz.audit_log where target_id = $1 and action like 'auth.admin.%' order by occurred_at",
      [madeId],
    );
    expect(rows.map((r) => r.action)).toEqual([
      "auth.admin.user_created",
      "auth.admin.user_updated",
      "auth.admin.user_deleted",
    ]);
    expect(rows[1].metadata).toMatchObject({ via: "service_key", fields: ["password"] });
    expect(JSON.stringify(rows)).not.toContain("An0ther");
  });
});

describe("notices about changed credentials", () => {
  it("password: /auth/v1, change-password and reset-password", async () => {
    const u = await signUpVerified(t, "pw@example.com");
    const changed = /Passwort wurde geändert|password was changed/;
    const sb = client();
    await sb.auth.signInWithPassword({ email: "pw@example.com", password: PW });
    const wrong = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: u.cookie, ...ORIGIN },
      payload: { currentPassword: "nope", newPassword: "Ch4nged-Secret!" },
    });
    expect(wrong.statusCode).toBe(400);
    expect(mailsTo("pw@example.com", changed)).toBe(0);
    const native = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: u.cookie, ...ORIGIN },
      payload: { currentPassword: PW, newPassword: "Ch4nged-Secret!" },
    });
    expect(native.statusCode).toBe(200);
    await until(() => mailsTo("pw@example.com", changed) === 1);
    expect((await sb.auth.updateUser({ password: "Ag4in-Changed!" })).error).toBeNull();
    await until(() => mailsTo("pw@example.com", changed) === 2);
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/request-password-reset",
      headers: ORIGIN,
      payload: { email: "pw@example.com", redirectTo: "http://localhost:3000/reset" },
    });
    const token = /reset-password\/([^?]+)/.exec(linkTo("pw@example.com"))?.[1] as string;
    const reset = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/reset-password",
      headers: ORIGIN,
      payload: { token, newPassword: "R3set-Secret-Pw!" },
    });
    expect(reset.statusCode).toBe(200);
    await until(() => mailsTo("pw@example.com", changed) === 3);
  });

  it("email: the previous address is told once the change took effect", async () => {
    await signUpVerified(t, "before@example.com");
    const changed = /E-Mail-Adresse wurde geändert|email address was changed/;
    const sb = client();
    await sb.auth.signInWithPassword({ email: "before@example.com", password: PW });
    await sb.auth.updateUser({ email: "after@example.com" });
    expect(mailsTo("before@example.com", changed)).toBe(0);
    await fetch(local(linkTo("after@example.com")), { redirect: "manual" });
    await until(() => mailsTo("before@example.com", changed) === 1);
    expect(mailsTo("after@example.com", changed)).toBe(0);
  });
});
