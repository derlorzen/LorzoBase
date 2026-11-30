import type pg from "pg";
import { hasRelation } from "./source";

/**
 * Schema export from the migration history Supabase recorded while applying it
 * (supabase_migrations.schema_migrations.statements). That history is what really ran
 * on the source – repositories often differ (squashed baselines, edited files,
 * migrations applied from the dashboard or an MCP client).
 */

/** Supabase-only schemas whose objects LorzoBase replaces; referenced objects get stubs. */
const STUB_SCHEMAS = ["vault", "net", "cron", "pgsodium", "storage"] as const;

/** Pure helpers copied verbatim (they only parse object names). */
const STORAGE_HELPERS = new Set(["foldername", "filename", "extension"]);

/** Extensions LorzoBase targets can create (trusted or shipped with PostgreSQL). */
const PORTABLE_EXTENSIONS = new Set([
  "pgcrypto",
  "uuid-ossp",
  "citext",
  "pg_trgm",
  "unaccent",
  "btree_gin",
  "btree_gist",
  "hstore",
  "ltree",
  "fuzzystrmatch",
  "intarray",
  "tablefunc",
  "cube",
  "earthdistance",
  "isn",
  "seg",
  "tcn",
]);

export interface SchemaFile {
  file: string;
  content: string;
}

