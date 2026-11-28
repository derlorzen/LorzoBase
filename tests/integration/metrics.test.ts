import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
let base: string;

beforeAll(async () => {
  t = await createTestApp({ env: { METRICS_ENABLED: "true", METRICS_TOKEN: "metrics-token-0123456789" } });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await t?.close();
});

describe("prometheus metrics without token", () => {
  it("allows direct loopback scrapes but not proxied requests", async () => {
    const t2 = await createTestApp({ env: { METRICS_ENABLED: "true" } });
    try {
      await t2.lorz.app.listen({ port: 0, host: "127.0.0.1" });
      const url = `http://127.0.0.1:${(t2.lorz.app.server.address() as { port: number }).port}/metrics`;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(403);
      expect((await fetch(url, { headers: { forwarded: "for=203.0.113.9" } })).status).toBe(403);
    } finally {
      await t2.close();
    }
  });
});

describe("prometheus metrics", () => {
  it("requires the bearer token", async () => {
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("exposes runtime, http, pool and build metrics with bounded labels", async () => {
    await fetch(`${base}/health`);
    await fetch(`${base}/api/v1/does-not-exist/${crypto.randomUUID()}`);
    await fetch(`${base}/api/v1/setup/status`);
    const res = await fetch(`${base}/metrics`, {
      headers: { authorization: "Bearer metrics-token-0123456789" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain("lorz_process_cpu_user_seconds_total");
    expect(text).toMatch(
      /lorz_http_requests_total\{[^}]*method="GET",route="\/api\/v1\/setup\/status",status="2xx"/,
    );
    expect(text).toContain('route="unmatched"');
    expect(text).not.toMatch(/does-not-exist/); // no raw URLs → bounded cardinality
    expect(text).toMatch(/lorz_db_pool_connections\{[^}]*pool="service",state="total"/);
    expect(text).toMatch(/lorz_build_info\{[^}]*version="/);
  });
});
