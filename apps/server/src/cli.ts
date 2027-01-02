import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "@lorzobase/config";
import { createLogger } from "@lorzobase/core";
import { Pools } from "@lorzobase/database";
import { generateVapidKeys } from "@lorzobase/notify";
import { KeyRing, SecretStore } from "@lorzobase/secrets";
import {
  analyze,
  applicationSchemas,
  connectSource,
  copyData,
  copyStorage,
  countsOnly,
  type DataApiExport,
  exportSchema,
  generateCronFunctions,
  generateDataApi,
  generateGrants,
  importCronJobs,
  importSecrets,
  importUsers,
  importVault,
  mergeDataApi,
  readOnlyUrl,
  renderReport,
  sampleAnalysis,
  supabaseFetcher,
  targetHasCron,
  targetHasVault,
} from "@lorzobase/supabase-migrator";
import { sortGeneratorMetadata } from "@supabase/postgrest-typegen";
import { generateTypescript } from "@supabase/postgrest-typegen/generation";
import { introspect } from "@supabase/postgrest-typegen/introspection";
import pg from "pg";
import { buildApp } from "./app";
import { dbDiff, migraDiff, writeDiffMigration } from "./db-diff";
import { runBootstrap, runMigrations } from "./lifecycle";
import { resolveModules } from "./project";

const usage = `usage: lorz <command> [options]

project
  init [dir]                     create a project directory (migrations, functions, data-api.json)
  migration:new <name>           create a timestamped migration in $LORZ_PROJECT_DIR/migrations
  gen:types [--schema public]... [--out file]
                                 generate TypeScript types (supabase-js compatible "Database" type)

database
  db:bootstrap                   create roles, lock down privileges (idempotent)
  db:migrate [--dry-run]         apply pending platform and project migrations
  db:status                      list applied / pending migrations
  db:diff [--write <name>] [--shadow-url URL] [--include-internal]
                                 SQL difference between the migration files and the live database
                                 (e.g. table-editor changes); --write saves it as project migration
                                 and marks it applied

supabase migration (the source is only ever opened read-only)
  supabase:migrate --source URL [--api-url https://<ref>.supabase.co] [--confirm-secret-values]
                                 every step in order: analysis, schema, grants, data API, migrate, schema
                                 check, users, data, secrets, cron, files – stops at the first failed check
  supabase:analyze [--sample | --source URL] [--counts-only] [--src DIR] [--functions DIR] [--out report.md] [--json]
                                 compatibility report: automatic / adapter / manual / unsupported
  supabase:schema --source URL [--out-dir DIR] [--force]
                                 project migrations from the migration history Supabase executed
                                 (plus extensions, search_path and stubs for vault/pg_net/pg_cron)
  supabase:verify-schema --source URL [--schema name]...
                                 compare the source schema with DATABASE_URL (tables, columns, types,
                                 constraints, indexes, functions, triggers, policies); exit 2 on differences
  supabase:data-api --source URL [--schema public]... [--out data-api.json]
                                 expose what Supabase's PostgREST exposed (merged into data-api.json)
  supabase:grants --source URL [--schema public]... [--out file.sql]
                                 migration replicating anon/authenticated privileges
  supabase:cron --source URL [--out-dir DIR]
                                 function modules for pg_cron jobs (default $LORZ_PROJECT_DIR/functions)
  supabase:users --source URL [--dry-run] [--allow-conflicts]
                                 import auth.users with ids and password hashes into DATABASE_URL
  supabase:data --source URL [--schema name]... [--exclude table]... [--truncate]
                                 copy table data in FK order, verified by row count and checksum
  supabase:storage --source URL --api-url https://<ref>.supabase.co [--driver local]
                   [--layout personal|tenant] [--bucket name]... [--allow-ownerless]
                                 copy buckets and objects (key: SUPABASE_SERVICE_KEY or --service-key-file)
  supabase:secrets --source URL --confirm-secret-values
                                 re-encrypt Vault secrets into LorzoBase secrets (values are never printed)

backups (pg_dump/pg_restore, stored via BACKUP_DRIVER)
  backup:create                  create, verify and store a database backup
  backup:list                    list backups
  backup:verify <id>             download, check checksum, decrypt and list the archive
  backup:test-restore <id|latest>
                                 restore into a throw-away database and compare row counts and files
  backup:import <uuid|latest>    register a backup from its recovery file (after losing the database)
  backup:restore-files <id>      copy backed-up files back into storage where they are missing
  backup:restore <id> --target URL [--clean] [--overwrite-current]
                                 restore into a database (the live one only with --overwrite-current)

secrets
  secrets:generate-key           print a new master key entry for LORZ_MASTER_KEYS
  push:keys                      print a new VAPID key pair (module notify; optional with LORZ_MASTER_KEYS)
  secrets:rewrap                 re-encrypt all data keys with the active master key (after rotation)`;

