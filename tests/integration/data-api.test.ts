import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fridgeExposure, fridgeSql } from "../helpers/fridge-fixture";
import { createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let mallory: Awaited<ReturnType<typeof signUpVerified>>;
let household: string;
let product: string;
let location: string;
let batch: string;
let jwt: string;
const APIKEY = { apikey: "sb_publishable_test_key_123456" };

beforeAll(async () => {
  t = await createTestApp({ dataApi: fridgeExposure, setupSql: fridgeSql });
  alice = await signUpVerified(t, "alice@example.com");
  mallory = await signUpVerified(t, "mallory@example.com");
  const ids = await t.admin.query(`
    with h as (insert into public.households (name) values ('Lorz') returning id),
         m as (insert into public.household_members (household_id, user_id) select id, '${alice.userId}' from h),
         p as (insert into public.products (name, brand) values ('Milch', 'Bio') returning id),
         l as (insert into public.storage_locations (household_id, name) select id, 'Kühlschrank' from h returning id)
    select (select id from h) as h, (select id from p) as p, (select id from l) as l`);
  household = ids.rows[0].h;
  product = ids.rows[0].p;
  location = ids.rows[0].l;
  const b = await t.admin.query(
    "insert into public.inventory_batches (household_id, product_id, storage_location_id, quantity, expiry_date, secret_note) values ($1,$2,$3,2,'2026-12-01','internal') returning id",
    [household, product, location],
  );
  batch = b.rows[0].id;
  await t.admin.query(
    "insert into public.inventory_batches (household_id, product_id, quantity, expiry_date) select $1, $2, g, date '2026-12-01' + g from generate_series(1, 30) g",
    [household, product],
  );
  const tok = await t.lorz.app.inject({
    method: "POST",
    url: "/auth/v1/token?grant_type=password",
    headers: APIKEY,
    payload: { email: "alice@example.com", password: alice.password },
  });
  expect(tok.statusCode).toBe(200);
  jwt = tok.json().access_token;
});
afterAll(async () => {
  await t?.close();
});

const rest = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  token: string | null,
  payload?: unknown,
  extra: Record<string, string> = {},
) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { ...APIKEY, ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });

describe("supabase compatible auth", () => {
  it("issues GoTrue-shaped sessions and refreshes them", async () => {
    const res = await rest("POST", "/auth/v1/token?grant_type=password", null, {
      email: "alice@example.com",
      password: alice.password,
    });
    const body = res.json();
    expect(body).toMatchObject({
      token_type: "bearer",
      user: { id: alice.userId, email: "alice@example.com", aud: "authenticated" },
    });
    expect(body.expires_at).toBeGreaterThan(Date.now() / 1000);
    const refreshed = await rest("POST", "/auth/v1/token?grant_type=refresh_token", null, {
      refresh_token: body.refresh_token,
    });
    expect(refreshed.statusCode).toBe(200);
    expect((await rest("GET", "/auth/v1/user", refreshed.json().access_token)).json().id).toBe(alice.userId);
  });

  it("maps errors to GoTrue codes", async () => {
    const bad = await rest("POST", "/auth/v1/token?grant_type=password", null, {
      email: "alice@example.com",
      password: "Wrong-password-1",
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error_code).toBe("invalid_credentials");
    const exists = await rest("POST", "/auth/v1/signup", null, {
      email: "alice@example.com",
      password: "An0ther-Secret!",
    });
    expect([200, 422]).toContain(exists.statusCode);
    const noKey = await t.lorz.app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=password",
      payload: {},
    });
    expect(noKey.statusCode).toBe(401);
  });

  it("revokes access immediately on logout", async () => {
    const s = (
      await rest("POST", "/auth/v1/token?grant_type=password", null, {
        email: "alice@example.com",
        password: alice.password,
      })
    ).json();
    expect((await rest("GET", "/rest/v1/households", s.access_token)).statusCode).toBe(200);
    expect((await rest("POST", "/auth/v1/logout", s.access_token)).statusCode).toBe(204);
    expect((await rest("GET", "/rest/v1/households", s.access_token)).statusCode).toBe(401);
  });
});

