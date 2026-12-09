import pg from "pg";
import { quoteIdent, roleNames } from "./roles";

/**
 * Schemas that hold platform internals (sessions, password hashes, key material, job queue).
 * The read-only inspect role never gets access to them, only their structure is shown.
 */
export const INTERNAL_SCHEMAS = [
  "lorz",
  "lorz_meta",
  "auth",
  "pgboss",
  "vault",
  "net",
  "cron",
  "lorz_mcp_migration",
] as const;

const SYSTEM_SCHEMA = /^(pg_|information_schema$)/;

export function isInternalSchema(name: string): boolean {
  return (INTERNAL_SCHEMAS as readonly string[]).includes(name) || SYSTEM_SCHEMA.test(name);
}

/**
 * Gives the inspect role SELECT on all application schemas and nothing on internal ones.
 * Runs after migrations with the migration connection (owner privileges). Idempotent.
 * Returns the schemas that were granted; an empty list if the role does not exist yet
 * (installations bootstrapped before the role was introduced: run `lorz db:bootstrap`).
 */
export async function syncInspectGrants(
  url: string,
  prefix: string,
  onSkip?: (schema: string, reason: string) => void,
): Promise<string[]> {
  const role = roleNames(prefix).inspect;
  const owner = roleNames(prefix).owner;
  const c = new pg.Client({ connectionString: url, application_name: "lorzobase-inspect-grants" });
  await c.connect();
  try {
    if ((await c.query("select 1 from pg_roles where rolname = $1", [role])).rowCount !== 1) return [];
    const r = quoteIdent(role);
    const { rows } = await c.query<{ name: string }>(
      `select n.nspname as name from pg_namespace n
       where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
         and not exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass
                         and d.objid = n.oid and d.deptype = 'e')
       order by 1`,
    );
    const granted: string[] = [];
    for (const { name } of rows) {
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) continue; // unusual names are skipped, not quoted
      const s = quoteIdent(name);
      if (isInternalSchema(name)) {
        await c.query(`revoke all on all tables in schema ${s} from ${r}`);
        await c.query(`revoke all on all functions in schema ${s} from ${r}`);
        await c.query(`revoke all on schema ${s} from ${r}`);
        await c.query(
          `alter default privileges for role ${quoteIdent(owner)} in schema ${s} revoke select on tables from ${r}`,
        );
        continue;
      }
      try {
        await c.query(`grant usage on schema ${s} to ${r}`);
        await c.query(`grant select on all tables in schema ${s} to ${r}`);
        // Tables created by later migrations (run as the owner role) are readable as well.
        await c.query(
          `alter default privileges for role ${quoteIdent(owner)} in schema ${s} grant select on tables to ${r}`,
        );
        granted.push(name);
      } catch (err) {
        // e.g. tables owned by a foreign role: the browser shows their structure only.
        onSkip?.(name, (err as Error).message);
      }
    }
    return granted;
  } finally {
    await c.end();
  }
}
