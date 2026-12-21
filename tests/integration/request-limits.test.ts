import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

/** The general request limit and CORS apply before identity resolution and edge functions. */
const SERVICE_KEY = "test-service-role-key-0123456789abcdefghij";
const APP = "http://localhost:5173";
const dir = mkdtempSync(join(tmpdir(), "lorz-limits-"));
let t: TestContext;

beforeAll(async () => {
  mkdirSync(join(dir, "hook"));
  writeFileSync(join(dir, "hook", "index.ts"), 'Deno.serve(() => new Response("ok"));');
  t = await createTestApp({
    env: {
      RATE_LIMIT_PER_MINUTE: "5",
      CORS_ORIGINS: APP,
      TRUST_PROXY: "true",
      LORZ_MODULES: "auth,data-api,mail,supabase-compat,supabase-db",
      COMPAT_SERVICE_ROLE_KEYS: SERVICE_KEY,
      LORZ_EDGE_FUNCTIONS_DIR: dir,
      // Not started: every call that passes the limit answers 503.
      DENO_PATH: join(dir, "no-deno"),
      EDGE_FUNCTIONS_CACHE_DIR: join(dir, "_cache"),
    },
  });
});
afterAll(async () => {
  await t?.close();
  rmSync(dir, { recursive: true, force: true });
});

let client = 0;
async function statuses(url: string, headers: Record<string, string> = {}, n = 8) {
  const ip = `203.0.113.${++client}`;
  const out: number[] = [];
  for (let i = 0; i < n; i++)
    out.push(
      (await t.lorz.app.inject({ method: "GET", url, headers: { "x-forwarded-for": ip, ...headers } }))
        .statusCode,
    );
  return out;
}

describe("general request limit", () => {
  it("limits rejected credentials", async () => {
    expect(await statuses("/api/v1/me", { authorization: "Bearer invalid-token" })).toEqual([
      401, 401, 401, 401, 401, 429, 429, 429,
    ]);
  });

  it("limits edge functions", async () => {
    const auth = { apikey: "sb_publishable_test_key_123456" };
    expect(await statuses("/functions/v1/hook", auth)).toEqual([503, 503, 503, 503, 503, 429, 429, 429]);
  });

  it("limits unknown paths, counts per address and explains the rejection", async () => {
    expect((await statuses("/nothing/here")).slice(4)).toEqual([404, 429, 429, 429]);
    const headers = { "x-forwarded-for": `203.0.113.${client}`, origin: APP };
    const res = await t.lorz.app.inject({ method: "GET", url: "/nothing/here", headers });
    expect(res.json().error.code).toBe("RATE_LIMITED");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(res.headers["access-control-allow-origin"]).toBe(APP); // readable by the browser app
  });

  it("does not limit health checks and server code with the service key", async () => {
    expect(new Set(await statuses("/health/live"))).toEqual(new Set([200]));
    expect(await statuses("/functions/v1/hook", { authorization: `Bearer ${SERVICE_KEY}` })).not.toContain(
      429,
    );
    expect(await statuses("/functions/v1/hook", { apikey: SERVICE_KEY })).not.toContain(429);
  });
});

describe("CORS for supabase-js in the browser", () => {
  const preflight = (origin: string, method: string, requested: string) =>
    t.lorz.app.inject({
      method: "OPTIONS",
      url: "/rest/v1/items",
      headers: {
        origin,
        "access-control-request-method": method,
        "access-control-request-headers": requested,
      },
    });

  it("allows the client's headers and all methods for configured origins", async () => {
    const requested = "apikey,authorization,x-supabase-api-version,accept-profile,x-retry-count,x-upsert";
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const res = await preflight(APP, method, requested);
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe(APP);
      expect(res.headers["access-control-allow-headers"]).toBe(requested);
      expect(String(res.headers["access-control-allow-methods"])).toContain(method);
    }
  });

  it("allows nothing for other origins", async () => {
    const res = await preflight("https://evil.example", "DELETE", "authorization");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
