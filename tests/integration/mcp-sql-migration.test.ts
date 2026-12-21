import { readFileSync } from "node:fs";
import { sha256Hex } from "@lorzobase/core";
import { DataEngine } from "@lorzobase/data-api";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiRegistry, type RegistryChange } from "../../apps/server/src/api-registry";
import { McpReleaseService, type ReleasePlan } from "../../apps/server/src/mcp-release";
import { migrationStatements, SqlMigrationService } from "../../apps/server/src/sql-migration";
import { ADMIN_URL, createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
let migrations: SqlMigrationService;
let role: string;
const actor = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const provenance = { tokenId: actor, backupId: other };
const names = ["20261209000100_referee_receipts.sql", "20261209000200_referee_receipt_finance.sql"];
const read = (name: string) =>
  readFileSync(new URL("../fixtures/mcp-migrations/" + name, import.meta.url), "utf8");

beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES:
        "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,mcp,supabase-db",
    },
  });
  role = t.prefix + "_appddl";
  await t.admin.query(
    'create role "' +
      role +
      "\" login password 'fixture-role-test-password' nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls",
  );
  await t.admin.query(
    'grant connect on database "' + new URL(t.dbUrl).pathname.slice(1) + '" to "' + role + '"',
  );
  await t.admin.query('grant usage, create on schema public to "' + role + '"');
  await t.admin.query('create schema private authorization "' + role + '"');
  await t.admin.query('grant usage on schema lorz_mcp_migration to "' + role + '"');
  await t.admin.query(
    'grant execute on function lorz_mcp_migration.check_ticket(text), lorz_mcp_migration.finish(text) to "' +
      role +
      '"',
  );
  await t.admin.query(
    'alter default privileges for role "' + role + '" revoke execute on functions from public',
  );
  const db = await t.admin.connect();
  try {
    await db.query("begin");
    await db.query('set local role "' + role + '"');
    await db.query(
      "create table public.clubs(id text primary key,name text); create table public.teams(id text,club_id text,name text,permanent_roles jsonb,is_external boolean,referee_required boolean,age_group text); create table public.matches(id text,team_id text,club_id text,match_type text,date_time timestamp,home_team text,away_team text,opponent text); create table public.club_member_teams(club_id text,user_id text,team_id text); create table public.club_memberships(club_id text,user_id text,is_active boolean,auth_user_id uuid);",
    );
    await db.query(
      'create function public.hp_actor_context(p_actor uuid,p_club text) returns jsonb language sql stable set search_path=\'\' as $$ select case when p_actor = \'11111111-1111-4111-8111-111111111111\' and p_club=\'fixture-club\' then \'{"modules":{"referees":true,"organization":true},"roles":["admin"]}\'::jsonb else null end $$;',
    );
    await db.query("insert into public.clubs values ('fixture-club','Synthetic test club')");
    await db.query("commit");
  } finally {
    db.release();
  }
  const url = new URL(t.dbUrl);
  url.username = role;
  url.password = "fixture-role-test-password";
  migrations = new SqlMigrationService(t.lorz.pools, url.toString());
});
afterAll(async () => {
  await t?.close();
  if (role) {
    const db = new pg.Client({ connectionString: ADMIN_URL });
    await db.connect();
    try {
      await db.query('drop role if exists "' + role + '"');
    } finally {
      await db.end();
    }
  }
});

