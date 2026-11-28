import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieFrom, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t?.close();
});

describe("auth", () => {
  it("rejects weak passwords according to the policy", async () => {
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: ORIGIN,
      payload: { email: "weak@example.com", password: "aaaaaaaaaaaa", name: "weak" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("weak_password");
  });

  it("requires email verification before sign-in", async () => {
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: ORIGIN,
      payload: { email: "unverified@example.com", password: "Sup3r-Secret-Pw!", name: "u" },
    });
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "unverified@example.com", password: "Sup3r-Secret-Pw!" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("signs up, verifies, signs in and lists/revokes sessions", async () => {
    const u = await signUpVerified(t, "alice@example.com");
    expect(u.cookie).toContain("lorz.session_token");
    const me = await t.lorz.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: u.cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      type: "user",
      email: "alice@example.com",
      emailVerified: true,
      platformRole: "user",
    });

    const sessions = await t.lorz.app.inject({
      method: "GET",
      url: "/api/auth/list-sessions",
      headers: { cookie: u.cookie },
    });
    expect(sessions.statusCode).toBe(200);
    expect((sessions.json() as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Bearer token (session token) works for API clients.
    const bearer = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(bearer.statusCode).toBe(200);

    const out = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie: u.cookie, ...ORIGIN },
    });
    expect(out.statusCode).toBe(200);
    const after = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it("locks an account after repeated failures (also for unknown emails)", async () => {
    const u = await signUpVerified(t, "bob@example.com");
    for (let i = 0; i < 8; i++) {
      await t.lorz.app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: ORIGIN,
        payload: { email: "bob@example.com", password: "wrong-password-1A" },
      });
    }
    const locked = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "bob@example.com", password: u.password },
    });
    expect(locked.statusCode).toBe(423);
    expect(t.outbox.some((m) => m.to === "bob@example.com" && /gesperrt|locked/i.test(m.subject))).toBe(true);
  });

  it("rejects cookie-authenticated writes from foreign origins (CSRF)", async () => {
    const u = await signUpVerified(t, "carol@example.com");
    const res = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { cookie: u.cookie, origin: "https://evil.example" },
      payload: { name: "Evil", slug: "evil-co" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects invalid bearer credentials instead of treating them as anonymous", async () => {
    const res = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: "Bearer nope" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("sets security headers", async () => {
    const res = await t.lorz.app.inject({ method: "GET", url: "/health/live" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(res.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
  });

  it("completes first-run setup exactly once with the setup token", async () => {
    const status = await t.lorz.app.inject({ method: "GET", url: "/api/v1/setup/status" });
    expect(status.json()).toMatchObject({ mode: "normal", required: true, adminRequire2fa: false });
    expect(status.json().diagnostics.database.ok).toBe(true);
    const bad = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: {
        token: "x".repeat(32),
        email: "root@example.com",
        name: "Root",
        password: "Sup3r-Secret-Pw!",
      },
    });
    expect(bad.statusCode).toBe(403);
    const ok = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: {
        token: "setup-token-for-tests-0123456789",
        email: "root@example.com",
        name: "Root",
        password: "Sup3r-Secret-Pw!",
      },
    });
    expect(ok.statusCode).toBe(201);
    const again = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: {
        token: "setup-token-for-tests-0123456789",
        email: "root2@example.com",
        name: "Root",
        password: "Sup3r-Secret-Pw!",
      },
    });
    expect(again.statusCode).toBe(409);
    const signIn = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "root@example.com", password: "Sup3r-Secret-Pw!" },
    });
    const cookie = cookieFrom(signIn.headers["set-cookie"]);
    const overview = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/overview",
      headers: { cookie },
    });
    expect(overview.statusCode).toBe(200);
    expect(overview.json().counts.users).toBeGreaterThanOrEqual(1);
  });
});
