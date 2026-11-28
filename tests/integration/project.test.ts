import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let owner: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;

beforeAll(async () => {
  t = await createTestApp({ env: { LORZ_PROJECT_DIR: join(__dirname, "../fixtures/project") } });
  owner = await signUpVerified(t, "proj@example.com");
  tenantId = (
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { cookie: owner.cookie, ...ORIGIN },
      payload: { name: "P", slug: "proj-tenant" },
    })
  ).json().id;
});
afterAll(async () => {
  await t?.close();
});

const req = (method: "GET" | "POST", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie: owner.cookie, ...ORIGIN, ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });

describe("project directory", () => {
  it("applies Supabase-style timestamped migrations after the platform modules", async () => {
    const { rows } = await t.admin.query(
      "select module, name from lorz_meta.schema_migrations where module like 'app:%' order by name",
    );
    expect(rows).toEqual([
      { module: "app:project", name: "20260820060251_notes.sql" },
      { module: "app:project", name: "20260821090000_notes_count.sql" },
    ]);
  });

  it("registers custom permissions that owners hold and members can be given", async () => {
    const roles = await req("GET", `/api/v1/tenants/${tenantId}/roles`);
    expect(roles.json().catalog).toContain("notes.write");
    const ins = await req(
      "POST",
      "/api/v1/data/notes",
      { tenant_id: tenantId, body: "hello" },
      { prefer: "return=representation", "x-lorz-tenant": tenantId },
    );
    expect(ins.statusCode).toBe(201);
    expect(
      (await req("GET", "/api/v1/data/notes?select=body", undefined, { "x-lorz-tenant": tenantId })).json(),
    ).toEqual([{ body: "hello" }]);
    expect((await req("POST", "/api/v1/rpc/notes_count", {})).json()).toBe(1);
  });

  it("loads project functions and module routes", async () => {
    expect((await req("POST", "/api/v1/functions/shout", { text: "hi" })).json()).toEqual({ text: "HI" });
    expect((await req("GET", "/api/v1/notes-extra/ping")).json()).toEqual({ pong: true });
  });
});
