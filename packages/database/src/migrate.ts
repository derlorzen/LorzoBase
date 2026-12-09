import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Logger, sha256Hex } from "@lorzobase/core";
import pg from "pg";
import { quoteIdent } from "./roles";

export interface MigrationSource {
  module: string;
  dir: string;
  /**
   * Files of this module that need another, currently disabled module. They stay pending
   * (not recorded) and run once that module is enabled.
   */
  skip?: readonly string[];
}

export interface Migration {
  module: string;
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationPlan {
  pending: Migration[];
  applied: { module: string; name: string }[];
  /** Applied in the database but unknown to this code version (newer DB than code). */
  unknown: { module: string; name: string }[];
}

/** "0001_name.sql" (modules) or "20260820060251_name.sql" (Supabase-style timestamps in projects). */
const FILE_RE = /^\d{4,14}_[A-Za-z0-9_-]+\.sql$/;
/** Advisory lock key: hashtext('lorzobase:migrations') – constant across instances. */
const LOCK_KEY = 0x4c6f727a;

export function loadMigrations(sources: readonly MigrationSource[]): Migration[] {
  const out: Migration[] = [];
  for (const src of sources) {
    let files: string[];
    try {
      files = readdirSync(src.dir).filter((f) => f.endsWith(".sql"));
    } catch (err) {
      // Application modules may have no migrations folder; a missing platform folder means a
      // broken installation (e.g. LORZ_MIGRATIONS_ROOT wrong) and must not look like "up to date".
      if (src.module.startsWith("app:") && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(
        `migrations of module ${src.module} not found at ${src.dir} (check LORZ_MIGRATIONS_ROOT): ${(err as Error).message.split("\n")[0]}`,
      );
    }
    for (const f of files.sort()) {
      if (src.skip?.includes(f)) continue;
      if (!FILE_RE.test(f))
        throw new Error(`invalid migration file name ${src.module}/${f} (expected NNNN_name.sql)`);
      const sql = readFileSync(join(src.dir, f), "utf8");
      out.push({ module: src.module, name: f, sql, checksum: sha256Hex(sql) });
    }
  }
  return out;
}

export function renderMigration(sql: string, roles: Record<string, string>): string {
  return sql.replace(/\$\{role\.([a-z_]+)\}/g, (_, name: string) => {
    const role = roles[name];
    if (!role) throw new Error(`unknown role placeholder \${role.${name}}`);
    return quoteIdent(role);
  });
}

/** Module name of schema changes made in the admin table editor (stored in the database). */
export const STUDIO_MODULE = "studio";

async function ensureMetaTable(client: pg.ClientBase): Promise<void> {
  await client.query(`create schema if not exists lorz_meta`);
  await client.query(`create table if not exists lorz_meta.studio_migrations (
    name text primary key,
    summary text not null,
    sql text not null,
    created_by text,
    created_at timestamptz not null default now()
  )`);
  await client.query(`create table if not exists lorz_meta.schema_migrations (
    module text not null,
    name text not null,
    checksum text not null,
    applied_at timestamptz not null default now(),
    duration_ms integer not null,
    primary key (module, name)
  )`);
}

export interface MigrateOptions {
  url: string;
  ownerRole: string;
  /**
   * Role placeholders available in migration SQL as ${role.<name>} (e.g. ${role.auth}).
   * Substituted with quoted identifiers; the checksum covers the raw file.
   */
  roles?: Record<string, string>;
  sources: readonly MigrationSource[];
  dryRun?: boolean;
  /** Refuse to start when the database contains migrations this code does not know (default true). */
  failOnUnknown?: boolean;
  logger?: Logger;
}

/**
 * Applies pending migrations in module order.
 *
 * Safety mechanisms:
 *  - cluster-wide advisory lock: concurrent instances never migrate at the same time
 *  - each migration runs in its own transaction (all-or-nothing)
 *  - checksum verification: edited, already applied migrations abort the run
 *  - downgrade protection: unknown applied migrations abort (prevents old code on new schema)
 *  - objects are created as the owner role, never as a superuser
 */
export async function migrate(opts: MigrateOptions): Promise<MigrationPlan> {
  const all = loadMigrations(opts.sources);
  const client = new pg.Client({ connectionString: opts.url, application_name: "lorzobase-migrate" });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`set role ${quoteIdent(opts.ownerRole)}`);
    await ensureMetaTable(client);
    const { rows } = await client.query<{ module: string; name: string; checksum: string }>(
      "select module, name, checksum from lorz_meta.schema_migrations",
    );
    const applied = new Map(rows.map((r) => [`${r.module}/${r.name}`, r]));
    const known = new Set(all.map((m) => `${m.module}/${m.name}`));
    for (const m of all) {
      const a = applied.get(`${m.module}/${m.name}`);
      if (a && a.checksum !== m.checksum) {
        throw new Error(
          `checksum mismatch for applied migration ${m.module}/${m.name}. Never edit applied migrations – add a new one.`,
        );
      }
    }
    // Table-editor changes live in the database itself (lorz_meta.studio_migrations), not in files.
    const unknown = rows
      .filter((r) => r.module !== STUDIO_MODULE && !known.has(`${r.module}/${r.name}`))
      .map(({ module, name }) => ({ module, name }));
    if (unknown.length && (opts.failOnUnknown ?? true)) {
      throw new Error(
        `database contains ${unknown.length} migration(s) unknown to this version (${unknown
          .map((u) => `${u.module}/${u.name}`)
          .join(", ")}). Refusing to run an older version against a newer schema.`,
      );
    }
    const pending = all.filter((m) => !applied.has(`${m.module}/${m.name}`));
    const plan: MigrationPlan = {
      pending,
      applied: rows.map(({ module, name }) => ({ module, name })),
      unknown,
    };
    if (opts.dryRun) return plan;
    for (const m of pending) {
      const started = Date.now();
      await client.query("BEGIN");
      try {
        await client.query(renderMigration(m.sql, opts.roles ?? {}));
        await client.query(
          "insert into lorz_meta.schema_migrations (module, name, checksum, duration_ms) values ($1, $2, $3, $4)",
          [m.module, m.name, m.checksum, Date.now() - started],
        );
        await client.query("COMMIT");
        opts.logger?.info(
          { module: m.module, migration: m.name, ms: Date.now() - started },
          "migration applied",
        );
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${m.module}/${m.name} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return plan;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}

/**
 * Applies one schema change from the admin table editor like a migration: same advisory
 * lock (never concurrent with migrations), owner role, one transaction, recorded in
 * lorz_meta.schema_migrations (module "studio") and stored with its SQL for export.
 */
export interface StudioMigrationProvenance {
  tokenId: string;
  backupId: string;
  repository?: string | undefined;
  commit?: string | undefined;
}

export async function applyStudioMigration(opts: {
  url: string;
  ownerRole: string;
  sql: string;
  summary: string;
  createdBy: string;
  name?: string;
  provenance?: StudioMigrationProvenance;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}): Promise<{ name: string }> {
  const client = new pg.Client({ connectionString: opts.url, application_name: "lorzobase-studio" });
  await client.connect();
  try {
    await client.query("select set_config('lock_timeout', $1, false)", [String(opts.lockTimeoutMs ?? 10000)]);
    await client.query("select set_config('statement_timeout', $1, false)", [
      String(opts.statementTimeoutMs ?? 60000),
    ]);
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`set role ${quoteIdent(opts.ownerRole)}`);
    await ensureMetaTable(client);
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const slug =
      opts.summary
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 50) || "change";
    const name = opts.name ?? `${stamp}_${slug}_${Math.random().toString(36).slice(2, 6)}.sql`;
    if (!FILE_RE.test(name)) throw new Error("invalid migration filename");
    const previous = (
      await client.query<{ checksum: string }>(
        "select checksum from lorz_meta.schema_migrations where module=$1 and name=$2",
        [STUDIO_MODULE, name],
      )
    ).rows[0];
    if (previous) {
      if (previous.checksum !== sha256Hex(opts.sql)) throw new Error("applied migration checksum mismatch");
      return { name };
    }
    const started = Date.now();
    await client.query("BEGIN");
    try {
      await client.query(opts.sql);
      await client.query(
        "insert into lorz_meta.studio_migrations (name, summary, sql, created_by) values ($1, $2, $3, $4)",
        [name, opts.summary, opts.sql, opts.createdBy],
      );
      if (opts.provenance) {
        await client.query(
          "update lorz_meta.studio_migrations set mcp_provenance = $2::jsonb where name = $1",
          [name, JSON.stringify(opts.provenance)],
        );
      }
      await client.query(
        "insert into lorz_meta.schema_migrations (module, name, checksum, duration_ms) values ($1, $2, $3, $4)",
        [STUDIO_MODULE, name, sha256Hex(opts.sql), Date.now() - started],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
    return { name };
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}
