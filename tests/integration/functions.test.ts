import { createHmac } from "node:crypto";
import { defineFunction } from "@lorzobase/functions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

const fns = [
  defineFunction({
    name: "hello",
    auth: "public",
    methods: ["GET", "POST"],
    input: z.object({ name: z.string().max(20).default("world") }),
    output: z.object({ greeting: z.string() }),
    handler: ({ input }) => ({ greeting: `hello ${input.name}` }),
  }),
  defineFunction({
    name: "whoami",
    auth: "user",
    handler: async ({ principal, db }) => ({
      principal: principal.type,
      dbUser: await db(async (c) => (await c.query("select lorz.current_user_id() as u")).rows[0].u),
    }),
  }),
  defineFunction({
    name: "tenant-report",
    auth: "tenant",
    permission: "data.read",
    secrets: ["REPORT_TOKEN"],
    handler: async ({ tenantId, secret }) => ({
      tenantId,
      token: (await secret("REPORT_TOKEN"))?.slice(0, 3),
    }),
  }),
  defineFunction({
    name: "greedy",
    auth: "user",
    secrets: ["ALLOWED"],
    handler: async ({ secret }) => ({ v: await secret("NOT_DECLARED") }),
  }),
  defineFunction({
    name: "slow",
    auth: "public",
    timeoutMs: 100,
    handler: () => new Promise((r) => setTimeout(r, 2000)),
  }),
  defineFunction({
    name: "limited",
    auth: "public",
    rateLimit: { max: 2, windowSeconds: 60 },
    handler: () => ({ ok: true }),
  }),
  defineFunction({
    name: "ssrf",
    auth: "public",
    input: z.object({ url: z.string() }),
    handler: async ({ input, fetch }) => ({ status: (await fetch(input.url)).status }),
  }),
  defineFunction({
    name: "boom",
    auth: "public",
    handler: () => {
      throw new Error("internal details must not leak");
    },
  }),
  defineFunction({ name: "internal-only", auth: "internal", handler: () => ({ ok: true }) }),
  defineFunction({
    name: "chatty",
    auth: "public",
    input: z.object({ n: z.number().default(3) }),
    handler: ({ input, log, trigger, principal }) => {
      for (let i = 0; i < input.n; i++) log.info({ i, nested: { ok: true } }, `step ${i}`);
      log.warn("x".repeat(900));
      if (input.n > 60) throw new Error("too many steps");
      return { trigger, principal: principal.type };
    },
  }),
  defineFunction({
    name: "paddle-webhook",
    auth: "webhook",
    secrets: ["WEBHOOK_SECRET"],
    webhook: { secret: "WEBHOOK_SECRET", header: "x-signature", prefix: "sha256=" },
    handler: ({ input }) => ({ received: (input as { event: string }).event }),
  }),
];

let t: TestContext;
let adminCookie: string;
let user: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;

beforeAll(async () => {
  t = await createTestApp({ functions: fns });
  const admin = await createAdmin(t);
  adminCookie = admin;
  for (const [n, v] of [
    ["WEBHOOK_SECRET", "whsec_123"],
    ["REPORT_TOKEN", "rep-global"],
  ]) {
    await t.lorz.app.inject({
      method: "PUT",
      url: `/api/v1/admin/secrets/${n}`,
      headers: { cookie: admin, ...ORIGIN },
      payload: { value: v },
    });
  }
  user = await signUpVerified(t, "fn@example.com");
  tenantId = (
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { cookie: user.cookie, ...ORIGIN },
      payload: { name: "F", slug: "fn-tenant" },
    })
  ).json().id;
});
afterAll(async () => {
  await t?.close();
});