export interface SchemaExport {
  files: SchemaFile[];
  /** Migrations found in the history. */
  migrations: number;
  /** Versions recorded without SQL (e.g. repaired with `supabase migration repair`). */
  withoutStatements: string[];
  /** Extensions created in the compatibility migration. */
  extensions: string[];
  /** Source extensions that are not created (replaced by LorzoBase or unavailable). */
  skippedExtensions: string[];
  /** Supabase objects replaced by stubs: calling them fails loudly ("port this code"). */
  stubs: string[];
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const fileName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "migration";

/** Names like `vault.decrypted_secrets` referenced in SQL text. */
export function referencedObjects(sql: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const re = new RegExp(`(?<![\\w$])"?(${STUB_SCHEMAS.join("|")})"?\\s*\\.\\s*"?([a-z_][a-z0-9_]*)"?`, "gi");
  for (const m of sql.matchAll(re)) {
    const schema = (m[1] as string).toLowerCase();
    const name = (m[2] as string).toLowerCase();
    if (!out.has(schema)) out.set(schema, new Set());
    out.get(schema)?.add(name);
  }
  return out;
}

async function stubSql(
  db: pg.ClientBase,
  refs: Map<string, Set<string>>,
): Promise<{ sql: string[]; stubs: string[] }> {
  const sql: string[] = [];
  const stubs: string[] = [];
  for (const [schema, names] of refs) {
    const list = [...names];
    const fns = (
      await db.query<{ name: string; args: string; result: string; kind: string; result_type: number }>(
        `select p.proname as name, pg_get_function_arguments(p.oid) as args,
                pg_get_function_result(p.oid) as result, p.prokind::text as kind, p.prorettype::int as result_type
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = $1 and p.proname = any($2) order by 1, 2`,
        [schema, list],
      )
    ).rows;
    const rels = (
      await db.query<{ name: string; cols: string }>(
        `select c.relname as name,
                string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' order by a.attnum) as cols
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
         where n.nspname = $1 and c.relname = any($2) and c.relkind in ('r','v','m','p','f')
         group by c.relname order by 1`,
        [schema, list],
      )
    ).rows;
    // Composite / enum types of this schema used by the referenced functions or columns.
    const types = (
      await db.query<{ name: string; kind: string; def: string }>(
        `select t.typname as name, t.typtype::text as kind,
                case t.typtype
                  when 'c' then (select string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' order by a.attnum)
                                 from pg_attribute a where a.attrelid = t.typrelid and a.attnum > 0 and not a.attisdropped)
                  when 'e' then (select string_agg(quote_literal(e.enumlabel), ', ' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid)
                end as def
         from pg_type t join pg_namespace n on n.oid = t.typnamespace
         where n.nspname = $1 and t.typtype in ('c','e')
           and (t.oid in (select p.prorettype from pg_proc p where p.pronamespace = n.oid and p.proname = any($2))
                or t.oid in (select unnest(p.proargtypes) from pg_proc p where p.pronamespace = n.oid and p.proname = any($2))
                or t.oid in (select a.atttypid from pg_attribute a join pg_class c on c.oid = a.attrelid
                             where c.relnamespace = n.oid and c.relname = any($2) and a.attnum > 0)
                or t.typname = any($2))
           and not exists (select 1 from pg_class c where c.oid = t.typrelid and c.relkind <> 'c')
         order by 1`,
        [schema, list],
      )
    ).rows;
    if (!fns.length && !rels.length && !types.length) continue;
    const s = ident(schema);
    sql.push(`create schema if not exists ${s};`);
    const start = sql.length;
    for (const t of types) {
      sql.push(
        `do $lorz$ begin create type ${s}.${ident(t.name)} as ${t.kind === "c" ? `(${t.def})` : `enum (${t.def})`}; exception when duplicate_object then null; end $lorz$;`,
      );
    }
    if (schema === "storage") {
      // LorzoBase keeps files in lorz.storage_objects (lorz supabase:storage copies them). Empty
      // tables with the Supabase columns let migrations create buckets and policies; those
      // policies have no effect – map them to LorzoBase bucket rules (see supabase:analyze).
      const tables = (
        await db.query<{ name: string; cols: string }>(
          `select c.relname as name,
                  string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' order by a.attnum)
                  || coalesce((select ', ' || string_agg(pg_get_constraintdef(k.oid), ', ' order by k.conname)
                               from pg_constraint k where k.conrelid = c.oid and k.contype in ('p','u')), '') as cols
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
           where n.nspname = 'storage' and c.relname = any($1) and c.relkind in ('r','p')
           group by c.oid, c.relname order by 1`,
          [list],
        )
      ).rows;
      for (const t of tables) {
        sql.push(
          `create table if not exists storage.${ident(t.name)} (${t.cols});`,
          `comment on table storage.${ident(t.name)} is 'LorzoBase: Supabase compatibility only, not used. Files live in lorz.storage_objects (lorz supabase:storage).';`,
        );
        stubs.push(`storage.${t.name}`);
      }
      const helpers = (
        await db.query<{ name: string; def: string }>(
          `select p.proname as name, pg_get_functiondef(p.oid) as def from pg_proc p
           where p.pronamespace = 'storage'::regnamespace and p.proname = any($1) and p.prokind = 'f'`,
          [list.filter((n) => STORAGE_HELPERS.has(n))],
        )
      ).rows;
      for (const h of helpers) sql.push(`${h.def.trim()};`);
      // Other storage functions are stubs like vault/pg_net below.
      const other = fns.filter((f) => !STORAGE_HELPERS.has(f.name));
      fns.length = 0;
      fns.push(...other);
      rels.length = 0;
    }
    if (schema === "cron") {
      // pg_cron jobs are converted to LorzoBase functions (lorz supabase:cron). Migrations that
      // (un)schedule jobs keep working: jobs are recorded here, never executed, with a warning.
      sql.push(
        `create table if not exists cron.job (jobid bigserial primary key, schedule text not null, command text not null,
  nodename text not null default 'localhost', nodeport int not null default 5432, database text not null default current_database(),
  username text not null default current_user, active boolean not null default true, jobname text unique);`,
        `comment on table cron.job is 'LorzoBase: pg_cron is not available. Jobs listed here are NOT executed – convert them with lorz supabase:cron.';`,
        `create or replace function cron.schedule(job_name text, schedule text, command text) returns bigint language plpgsql as $lorz$
declare id bigint;
begin
  raise warning 'pg_cron is not available in LorzoBase: job "%" is recorded but not executed – use lorz supabase:cron', job_name;
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
    on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid into id;
  return id;
end $lorz$;`,
        `create or replace function cron.schedule(schedule text, command text) returns bigint language plpgsql as $lorz$
declare id bigint;
begin
  raise warning 'pg_cron is not available in LorzoBase: job is recorded but not executed – use lorz supabase:cron';
  insert into cron.job (schedule, command) values (schedule, command) returning jobid into id;
  return id;
end $lorz$;`,
        `create or replace function cron.unschedule(job_id bigint) returns boolean language sql as $lorz$ with d as (delete from cron.job where jobid = job_id returning 1) select exists (select 1 from d) $lorz$;`,
        `create or replace function cron.unschedule(job_name text) returns boolean language sql as $lorz$ with d as (delete from cron.job where jobname = job_name returning 1) select exists (select 1 from d) $lorz$;`,
      );
      stubs.push("cron.job", "cron.schedule", "cron.unschedule");
      guardModuleSchema(sql, schema, start);
      continue;
    }
    sql.push(
      `create or replace function ${s}."_lorz_unavailable"(object text) returns boolean language plpgsql volatile as $lorz$
begin
  raise exception '% is not available in LorzoBase – port this code (see lorz supabase:analyze)', object using errcode = '0A000';
end $lorz$;`,
      // Views read from a set-returning function: the planner cannot skip a function scan
      // (a constant-row view would be optimized away by "where id = …" and return nothing).
      `create or replace function ${s}."_lorz_unavailable_rows"(object text) returns setof record language plpgsql volatile as $lorz$
begin
  perform ${s}."_lorz_unavailable"(object);
end $lorz$;`,
    );
    for (const r of rels) {
      const q = `${schema}.${r.name}`;
      sql.push(
        `create or replace view ${s}.${ident(r.name)} as select * from ${s}."_lorz_unavailable_rows"(${lit(q)}) as t(${r.cols});`,
      );
      stubs.push(q);
    }
    for (const f of fns) {
      if (f.kind !== "f") continue;
      const q = `${schema}.${f.name}`;
      const ret =
        f.result === "void" ||
        f.result.startsWith("TABLE(") ||
        f.result.startsWith("SETOF ") ||
        /\bOUT\b/.test(f.args)
          ? "return;"
          : "return null;";
      sql.push(
        `create or replace function ${s}.${ident(f.name)}(${f.args}) returns ${f.result} language plpgsql volatile as $lorz$
begin
  perform ${s}."_lorz_unavailable"(${lit(q)});
  ${ret}
end $lorz$;`,
      );
      if (!stubs.includes(q)) stubs.push(q);
    }
    guardModuleSchema(sql, schema, start);
  }
  return { sql, stubs };
}

/** Schemas the opt-in module supabase-db implements for real (marked by a schema comment). */
export const SUPABASE_DB_SCHEMAS = new Set(["net", "cron", "vault"]);
export const SUPABASE_DB_MARKER = "lorzobase:supabase-db";

/**
 * Stubs for net/cron/vault only apply when the target does not run the module supabase-db:
 * with it, these schemas are the real implementation and must not be overwritten. The same
 * export therefore works for targets with and without the module.
 */
function guardModuleSchema(sql: string[], schema: string, start: number): void {
  if (!SUPABASE_DB_SCHEMAS.has(schema) || sql.length === start) return;
  const statements = sql.splice(start, sql.length - start);
  sql.push(
    [
      "do $lorz_guard$ begin",
      `  if coalesce(obj_description(to_regnamespace(${lit(schema)}), 'pg_namespace'), '') <> ${lit(SUPABASE_DB_MARKER)} then`,
      ...statements.map((stmt) => `    execute $lorz_stmt$${stmt}$lorz_stmt$;`),
      "  end if;",
      "end $lorz_guard$;",
    ].join("\n"),
  );
}

/**
 * Builds project migrations that reproduce the source schema:
 *
 * - `00000000000000_supabase_compat.sql`: the `extensions` schema with the portable extensions
 *   the source uses, the Supabase search_path, and stubs for referenced vault/pg_net/pg_cron
 *   objects (calling a vault or pg_net stub raises "port this code"; pg_cron calls are recorded).
 * - one file per entry of the migration history with the SQL Supabase executed.
 *
 * Read-only on the source.
 */
export async function exportSchema(db: pg.ClientBase): Promise<SchemaExport> {
  if (!(await hasRelation(db, "supabase_migrations.schema_migrations")))
    throw new Error("supabase_migrations.schema_migrations not found – no migration history to export");
  const history = (
    await db.query<{ version: string; name: string | null; statements: string[] | null }>(
      `select version, (to_jsonb(m) ->> 'name') as name,
              case when jsonb_typeof(to_jsonb(m) -> 'statements') = 'array'
                   then (select array_agg(x) from jsonb_array_elements_text(to_jsonb(m) -> 'statements') x) end as statements
       from supabase_migrations.schema_migrations m order by version`,
    )
  ).rows;
  const withoutStatements = history.filter((h) => !h.statements?.length).map((h) => h.version);

  const appFunctions = (
    await db.query<{ src: string }>(
      `select string_agg(p.prosrc, E'\\n') as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname not in ('pg_catalog','information_schema','auth','storage','realtime','extensions','graphql','graphql_public',
                               'vault','net','cron','pgsodium','pgsodium_masks','supabase_functions','supabase_migrations','pgbouncer','_realtime','_analytics')
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
    )
  ).rows[0]?.src;
  const allSql = [...history.flatMap((h) => h.statements ?? []), appFunctions ?? ""].join("\n");
  const { sql: stubs, stubs: stubNames } = await stubSql(db, referencedObjects(allSql));

  const exts = (
    await db.query<{ name: string; schema: string }>(
      "select e.extname as name, n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace order by 1",
    )
  ).rows;
  const portable = exts.filter((e) => PORTABLE_EXTENSIONS.has(e.name));
  const skipped = exts
    .filter((e) => !PORTABLE_EXTENSIONS.has(e.name) && e.name !== "plpgsql")
    .map((e) => e.name);

  const compat = [
    "-- Generated by `lorz supabase:schema`: Supabase compatibility for the migrations below.",
    "create schema if not exists extensions;",
    "grant usage on schema extensions to anon, authenticated, service_role;",
    ...portable.map(
      (e) =>
        `create extension if not exists ${ident(e.name)} with schema ${ident(e.schema === "public" ? "public" : "extensions")};`,
    ),
    '-- Supabase resolves extension functions through the search_path ("$user", public, extensions).',
    `do $lorz$ begin execute format('alter database %I set search_path = "$user", public, extensions', current_database()); end $lorz$;`,
    'set local search_path = "$user", public, extensions;',
    ...(skipped.length
      ? [`-- Not created (replaced by LorzoBase or unavailable): ${skipped.join(", ")}`]
      : []),
    ...(stubs.length
      ? [
          "",
          "-- Stubs for Supabase objects the schema references. vault/pg_net: calling them raises",
          '-- "not available in LorzoBase – port this code". pg_cron: jobs are recorded, not executed.',
          ...stubs,
        ]
      : []),
    "",
  ].join("\n");

  const files: SchemaFile[] = [{ file: "00000000000000_supabase_compat.sql", content: compat }];
  for (const h of history) {
    if (!h.statements?.length) continue;
    const body = h.statements.map((s) => s.trim().replace(/;\s*$/, "")).filter(Boolean);
    files.push({
      file: `${h.version}_${fileName(h.name ?? "migration")}.sql`,
      // "\n;\n": a statement may end with a line comment that would swallow a trailing semicolon.
      content: `-- Supabase migration ${h.version}${h.name ? ` (${h.name})` : ""}, exported from the source history.\nset local search_path = "$user", public, extensions;\n${body.join("\n;\n")}\n;\n`,
    });
  }
  return {
    files,
    migrations: history.length,
    withoutStatements,
    extensions: portable.map((e) => e.name),
    skippedExtensions: skipped,
    stubs: stubNames,
  };
}
