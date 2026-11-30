import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appSchema, createFakeSupabase, FILES } from "../helpers/fake-supabase";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let fake: Awaited<ReturnType<typeof createFakeSupabase>>;
let api: Server;
let apiUrl = "";
let cookie = "";
let session = "";

const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,migration";

beforeAll(async () => {
  fake = await createFakeSupabase();
  t = await createTestApp({
    env: { LORZ_MODULES: MODULES },
    setupSql: (p) => `set role ${p}_owner;\n${appSchema}\nreset role;`,
  });
  api = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer service-key-0123456789abcdef") return res.writeHead(401).end();
    const file =
      FILES[
        decodeURIComponent(req.url ?? "")
          .split("/")
          .pop() ?? ""
      ];
    if (!file) return res.writeHead(404).end();
    res.writeHead(200).end(file);
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  cookie = await createAdmin(t);
});

afterAll(async () => {
  await new Promise((r) => api?.close(r));
  await t?.close();
  await fake?.drop();
});

const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, c = cookie) =>
  t.lorz.app.inject({ method, url, headers: { cookie: c, ...ORIGIN }, ...(payload ? { payload } : {}) });

async function runStep(body: Record<string, unknown>) {
  const start = await call("POST", `/api/v1/admin/migration/sessions/${session}/runs`, body);
  expect(start.statusCode).toBe(202);
  for (let i = 0; i < 200; i++) {
    const s = (await call("GET", `/api/v1/admin/migration/sessions/${session}`)).json();
    if (s.run.status !== "running") return s.run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("step did not finish");
}

describe("migration wizard API", () => {
  it("rejects bad connections and never echoes credentials", async () => {
    const bad = await call("POST", "/api/v1/admin/migration/sessions", {
      sourceUrl: "postgres://nobody:very-secret-pw@127.0.0.1:1/x",
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain("very-secret-pw");

    const res = await call("POST", "/api/v1/admin/migration/sessions", {
      sourceUrl: fake.url,
      apiUrl,
      serviceKey: "service-key-0123456789abcdef",
    });
    expect(res.statusCode).toBe(201);
    session = res.json().id;
    expect(res.json().source.database).toMatch(/^fake_supabase_/);
    expect(res.json().storageApi).toBe(true);
    expect(res.body).not.toContain("postgres:postgres");
    expect(res.body).not.toContain("service-key-0123456789abcdef");
  });

  it("is bound to the admin who opened it", async () => {
    const second = await signUpVerified(t, "admin2@example.com");
    await t.admin.query("update auth.users set role = 'admin' where id = $1", [second.userId]);
    const foreign = await call(
      "GET",
      `/api/v1/admin/migration/sessions/${session}`,
      undefined,
      second.cookie,
    );
    expect(foreign.statusCode).toBe(404);
    const anon = await t.lorz.app.inject({
      method: "GET",
      url: `/api/v1/admin/migration/sessions/${session}`,
    });
    expect(anon.statusCode).toBe(401);
  });

  it("analyzes and generates grants and cron modules", async () => {
    const a = (await call("POST", `/api/v1/admin/migration/sessions/${session}/analyze`)).json();
    expect(a.report.summary.manual).toBeGreaterThan(0);
    expect(a.markdown).toContain("Kompatibilitätsbericht");
    const g = (await call("GET", `/api/v1/admin/migration/sessions/${session}/grants?schema=public`)).json();
    expect(g.sql).toContain('grant select on table "public"."households" to anon;');
    const c = (await call("GET", `/api/v1/admin/migration/sessions/${session}/cron`)).json();
    expect(c.modules.map((m: { file: string }) => m.file)).toEqual([
      "cron-cleanup-old.mjs",
      "cron-push-dispatch.mjs",
    ]);
  });

  it("runs users (dry run first), data, storage and secrets with verified results", async () => {
    const dry = await runStep({ step: "users", dryRun: true });
    expect(dry).toMatchObject({ status: "ok", dryRun: true });
    expect(
      (
        await t.admin.query(
          "select count(*)::int as n from auth.users where email like '%example.com' and role = 'user'",
        )
      ).rows[0].n,
    ).toBe(0);
    const users = await runStep({ step: "users", dryRun: false });
    expect(users.status).toBe("ok");
    expect(users.result.inserted).toBe(3); // incl. the anonymous user (kept for its rows)

    const data = await runStep({ step: "data", schemas: ["public"] });
    expect(data.status).toBe("ok");
    expect(data.items.every((x: { checksumMatch: boolean }) => x.checksumMatch)).toBe(true);

    const storage = await runStep({
      step: "storage",
      layout: "personal",
      driver: "local",
      buckets: ["photos"],
    });
    expect(storage.status).toBe("failed"); // orphan object without owner is reported, not dropped
    expect(storage.items.find((o: { name: string }) => o.name.endsWith("a.png"))?.status).toBe("copied");

    const noConfirm = await call("POST", `/api/v1/admin/migration/sessions/${session}/runs`, {
      step: "secrets",
    });
    expect(noConfirm.statusCode).toBe(400);
    const secrets = await runStep({ step: "secrets", confirmSecretValues: true });
    expect(secrets.status).toBe("ok");
    expect(JSON.stringify(secrets)).not.toContain("sk-test-vault-value");

    const s = (await call("GET", `/api/v1/admin/migration/sessions/${session}`)).json();
    expect(s.history.map((h: { step: string }) => h.step)).toEqual([
      "secrets",
      "storage",
      "data",
      "users",
      "users",
    ]);
  });

  it("can be closed", async () => {
    expect((await call("DELETE", `/api/v1/admin/migration/sessions/${session}`)).statusCode).toBe(204);
    expect((await call("GET", `/api/v1/admin/migration/sessions/${session}`)).statusCode).toBe(404);
    expect((await call("GET", "/api/v1/admin/migration/sessions/current")).json().session).toBeNull();
  });
});

describe("migration module disabled", () => {
  it("does not expose the wizard by default", async () => {
    const t2 = await createTestApp();
    try {
      const c = await createAdmin(t2);
      const r = await t2.lorz.app.inject({
        method: "GET",
        url: "/api/v1/admin/migration/sessions/current",
        headers: { cookie: c },
      });
      expect(r.statusCode).toBe(404);
    } finally {
      await t2.close();
    }
  });
});
