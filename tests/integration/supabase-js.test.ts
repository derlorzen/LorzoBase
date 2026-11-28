import { defineFunction } from "@lorzobase/functions";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fridgeExposure, fridgeSql } from "../helpers/fridge-fixture";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

/**
 * Compatibility with the official supabase-js client: existing Supabase apps should
 * only need to change the URL (and the publishable key).
 */
const KEY = "sb_publishable_test_key_123456";
let t: TestContext;
let base: string;
let sb: SupabaseClient;
let household: string;
let product: string;
let batch: string;

beforeAll(async () => {
  t = await createTestApp({
    start: true,
    dataApi: fridgeExposure,
    setupSql: fridgeSql,
    functions: [
      defineFunction({
        name: "echo",
        auth: "user",
        handler: ({ input, principal }) => ({ input, user: principal.type }),
      }),
    ],
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
  const admin = await createAdmin(t);
  await t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/admin/storage/buckets",
    headers: { cookie: admin, ...ORIGIN },
    payload: { name: "receipts", tenantScoped: false },
  });
  const alice = await signUpVerified(t, "alice@example.com");
  const r = await t.admin.query(`
    with h as (insert into public.households (name) values ('Lorz') returning id),
         m as (insert into public.household_members (household_id, user_id) select id, '${alice.userId}' from h),
         p as (insert into public.products (name, brand) values ('Milch', 'Bio') returning id)
    select (select id from h) as h, (select id from p) as p`);
  household = r.rows[0].h;
  product = r.rows[0].p;
  batch = (
    await t.admin.query(
      "insert into public.inventory_batches (household_id, product_id, quantity) values ($1, $2, 2) returning id",
      [household, product],
    )
  ).rows[0].id;
  sb = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
});
afterAll(async () => {
  await t?.close();
});

describe("supabase-js compatibility", () => {
  it("auth: signInWithPassword, getUser, refreshSession, signOut", async () => {
    const { data, error } = await sb.auth.signInWithPassword({
      email: "alice@example.com",
      password: "Sup3r-Secret-Pw!",
    });
    expect(error).toBeNull();
    expect(data.session?.access_token).toBeTruthy();
    expect(data.user?.email).toBe("alice@example.com");
    const u = await sb.auth.getUser();
    expect(u.data.user?.email).toBe("alice@example.com");
    const refreshed = await sb.auth.refreshSession();
    expect(refreshed.error).toBeNull();
    const bad = await createClient(base, KEY, { auth: { persistSession: false } }).auth.signInWithPassword({
      email: "alice@example.com",
      password: "wrong-Password-1",
    });
    expect(bad.error?.code).toBe("invalid_credentials");
  });

  it("database: select with filters, embeds, order, single", async () => {
    const { data, error } = await sb
      .from("inventory_batches")
      .select("id, quantity, product:products(name, brand)")
      .eq("household_id", household)
      .gt("quantity", 0)
      .order("created_at", { ascending: false })
      .limit(10);
    expect(error).toBeNull();
    expect(data).toEqual([{ id: batch, quantity: 2, product: { name: "Milch", brand: "Bio" } }]);
    const single = await sb.from("households").select("id, name").eq("id", household).single();
    expect(single.data).toEqual({ id: household, name: "Lorz" });
    const counted = await sb.from("inventory_batches").select("id", { count: "exact", head: true });
    expect(counted.count).toBe(1);
  });

  it("database: insert/update/delete with returning", async () => {
    const ins = await sb
      .from("storage_locations")
      .insert({ household_id: household, name: "Keller" })
      .select()
      .single();
    expect(ins.error).toBeNull();
    const upd = await sb
      .from("storage_locations")
      .update({ name: "Vorratskeller" })
      .eq("id", ins.data.id)
      .select("name");
    expect(upd.data).toEqual([{ name: "Vorratskeller" }]);
    const del = await sb.from("storage_locations").delete().eq("id", ins.data.id);
    expect(del.error).toBeNull();
    const denied = await sb.from("household_members").select("*");
    expect(denied.error).not.toBeNull();
  });

  it("rpc with errors surfaced like PostgREST", async () => {
    const ok = await sb.rpc("apply_inventory_delta", {
      p_batch_id: batch,
      p_delta: -1,
      p_expected_version: 1,
    });
    expect(ok.error).toBeNull();
    expect(ok.data).toEqual([{ id: batch, quantity: 1, version: 2 }]);
    const conflict = await sb.rpc("apply_inventory_delta", {
      p_batch_id: batch,
      p_delta: -1,
      p_expected_version: 1,
    });
    expect(conflict.error?.message).toBe("version conflict");
    expect(conflict.error?.code).toBe("P0001");
  });

  it("storage: upload, download, list, signed URL, remove", async () => {
    const bucket = sb.storage.from("receipts");
    const up = await bucket.upload("2026/bon.txt", new Blob(["Kassenbon"], { type: "text/plain" }));
    expect(up.error).toBeNull();
    const dl = await bucket.download("2026/bon.txt");
    expect(dl.error).toBeNull();
    expect(await dl.data?.text()).toBe("Kassenbon");
    const signed = await bucket.createSignedUrl("2026/bon.txt", 60);
    expect(signed.error).toBeNull();
    expect(await (await fetch(signed.data?.signedUrl as string)).text()).toBe("Kassenbon");
    const rm = await bucket.remove(["2026/bon.txt"]);
    expect(rm.error).toBeNull();
  });

  it("functions.invoke", async () => {
    const { data, error } = await sb.functions.invoke("echo", { body: { hello: "world" } });
    expect(error).toBeNull();
    expect(data).toEqual({ input: { hello: "world" }, user: "user" });
  });
});
