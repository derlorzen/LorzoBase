import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

/** Supabase service key (module supabase-db): role service_role, bypasses RLS like in Supabase. */
const KEY = "sb_publishable_test_key_123456";
const SERVICE_KEY = "old-supabase-service-key-0123456789abcdefghij";
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";
const setupSql = (p: string) => `set role ${p}_owner;
  create table public.secrets_list (id int primary key, body text);
  alter table public.secrets_list enable row level security;
  grant select on public.secrets_list to anon, authenticated, service_role;
  insert into public.secrets_list values (1, 'one'), (2, 'two');
  reset role;`;
const dataApi = { tables: [{ table: "secrets_list", operations: ["select" as const], anonymous: true }] };
let t: TestContext;
let base: string;

beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES: MODULES,
      COMPAT_SERVICE_ROLE_KEYS: `another-key-for-rotation-0123456789abc,${SERVICE_KEY}`,
    },
    setupSql,
    dataApi,
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await t?.close();
});

describe("supabase-db: service key", () => {
  it("bypasses RLS like Supabase's service_role, anon does not", async () => {
    const anon = createClient(base, KEY, { auth: { persistSession: false } });
    expect((await anon.from("secrets_list").select("id")).data).toEqual([]);
    const service = createClient(base, SERVICE_KEY, { auth: { persistSession: false } });
    const { data, error } = await service.from("secrets_list").select("id,body").order("id");
    expect(error).toBeNull();
    expect(data).toEqual([
      { id: 1, body: "one" },
      { id: 2, body: "two" },
    ]);
  });

  it("uploads without owner into buckets, like service-role uploads", async () => {
    const admin = await createAdmin(t);
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/storage/buckets",
      headers: { cookie: admin, ...ORIGIN },
      payload: { name: "media", tenantScoped: false },
    });
    const service = createClient(base, SERVICE_KEY, { auth: { persistSession: false } });
    const { error } = await service.storage
      .from("media")
      .upload("commercial/x.txt", "hello", { contentType: "text/plain" });
    expect(error).toBeNull();
    const row = (
      await t.admin.query("select owner_id from lorz.storage_objects where path = 'commercial/x.txt'")
    ).rows[0];
    expect(row).toEqual({ owner_id: null });
  });

  it("rejects wrong keys and ignores service keys without the module", async () => {
    const wrong = createClient(base, "not-the-service-key-0123456789abcdefghijkl", {
      auth: { persistSession: false },
    });
    expect((await wrong.from("secrets_list").select("id")).error).not.toBeNull();
    const t2 = await createTestApp({ env: { COMPAT_SERVICE_ROLE_KEYS: SERVICE_KEY }, setupSql, dataApi });
    try {
      const r = await t2.lorz.app.inject({
        method: "GET",
        url: "/rest/v1/secrets_list?select=id",
        headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}` },
      });
      expect(r.statusCode).toBe(401);
      const roles = await t2.admin.query("select pg_has_role($1, 'service_role', 'member') as m", [
        `${t2.prefix}_api`,
      ]);
      expect(roles.rows[0].m).toBe(false); // new installations keep the API role minimal
    } finally {
      await t2.close();
    }
  });
});
