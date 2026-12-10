import { loadConfig } from "@lorzobase/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyManagedSettings, McpConfigService } from "../../apps/server/src/mcp-config";
import { ManagedFunctions } from "../../apps/server/src/mcp-functions";
import { McpTokens } from "../../packages/mcp/src/index";
import { createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

const modules = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,mcp";
let t: TestContext;
let cookie: string;
let actor: string;
let token: string;

beforeAll(async () => {
  t = await createTestApp({
    env: { LORZ_MODULES: modules },
    dataApi: { tables: [{ table: "scoped_notes", operations: ["select"], tenantColumn: "tenant_id" }] },
    setupSql: () => `
      create table public.scoped_notes(id integer primary key,tenant_id uuid not null,body text);
      alter table public.scoped_notes enable row level security;
      create policy fixture_read on public.scoped_notes for select to authenticated using (true);
      grant select on public.scoped_notes to authenticated;
    `,
  });
  cookie = await createAdmin(t);
  actor = (await t.admin.query("select id from auth.users where email='root@example.com'")).rows[0].id;
  token = (await new McpTokens(t.lorz.pools).create({ name: "fixture", scope: "write", createdBy: actor }))
    .id;
});
afterAll(async () => {
  await t?.close();
});

describe("managed MCP administration", () => {
  it("binds tokens to one tenant and refuses foreign projects and inactive membership", async () => {
    const createTenant = async (slug: string) => {
      const r = await t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/tenants",
        headers: { cookie, ...ORIGIN },
        payload: { name: slug, slug },
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().id as string;
    };
    const a = await createTenant("mcp-fixture-a");
    const b = await createTenant("mcp-fixture-b");
    await t.admin.query("insert into public.scoped_notes values(1,$1,'own'),(2,$2,'foreign')", [a, b]);
    const create = (projectScope: string) =>
      t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/admin/mcp/tokens",
        headers: { cookie, ...ORIGIN },
        payload: {
          name: "tenant-fixture",
          scope: "read",
          tenantId: a,
          permissions: ["database:read", "api:read"],
          projectScope,
        },
      });
    expect((await create("https://wrong.example/mcp")).statusCode).toBe(403);
    const issued = await create("http://localhost:3000/mcp");
    expect(issued.statusCode, issued.body).toBe(201);
    const call = (method: string, params: object) =>
      t.lorz.app.inject({
        method: "POST",
        url: "/mcp",
        headers: {
          authorization: `Bearer ${issued.json().token}`,
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method, params },
      });
    const list = await call("tools/list", {});
    expect(list.statusCode, list.body).toBe(200);
    expect(
      list
        .json()
        .result.tools.map((x: { name: string }) => x.name)
        .sort(),
    ).toEqual(["list_api_tables", "select_tenant_rows"]);
    const data = await call("tools/call", {
      name: "select_tenant_rows",
      arguments: { table: "scoped_notes", columns: ["id", "body"] },
    });
    expect(data.statusCode, data.body).toBe(200);
    expect(JSON.parse(data.json().result.content[0].text)).toEqual([{ id: 1, body: "own" }]);
    await t.admin.query("update lorz.memberships set status='suspended' where user_id=$1 and tenant_id=$2", [
      actor,
      a,
    ]);
    expect((await call("tools/list", {})).statusCode).toBe(401);
  });

  it("validates config revisions, preserves security settings, and reports restart required", async () => {
    const cfg = loadConfig({
      env: {
        NODE_ENV: "test",
        DATABASE_URL: t.dbUrl,
        LORZ_DB_ROLE_SECRET: "test-role-secret-0123456789abcdefghijklmnop",
        AUTH_SECRET: "test-auth-secret-0123456789abcdefghijklmnop",
        PUBLIC_URL: "http://localhost:3000",
        LORZ_MODULES: modules,
      },
    });
    const config = new McpConfigService(t.lorz.pools, cfg);
    const first = await config.read();
    const update = await config.change(first.revision, { JOBS_CONCURRENCY: 3 }, null, actor, token);
    expect(update.restartRequired).toBe(true);
    await expect(config.change(first.revision, { JOBS_CONCURRENCY: 4 }, null, actor, token)).rejects.toThrow(
      /revision/,
    );
    const persisted = await config.read();
    expect(persisted.settings.values.JOBS_CONCURRENCY).toBe(3);
    const next = applyManagedSettings(cfg, persisted.settings);
    expect(next.JOBS_CONCURRENCY).toBe(3);
    expect(next.AUTH_SECRET).toBe(cfg.AUTH_SECRET);
    expect(() => applyManagedSettings(cfg, { values: { AUTH_SECRET: "bad" }, modules: {} })).toThrow();
  });

  it.skipIf(!process.env.DENO_PATH)(
    "stages without running, activates, rolls back and denies environment access",
    async () => {
      const f = new ManagedFunctions(t.lorz.pools, process.env.DENO_PATH ?? "deno", false, true, true);
      const spec = {
        kind: "native",
        name: "fixture-managed",
        auth: "internal",
        source: "({input}) => input.value + 1",
      };
      const v1 = await f.stage(spec, actor, token);
      expect(await f.active(spec.name)).toBeNull();
      await f.activate(spec.name, v1.version, v1.checksum, 0, true);
      expect(await f.invoke(await f.get(spec.name, v1.version), { input: { value: 2 } })).toEqual({
        output: 3,
      });
      const v2 = await f.stage({ ...spec, source: "() => Deno.env.get('PATH')" }, actor, token);
      await expect(f.activate(spec.name, v2.version, v2.checksum, 0, true)).rejects.toThrow(
        /version changed/,
      );
      await f.activate(spec.name, v2.version, v2.checksum, v1.version, true);
      await expect(f.invoke(await f.get(spec.name, v2.version), {})).rejects.toThrow(/failed/);
      await f.activate(spec.name, v1.version, v1.checksum, v2.version, true);
      expect((await f.active(spec.name))?.version).toBe(v1.version);
      await f.activate(spec.name, v1.version, v1.checksum, v1.version, false);
      expect((await f.active(spec.name))?.enabled).toBe(false);
      const edge = await f.stage(
        { kind: "edge", name: "fixture-edge", source: "Deno.serve(() => new Response('ok'))" },
        actor,
        token,
      );
      await f.activate(edge.name, edge.version, edge.checksum, 0, true);
      expect(
        await f.edgeResponse(await f.get(edge.name, edge.version), {
          url: "http://localhost/",
          method: "GET",
          headers: {},
        }),
      ).toMatchObject({ status: 200, body: "ok" });
    },
    60_000,
  );
});
