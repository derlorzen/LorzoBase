import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t?.close();
});

describe("request log", () => {
  it("keeps failed requests with route template and error code, without raw URLs", async () => {
    const cookie = await createAdmin(t);
    const secretId = "00000000-0000-4000-8000-00000000beef";
    await t.lorz.app.inject({ method: "GET", url: `/api/v1/tenants/${secretId}?email=a@b.c` });
    await t.lorz.app.inject({ method: "GET", url: "/api/v1/admin/overview" }); // 401
    const res = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/requests",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      items: { route: string; status: number; error: string | null }[];
      stats: { total: number };
    };
    expect(body.stats.total).toBeGreaterThan(2);
    expect(
      body.items.some(
        (i) => i.route === "/api/v1/admin/overview" && i.status === 401 && i.error === "UNAUTHENTICATED",
      ),
    ).toBe(true);
    expect(JSON.stringify(body)).not.toContain(secretId);
    expect(JSON.stringify(body)).not.toContain("a@b.c");
    const only5xx = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/requests?minStatus=500",
      headers: { cookie },
    });
    expect(only5xx.json().items.every((i: { status: number }) => i.status >= 500)).toBe(true);
    const anon = await t.lorz.app.inject({ method: "GET", url: "/api/v1/admin/requests" });
    expect(anon.statusCode).toBe(401);
    expect(anon.headers["x-request-id"]).toMatch(/^\S{6,}$/);
  });
});
