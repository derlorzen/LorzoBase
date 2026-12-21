import { DataEngine } from "@lorzobase/data-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiRegistry } from "../../apps/server/src/api-registry";
import { createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES:
        "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,mcp,supabase-db",
    },
    setupSql: () => `
      create function public.test_service_rpc(p_actor uuid,p_club text,p_action text,p_payload jsonb default '{}'::jsonb)
      returns jsonb language sql security definer set search_path='' as $$
        select jsonb_build_object('ok', true, 'action', p_action)
      $$;
      revoke all on function public.test_service_rpc(uuid,text,text,jsonb) from public,anon,authenticated;
      grant execute on function public.test_service_rpc(uuid,text,text,jsonb) to service_role;
    `,
  });
});
afterAll(async () => {
  await t?.close();
});

describe("persistent API registry", () => {
  it("validates and persists a POST-only service RPC, rejects unsafe revisions, survives a new registry instance", async () => {
    const registry = new ApiRegistry(t.lorz.pools, { tables: [], rpc: [] });
    const owner = (
      await t.admin.query(
        "insert into lorz.mcp_tokens(name,token_hash,scope,created_by) values('fixture',decode('1234','hex'),'write','fixture') returning id",
      )
    ).rows[0].id as string;
    const exposure = {
      name: "test_service_rpc",
      argumentTypes: ["uuid", "text", "text", "jsonb"],
      anonymous: false,
      allowGet: false,
      serviceRoleOnly: true,
    };
    const change = { kind: "rpc", operation: "register", exposure } as const;
    await expect(
      registry.preview({ ...change, exposure: { ...exposure, allowGet: true } }, 0),
    ).rejects.toThrow();
    expect((await registry.read()).revision).toBe(0);
    expect((await registry.preview(change, 0)).valid).toBe(true);
    const result = await registry.apply(change, 0, "fixture", owner);
    expect(result.revision).toBe(1);
    await expect(registry.apply(change, 0, "fixture", owner)).rejects.toThrow();
    const replica = new ApiRegistry(t.lorz.pools, { tables: [], rpc: [] });
    expect((await replica.catalog()).rpc.get(exposure.name)?.exposure.serviceRoleOnly).toBe(true);
    const engine = new DataEngine(t.lorz.pools.get("api"), await replica.catalog(), undefined, () =>
      replica.catalog(),
    );
    const input = {
      principal: { type: "anonymous" } as const,
      query: {},
      prefer: { returnRepresentation: false, count: false },
      body: {},
    };
    await expect(engine.rpc(exposure.name, "POST", input)).rejects.toMatchObject({ status: 403 });
    await expect(
      engine.rpc(exposure.name, "GET", { ...input, principal: { type: "service" } }),
    ).rejects.toMatchObject({ status: 405 });
    const successful = await engine.rpc(exposure.name, "POST", {
      ...input,
      principal: { type: "service" },
      body: { p_actor: "11111111-1111-4111-8111-111111111111", p_club: "fixture", p_action: "test" },
    });
    expect(JSON.parse(successful.body ?? "null")).toEqual({ ok: true, action: "test" });
    const newBaseline = new ApiRegistry(t.lorz.pools, { tables: [], rpc: [{ name: "not_deployed" }] });
    expect((await newBaseline.read()).baselineChanged).toBe(true);
    expect((await newBaseline.catalog()).rpc.has(exposure.name)).toBe(true);
    await registry.apply({ kind: "rpc", operation: "unregister", name: exposure.name }, 1, "fixture", owner);
    expect((await replica.catalog()).rpc.has(exposure.name)).toBe(false);
    const currentRevision = (await registry.read()).revision;
    const invalid = { ...change, exposure: { ...exposure, name: "missing_rpc" } };
    await expect(
      registry.applyBatch([change, invalid], currentRevision, "invalid", "fixture", owner),
    ).rejects.toThrow();
    expect((await registry.read()).revision).toBe(currentRevision);
    expect((await replica.catalog()).rpc.has(exposure.name)).toBe(false);
    const batch = [
      change,
      { ...change, operation: "update" as const, exposure: { ...exposure, maxRows: 10 } },
    ];
    const preview = await registry.previewBatch(batch, currentRevision);
    await expect(registry.applyBatch(batch, currentRevision, "wrong", "fixture", owner)).rejects.toThrow();
    expect((await registry.read()).revision).toBe(currentRevision);
    await registry.applyBatch(batch, currentRevision, preview.checksum, "fixture", owner);
    expect((await replica.catalog()).rpc.get(exposure.name)?.exposure.maxRows).toBe(10);
  });
});