describe("data api (PostgREST compatible)", () => {
  it("applies RLS through auth.uid()", async () => {
    const mine = await rest("GET", "/rest/v1/households?select=id,name", jwt);
    expect(mine.json()).toEqual([{ id: household, name: "Lorz" }]);
    const mjwt = (
      await rest("POST", "/auth/v1/token?grant_type=password", null, {
        email: "mallory@example.com",
        password: mallory.password,
      })
    ).json().access_token;
    expect((await rest("GET", "/rest/v1/households", mjwt)).json()).toEqual([]);
    expect(
      (await rest("GET", `/rest/v1/inventory_batches?household_id=eq.${household}`, mjwt)).json(),
    ).toEqual([]);
  });

  it("supports filters, ordering, nested embedding and numeric JSON", async () => {
    const res = await rest(
      "GET",
      `/rest/v1/inventory_batches?select=id,quantity,expiry_date,product:products(name,brand),location:storage_locations(name)&household_id=eq.${household}&quantity=gt.1&order=expiry_date.asc.nullslast,created_at.desc&limit=3`,
      jwt,
    );
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: batch,
      quantity: 2,
      product: { name: "Milch", brand: "Bio" },
      location: { name: "Kühlschrank" },
    });
    expect(rows[1].location).toBeNull();
    const oneToMany = await rest(
      "GET",
      `/rest/v1/storage_locations?select=name,inventory_batches(quantity)&household_id=eq.${household}`,
      jwt,
    );
    expect(oneToMany.json()[0].inventory_batches).toEqual([{ quantity: 2 }]);
    const orFilter = await rest(
      "GET",
      `/rest/v1/inventory_batches?select=quantity&or=(quantity.eq.1,quantity.eq.30)&order=quantity.asc`,
      jwt,
    );
    expect(orFilter.json()).toEqual([{ quantity: 1 }, { quantity: 30 }]);
    const inFilter = await rest(
      "GET",
      `/rest/v1/inventory_batches?select=quantity&quantity=in.(3,4)&order=quantity.desc`,
      jwt,
    );
    expect(inFilter.json()).toEqual([{ quantity: 4 }, { quantity: 3 }]);
  });

  it("never exposes non-allowlisted columns, tables or functions", async () => {
    expect((await rest("GET", "/rest/v1/inventory_batches?select=secret_note", jwt)).statusCode).toBe(400);
    expect((await rest("GET", "/rest/v1/inventory_batches?secret_note=eq.internal", jwt)).statusCode).toBe(
      400,
    );
    expect(
      JSON.stringify((await rest("GET", "/rest/v1/inventory_batches?limit=1", jwt)).json()),
    ).not.toContain("internal");
    expect((await rest("GET", "/rest/v1/household_members", jwt)).statusCode).toBe(404);
    expect((await rest("POST", "/rest/v1/rpc/internal_reset", jwt, {})).statusCode).toBe(404);
    expect((await rest("DELETE", "/rest/v1/households?id=eq.x", jwt)).statusCode).toBe(405);
  });

  it("rejects SQL injection attempts in identifiers and values", async () => {
    expect((await rest("GET", "/rest/v1/inventory_batches?select=id;drop table x", jwt)).statusCode).toBe(
      400,
    );
    expect((await rest("GET", "/rest/v1/inventory_batches?order=quantity;select", jwt)).statusCode).toBe(400);
    const v = await rest(
      "GET",
      `/rest/v1/inventory_batches?select=id&household_id=eq.${encodeURIComponent("x' or '1'='1")}`,
      jwt,
    );
    expect(v.statusCode).toBe(400); // invalid uuid, parameterised
    expect((await t.admin.query("select count(*)::int as n from public.inventory_batches")).rows[0].n).toBe(
      31,
    );
  });

  it("allows anonymous access only where explicitly enabled", async () => {
    expect((await rest("GET", "/rest/v1/products?select=name", null)).json()).toEqual([{ name: "Milch" }]);
    expect((await rest("GET", "/rest/v1/households", null)).statusCode).toBe(401);
    expect(
      (await rest("GET", "/rest/v1/inventory_batches?select=id,product:products(name)", null)).statusCode,
    ).toBe(401);
  });

  it("inserts, updates and deletes with RLS checks and return=representation", async () => {
    const ins = await rest(
      "POST",
      "/rest/v1/storage_locations?select=id,name",
      jwt,
      { household_id: household, name: "Keller" },
      { prefer: "return=representation" },
    );
    expect(ins.statusCode).toBe(201);
    const id = ins.json()[0].id;
    const upd = await rest(
      "PATCH",
      `/rest/v1/storage_locations?id=eq.${id}`,
      jwt,
      { name: "Vorratskeller" },
      { prefer: "return=representation" },
    );
    expect(upd.json()[0].name).toBe("Vorratskeller");
    expect((await rest("PATCH", "/rest/v1/storage_locations", jwt, { name: "all" })).statusCode).toBe(400);
    const mjwt = (
      await rest("POST", "/auth/v1/token?grant_type=password", null, {
        email: "mallory@example.com",
        password: mallory.password,
      })
    ).json().access_token;
    const foreign = await rest("POST", "/rest/v1/storage_locations", mjwt, {
      household_id: household,
      name: "Hijack",
    });
    expect(foreign.statusCode).toBe(403);
    const writeHidden = await rest("POST", "/rest/v1/inventory_batches", jwt, {
      household_id: household,
      product_id: product,
      quantity: 1,
      secret_note: "x",
    });
    expect(writeHidden.statusCode).toBe(400);
    expect((await rest("DELETE", `/rest/v1/storage_locations?id=eq.${id}`, jwt)).statusCode).toBe(204);
  });

  it("calls RPCs with named arguments and surfaces raised errors", async () => {
    const ok = await rest("POST", "/rest/v1/rpc/apply_inventory_delta", jwt, {
      p_batch_id: batch,
      p_delta: -0.5,
      p_expected_version: 1,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual([{ id: batch, quantity: 1.5, version: 2 }]);
    const conflict = await rest("POST", "/rest/v1/rpc/apply_inventory_delta", jwt, {
      p_batch_id: batch,
      p_delta: -0.5,
      p_expected_version: 1,
    });
    expect(conflict.statusCode).toBe(400);
    expect(conflict.json()).toMatchObject({ code: "P0001", message: "version conflict", hint: "reload" });
    expect(
      (await rest("POST", "/rest/v1/rpc/apply_inventory_delta", jwt, { p_batch_id: batch })).statusCode,
    ).toBe(400);
    expect((await rest("POST", "/rest/v1/rpc/apply_inventory_delta", jwt, { nope: 1 })).statusCode).toBe(404);
    expect((await rest("GET", "/rest/v1/rpc/household_count", jwt)).json()).toBe(1);
    expect((await rest("GET", "/rest/v1/rpc/apply_inventory_delta", jwt)).statusCode).toBe(405);
  });

  it("paginates with keyset cursors on the native API", async () => {
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const res = await t.lorz.app.inject({
        method: "GET",
        url: `/api/v1/data/inventory_batches?select=id&order=created_at.asc&limit=7&cursor=${encodeURIComponent(cursor)}`,
        headers: { cookie: alice.cookie, ...ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      seen.push(...res.json().map((r: { id: string }) => r.id));
      cursor = String(res.headers["x-next-cursor"] ?? "");
      if (!cursor) break;
    }
    expect(seen).toHaveLength(31);
    expect(new Set(seen).size).toBe(31);
  });

  it("returns exact counts via Content-Range", async () => {
    const res = await rest("GET", "/rest/v1/inventory_batches?select=id&limit=5", jwt, undefined, {
      prefer: "count=exact",
    });
    expect(res.headers["content-range"]).toBe("0-4/31");
  });
});
