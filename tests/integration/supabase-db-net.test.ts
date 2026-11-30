import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

/** pg_net compatibility (module supabase-db): net.http_* from SQL, sent by the worker after commit. */
let t: TestContext;
let target: Server;
let base: string;
const received: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];

const PORT = 3999;
const MODULES =
  "auth,tenants,data-api,jobs,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";

async function response(id: string, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await t.admin.query("select * from net._http_response where id = $1", [id]);
    if (rows[0]) return rows[0];
    if (Date.now() > until) throw new Error(`no response for request ${id}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  target = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      received.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(req.url?.startsWith("/fail") ? 500 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  t = await createTestApp({
    start: true,
    env: {
      LORZ_MODULES: MODULES,
      // The test target listens on loopback, which is blocked by default.
      NET_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
      SUPABASE_PROJECT_URL: "https://abcdefgh.supabase.co",
      PORT: String(PORT),
    },
  });
});
afterAll(async () => {
  await t?.close();
  await new Promise((r) => target?.close(r));
});

describe("supabase-db: pg_net compatibility", () => {
  it("sends net.http_post after commit and records the response", async () => {
    const { rows } = await t.admin.query(
      `select net.http_post(url := $1, body := '{"event":"ping","n":1}'::jsonb,
                            headers := '{"Content-Type":"application/json","Authorization":"Bearer x"}'::jsonb) as id`,
      [`${base}/hook`],
    );
    const res = await response(rows[0].id);
    expect(res).toMatchObject({ status_code: 200, timed_out: false, error_msg: null });
    expect(JSON.parse(res.content)).toEqual({ ok: true, path: "/hook" });
    const req = received.find((r) => r.url === "/hook");
    expect(req).toMatchObject({ method: "POST", body: '{"n": 1, "event": "ping"}' });
    expect(req?.headers.authorization).toBe("Bearer x");
    expect(req?.headers["content-type"]).toBe("application/json");
  });

  it("supports http_get with query parameters and http_delete", async () => {
    const g = await t.admin.query(`select net.http_get($1, params := '{"a":"1 2","b":"x&y"}'::jsonb) as id`, [
      `${base}/items`,
    ]);
    expect((await response(g.rows[0].id)).status_code).toBe(200);
    expect(received.some((r) => r.method === "GET" && r.url === "/items?a=1%202&b=x%26y")).toBe(true);
    const d = await t.admin.query("select net.http_delete($1) as id", [`${base}/fail/1`]);
    expect((await response(d.rows[0].id)).status_code).toBe(500);
  });

  it("sends nothing when the transaction rolls back", async () => {
    const c = await t.admin.connect();
    let id: string;
    try {
      await c.query("begin");
      id = (await c.query("select net.http_get($1) as id", [`${base}/rolled-back`])).rows[0].id;
      await c.query("rollback");
    } finally {
      c.release();
    }
    await t.lorz.net?.drain();
    expect(received.some((r) => r.url === "/rolled-back")).toBe(false);
    expect((await t.admin.query("select 1 from net._http_response where id = $1", [id])).rowCount).toBe(0);
  });

  it("blocks private addresses unless allowed and reports the error like pg_net", async () => {
    const { rows } = await t.admin.query("select net.http_get('http://127.0.0.2:9/x') as id");
    const res = await response(rows[0].id);
    expect(res.status_code).toBeNull();
    expect(res.error_msg).toMatch(/private address/);
  });

  it("routes calls to the former Supabase project to LorzoBase itself", () => {
    const net = t.lorz.net;
    if (!net) throw new Error("net worker not running");
    expect(net.target("https://abcdefgh.supabase.co/functions/v1/push")).toEqual({
      url: `http://127.0.0.1:${PORT}/functions/v1/push`,
      internal: true,
    });
    expect(net.target("https://abcdefgh.supabase.co.evil.example/x").internal).toBe(false);
    expect(net.target("https://api.example.com/x")).toEqual({
      url: "https://api.example.com/x",
      internal: false,
    });
  });

  it("is not callable by clients", async () => {
    const c = await t.admin.connect();
    try {
      await c.query("begin");
      await c.query("set local role authenticated");
      await expect(c.query("select net.http_get('https://example.com')")).rejects.toThrow(
        /permission denied/,
      );
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});
