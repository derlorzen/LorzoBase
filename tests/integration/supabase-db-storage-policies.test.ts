import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

/** Buckets whose access follows the migrated Supabase storage policies (module supabase-db). */
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";
let t: TestContext;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let bob: Awaited<ReturnType<typeof signUpVerified>>;

const put = (cookie: string, bucket: string, path: string, body = "data") =>
  t.lorz.app.inject({
    method: "PUT",
    url: `/api/v1/storage/${bucket}/object/${path}`,
    headers: { cookie, ...ORIGIN, "content-type": "text/plain" },
    payload: body,
  });
const get = (cookie: string, bucket: string, path: string) =>
  t.lorz.app.inject({ method: "GET", url: `/api/v1/storage/${bucket}/object/${path}`, headers: { cookie } });
const del = (cookie: string, bucket: string, path: string) =>
  t.lorz.app.inject({
    method: "DELETE",
    url: `/api/v1/storage/${bucket}/object/${path}`,
    headers: { cookie, ...ORIGIN },
  });

beforeAll(async () => {
  t = await createTestApp({
    env: { LORZ_MODULES: MODULES },
    // Policies as in SchleiShare's listing-images bucket: users work in their own folder only.
    setupSql: (p) => `set role ${p}_owner;
      create policy own_read on storage.objects for select to authenticated
        using (bucket_id = 'listing-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
      create policy own_insert on storage.objects for insert to authenticated
        with check (bucket_id = 'listing-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
      create policy own_delete on storage.objects for delete to authenticated
        using (bucket_id = 'listing-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
      reset role;`,
  });
  const admin = await createAdmin(t);
  for (const name of ["listing-images", "plain"]) {
    const r = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/storage/buckets",
      headers: { cookie: admin, ...ORIGIN },
      payload: { name, tenantScoped: false },
    });
    expect(r.statusCode).toBe(201);
  }
  expect(await t.lorz.storage?.useSupabasePolicies("listing-images")).toBe(true);
  alice = await signUpVerified(t, "alice-sp@example.com");
  bob = await signUpVerified(t, "bob-sp@example.com");
});
afterAll(async () => {
  await t?.close();
});

describe("supabase-db: Supabase storage policies", () => {
  it("allows uploads only where the INSERT policy allows them and mirrors them", async () => {
    expect((await put(alice.cookie, "listing-images", `${alice.userId}/a.txt`, "alpha")).statusCode).toBe(
      201,
    );
    expect((await put(alice.cookie, "listing-images", `${bob.userId}/x.txt`)).statusCode).toBe(403);
    expect((await put(alice.cookie, "listing-images", "loose.txt")).statusCode).toBe(403);
    const mirror = (
      await t.admin.query("select name, owner::text from storage.objects where bucket_id = 'listing-images'")
    ).rows;
    expect(mirror).toEqual([{ name: `${alice.userId}/a.txt`, owner: alice.userId }]);
  });

  it("serves files only to users the SELECT policy allows", async () => {
    const own = await get(alice.cookie, "listing-images", `${alice.userId}/a.txt`);
    expect(own.statusCode).toBe(200);
    expect(own.body).toBe("alpha");
    expect((await get(bob.cookie, "listing-images", `${alice.userId}/a.txt`)).statusCode).toBe(404);
  });

  it("deletes only where the DELETE policy allows it", async () => {
    expect(
      (await del(bob.cookie, "listing-images", `${alice.userId}/a.txt`)).statusCode,
    ).toBeGreaterThanOrEqual(403);
    expect((await del(alice.cookie, "listing-images", `${alice.userId}/a.txt`)).statusCode).toBe(204);
    expect((await t.admin.query("select count(*)::int as n from storage.objects")).rows[0].n).toBe(0);
  });

  it("leaves buckets without the flag on LorzoBase's own rules", async () => {
    expect((await put(bob.cookie, "plain", "notes/b.txt", "bravo")).statusCode).toBe(201);
    expect((await get(bob.cookie, "plain", "notes/b.txt")).statusCode).toBe(200);
    expect((await get(alice.cookie, "plain", "notes/b.txt")).statusCode).toBe(404);
    expect((await t.admin.query("select count(*)::int as n from storage.objects")).rows[0].n).toBe(0);
  });
});