const [command, ...rest] = process.argv.slice(2);

function timestamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

function init(dir: string): void {
  const root = resolve(dir);
  for (const d of ["migrations", "functions"]) mkdirSync(join(root, d), { recursive: true });
  const files: Record<string, string> = {
    [`migrations/${timestamp()}_init.sql`]: `-- First migration of your project. Runs as the database owner role.
-- Remember: LorzoBase grants nothing by default. Grant what clients may use explicitly
-- and protect every table with RLS, e.g.:
--
-- create table public.notes (
--   id uuid primary key default gen_random_uuid(),
--   tenant_id uuid not null references lorz.tenants (id) on delete cascade,
--   body text not null,
--   created_at timestamptz not null default now()
-- );
-- alter table public.notes enable row level security;
-- create policy notes_member on public.notes for all to authenticated
--   using (tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])))
--   with check (lorz.has_permission(tenant_id, 'data.write'));
-- grant usage on schema public to authenticated;
-- grant select, insert, update, delete on public.notes to authenticated;
`,
    "data-api.json": `${JSON.stringify({ tables: [], rpc: [] }, null, 2)}\n`,
    "functions/hello.mjs": `/** @type {import("@lorzobase/functions").FunctionDefinition} */
export default {
  name: "hello",
  auth: "public",
  methods: ["GET", "POST"],
  handler: ({ input }) => ({ greeting: \`Hello \${String(input?.name ?? "world").slice(0, 40)}\` }),
};
`,
    "lorz.config.mjs": `// Optional: application modules with extra permissions or routes.
// export default [{ name: "inventory", permissions: ["inventory.write"], routes(app, ctx) { … } }];
export default [];
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    if (existsSync(target)) {
      console.log(`skip   ${rel} (exists)`);
      continue;
    }
    writeFileSync(target, content);
    console.log(`create ${rel}`);
  }
  console.log(`\nSet LORZ_PROJECT_DIR=${root} and run "lorz db:migrate".`);
}

async function main() {
  if (command === "secrets:generate-key") {
    console.log(KeyRing.generate());
    return;
  }
  if (command === "push:keys") {
    const k = generateVapidKeys();
    console.log(`PUSH_VAPID_PUBLIC_KEY=${k.publicKey}\nPUSH_VAPID_PRIVATE_KEY=${k.privateKey}`);
    return;
  }
  if (command === "init") {
    init(rest[0] ?? ".");
    return;
  }
  if (command === "migration:new") {
    const name = rest[0];
    if (!name || !/^[a-z0-9_]{1,60}$/.test(name))
      throw new Error("usage: lorz migration:new <name> (lowercase, digits, _)");
    const dir = process.env.LORZ_PROJECT_DIR;
    if (!dir) throw new Error("LORZ_PROJECT_DIR is not set");
    const target = join(resolve(dir), "migrations", `${timestamp()}_${name}.sql`);
    mkdirSync(join(resolve(dir), "migrations"), { recursive: true });
    writeFileSync(target, `-- ${name}\n`, { flag: "wx" });
    console.log(`created ${target}`);
    return;
  }
  if (command?.startsWith("supabase:")) {
    await supabase(command);
    return;
  }
  if (!command || command === "help" || command === "--help") {
    console.log(usage);
    return;
  }

  const cfg = loadConfig();
  const logger = createLogger({ level: cfg.LOG_LEVEL });
  switch (command) {
    case "db:bootstrap":
      await runBootstrap(cfg, logger);
      break;
    case "db:migrate": {
      const dryRun = rest.includes("--dry-run");
      const plan = await runMigrations(cfg, logger, dryRun, await resolveModules(cfg));
      console.log(
        `${dryRun ? "pending" : "applied"}: ${plan.pending.map((m) => `${m.module}/${m.name}`).join(", ") || "none"}`,
      );
      break;
    }
    case "db:status": {
      const plan = await runMigrations(cfg, logger, true, await resolveModules(cfg));
      console.log(
        `applied: ${plan.applied.length}, pending: ${plan.pending.length}, unknown: ${plan.unknown.length}`,
      );
      for (const m of plan.pending) console.log(`  pending ${m.module}/${m.name}`);
      break;
    }
    case "db:diff": {
      const { values } = parseArgs({
        args: rest,
        options: {
          write: { type: "string" },
          "shadow-url": { type: "string" },
          "include-internal": { type: "boolean", default: false },
        },
      });
      const appModules = await resolveModules(cfg);
      const { sql } = await dbDiff(cfg, logger, {
        shadowUrl: values["shadow-url"],
        includeInternal: values["include-internal"],
        appModules,
      });
      if (!sql) {
        console.log("-- no differences: the live schema matches the migration files");
        break;
      }
      if (!values.write) {
        console.log(sql);
        break;
      }
      if (!cfg.LORZ_PROJECT_DIR) throw new Error("--write needs LORZ_PROJECT_DIR");
      const file = await writeDiffMigration(cfg, sql, values.write, {
        dir: cfg.LORZ_PROJECT_DIR,
        module: "app:project",
      });
      console.log(`written and marked as applied: ${file}`);
      break;
    }
    case "gen:types": {
      const { values } = parseArgs({
        args: rest,
        options: { schema: { type: "string", multiple: true }, out: { type: "string" } },
      });
      const client = new pg.Client({ connectionString: cfg.DATABASE_URL, application_name: "lorz-typegen" });
      await client.connect();
      try {
        const metadata = await introspect(client, { includedSchemas: values.schema ?? ["public"] });
        const types = await generateTypescript(sortGeneratorMetadata(metadata), {
          postgrestVersion: "12",
          format: async (code) => code,
        });
        if (values.out) {
          writeFileSync(values.out, types);
          console.log(`wrote ${values.out}`);
        } else {
          process.stdout.write(types);
        }
      } finally {
        await client.end();
      }
      break;
    }
    case "backup:create":
    case "backup:list":
    case "backup:verify":
    case "backup:test-restore":
    case "backup:import":
    case "backup:restore-files":
    case "backup:restore": {
      const lorz = await buildApp(cfg, { logger: createLogger({ level: "warn" }) });
      try {
        if (!lorz.backups) throw new Error(`backup driver "${cfg.BACKUP_DRIVER}" is not configured`);
        if (command === "backup:create") {
          const b = await lorz.backups.create("cli");
          const f = b.files
            ? `, ${b.files.objects} files (${b.files.copied} new${b.files.missing ? `, ${b.files.missing} missing` : ""})`
            : "";
          console.log(
            `ok ${b.id} ${b.size} bytes, ${b.entries} entries${b.encryption ? ", encrypted" : ""}${f}`,
          );
        } else if (command === "backup:list") {
          for (const b of await lorz.backups.list(100)) {
            console.log(
              `${b.id}  ${b.status.padEnd(7)} ${b.started_at.toISOString()}  ${b.size ?? "-"} B  ${b.trigger}${b.error ? `  ${b.error}` : ""}`,
            );
          }
        } else {
          const { values, positionals } = parseArgs({
            args: rest,
            allowPositionals: true,
            options: {
              target: { type: "string" },
              clean: { type: "boolean" },
              "overwrite-current": { type: "boolean" },
            },
          });
          const id = positionals[0];
          if (!id) throw new Error(`usage: lorz ${command} <id>`);
          if (command === "backup:import") {
            const b = await lorz.backups.importBackup(id);
            console.log(`imported ${b.id} from ${b.started_at.toISOString()}, ${b.size} bytes`);
          } else if (command === "backup:verify") {
            const r = await lorz.backups.verify(id);
            console.log(`verified: ${r.entries} entries, checksum ok`);
          } else if (command === "backup:test-restore") {
            const r = id === "latest" ? await lorz.backups.testLatest() : await lorz.backups.testRestore(id);
            if (!r) throw new Error("no successful backup yet");
            console.log(
              `${r.ok ? "ok" : "FAILED"}: ${r.tables} tables, ${r.rows} rows, ${r.files.checked} files checked in ${r.durationMs} ms`,
            );
            for (const m of r.mismatches)
              console.log(`  ${m.table}: expected ${m.expected}, got ${m.actual ?? "missing"}`);
            for (const f of r.files.failed) console.log(`  file ${f}: unreadable or changed`);
            if (r.error) console.log(`  ${r.error}`);
            if (!r.ok) process.exitCode = 1;
          } else if (command === "backup:restore-files") {
            const r = await lorz.backups.restoreFiles(id);
            console.log(
              `files: ${r.restored} restored, ${r.present} already present, ${r.failed.length} failed`,
            );
            if (r.failed.length) process.exitCode = 1;
          } else {
            if (!values.target) throw new Error("--target <postgres url> is required");
            await lorz.backups.restore(id, values.target, {
              clean: values.clean,
              allowCurrent: values["overwrite-current"],
            });
            console.log("restored");
          }
        }
      } finally {
        await lorz.close();
      }
      break;
    }
    case "secrets:rewrap": {
      if (!cfg.LORZ_MASTER_KEYS) throw new Error("LORZ_MASTER_KEYS is not set");
      const pools = new Pools(cfg, logger, cfg.dbRolePrefix);
      try {
        const n = await new SecretStore(pools.get("service"), new KeyRing(cfg.LORZ_MASTER_KEYS)).rewrapAll();
        console.log(`re-wrapped ${n} secret version(s)`);
      } finally {
        await pools.close();
      }
      break;
    }
    default:
      console.log(usage);
      process.exit(1);
  }
}

async function supabase(cmd: string): Promise<void> {
  const { values } = parseArgs({
    args: rest,
    options: {
      source: { type: "string" },
      src: { type: "string" },
      functions: { type: "string" },
      out: { type: "string" },
      "out-dir": { type: "string" },
      force: { type: "boolean" },
      json: { type: "boolean" },
      sample: { type: "boolean" },
      "counts-only": { type: "boolean" },
      schema: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
      truncate: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "allow-conflicts": { type: "boolean" },
      "api-url": { type: "string" },
      "service-key-file": { type: "string" },
      driver: { type: "string" },
      layout: { type: "string" },
      "allow-ownerless": { type: "boolean" },
      bucket: { type: "string", multiple: true },
      "confirm-secret-values": { type: "boolean" },
    },
  });
  if ((values.sample || values["counts-only"]) && cmd !== "supabase:analyze")
    throw new Error("--sample and --counts-only require supabase:analyze");
  const outputAnalysis = (report: Awaited<ReturnType<typeof analyze>>) => {
    const text = values["counts-only"]
      ? JSON.stringify(countsOnly(report), null, 2)
      : values.json
        ? JSON.stringify(report, null, 2)
        : renderReport(report, values.src);
    if (values.out) writeFileSync(values.out, text, { mode: 0o600 });
    else process.stdout.write(text + "\n");
  };
  if (values.sample) return outputAnalysis(sampleAnalysis());
  const url = values.source ?? process.env.SUPABASE_DB_URL;
  if (!url) throw new Error("--source <postgres url> (or SUPABASE_DB_URL) is required");
  const source = await connectSource(url);
  // Default: every schema the application created (public, private, …), not only public.
  const schemas = values.schema ?? (await applicationSchemas(source));
  let target: pg.Client | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const openLorz = async () => {
    const cfg = loadConfig();
    app = await buildApp(cfg, { logger: createLogger({ level: "warn" }) });
    return app;
  };
  const openTarget = async () => {
    const cfg = loadConfig();
    target = new pg.Client({ connectionString: cfg.DATABASE_URL, application_name: "lorz-supabase-import" });
    await target.connect();
    return target;
  };
  try {
    switch (cmd) {
      case "supabase:migrate": {
        // Every step of the move in order; stops at the first step that does not verify.
        const cfg = loadConfig();
        const project = process.env.LORZ_PROJECT_DIR;
        if (!project) throw new Error("LORZ_PROJECT_DIR is required (migrations, data-api.json, report)");
        if (!cfg.modules.has("supabase-db"))
          throw new Error(
            "enable the module supabase-db first (LORZ_MODULES=…,supabase-db): it runs Supabase SQL (pg_net, pg_cron, Vault, auth.users triggers) unchanged",
          );
        const migrations = join(project, "migrations");
        console.error(
          "supabase:migrate reproduces the Supabase project in this LorzoBase database: application tables are aligned to the source (the source is only read).",
        );
        const run = (step: string, args: string[] = []) => {
          console.error(`\n=== ${step} ===`);
          const r = spawnSync(
            process.execPath,
            [...process.execArgv, process.argv[1] as string, step, ...args],
            {
              stdio: "inherit",
              env: { ...process.env, SUPABASE_DB_URL: url },
            },
          );
          return r.status === 0;
        };
        const steps: [string, () => boolean][] = [
          ["analysis", () => run("supabase:analyze", ["--out", join(project, "supabase-report.md")])],
          [
            "schema",
            () =>
              existsSync(migrations) && readdirSync(migrations).some((f) => f.endsWith(".sql"))
                ? (console.error("\n=== supabase:schema ===\nmigrations already exported – kept"), true)
                : run("supabase:schema"),
          ],
          [
            "grants",
            () => {
              const file = join(migrations, "99999999999999_supabase_grants.sql");
              return existsSync(file) ? true : run("supabase:grants", ["--out", file]);
            },
          ],
          ["data API", () => run("supabase:data-api")],
          ["migrate", () => run("db:migrate")],
          ["schema check", () => run("supabase:verify-schema")],
          ["users", () => run("supabase:users")],
          // The move reproduces the source: differing target rows (e.g. seeds written by the
          // migrations themselves) are aligned to the source, rows with a key updated in place.
          ["data", () => run("supabase:data", ["--truncate"])],
          [
            "secrets",
            () =>
              values["confirm-secret-values"]
                ? run("supabase:secrets", ["--confirm-secret-values"])
                : (console.error(
                    "\n=== supabase:secrets ===\nskipped: pass --confirm-secret-values to copy Vault values",
                  ),
                  true),
          ],
          ["cron", () => run("supabase:cron")],
          [
            "files",
            () =>
              values["api-url"]
                ? run("supabase:storage", [
                    "--api-url",
                    values["api-url"],
                    ...(values["service-key-file"] ? ["--service-key-file", values["service-key-file"]] : []),
                  ])
                : (console.error(
                    "\n=== supabase:storage ===\nskipped: pass --api-url (and SUPABASE_SERVICE_KEY) to copy files",
                  ),
                  true),
          ],
        ];
        const done: string[] = [];
        for (const [name, step] of steps) {
          if (!step()) {
            console.error(
              `\nSTOPPED at "${name}" – fix the reported problem and run supabase:migrate again (finished steps are skipped or verified as unchanged).`,
            );
            process.exitCode = 2;
            break;
          }
          done.push(name);
        }
        if (!process.exitCode) {
          const ref =
            /db\.([a-z0-9]{20})\.supabase\.co/.exec(url)?.[1] ??
            /postgres\.([a-z0-9]{20})[:@]/.exec(url)?.[1];
          const api = values["api-url"] ?? (ref ? `https://${ref}.supabase.co` : "https://<ref>.supabase.co");
          console.error(
            `\nAll steps verified: ${done.join(", ")}.\nSettings for LorzoBase (then switch the app's Supabase URL to LorzoBase):`,
          );
          console.error(
            [
              `  LORZ_MODULES=…,supabase-db`,
              `  SUPABASE_PROJECT_URL=${api}`,
              `  COMPAT_JWT_ISSUER=${api}/auth/v1`,
              "  COMPAT_PUBLISHABLE_KEY=<the project's anon / publishable key>",
              "  COMPAT_SERVICE_ROLE_KEYS=<new random key>,<the project's service_role key>",
              "  LORZ_EDGE_FUNCTIONS_DIR=<your supabase/functions folder> (with its .env for function secrets)",
              "  COMPAT_SITE_URL=<Site URL from Supabase: Authentication → URL Configuration>",
              "  COMPAT_REDIRECT_URLS=<Redirect URLs from the same page, comma-separated>",
            ].join("\n"),
          );
        }
        break;
      }
      case "supabase:analyze": {
        const report = await analyze(source, { srcDir: values.src, functionsDir: values.functions });
        outputAnalysis(report);
        const s = report.summary;
        console.error(
          `auto ${s.auto} · adapter ${s.adapter} · manual ${s.manual} · unsupported ${s.unsupported}`,
        );
        break;
      }
      case "supabase:schema": {
        const dir =
          values["out-dir"] ??
          (process.env.LORZ_PROJECT_DIR ? join(process.env.LORZ_PROJECT_DIR, "migrations") : undefined);
        if (!dir) throw new Error("--out-dir or LORZ_PROJECT_DIR is required");
        const r = await exportSchema(source);
        mkdirSync(dir, { recursive: true });
        for (const f of r.files) {
          writeFileSync(join(dir, f.file), f.content, { flag: values.force ? "w" : "wx" });
          console.log(`created ${join(dir, f.file)}`);
        }
        console.error(
          `${r.files.length - 1} of ${r.migrations} migrations exported; extensions: ${r.extensions.join(", ") || "none"}`,
        );
        if (r.skippedExtensions.length)
          console.error(`not created (replaced or unavailable): ${r.skippedExtensions.join(", ")}`);
        if (r.stubs.length)
          console.error(`stubs (must be ported, see supabase:analyze): ${r.stubs.join(", ")}`);
        if (r.withoutStatements.length) {
          console.error(
            `INCOMPLETE: ${r.withoutStatements.length} migrations have no recorded SQL (${r.withoutStatements.join(", ")}) – add them from your repository`,
          );
          process.exitCode = 2;
        }
        console.error("next: lorz db:migrate, then lorz supabase:verify-schema");
        break;
      }
      case "supabase:verify-schema": {
        const cfg = loadConfig();
        const all = new Set<string>();
        for (const db of [source, await openTarget()])
          for (const r of (await db.query<{ s: string }>("select nspname as s from pg_namespace")).rows)
            all.add(r.s);
        const sourceUrl = readOnlyUrl(url);
        // migra prints the SQL that turns the target into the source: empty = identical.
        const raw = await migraDiff(cfg.DATABASE_URL, sourceUrl, {
          excludeSchema: [...all].filter((s) => !schemas.includes(s)),
        });
        // Supabase extensions LorzoBase replaces on purpose (stubs, jobs, secrets) are not drift.
        const replaced =
          /^create extension if not exists "(pg_net|pg_cron|supabase_vault|pgsodium|pg_graphql|pgjwt|pg_stat_statements|pg_stat_monitor|index_advisor|hypopg|wrappers)"/i;
        const lines = raw.split("\n");
        const skipped = lines.filter((l) => replaced.test(l.trim()));
        const diff = lines
          .filter((l) => !replaced.test(l.trim()))
          .join("\n")
          .trim();
        if (skipped.length)
          console.error(
            `ignored (replaced by LorzoBase): ${skipped.map((l) => l.match(/"([^"]+)"/)?.[1]).join(", ")}`,
          );
        if (diff) {
          process.stdout.write(`${diff}\n`);
          console.error(
            `schema DIFFERS from the source in ${schemas.join(", ")} – SQL above would align the target`,
          );
          process.exitCode = 2;
        } else console.error(`schema identical to the source (${schemas.join(", ")})`);
        break;
      }
      case "supabase:data-api": {
        const file =
          values.out ??
          (process.env.LORZ_PROJECT_DIR ? join(process.env.LORZ_PROJECT_DIR, "data-api.json") : undefined);
        if (!file) throw new Error("--out or LORZ_PROJECT_DIR is required");
        const generated = await generateDataApi(source, values.schema ?? ["public"]);
        const existing = existsSync(file)
          ? (JSON.parse(readFileSync(file, "utf8")) as Partial<DataApiExport>)
          : null;
        const merged = mergeDataApi(existing, generated);
        writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`);
        console.error(
          `${file}: ${merged.tables.length} tables, ${merged.rpc.length} functions exposed (grants and RLS still apply)`,
        );
        break;
      }
      case "supabase:grants": {
        const sql = await generateGrants(source, schemas);
        if (values.out) writeFileSync(values.out, sql);
        else process.stdout.write(sql);
        break;
      }
      case "supabase:cron": {
        const tgt = await openTarget();
        if (await targetHasCron(tgt)) {
          // Module supabase-db: jobs run unchanged in its pg_cron compatibility.
          const r = await importCronJobs(source, tgt);
          for (const j of r.jobs)
            console.log(
              `${j.status.padEnd(10)} ${j.name} (${j.schedule})${j.detail ? `  (${j.detail})` : ""}`,
            );
          if (!r.ok) process.exitCode = 2;
          break;
        }
        const dir =
          values["out-dir"] ??
          (process.env.LORZ_PROJECT_DIR ? join(process.env.LORZ_PROJECT_DIR, "functions") : undefined);
        if (!dir) throw new Error("--out-dir or LORZ_PROJECT_DIR is required");
        mkdirSync(dir, { recursive: true });
        for (const m of await generateCronFunctions(source)) {
          writeFileSync(join(dir, m.file), m.content, { flag: "wx" });
          console.log(`${m.manual ? "MANUAL " : "created"} ${join(dir, m.file)}`);
        }
        break;
      }
      case "supabase:users": {
        const r = await importUsers(source, await openTarget(), {
          dryRun: values["dry-run"],
          allowConflicts: values["allow-conflicts"],
        });
        console.log(JSON.stringify(r, null, 2));
        if (!r.verified || (r.conflicts.length && !values["allow-conflicts"])) {
          console.error("NOT imported: verification failed or conflicts found – nothing was committed");
          process.exitCode = 2;
        } else if (values["dry-run"]) console.error("dry run – nothing was committed");
        break;
      }
      case "supabase:data": {
        const r = await copyData(source, await openTarget(), {
          schemas,
          exclude: values.exclude,
          truncate: values.truncate,
          onTable: (t) =>
            console.log(
              `${t.status.padEnd(14)} ${t.table} ${t.sourceRows}→${t.targetRows}${t.detail ? `  (${t.detail})` : ""}`,
            ),
        });
        if (r.cycles.length)
          console.error(`cyclic foreign keys (copied last, check manually): ${r.cycles.join(", ")}`);
        if (!r.ok) {
          console.error("data copy INCOMPLETE – see failed tables above");
          process.exitCode = 2;
        } else console.error(`verified ${r.tables.length} tables (row count + checksum)`);
        break;
      }
      case "supabase:storage": {
        const key = values["service-key-file"]
          ? readFileSync(values["service-key-file"], "utf8").trim()
          : process.env.SUPABASE_SERVICE_KEY;
        if (!values["api-url"] || !key)
          throw new Error("--api-url and SUPABASE_SERVICE_KEY / --service-key-file are required");
        const layout = values.layout ?? "personal";
        if (layout !== "personal" && layout !== "tenant")
          throw new Error("--layout must be personal or tenant");
        const lorz = await openLorz();
        if (!lorz.storage) throw new Error("the storage module is not enabled (LORZ_MODULES)");
        const r = await copyStorage(source, lorz.storage, supabaseFetcher(values["api-url"], key), {
          driver: values.driver ?? "local",
          layout,
          allowOwnerless: values["allow-ownerless"] ?? false,
          ...(values.bucket ? { buckets: values.bucket } : {}),
          onObject: (o) =>
            console.log(
              `${o.status.padEnd(16)} ${o.bucket}/${o.name} ${o.bytes}B${o.detail ? `  (${o.detail})` : ""}`,
            ),
        });
        for (const b of r.buckets) console.error(`bucket ${b.name}${b.created ? " created" : " exists"}`);
        if (!r.ok) {
          console.error("storage copy INCOMPLETE – see failed objects above");
          process.exitCode = 2;
        } else console.error(`verified ${r.objects.length} objects (size + SHA-256)`);
        break;
      }
      case "supabase:secrets": {
        if (!values["confirm-secret-values"])
          throw new Error("this reads decrypted Vault values from the source: pass --confirm-secret-values");
        // With the module supabase-db, Vault stays Vault (same ids); otherwise LorzoBase secrets.
        const tgt = await openTarget();
        const r = (await targetHasVault(tgt))
          ? await importVault(source, tgt)
          : await (async () => {
              const lorz = await openLorz();
              if (!lorz.secrets)
                throw new Error("the secrets module is not enabled (LORZ_MODULES, LORZ_MASTER_KEYS)");
              return importSecrets(source, lorz.secrets);
            })();
        for (const x of r.secrets)
          console.log(
            `${x.status.padEnd(10)} ${x.source} (vault id ${x.id}) → ${x.target}${x.detail ? `  (${x.detail})` : ""}`,
          );
        if (!r.ok) process.exitCode = 2;
        break;
      }
      default:
        console.log(usage);
        process.exitCode = 1;
    }
  } finally {
    await source.end();
    await target?.end();
    await app?.close();
  }
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err instanceof Error ? err.message : err);
  process.exit(1);
});
