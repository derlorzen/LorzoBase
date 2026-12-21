import { auditAs } from "@lorzobase/audit";
import { LorzError } from "@lorzobase/core";
import { isInternalSchema, type Pools, quoteIdent, withServiceTransaction } from "@lorzobase/database";
import type pg from "pg";

/**
 * Read-only database inspection, shared by the admin API and the MCP server.
 *
 * - Structure (schemas, tables, columns, indexes, policies, grants) comes from the system
 *   catalog via the service pool; it contains no row data.
 * - Row data and SQL run on a separate login role (`<prefix>_inspect`) that only has SELECT
 *   on application schemas, is no member of any other role (so it cannot switch to a
 *   privileged one) and always runs in a read-only transaction with a statement timeout.
 *   Internal schemas (sessions, password hashes, key material, job queue) stay unreadable.
 */
export const MAX_ROWS = 500;
const MAX_CELL = 2000;

/** Turns a pg value into something JSON can carry without losing meaning; long values are cut. */
function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (Buffer.isBuffer(v)) {
    const hex = v.subarray(0, MAX_CELL / 2).toString("hex");
    return `\\x${hex}${v.length > MAX_CELL / 2 ? "…" : ""}`;
  }
  if (typeof v === "string") return v.length > MAX_CELL ? `${v.slice(0, MAX_CELL)}…` : v;
  if (typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > MAX_CELL ? `${s.slice(0, MAX_CELL)}…` : v;
  }
  return v;
}

export interface Grid {
  columns: { name: string; type: string }[];
  rows: unknown[][];
}

export class DatabaseInspector {
  private readonly typeNames = new Map<number, string>();

  constructor(private readonly pools: Pools) {}

  private service() {
    return this.pools.get("service");
  }

  private async namesOf(oids: number[]): Promise<string[]> {
    const missing = [...new Set(oids)].filter((o) => !this.typeNames.has(o));
    if (missing.length) {
      const { rows } = await this.service().query<{ oid: number; name: string }>(
        "select oid::int as oid, format_type(oid, null) as name from pg_type where oid = any($1::oid[])",
        [missing],
      );
      for (const r of rows) this.typeNames.set(r.oid, r.name);
    }
    return oids.map((o) => this.typeNames.get(o) ?? String(o));
  }

  private async grid(r: pg.QueryResult, limit: number): Promise<Grid & { more: boolean }> {
    const types = await this.namesOf(r.fields.map((f) => f.dataTypeID));
    return {
      columns: r.fields.map((f, i) => ({ name: f.name, type: types[i] as string })),
      rows: (r.rows as unknown[][]).slice(0, limit).map((row) => row.map(cell)),
      more: r.rows.length > limit,
    };
  }

