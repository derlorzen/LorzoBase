import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "@lorzobase/config";
import { createLogger } from "@lorzobase/core";
import { Pools } from "@lorzobase/database";
import { KeyRing, SecretStore } from "@lorzobase/secrets";
import { sortGeneratorMetadata } from "@supabase/postgrest-typegen";
import { generateTypescript } from "@supabase/postgrest-typegen/generation";
import { introspect } from "@supabase/postgrest-typegen/introspection";
import pg from "pg";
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

secrets
  secrets:generate-key           print a new master key entry for LORZ_MASTER_KEYS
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

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err instanceof Error ? err.message : err);
  process.exit(1);
});
