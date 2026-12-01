import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, roleNames } from "@lorzobase/database";
import {
  applicationSchemas,
  connectSource,
  exportSchema,
  generateCronFunctions,
  readOnlyUrl,
  referencedObjects,
} from "@lorzobase/supabase-migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migraDiff } from "../../apps/server/src/db-diff";
import { migrationSources } from "../../apps/server/src/migrations";
import { ADMIN_URL, createTestApp, type TestContext } from "../helpers/harness";

/**
 * A source shaped like a real project (FridgeOS): the migration history with recorded SQL is
 * the only faithful schema source; functions use vault and pg_net, pg_cron jobs are scheduled
 * from a migration, buckets and storage policies are created by migrations.
 */
const SUPABASE_BASE = `
  create schema extensions; create extension pgcrypto with schema extensions; create schema auth; create schema storage; create schema vault; create schema net; create schema cron;
  create schema supabase_migrations;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create type storage.buckettype as enum ('STANDARD', 'ANALYTICS');
  create table storage.buckets (id text primary key, name text not null, public boolean default false, type storage.buckettype not null default 'STANDARD');
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets, name text, owner uuid);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  create table vault.secrets (id uuid primary key default gen_random_uuid(), name text, secret text);
  create view vault.decrypted_secrets as select id, name, secret, secret as decrypted_secret from vault.secrets;
  create function vault.create_secret(new_secret text, new_name text default null) returns uuid language sql as $$ insert into vault.secrets (name, secret) values (new_name, new_secret) returning id $$;
  create type net.http_response_result as (status text, message text);
  create function net.http_post(url text, body jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb) returns bigint language sql as $$ select 1::bigint $$;
  create function net.http_collect_response(request_id bigint) returns net.http_response_result language sql as $$ select ('ok', null)::net.http_response_result $$;
  create table cron.job (jobid bigserial primary key, jobname text unique, schedule text not null, command text not null, active boolean default true);
  create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
    $$ insert into cron.job (jobname, schedule, command) values (job_name, schedule, command) returning jobid $$;
  create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
`;

const HISTORY: [string, string, string | null][] = [
  [
    "20250101000000",
    "core",
    `create schema private;
create table public.households (id uuid primary key default extensions.gen_random_uuid(), name text not null, owner uuid references auth.users)
;
create table private.push_config (singleton boolean primary key default true, dispatch_secret_id uuid not null);
create or replace function private.push_secret() returns text language sql security definer set search_path = '' as
  $f$ select decrypted_secret from vault.decrypted_secrets where id = (select dispatch_secret_id from private.push_config) $f$;
create or replace function private.dispatch_push() returns void language plpgsql security definer set search_path = '' as $f$
begin perform net.http_post(url := 'https://example.invalid/push', headers := jsonb_build_object('x', private.push_secret())); end $f$;
insert into storage.buckets (id, name) values ('receipts', 'receipts') on conflict (id) do nothing;
create policy receipts_member on storage.objects for select to authenticated using ((storage.foldername(name))[1] = auth.uid()::text);
select cron.schedule('push-dispatch', '*/10 * * * *', 'select private.dispatch_push()') -- trailing comment`,
  ],
  [
    "20250102000000",
    "add_column",
    "alter table public.households add column created_at timestamptz default now()",
  ],
];

let source: pg.Client;
let sourceUrl = "";
let sourceDb = "";
let t: TestContext;
const project = mkdtempSync(join(tmpdir(), "lorz-sbschema-"));