  /** Runs `fn` on the inspect role inside a read-only transaction that is always rolled back. */
  private async inspect<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!this.pools.has("inspect")) {
      throw new LorzError(
        "SERVICE_UNAVAILABLE",
        "the database browser needs LORZ_DB_ROLE_SECRET or DATABASE_INSPECT_URL",
      );
    }
    let c: pg.PoolClient;
    try {
      c = await this.pools.get("inspect").connect();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "28P01" || code === "28000") {
        throw new LorzError(
          "SERVICE_UNAVAILABLE",
          "the read-only database role is missing: run `lorz db:bootstrap` once",
        );
      }
      throw err;
    }
    try {
      await c.query("begin transaction isolation level repeatable read read only");
      await c.query("set local search_path = public");
      return await fn(c);
    } catch (err) {
      const e = err as { code?: string; message?: string; position?: string };
      // SQL errors of the admin's own query are answers, not server errors.
      if (e.code && /^[0-9A-Z]{5}$/.test(e.code) && !e.code.startsWith("08")) {
        throw new LorzError("BAD_REQUEST", e.message ?? "query failed", {
          sqlState: e.code,
          ...(e.position ? { position: Number(e.position) } : {}),
        });
      }
      throw err;
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
  }

  async audit(adminId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
    await withServiceTransaction(this.service(), (db) =>
      auditAs(db, {
        actorType: "platform_admin",
        actorId: adminId,
        action,
        targetType: "database",
        metadata,
      }),
    );
  }

  async dataAccess(): Promise<{ available: boolean; bypassRls: boolean; reason?: string }> {
    if (!this.pools.has("inspect")) return { available: false, bypassRls: false, reason: "not configured" };
    try {
      const r = await this.inspect(
        async (c) =>
          (
            await c.query<{ b: boolean }>(
              "select rolbypassrls as b from pg_roles where rolname = current_user",
            )
          ).rows[0],
      );
      return { available: true, bypassRls: Boolean(r?.b) };
    } catch (err) {
      return { available: false, bypassRls: false, reason: (err as Error).message };
    }
  }

  async schemas() {
    const { rows } = await this.service().query<{ name: string; tables: string; views: string }>(
      `select n.nspname as name,
              count(*) filter (where c.relkind in ('r','p')) as tables,
              count(*) filter (where c.relkind in ('v','m')) as views
       from pg_namespace n left join pg_class c on c.relnamespace = n.oid and c.relkind in ('r','p','v','m')
       where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
       group by n.nspname order by n.nspname`,
    );
    return rows.map((r) => ({
      name: r.name,
      internal: isInternalSchema(r.name),
      tables: Number(r.tables),
      views: Number(r.views),
    }));
  }

  /** Single-column primary keys usable as foreign key targets ("schema.table.column"). */
  async refTargets(): Promise<string[]> {
    const { rows } = await this.service().query<{ t: string }>(
      `select n.nspname || '.' || c.relname || '.' || a.attname as t
       from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
       where i.indisprimary and i.indnatts = 1 and c.relkind in ('r','p')
         and n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'lorz_meta', 'pgboss')
         and (n.nspname <> 'lorz' or c.relname = 'tenants') and (n.nspname <> 'auth' or c.relname = 'users')
       order by 1`,
    );
    return rows.map((r) => r.t);
  }

  async tables(schema: string) {
    const { rows } = await this.service().query(
      `select c.relname as name,
              case c.relkind when 'r' then 'table' when 'p' then 'table' when 'v' then 'view' else 'materialized view' end as kind,
              greatest(c.reltuples, 0)::bigint as "rowEstimate",
              pg_total_relation_size(c.oid) as "sizeBytes",
              c.relrowsecurity as "rlsEnabled", c.relforcerowsecurity as "rlsForced",
              obj_description(c.oid, 'pg_class') as comment,
              (select count(*) from pg_policy p where p.polrelid = c.oid)::int as policies
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relkind in ('r','p','v','m') and not c.relispartition
       order by c.relname`,
      [schema],
    );
    return rows.map((r) => ({ ...r, rowEstimate: Number(r.rowEstimate), sizeBytes: Number(r.sizeBytes) }));
  }

  private async relation(schema: string, table: string) {
    const { rows } = await this.service().query<{ oid: number; kind: string }>(
      `select c.oid::int as oid, c.relkind::text as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and c.relkind in ('r','p','v','m')`,
      [schema, table],
    );
    const r = rows[0];
    if (!r) throw new LorzError("NOT_FOUND", "table not found");
    return r;
  }

  async table(schema: string, table: string) {
    const rel = await this.relation(schema, table);
    const q = (sql: string) => this.service().query(sql, [rel.oid]);
    const [columns, indexes, constraints, triggers, policies, grants, info] = await Promise.all([
      q(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable,
                pg_get_expr(d.adbin, d.adrelid) as "default",
                nullif(a.attidentity, '') is not null as identity, nullif(a.attgenerated, '') is not null as generated,
                coalesce((select true from pg_index i where i.indrelid = a.attrelid and i.indisprimary and a.attnum = any(i.indkey)), false) as "primaryKey",
                col_description(a.attrelid, a.attnum) as comment
         from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
         where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped order by a.attnum`),
      q(`select c.relname as name, pg_get_indexdef(i.indexrelid) as definition, i.indisunique as unique, i.indisprimary as primary,
                pg_relation_size(i.indexrelid) as "sizeBytes"
         from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1 order by c.relname`),
      q(`select conname as name, case contype when 'p' then 'primary key' when 'f' then 'foreign key' when 'u' then 'unique'
                when 'c' then 'check' when 'x' then 'exclusion' else contype::text end as type, pg_get_constraintdef(oid) as definition
         from pg_constraint where conrelid = $1 order by contype, conname`),
      q(`select tgname as name, pg_get_triggerdef(oid) as definition, tgenabled <> 'D' as enabled
         from pg_trigger where tgrelid = $1 and not tgisinternal order by tgname`),
      q(`select p.polname as name, case p.polcmd when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE'
                when 'd' then 'DELETE' else 'ALL' end as command, p.polpermissive as permissive,
                coalesce((select array_agg(case when r = 0 then 'public' else pg_get_userbyid(r) end order by 1) from unnest(p.polroles) r)::text[], '{}') as roles,
                pg_get_expr(p.polqual, p.polrelid) as using, pg_get_expr(p.polwithcheck, p.polrelid) as "withCheck"
         from pg_policy p where p.polrelid = $1 order by p.polname`),
      q(`select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
                array_agg(a.privilege_type::text order by a.privilege_type) as privileges
         from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
         where c.oid = $1 group by 1 order by 1`),
      q(`select c.relrowsecurity as "rlsEnabled", c.relforcerowsecurity as "rlsForced", pg_get_userbyid(c.relowner) as owner,
                greatest(c.reltuples, 0)::bigint as "rowEstimate", pg_total_relation_size(c.oid) as "sizeBytes",
                obj_description(c.oid, 'pg_class') as comment,
                case when c.relkind in ('v','m') then pg_get_viewdef(c.oid, true) end as "viewDefinition"
         from pg_class c where c.oid = $1`),
    ]);
    const i = info.rows[0];
    return {
      schema,
      name: table,
      kind: rel.kind === "v" ? "view" : rel.kind === "m" ? "materialized view" : "table",
      internal: isInternalSchema(schema),
      ...i,
      rowEstimate: Number(i.rowEstimate),
      sizeBytes: Number(i.sizeBytes),
      columns: columns.rows,
      indexes: indexes.rows.map((x) => ({ ...x, sizeBytes: Number(x.sizeBytes) })),
      constraints: constraints.rows,
      triggers: triggers.rows,
      policies: policies.rows,
      grants: grants.rows,
    };
  }

  /** Rows of an application table (internal schemas are refused). Audited. */
  async rows(
    adminId: string,
    schema: string,
    table: string,
    opts: { limit: number; offset: number; order?: string | undefined; dir: "asc" | "desc" },
    via?: string,
  ): Promise<Grid & { hasMore: boolean }> {
    if (isInternalSchema(schema)) {
      throw new LorzError("FORBIDDEN", "rows of internal schemas are not shown (they hold secrets)");
    }
    await this.relation(schema, table);
    const cols = (
      await this.service().query<{ name: string }>(
        `select a.attname as name from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped`,
        [schema, table],
      )
    ).rows.map((r) => r.name);
    if (opts.order && !cols.includes(opts.order))
      throw new LorzError("VALIDATION_FAILED", "unknown order column");
    const from = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    const orderBy = opts.order ? ` order by ${quoteIdent(opts.order)} ${opts.dir} nulls last` : "";
    const result = await this.inspect((c) =>
      c.query({
        text: `select * from ${from}${orderBy} limit $1 offset $2`,
        values: [opts.limit + 1, opts.offset],
        rowMode: "array",
      }),
    );
    await this.audit(adminId, "database.rows_viewed", {
      schema,
      table,
      offset: opts.offset,
      ...(via ? { via } : {}),
    });
    const g = await this.grid(result, opts.limit);
    return { columns: g.columns, rows: g.rows, hasMore: g.more };
  }

  async explain(adminId: string, rawSql: string, via?: string) {
    const sql = rawSql.trim().replace(/;\s*$/, "");
    if (!/^(select|with|values|table)\b/i.test(sql)) {
      throw new LorzError("VALIDATION_FAILED", "EXPLAIN accepts a read query only");
    }
    try {
      return await this.inspect(async (c) => {
        const q = { text: `explain (format json, costs true, analyze false) ${sql}`, queryMode: "extended" };
        const r = await c.query(q as pg.QueryConfig);
        return r.rows;
      });
    } finally {
      await this.audit(adminId, "database.explain", { via, length: sql.length });
    }
  }

  /** A single read-only query (SELECT / WITH / VALUES / TABLE), at most MAX_ROWS rows. Audited. */
  async query(
    adminId: string,
    rawSql: string,
    via?: string,
  ): Promise<Grid & { truncated: boolean; durationMs: number }> {
    const sql = rawSql.trim().replace(/;\s*$/, "");
    const started = performance.now();
    let ok = false;
    try {
      const result = await this.inspect(async (c) => {
        // A cursor only accepts SELECT / WITH … SELECT / VALUES / TABLE, and the extended
        // protocol rejects more than one statement, so nothing can be appended after it.
        // (`queryMode` exists in pg ≥ 8.12 but is missing from its type definitions.)
        const declare = { text: `declare lorz_query no scroll cursor for ${sql}`, queryMode: "extended" };
        await c.query(declare as pg.QueryConfig);
        return c.query({ text: `fetch ${MAX_ROWS + 1} from lorz_query`, rowMode: "array" });
      });
      ok = true;
      const g = await this.grid(result, MAX_ROWS);
      return {
        columns: g.columns,
        rows: g.rows,
        truncated: g.more,
        durationMs: Math.round(performance.now() - started),
      };
    } finally {
      await this.audit(adminId, "database.query", {
        ...(via?.startsWith("mcp:") ? { sqlLength: sql.length } : { sql: sql.slice(0, 2000) }),
        ok,
        ...(via ? { via } : {}),
      }).catch(() => undefined);
    }
  }
}