describe("restricted SQL migrations", () => {
  it("handles transaction wrappers, function bodies and rejects transaction control", () => {
    expect(
      migrationStatements(
        "/* nested /* comment */ */ begin; create function f() returns text language sql as $$ select ';'::text $$; commit;",
      ),
    ).toHaveLength(1);
    for (const sql of [
      "begin; create table x(i int); commit; create table y(i int);",
      "select 1; rollback;",
      "prepare transaction 'x';",
      "commit and chain;",
      "set role postgres;",
      "select 'unterminated",
    ]) {
      expect(() => migrationStatements(sql)).toThrow();
    }
  });

  it("applies both original application migrations and exposes only the POST-only service RPC", async () => {
    for (const name of names) {
      const sql = read(name);
      const checksum = sha256Hex(sql);
      expect(await migrations.apply(name, sql, checksum, actor, provenance)).toMatchObject({
        alreadyApplied: false,
        checksum,
      });
      expect(await migrations.apply(name, sql, checksum, actor, provenance)).toMatchObject({
        alreadyApplied: true,
      });
    }
    const token = (
      await t.admin.query(
        "insert into lorz.mcp_tokens(name,token_hash,scope,created_by) values('fixture',decode('1234','hex'),'write','fixture') returning id",
      )
    ).rows[0].id as string;
    const registry = new ApiRegistry(t.lorz.pools, { tables: [], rpc: [] });
    const change: RegistryChange = {
      kind: "rpc",
      operation: "register",
      exposure: {
        name: "hp_referee_receipt",
        argumentTypes: ["uuid", "text", "text", "jsonb"],
        anonymous: false,
        allowGet: false,
        serviceRoleOnly: true,
      },
    };
    await registry.apply(change, 0, actor, token);
    const engine = new DataEngine(t.lorz.pools.get("api"), await registry.catalog(), undefined, () =>
      registry.catalog(),
    );
    const input = {
      principal: { type: "service" } as const,
      query: {},
      prefer: { returnRepresentation: false, count: false },
      body: { p_actor: actor, p_club: "fixture-club", p_action: "list" },
    };
    expect(JSON.parse((await engine.rpc("hp_referee_receipt", "POST", input)).body ?? "null")).toMatchObject({
      canAdmin: true,
      canReview: false,
      items: [],
    });
    await expect(engine.rpc("hp_referee_receipt", "GET", input)).rejects.toMatchObject({ status: 405 });
    await expect(
      engine.rpc("hp_referee_receipt", "POST", { ...input, principal: { type: "anonymous" } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      engine.rpc("hp_referee_receipt", "POST", { ...input, body: { ...input.body, p_actor: other } }),
    ).rejects.toMatchObject({ status: 403 });
    const changed = read(names[0] ?? "") + "\n-- changed";
    await expect(
      migrations.apply(names[0] ?? "", changed, sha256Hex(changed), actor, provenance),
    ).rejects.toThrow(/checksum mismatch/);
  });

  it("resumes a journaled release without replaying committed SQL", async () => {
    const token = (
      await t.admin.query(
        "insert into lorz.mcp_tokens(name,token_hash,scope,created_by) values('release-fixture',decode('1235','hex'),'write','fixture') returning id",
      )
    ).rows[0].id as string;
    const registry = new ApiRegistry(t.lorz.pools, { tables: [], rpc: [] });
    const sql =
      "create table private.release_fixture(id int primary key); insert into private.release_fixture values (1);";
    const backups = {
      get: async () => ({ status: "ok", finished_at: new Date() }),
      verify: async () => ({ entries: 1 }),
    } as unknown as ConstructorParameters<typeof McpReleaseService>[3];
    const releases = new McpReleaseService(
      t.lorz.pools,
      registry,
      migrations,
      backups,
      "https://fixture.example/mcp",
    );
    const plan: ReleasePlan = {
      target: "https://fixture.example/mcp",
      version: "fixture-1",
      expectedRevision: (await registry.read()).revision,
      migrations: [{ name: "20261209000004_release.sql", sql, checksum: sha256Hex(sql) }],
      changes: [],
    };
    expect(() => releases.prepare({ ...plan, target: "https://wrong.example/mcp" })).toThrow(/target/);
    const prepared = releases.prepare(plan);
    expect(await releases.apply(plan, prepared.id, other, actor, token)).toMatchObject({ valid: true });
    expect(await releases.apply(plan, prepared.id, other, actor, token)).toMatchObject({ valid: true });
    await t.admin.query("update lorz.mcp_releases set status='failed' where id=$1", [prepared.id]);
    expect(await releases.apply(plan, prepared.id, other, actor, token)).toMatchObject({ valid: true });
    expect((await t.admin.query("select id from private.release_fixture")).rows).toEqual([{ id: 1 }]);
    await expect(
      releases.apply({ ...plan, version: "different" }, prepared.id, other, actor, token),
    ).rejects.toThrow(/manifest changed/);
  });

  it("rolls back failed DDL and refuses platform internals or a privileged login", async () => {
    const name = "20261209000003_rollback.sql";
    for (const sql of [
      "create table private.rollback_fixture(id int); select * from lorz.mcp_sql_tickets;",
      "create table private.rollback_fixture(id int); commit; select 1;",
    ]) {
      await expect(migrations.apply(name, sql, sha256Hex(sql), actor, provenance)).rejects.toThrow();
      expect(
        (await t.admin.query("select to_regclass('private.rollback_fixture') as value")).rows[0].value,
      ).toBeNull();
      expect(
        (await t.admin.query("select name from lorz_meta.schema_migrations where name=$1", [name])).rows,
      ).toEqual([]);
    }
    const privileged = new SqlMigrationService(t.lorz.pools, t.dbUrl);
    const sql = "create table public.privileged_fixture(id int);";
    await expect(privileged.apply(name, sql, sha256Hex(sql), actor, provenance)).rejects.toThrow(
      /dedicated unprivileged/,
    );
  });
});
