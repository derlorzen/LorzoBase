import { applyStudioMigration, migrate, roleNames } from "@lorzobase/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationSources } from "../../apps/server/src/migrations";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let admin: string;
let user: string;

const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, cookie = admin) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie, ...ORIGIN },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
const apply = (op: unknown) => call("POST", "/api/v1/admin/database/schema/apply", { op });
const q = async (sql: string) => (await t.admin.query(sql)).rows;

beforeAll(async () => {
  t = await createTestApp();
  admin = await createAdmin(t);
  user = (await signUpVerified(t, "editor-user@example.com")).cookie;
});
afterAll(async () => {
  await t?.close();
});

const tasks = {
  op: "create_table",
  table: "tasks",
  access: "tenant",
  comment: "Things to do",
  columns: [
    { name: "title", type: "text", nullable: false },
    { name: "done", type: "boolean", nullable: false, default: { kind: "value", value: "false" } },
    { name: "due", type: "date" },
    { name: "labels", type: "text[]" },
  ],
};

describe("table editor", () => {
  it("is for platform admins only", async () => {
    expect(
      (await call("POST", "/api/v1/admin/database/schema/preview", { op: tasks }, user)).statusCode,
    ).toBe(403);
    expect((await call("GET", "/api/v1/admin/database/schemas")).json().editable).toBe(true);
  });

  it("previews and creates a tenant table with RLS policies, as a studio migration", async () => {
    const p = await call("POST", "/api/v1/admin/database/schema/preview", { op: tasks });
    expect(p.statusCode).toBe(200);
    expect(p.json().sql).toContain("tenant_id uuid not null references lorz.tenants");
    expect(p.json().sql).toContain("lorz.has_permission(tenant_id, 'data.write')");
    expect(await q("select to_regclass('public.tasks') as r")).toEqual([{ r: null }]); // preview only

    const r = await apply(tasks);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().name).toMatch(/^\d{14}_create_table_public_tasks_[a-z0-9]{4}\.sql$/);
    const [rel] = await q(
      "select relrowsecurity as rls, pg_get_userbyid(relowner) as owner from pg_class where oid = 'public.tasks'::regclass",
    );
    expect(rel).toEqual({ rls: true, owner: `${t.prefix}_owner` });
    expect(
      (await q("select count(*)::int as n from pg_policy where polrelid = 'public.tasks'::regclass"))[0].n,
    ).toBe(4);
    expect(await q("select module from lorz_meta.schema_migrations where module = 'studio'")).toHaveLength(1);
    expect((await q("select sql from lorz_meta.studio_migrations"))[0].sql).toContain("create table");
    expect(await q("select 1 from lorz.audit_log where action = 'database.schema_changed'")).toHaveLength(1);
    // the inspect role can read the new table (default privileges)
    const read = await call("GET", "/api/v1/admin/database/tables/public/tasks/rows");
    expect(read.statusCode).toBe(200);
  });

  it("does not break later migration runs (studio migrations are known)", async () => {
    const modules = new Set(
      "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime".split(",") as never[],
    );
    const plan = await migrate({
      url: t.dbUrl,
      ownerRole: roleNames(t.prefix).owner,
      sources: migrationSources({ modules, LORZ_MIGRATIONS_ROOT: undefined } as never),
      dryRun: true,
    });
    expect(plan.unknown).toEqual([]);
    expect(plan.pending).toEqual([]);
  });

  it("adds, changes, renames and drops columns", async () => {
    const ops = [
      {
        op: "add_column",
        schema: "public",
        table: "tasks",
        column: { name: "priority", type: "integer", default: { kind: "value", value: "3" } },
      },
      {
        op: "alter_column",
        schema: "public",
        table: "tasks",
        column: "priority",
        nullable: false,
        default: { kind: "value", value: "1" },
      },
      { op: "rename_column", schema: "public", table: "tasks", column: "due", to: "due_on" },
      { op: "add_column", schema: "public", table: "tasks", column: { name: "tmp", type: "jsonb" } },
      { op: "drop_column", schema: "public", table: "tasks", column: "tmp" },
    ];
    for (const op of ops) expect((await apply(op)).statusCode, JSON.stringify(op)).toBe(200);
    const cols = await q(
      "select column_name as c, is_nullable as n, column_default as d from information_schema.columns where table_name = 'tasks' order by ordinal_position",
    );
    expect(cols.map((c) => c.c)).toEqual([
      "id",
      "tenant_id",
      "title",
      "done",
      "due_on",
      "labels",
      "created_at",
      "updated_at",
      "priority",
    ]);
    expect(cols.find((c) => c.c === "priority")).toMatchObject({ n: "NO", d: "1" });
    const hist = (await call("GET", "/api/v1/admin/database/schema/history")).json().items;
    expect(hist).toHaveLength(6);
    expect(hist[0].createdBy).toBe("root@example.com");
  });

  it("rejects unsafe or invalid input before anything runs", async () => {
    const bad = [
      { ...tasks, table: "x; drop table lorz.tenants" },
      { ...tasks, table: "Tasks" },
      { ...tasks, table: "t2", columns: [{ name: "a", type: "text; drop table x" }] },
      { ...tasks, table: "t2", columns: [{ name: "id", type: "text" }] },
      { ...tasks, table: "t2", columns: [{ name: "a", type: "text", default: { kind: "now" } }] },
      { op: "drop_table", schema: "lorz", table: "tenants" },
      { op: "add_column", schema: "auth", table: "users", column: { name: "x", type: "text" } },
      {
        ...tasks,
        table: "t3",
        columns: [
          { name: "a", type: "text", default: { kind: "value", value: "x'); drop table public.tasks; --" } },
        ],
      },
    ];
    for (const op of bad) {
      const r = await apply(op);
      if (r.statusCode === 200) {
        // the literal is quoted: the table exists, nothing else happened
        expect((op as { table: string }).table).toBe("t3");
      } else expect([400, 403], JSON.stringify(op)).toContain(r.statusCode);
    }
    expect(
      await q(
        "select to_regclass('lorz.tenants') is not null as ok, to_regclass('public.tasks') is not null as t",
      ),
    ).toEqual([{ ok: true, t: true }]);
    // database errors (e.g. adding a NOT NULL column without default to … is fine on empty tables; duplicates fail)
    const dup = await apply({
      op: "add_column",
      schema: "public",
      table: "tasks",
      column: { name: "title", type: "text" },
    });
    expect(dup.statusCode).toBe(400);
    expect(dup.json().error.details.sqlState).toBe("42701");
  });

  it("inserts, updates and deletes rows by primary key with typed values", async () => {
    const [tenant] = await q(
      "insert into lorz.tenants (slug, name, owner_user_id) select 'editor-tenant', 'Ed', id from auth.users where email = 'root@example.com' returning id",
    );
    const base = "/api/v1/admin/database/tables/public/tasks/rows";
    const ins = await call("POST", base, {
      values: {
        tenant_id: tenant.id,
        title: "Write docs",
        due_on: "2026-12-24",
        labels: "{docs,urgent}",
        done: false,
      },
    });
    expect(ins.statusCode, ins.body).toBe(201);
    const key = ins.json().key;
    expect(Object.keys(key)).toEqual(["id"]);
    const [row] = await q(
      `select title, due_on::text, labels, done, priority from public.tasks where id = '${key.id}'`,
    );
    expect(row).toEqual({
      title: "Write docs",
      due_on: "2026-12-24",
      labels: ["docs", "urgent"],
      done: false,
      priority: 1,
    });

    expect((await call("PATCH", base, { key, values: { done: true, due_on: null } })).statusCode).toBe(204);
    expect((await q(`select done, due_on from public.tasks where id = '${key.id}'`))[0]).toEqual({
      done: true,
      due_on: null,
    });

    const notNull = await call("PATCH", base, { key, values: { title: null } });
    expect(notNull.statusCode).toBe(400);
    expect(notNull.json().error.details.sqlState).toBe("23502");
    expect((await call("PATCH", base, { key, values: { nope: "x" } })).statusCode).toBe(400);
    expect((await call("PATCH", base, { key, values: { id: "x" } })).statusCode).toBe(400); // id not uuid
    expect((await call("POST", `${base}/delete`, { key })).statusCode).toBe(204);
    expect((await call("POST", `${base}/delete`, { key })).statusCode).toBe(404);
    const actions = (
      await q(
        "select action from lorz.audit_log where action in ('database.row_inserted', 'database.row_updated', 'database.row_deleted') order by occurred_at",
      )
    ).map((r) => r.action);
    expect(actions).toEqual(["database.row_inserted", "database.row_updated", "database.row_deleted"]);
    // internal tables cannot be edited
    expect(
      (await call("POST", "/api/v1/admin/database/tables/lorz/tenants/rows", { values: {} })).statusCode,
    ).toBe(403);
  });

  it("serializes named migrations, rejects checksum changes and rolls back failed DDL", async () => {
    const name = "20261209000000_named_fixture.sql";
    const options = {
      url: t.dbUrl,
      ownerRole: roleNames(t.prefix).owner,
      sql: "create table public.named_fixture (id integer primary key);",
      summary: "named fixture",
      createdBy: "fixture",
      name,
    };
    const results = await Promise.all([applyStudioMigration(options), applyStudioMigration(options)]);
    expect(results).toEqual([{ name }, { name }]);
    expect(
      await q("select name from lorz_meta.studio_migrations where name='20261209000000_named_fixture.sql'"),
    ).toHaveLength(1);
    await expect(
      applyStudioMigration({ ...options, sql: "drop table public.named_fixture;" }),
    ).rejects.toThrow(/checksum mismatch/);
    await expect(
      applyStudioMigration({
        ...options,
        name: "20261209000001_failed_fixture.sql",
        sql: "create table public.rollback_fixture (id integer); select * from public.nonexistent_fixture;",
      }),
    ).rejects.toThrow();
    expect(await q("select to_regclass('public.rollback_fixture') as r")).toEqual([{ r: null }]);
    expect(
      await q("select name from lorz_meta.studio_migrations where name='20261209000001_failed_fixture.sql'"),
    ).toEqual([]);
  });

  it("drops tables", async () => {
    expect((await apply({ op: "drop_table", schema: "public", table: "t3" })).statusCode).toBe(200);
    expect(await q("select to_regclass('public.t3') as r")).toEqual([{ r: null }]);
  });
});
