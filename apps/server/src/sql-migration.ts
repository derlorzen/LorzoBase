import { randomBytes } from "node:crypto";
import { LorzError, sha256Hex } from "@lorzobase/core";
import { isInternalSchema, type Pools, type StudioMigrationProvenance } from "@lorzobase/database";
import pg from "pg";

const LOCK = 0x4c6f727a;
const FILE = /^\d{14}_[A-Za-z0-9_-]+\.sql$/;
const invalid = (message: string) => new LorzError("VALIDATION_FAILED", message);

/** Conservative SQL lexer. PostgreSQL's extended protocol is an additional single-statement guard.
 * Dollar-quoted PL/pgSQL bodies, nested comments and escaped string literals are preserved.
 * Only one optional outer BEGIN/COMMIT pair is accepted, never transaction control inside the batch.
 */
export function migrationStatements(sql: string): string[] {
  if (!sql.trim() || sql.length > 100_000 || sql.includes("\0")) throw invalid("invalid SQL length");
  const statements: { sql: string; words: string[] }[] = [];
  let start = 0;
  let words: string[] = [];
  let i = 0;
  const push = (end: number) => {
    if (words.length) statements.push({ sql: sql.slice(start, end).trim(), words });
    start = end + 1;
    words = [];
  };
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch ?? "")) {
      i++;
      continue;
    }
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i + 2);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) throw invalid("unterminated SQL comment");
      continue;
    }
    if (ch === "'" || ch === '"') {
      const escaped = ch === "'" && /(?:^|[^A-Za-z0-9_$])e$/i.test(sql.slice(Math.max(0, i - 2), i));
      let closed = false;
      i++;
      while (i < sql.length) {
        if (escaped && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw invalid("unterminated SQL literal");
      words.push("literal");
      continue;
    }
    if (ch === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) throw invalid("unterminated dollar quote");
        i = end + tag.length;
        words.push("literal");
        continue;
      }
    }
    if (ch === ";") {
      push(i);
      i++;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))?.[0];
    if (word) {
      words.push(word.toLowerCase());
      i += word.length;
    } else {
      words.push("symbol");
      i++;
    }
  }
  push(sql.length);
  const first = statements[0]?.words.join(" ");
  const last = statements.at(-1)?.words.join(" ");
  if (first === "begin" && last === "commit") {
    statements.shift();
    statements.pop();
  }
  const allowed = new Set([
    "create",
    "alter",
    "drop",
    "grant",
    "revoke",
    "comment",
    "insert",
    "update",
    "delete",
    "truncate",
    "select",
    "do",
    "with",
  ]);
  if (
    !statements.length ||
    statements.length > 1000 ||
    statements.some((s) => !allowed.has(s.words[0] ?? ""))
  ) {
    throw invalid("unsupported statement or transaction control in migration");
  }
  return statements.map((s) => s.sql);
}

export class SqlMigrationService {
  constructor(
    private readonly pools: Pools,
    private readonly url: string,
    private readonly statementTimeoutMs = 60_000,
    private readonly lockTimeoutMs = 10_000,
  ) {}

  preview(name: string, sql: string) {
    if (!FILE.test(name) || name.length > 160) throw invalid("invalid migration filename");
    const statements = migrationStatements(sql);
    return { name, checksum: sha256Hex(sql), statementCount: statements.length };
  }

  private async checkRole(client: pg.Client) {
    const role = (
      await client.query<{ login: string; safe: boolean }>(
        "select session_user as login, not (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls) " +
          "and current_user = session_user and not exists(select 1 from pg_auth_members where member=r.oid) " +
          "and not has_database_privilege(current_database(), 'CREATE') as safe from pg_roles r where rolname=session_user",
      )
    ).rows[0];
    if (!role?.safe)
      throw new LorzError("FORBIDDEN", "SQL migration requires a dedicated unprivileged application login");
    const schemas = (
      await client.query<{ name: string; cancreate: boolean }>(
        "select nspname as name, has_schema_privilege(oid, 'CREATE') as cancreate from pg_namespace",
      )
    ).rows;
    if (schemas.some((s) => isInternalSchema(s.name) && s.cancreate)) {
      throw new LorzError("FORBIDDEN", "migration login can modify protected schemas");
    }
    const exposed = (
      await client.query<{ schema: string }>(
        "select n.nspname as schema from pg_class c join pg_namespace n on n.oid=c.relnamespace " +
          "where c.relkind in ('r','p','v','m','f') and n.nspname in ('lorz','lorz_meta','auth','pgboss','vault','net','cron','lorz_mcp_migration') " +
          "and has_schema_privilege(n.oid,'USAGE') and (has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') or has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE')) limit 1",
      )
    ).rows;
    if (exposed.length) throw new LorzError("FORBIDDEN", "migration login can access protected data");
    return role.login;
  }

