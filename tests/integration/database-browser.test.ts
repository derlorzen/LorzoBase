import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let admin: string;
let user: string;

const get = (cookie: string, url: string) => t.lorz.app.inject({ method: "GET", url, headers: { cookie } });
const sql = (cookie: string, text: string) =>
  t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/admin/database/query",
    headers: { cookie, ...ORIGIN },
    payload: { sql: text },
  });

beforeAll(async () => {
  t = await createTestApp({
    setupSql: () => `
      create table public.products (id serial primary key, name text not null, price numeric(10,2), tags text[], meta jsonb,
        photo bytea, created_at timestamptz default now());
      comment on table public.products is 'Things we sell';
      create index products_name_idx on public.products (name);
      alter table public.products enable row level security;
      create policy visible on public.products for select to authenticated using (price > 0);
      insert into public.products (name, price, tags, meta, photo)
        select 'Item ' || g, g, array['a','b'], jsonb_build_object('n', g), '\\x00ff'::bytea from generate_series(1, 120) g;
      insert into public.products (name, price) values (repeat('x', 5000), 1);
    `,
  });
  // setupSql runs after migrations, so the grant sync has to run again (as it does after app migrations).
  const { syncInspectGrants } = await import("@lorzobase/database");
  await syncInspectGrants(t.dbUrl, t.prefix);
  admin = await createAdmin(t);
  user = (await signUpVerified(t, "plain@example.com")).cookie;
});
afterAll(async () => {
  await t?.close();
});

describe("database browser", () => {
  it("is for platform admins only", async () => {
    expect((await get(user, "/api/v1/admin/database/schemas")).statusCode).toBe(403);
    expect((await sql(user, "select 1")).statusCode).toBe(403);
  });

  it("lists schemas and marks internal ones", async () => {
    const r = (await get(admin, "/api/v1/admin/database/schemas")).json();
    expect(r.dataAccess).toEqual({ available: true, bypassRls: true });
    const byName = Object.fromEntries(r.schemas.map((s: { name: string }) => [s.name, s]));
    expect(byName.public).toMatchObject({ internal: false, tables: 1 });
    expect(byName.lorz.internal).toBe(true);
    expect(byName.auth.internal).toBe(true);
  });

  it("shows table structure: columns, indexes, policies, grants", async () => {
    const list = (await get(admin, "/api/v1/admin/database/schemas/public/tables")).json();
    expect(list.items).toEqual([
      expect.objectContaining({
        name: "products",
        kind: "table",
        rlsEnabled: true,
        policies: 1,
        comment: "Things we sell",
      }),
    ]);
    const d = (await get(admin, "/api/v1/admin/database/tables/public/products")).json();
    expect(d.columns.map((c: { name: string }) => c.name)).toEqual([
      "id",
      "name",
      "price",
      "tags",
      "meta",
      "photo",
      "created_at",
    ]);
    expect(d.columns[0]).toMatchObject({ type: "integer", primaryKey: true, nullable: false });
    expect(d.indexes.map((i: { name: string }) => i.name)).toContain("products_name_idx");
    expect(d.policies[0]).toMatchObject({ name: "visible", command: "SELECT", roles: ["authenticated"] });
    expect(d.policies[0].using).toContain("price");
    expect(d.grants.map((g: { grantee: string }) => g.grantee)).toContain(`${t.prefix}_inspect`);
    // Internal tables: structure yes …
    expect((await get(admin, "/api/v1/admin/database/tables/auth/sessions")).statusCode).toBe(200);
    expect((await get(admin, "/api/v1/admin/database/tables/public/missing")).statusCode).toBe(404);
  });

  it("pages through rows with ordering, bypassing RLS, with values made JSON-safe", async () => {
    const r = await get(
      admin,
      "/api/v1/admin/database/tables/public/products/rows?limit=10&offset=5&order=id&dir=desc",
    );
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.columns.map((c: { type: string }) => c.type)).toEqual([
      "integer",
      "text",
      "numeric",
      "text[]",
      "jsonb",
      "bytea",
      "timestamp with time zone",
    ]);
    expect(b.rows).toHaveLength(10);
    expect(b.hasMore).toBe(true);
    expect(b.rows[0][0]).toBe(116);
    const long = (await sql(admin, "select name, photo from products where id = 121")).json();
    expect(long.rows[0][0]).toHaveLength(2001); // cut + ellipsis
    const one = (await sql(admin, "select meta, photo, created_at from products where id = 1")).json();
    expect(one.rows[0][0]).toEqual({ n: 1 });
    expect(one.rows[0][1]).toBe("\\x00ff");
    expect(one.rows[0][2]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(
      (await get(admin, "/api/v1/admin/database/tables/public/products/rows?order=nope")).statusCode,
    ).toBe(400);
  });

  it("never shows rows of internal schemas", async () => {
    expect((await get(admin, "/api/v1/admin/database/tables/auth/sessions/rows")).statusCode).toBe(403);
    expect((await get(admin, "/api/v1/admin/database/tables/lorz/secrets/rows")).statusCode).toBe(403);
    for (const q of [
      "select * from auth.sessions",
      'select * from auth."accounts"',
      "select * from lorz.tenants",
      "select * from lorz_meta.schema_migrations",
      "select lorz.current_user_id()",
    ]) {
      const r = await sql(admin, q);
      expect(r.statusCode, q).toBe(400);
      expect(r.json().error.details.sqlState, q).toMatch(/^42501|42P01|42883$/);
    }
  });

  it("runs SELECTs with a row limit and audits them", async () => {
    const r = await sql(admin, "select g from generate_series(1, 2000) g;");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ truncated: true, columns: [{ name: "g", type: "integer" }] });
    expect(r.json().rows).toHaveLength(500);
    const w = await sql(admin, "with x as (select count(*) c from products) select c from x");
    expect(w.json().rows).toEqual([["121"]]);
    const { rows } = await t.admin.query(
      "select action, metadata from lorz.audit_log where action = 'database.query' and metadata->>'sql' like '%generate_series%'",
    );
    expect(rows[0].metadata.sql).toContain("generate_series");
  });

  it("refuses everything that is not a single read-only query", async () => {
    const attempts = [
      "delete from products",
      "insert into products (name) values ('x')",
      "select 1; delete from products",
      "select 1; commit; delete from products",
      "update products set price = 0 returning *",
      "select set_config('role', '" + "PREFIX_service', true)",
      "set role PREFIX_service",
      "create table public.evil (id int)",
      "select pg_read_file('/etc/passwd')",
      "select * from products for update",
      "copy products to stdout",
    ];
    for (const a of attempts) {
      const r = await sql(admin, a.replaceAll("PREFIX", t.prefix));
      expect(r.statusCode, a).toBe(400);
    }
    expect((await t.admin.query("select count(*)::int as n from public.products")).rows[0].n).toBe(121);
    expect((await t.admin.query("select to_regclass('public.evil') as r")).rows[0].r).toBeNull();
  });

  it("stops long queries", async () => {
    const r = await sql(admin, "select pg_sleep(30)");
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.sqlState).toBe("57014");
  }, 20_000);
});