const call = (name: string, payload?: unknown, headers: Record<string, string> = {}) =>
  t.lorz.app.inject({
    method: "POST",
    url: `/api/v1/functions/${name}`,
    headers: { ...ORIGIN, ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });

describe("functions", () => {
  it("runs public functions with validated input and output (also via GET and /functions/v1)", async () => {
    expect((await call("hello", { name: "Lorz" })).json()).toEqual({ greeting: "hello Lorz" });
    expect(
      (await t.lorz.app.inject({ method: "GET", url: "/api/v1/functions/hello?name=x" })).json(),
    ).toEqual({ greeting: "hello x" });
    expect(
      (await t.lorz.app.inject({ method: "POST", url: "/functions/v1/hello", payload: {} })).json(),
    ).toEqual({ greeting: "hello world" });
    const bad = await call("hello", { name: "x".repeat(50) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("VALIDATION_FAILED");
  });

  it("enforces user and tenant authorization; db access runs with the caller identity", async () => {
    expect((await call("whoami")).statusCode).toBe(401);
    const me = await call("whoami", {}, { authorization: `Bearer ${user.token}` });
    expect(me.json()).toEqual({ principal: "user", dbUser: user.userId });
    expect((await call("tenant-report", {}, { authorization: `Bearer ${user.token}` })).statusCode).toBe(400);
    const r = await call(
      "tenant-report",
      {},
      { authorization: `Bearer ${user.token}`, "x-lorz-tenant": tenantId },
    );
    expect(r.json()).toEqual({ tenantId, token: "rep" });
    const other = "00000000-0000-4000-8000-000000000000";
    expect(
      (await call("tenant-report", {}, { authorization: `Bearer ${user.token}`, "x-lorz-tenant": other }))
        .statusCode,
    ).toBe(403);
  });

  it("only exposes declared secrets", async () => {
    const r = await call("greedy", {}, { authorization: `Bearer ${user.token}` });
    expect(r.statusCode).toBe(403);
    expect(r.body).not.toContain("whsec");
  });

  it("applies timeouts, rate limits and hides internal errors", async () => {
    const slow = await call("slow");
    expect(slow.statusCode).toBe(503);
    expect(slow.json().error.details.code).toBe("function_timeout");
    expect((await call("limited")).statusCode).toBe(200);
    expect((await call("limited")).statusCode).toBe(200);
    expect((await call("limited")).statusCode).toBe(429);
    const boom = await call("boom");
    expect(boom.statusCode).toBe(500);
    expect(boom.body).not.toContain("internal details");
    expect((await call("internal-only")).statusCode).toBe(404);
  });

  it("blocks SSRF to private networks", async () => {
    for (const url of [
      "http://127.0.0.1:5432/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
      "http://localhost/",
    ]) {
      const r = await call("ssrf", { url });
      expect(r.statusCode).toBe(500);
    }
  });

  it("verifies webhook signatures over the raw body", async () => {
    const body = JSON.stringify({ event: "subscription.created" });
    const sig = createHmac("sha256", "whsec_123").update(body).digest("hex");
    const ok = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/functions/paddle-webhook",
      headers: { "content-type": "application/json", "x-signature": `sha256=${sig}` },
      payload: body,
    });
    expect(ok.json()).toEqual({ received: "subscription.created" });
    const bad = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/functions/paddle-webhook",
      headers: { "content-type": "application/json", "x-signature": "sha256=00" },
      payload: body,
    });
    expect(bad.statusCode).toBe(401);
    const tampered = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/functions/paddle-webhook",
      headers: { "content-type": "application/json", "x-signature": `sha256=${sig}` },
      payload: body.replace("created", "deleted"),
    });
    expect(tampered.statusCode).toBe(401);
  });

  it("logs invocations (metadata only) and reports them to admins", async () => {
    await new Promise((r) => setTimeout(r, 100));
    const { rows } = await t.admin.query(
      "select function_name, status from lorz.function_invocations order by id",
    );
    const statuses = rows.map((r) => `${r.function_name}:${r.status}`);
    expect(statuses).toEqual(
      expect.arrayContaining(["hello:ok", "hello:rejected", "slow:timeout", "boom:error"]),
    );
    const cols = await t.admin.query(
      "select column_name from information_schema.columns where table_schema = 'lorz' and table_name = 'function_invocations'",
    );
    expect(cols.rows.map((r) => r.column_name)).not.toContain("input");
  });

  it("keeps ctx.log lines and error messages per invocation for the admin view", async () => {
    expect((await call("chatty", { n: 2 }, { "x-request-id": "req-abc" })).statusCode).toBe(200);
    expect((await call("chatty", { n: 70 })).statusCode).toBe(500);
    await new Promise((r) => setTimeout(r, 100));
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/functions/chatty/invocations",
      headers: { cookie: adminCookie },
    });
    expect(list.statusCode).toBe(200);
    const [failed, ok] = list.json().items;
    expect(failed).toMatchObject({
      status: "error",
      errorCode: "INTERNAL",
      errorMessage: "Error: too many steps",
    });
    expect(failed.logs).toHaveLength(50); // capped
    expect(ok).toMatchObject({
      status: "ok",
      trigger: "http",
      principalType: "anonymous",
      requestId: "req-abc",
    });
    expect(ok.logs[0]).toMatchObject({ level: "info", msg: "step 0", data: '{"i":0,"nested":{"ok":true}}' });
    expect(ok.logs[2].level).toBe("warn");
    expect(ok.logs[2].msg).toHaveLength(501);
    const errorsOnly = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/functions/chatty/invocations?status=error",
      headers: { cookie: adminCookie },
    });
    expect(errorsOnly.json().items).toHaveLength(1);
    const forbidden = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/functions/chatty/invocations",
      headers: { cookie: user.cookie },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it("lets admins test-run any function, audited", async () => {
    const invoke = (name: string, body: unknown, cookie = adminCookie) =>
      t.lorz.app.inject({
        method: "POST",
        url: `/api/v1/admin/functions/${name}/invoke`,
        headers: { cookie, ...ORIGIN },
        payload: body as object,
      });
    const r = await invoke("chatty", { input: { n: 1 } });
    expect(r.json()).toMatchObject({ ok: true, output: { trigger: "manual", principal: "user" } });
    expect((await invoke("internal-only", {})).json()).toMatchObject({ ok: true, output: { ok: true } });
    const bad = (await invoke("chatty", { input: { n: "x" } })).json();
    expect(bad).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    const tenantCall = (await invoke("tenant-report", { tenantId })).json();
    expect(tenantCall).toMatchObject({ ok: true, output: { tenantId, token: "rep" } });
    expect((await invoke("chatty", {}, user.cookie)).statusCode).toBe(403);
    expect((await invoke("missing", {})).statusCode).toBe(404);
    const { rows } = await t.admin.query(
      "select count(*)::int as n from lorz.audit_log where action = 'function.invoked_manually'",
    );
    expect(rows[0].n).toBe(4);
    const manual = await t.admin.query(
      "select count(*)::int as n from lorz.function_invocations where trigger = 'manual'",
    );
    expect(manual.rows[0].n).toBe(4);
  });
});
