import { defineFunction } from "@lorzobase/functions";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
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
  await t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/admin/storage/buckets",
    headers: { cookie: admin, ...ORIGIN },
    payload: { name: "images", tenantScoped: false, public: true },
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

  it("storage: image transformations via download, getPublicUrl and createSignedUrl", async () => {
    const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#f80" } })
      .png()
      .toBuffer();
    const bucket = sb.storage.from("images");
    expect((await bucket.upload("cat.png", new Blob([png], { type: "image/png" }))).error).toBeNull();
    const dl = await bucket.download("cat.png", {
      transform: { width: 100, height: 100, resize: "contain" },
    });
    expect(dl.error).toBeNull();
    const m1 = await sharp(Buffer.from(await (dl.data as Blob).arrayBuffer())).metadata();
    expect([m1.width, m1.height]).toEqual([100, 75]);

    const pub = bucket.getPublicUrl("cat.png", { transform: { width: 80, quality: 60 } });
    expect(pub.data.publicUrl).toContain("/storage/v1/render/image/public/images/cat.png?width=80");
    const pr = await fetch(pub.data.publicUrl);
    expect(pr.status).toBe(200);
    expect((await sharp(Buffer.from(await pr.arrayBuffer())).metadata()).width).toBe(80);

    const signed = await bucket.createSignedUrl("cat.png", 60, {
      transform: { width: 50, format: "origin" },
    });
    expect(signed.error).toBeNull();
    expect(signed.data?.signedUrl).toContain("/render/image/sign/images/cat.png?token=");
    const sr = await fetch(signed.data?.signedUrl as string);
    expect(sr.headers.get("content-type")).toBe("image/png");
    expect((await sharp(Buffer.from(await sr.arrayBuffer())).metadata()).width).toBe(50);
  });

  it("storage: move, copy and signed upload URLs", async () => {
    const bucket = sb.storage.from("receipts");
    expect((await bucket.upload("a/one.txt", new Blob(["eins"], { type: "text/plain" }))).error).toBeNull();

    const mv = await bucket.move("a/one.txt", "b/renamed.txt");
    expect(mv.error).toBeNull();
    expect((await bucket.download("a/one.txt")).error).not.toBeNull();
    expect(await (await bucket.download("b/renamed.txt")).data?.text()).toBe("eins");

    const cp = await bucket.copy("b/renamed.txt", "b/copy.txt");
    expect(cp.error).toBeNull();
    expect(await (await bucket.download("b/copy.txt")).data?.text()).toBe("eins");

    const signed = await bucket.createSignedUploadUrl("direct/upload.txt");
    expect(signed.error).toBeNull();
    // Upload with a client that has no session – only the token authorizes it.
    const anon = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const up = await anon.storage
      .from("receipts")
      .uploadToSignedUrl(
        "direct/upload.txt",
        signed.data?.token as string,
        new Blob(["direkt"], { type: "text/plain" }),
      );
    expect(up.error).toBeNull();
    expect(await (await bucket.download("direct/upload.txt")).data?.text()).toBe("direkt");
    // single object: a second upload with the same token is rejected (no upsert)
    const again = await anon.storage
      .from("receipts")
      .uploadToSignedUrl(
        "direct/upload.txt",
        signed.data?.token as string,
        new Blob(["x"], { type: "text/plain" }),
      );
    expect(again.error).not.toBeNull();
    // the token is bound to its path
    const other = await anon.storage
      .from("receipts")
      .uploadToSignedUrl(
        "direct/other.txt",
        signed.data?.token as string,
        new Blob(["x"], { type: "text/plain" }),
      );
    expect(other.error).not.toBeNull();

    expect((await bucket.remove(["b/renamed.txt", "b/copy.txt", "direct/upload.txt"])).error).toBeNull();
  });

  it("functions.invoke", async () => {
    const { data, error } = await sb.functions.invoke("echo", { body: { hello: "world" } });
    expect(error).toBeNull();
    expect(data).toEqual({ input: { hello: "world" }, user: "user" });
  });
});