  /** Validate only on a server-created, disposable restore using the same restricted login. */
  async validateRestoredDatabase(target: URL, migrations: { name: string; sql: string; checksum: string }[]) {
    const live = new URL(this.url);
    if (
      live.hostname !== target.hostname ||
      live.port !== target.port ||
      !/^\/lorz_validation_[a-f0-9]{16}$/.test(target.pathname)
    )
      throw new LorzError("CONFLICT", "validation requires a disposable database on the same server");
    live.pathname = target.pathname;
    const client = new pg.Client({ connectionString: live.toString(), connectionTimeoutMillis: 10000 });
    try {
      await client.connect();
      const dbName = (await client.query<{ name: string }>("select current_database() as name")).rows[0]
        ?.name;
      if (dbName !== target.pathname.slice(1))
        throw new LorzError("CONFLICT", "unexpected validation database");
      await this.checkRole(client);
      await client.query("begin");
      await client.query("select set_config('statement_timeout', $1, true)", [
        String(this.statementTimeoutMs),
      ]);
      await client.query("select set_config('lock_timeout', $1, true)", [String(this.lockTimeoutMs)]);
      await client.query("set local search_path = pg_catalog, public");
      for (const m of migrations) {
        if (this.preview(m.name, m.sql).checksum !== m.checksum)
          throw new LorzError("CONFLICT", "migration checksum differs");
        for (const statement of migrationStatements(m.sql)) {
          await client.query("set local standard_conforming_strings = on");
          await client.query({ text: statement, queryMode: "extended" } as pg.QueryConfig);
        }
      }
      return { valid: true, migrations: migrations.map((m) => ({ name: m.name, checksum: m.checksum })) };
    } catch (error) {
      if (error instanceof LorzError) throw error;
      throw new LorzError("BAD_REQUEST", "SQL validation failed on the restored database");
    } finally {
      await client.query("rollback").catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }

  async apply(
    name: string,
    sql: string,
    expectedChecksum: string,
    actor: string,
    provenance: StudioMigrationProvenance,
  ) {
    const preview = this.preview(name, sql);
    if (preview.checksum !== expectedChecksum) throw new LorzError("CONFLICT", "migration checksum changed");
    const db = this.pools.get("service");
    const ticket = randomBytes(32).toString("base64url");
    const digest = Buffer.from(sha256Hex(ticket), "hex");
    const client = new pg.Client({
      connectionString: this.url,
      application_name: "lorzobase-mcp-sql",
      connectionTimeoutMillis: 10000,
    });
    try {
      await client.connect();
      const login = await this.checkRole(client);
      // The service and migration connections must address the exact same instance.
      // Verify a random ticket exists in the target database via a dedicated SECURITY DEFINER function,
      // before executing user SQL. The ticket is consumed only when the migration commits.
      await db.query("delete from lorz.mcp_sql_tickets where expires_at <= now()");
      await db.query(
        "insert into lorz.mcp_sql_tickets (digest,login_role,name,sql,checksum,actor,provenance) values ($1,$2,$3,$4,$5,$6,$7::jsonb)",
        [digest, login, name, sql, expectedChecksum, actor, JSON.stringify(provenance)],
      );
      await client.query("begin");
      await client.query("select set_config('statement_timeout', $1, true)", [
        String(this.statementTimeoutMs),
      ]);
      await client.query("select set_config('lock_timeout', $1, true)", [String(this.lockTimeoutMs)]);
      await client.query("set local search_path = pg_catalog, public");
      await client.query("select pg_advisory_xact_lock($1)", [LOCK]);
      await client.query("select lorz_mcp_migration.check_ticket($1)", [ticket]);
      const previous = (
        await db.query<{ checksum: string }>(
          "select checksum from lorz.mcp_migration_history() where module='studio' and name=$1",
          [name],
        )
      ).rows[0];
      if (previous) {
        if (previous.checksum !== expectedChecksum)
          throw new LorzError("CONFLICT", "applied migration checksum mismatch");
        await client.query("rollback");
        return { ...preview, alreadyApplied: true };
      }
      for (const statement of migrationStatements(sql)) {
        await client.query("set local standard_conforming_strings = on");
        await client.query({ text: statement, queryMode: "extended" } as pg.QueryConfig);
      }
      await client.query("select lorz_mcp_migration.finish($1)", [ticket]);
      await client.query("commit");
      return { ...preview, alreadyApplied: false };
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      if (error instanceof LorzError) throw error;
      // PostgreSQL diagnostics may contain sensitive SQL literals. Never return them via MCP.
      throw new LorzError("BAD_REQUEST", "SQL migration failed; verify migration history before retrying");
    } finally {
      await client.end().catch(() => undefined);
      await db.query("delete from lorz.mcp_sql_tickets where digest=$1", [digest]).catch(() => undefined);
    }
  }
}