beforeAll(async () => {
  sourceDb = `sb_schema_${Math.random().toString(16).slice(2, 10)}`;
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  await root.query(`create database ${sourceDb}`);
  // Cluster-wide roles, shared with all other test files: service_role must bypass RLS like in Supabase,
  // because the LorzoBase bootstrap never alters a group role that already exists.
  await root.query(`do $$ begin create role anon nologin; exception when duplicate_object or unique_violation then null; end $$;
    do $$ begin create role authenticated nologin; exception when duplicate_object or unique_violation then null; end $$;
    do $$ begin create role service_role nologin noinherit bypassrls; exception when duplicate_object or unique_violation then null; end $$;`);
  await root.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${sourceDb}`;
  sourceUrl = u.toString();
  const admin = new pg.Client({ connectionString: sourceUrl });
  await admin.connect();
  try {
    await admin.query(SUPABASE_BASE);
    // Apply the history on the source as Supabase did, and record it with its SQL.
    for (const [version, name, sql] of HISTORY) {
      await admin.query(`set search_path = "$user", public, extensions; ${sql}`);
      await admin.query("insert into supabase_migrations.schema_migrations values ($1, $2, $3)", [
        version,
        sql === null ? null : [sql],
        name,
      ]);
    }
  } finally {
    await admin.end();
  }
  source = await connectSource(sourceUrl);
  t = await createTestApp();
});

afterAll(async () => {
  await source?.end();
  await t?.close();
  rmSync(project, { recursive: true, force: true });
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  await root.query(`drop database if exists ${sourceDb} with (force)`);
  await root.end();
});

const runProjectMigrations = () => {
  const r = roleNames(t.prefix);
  return migrate({
    url: t.dbUrl,
    ownerRole: r.owner,
    roles: { owner: r.owner, api: r.api, auth: r.auth, service: r.service },
    // platform modules of the test app plus the exported project migrations
    sources: migrationSources(
      {
        modules: new Set(["tenants", "supabase-compat", "secrets", "storage", "functions", "realtime"]),
        LORZ_MIGRATIONS_ROOT: undefined,
      },
      [{ name: "project", migrationsDir: project }],
    ),
  });
};

describe("supabase:schema – export from the migration history", () => {
  it("finds referenced Supabase objects, also quoted", () => {
    const refs = referencedObjects(
      `select "vault"."decrypted_secrets"; perform net.http_post(); x.cron_schedule()`,
    );
    expect(Object.fromEntries([...refs].map(([k, v]) => [k, [...v]]))).toEqual({
      vault: ["decrypted_secrets"],
      net: ["http_post"],
    });
  });

  it("exports the recorded SQL with a compatibility migration", async () => {
    const r = await exportSchema(source);
    expect(r.migrations).toBe(2);
    expect(r.withoutStatements).toEqual([]);
    expect(r.extensions).toEqual(["pgcrypto"]);
    expect(r.files.map((f) => f.file)).toEqual([
      "00000000000000_supabase_compat.sql",
      "20250101000000_core.sql",
      "20250102000000_add_column.sql",
    ]);
    expect(r.stubs).toEqual(
      expect.arrayContaining([
        "vault.decrypted_secrets",
        "net.http_post",
        "cron.job",
        "cron.schedule",
        "storage.buckets",
        "storage.objects",
      ]),
    );
    // the trailing line comment must not swallow the statement terminator
    expect(r.files[1]?.content).toMatch(/-- trailing comment\n;\n$/);
    for (const f of r.files) writeFileSync(join(project, f.file), f.content);
  });

  it("applies on LorzoBase; vault and pg_net stubs fail loudly, pg_cron calls are recorded", async () => {
    const plan = await runProjectMigrations();
    expect(plan.pending.filter((m) => m.module === "app:project").map((m) => m.name)).toEqual([
      "00000000000000_supabase_compat.sql",
      "20250101000000_core.sql",
      "20250102000000_add_column.sql",
    ]);
    const db = t.admin;
    expect((await db.query("select jobname, schedule from cron.job")).rows).toEqual([
      { jobname: "push-dispatch", schedule: "*/10 * * * *" },
    ]);
    await db.query("insert into private.push_config values (true, gen_random_uuid())");
    await expect(db.query("select private.push_secret()")).rejects.toThrow(
      /vault\.decrypted_secrets is not available in LorzoBase – port this code/,
    );
    await expect(db.query("select private.dispatch_push()")).rejects.toThrow(/not available in LorzoBase/);
    // storage helpers keep working; storage tables are compatibility-only
    expect((await db.query("select storage.foldername('a/b/c.jpg') as f")).rows[0].f).toEqual(["a", "b"]);
    expect((await db.query("select id from storage.buckets")).rows).toEqual([{ id: "receipts" }]);
    // extension functions resolve through the Supabase search_path
    expect((await db.query("select extensions.gen_random_bytes(4) is not null as ok")).rows[0].ok).toBe(true);
  });

  it("verifies the schema against the source (and finds drift)", async () => {
    const schemas = await applicationSchemas(source);
    expect(schemas).toEqual(["private", "public"]);
    const exclude = async () => {
      const all = new Set<string>();
      for (const url of [sourceUrl, t.dbUrl]) {
        const c = new pg.Client({ connectionString: url });
        await c.connect();
        for (const r of (await c.query("select nspname from pg_namespace")).rows) all.add(r.nspname);
        await c.end();
      }
      return [...all].filter((s) => !schemas.includes(s));
    };
    const excludeSchema = await exclude();
    expect(await migraDiff(t.dbUrl, readOnlyUrl(sourceUrl), { excludeSchema })).toBe("");
    await t.admin.query("alter table public.households add column drift int");
    expect(await migraDiff(t.dbUrl, readOnlyUrl(sourceUrl), { excludeSchema })).toContain(
      'alter table "public"."households" drop column "drift"',
    );
    await t.admin.query("alter table public.households drop column drift");
  }, 60_000);

  it("marks cron jobs as manual when the called function uses pg_net or vault", async () => {
    const mods = await generateCronFunctions(source);
    expect(mods).toHaveLength(1);
    expect(mods[0]?.manual).toBe(true);
    expect(mods[0]?.content).toContain("uses pg_net/vault (via private.dispatch_push, private.push_secret)");
  });

  it("reports migrations without recorded SQL", async () => {
    const admin = new pg.Client({ connectionString: sourceUrl });
    await admin.connect();
    await admin.query(
      "insert into supabase_migrations.schema_migrations values ('20250103000000', null, 'repaired')",
    );
    await admin.end();
    const r = await exportSchema(source);
    expect(r.withoutStatements).toEqual(["20250103000000"]);
    expect(r.files).toHaveLength(3);
  });
});

describe("migration runner", () => {
  it("refuses a missing platform migrations folder instead of reporting 'up to date'", async () => {
    const r = roleNames(t.prefix);
    await expect(
      migrate({
        url: t.dbUrl,
        ownerRole: r.owner,
        roles: { owner: r.owner, api: r.api, auth: r.auth, service: r.service },
        sources: [{ module: "core", dir: join(project, "does-not-exist") }],
      }),
    ).rejects.toThrow(/migrations of module core not found/);
  });
});
