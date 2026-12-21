import { auditAs } from "@lorzobase/audit";
import { LorzError, sha256Hex } from "@lorzobase/core";
import {
  applyStudioMigration,
  isInternalSchema,
  type Pools,
  quoteIdent,
  quoteLiteral,
  type StudioMigrationProvenance,
  withServiceTransaction,
} from "@lorzobase/database";
import pg from "pg";
import { z } from "zod";

/**
 * Table editor for platform admins.
 *
 * Schema changes are generated from validated input (identifiers, a fixed list of types,
 * a fixed list of default kinds) – never from free SQL – shown as SQL before they run, and
 * applied like migrations (advisory lock, owner role, one transaction) under the module
 * "studio", stored in lorz_meta.studio_migrations for review and export.
 * Row edits run as the owner role in one transaction, addressed by primary key, with all
 * values passed as parameters. Internal schemas cannot be changed.
 */
const IDENT = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z_][a-z0-9_]*$/, "lowercase letters, digits and _; must not start with a digit");

export const COLUMN_TYPES = [
  "text",
  "integer",
  "bigint",
  "numeric",
  "double precision",
  "boolean",
  "date",
  "timestamptz",
  "time",
  "uuid",
  "jsonb",
  "bytea",
  "text[]",
  "integer[]",
  "uuid[]",
] as const;

const defaultSpec = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("now") }),
  z.object({ kind: z.literal("uuid") }),
  z.object({ kind: z.literal("today") }),
  z.object({ kind: z.literal("current_user") }),
  z.object({ kind: z.literal("value"), value: z.string().max(1000) }),
]);
type DefaultSpec = z.infer<typeof defaultSpec>;

const columnSpec = z.object({
  name: IDENT,
  type: z.enum(COLUMN_TYPES),
  nullable: z.boolean().default(true),
  unique: z.boolean().default(false),
  default: defaultSpec.default({ kind: "none" }),
  references: z
    .object({
      schema: IDENT,
      table: IDENT,
      column: IDENT,
      onDelete: z.enum(["cascade", "set null", "restrict"]).default("restrict"),
    })
    .optional(),
});
export type ColumnSpec = z.infer<typeof columnSpec>;

export const schemaOp = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("create_table"),
    schema: IDENT.default("public"),
    table: IDENT,
    primaryKey: z.enum(["uuid", "bigint"]).default("uuid"),
    /** tenant: tenant_id + member policies; private: admins/server only; public_read: everyone may read. */
    access: z.enum(["tenant", "private", "public_read"]).default("tenant"),
    timestamps: z.boolean().default(true),
    columns: z.array(columnSpec).max(100).default([]),
    comment: z.string().max(500).optional(),
  }),
  z.object({ op: z.literal("add_column"), schema: IDENT, table: IDENT, column: columnSpec }),
  z.object({ op: z.literal("drop_column"), schema: IDENT, table: IDENT, column: IDENT }),
  z.object({ op: z.literal("rename_column"), schema: IDENT, table: IDENT, column: IDENT, to: IDENT }),
  z.object({
    op: z.literal("alter_column"),
    schema: IDENT,
    table: IDENT,
    column: IDENT,
    nullable: z.boolean().optional(),
    default: defaultSpec.optional(),
  }),
  z.object({ op: z.literal("rename_table"), schema: IDENT, table: IDENT, to: IDENT }),
  z.object({ op: z.literal("drop_table"), schema: IDENT, table: IDENT }),
]);
export type SchemaOp = z.infer<typeof schemaOp>;

function defaultSql(d: DefaultSpec, type: string): string | null {
  switch (d.kind) {
    case "none":
      return null;
    case "now":
      if (!["timestamptz", "date", "time"].includes(type)) throw bad("now() only for date/time columns");
      return "now()";
    case "today":
      if (type !== "date") throw bad("current_date only for date columns");
      return "current_date";
    case "uuid":
      if (type !== "uuid") throw bad("gen_random_uuid() only for uuid columns");
      return "gen_random_uuid()";
    case "current_user":
      if (type !== "uuid") throw bad("the current user is a uuid");
      return "lorz.current_user_id()";
    case "value":
      // A literal cast to the column type: no expressions, no function calls.
      return `${quoteLiteral(d.value)}::${type}`;
  }
}

const bad = (msg: string) => new LorzError("VALIDATION_FAILED", msg);

function guard(schema: string): void {
  if (isInternalSchema(schema)) throw new LorzError("FORBIDDEN", "internal schemas cannot be changed");
}

function columnSql(c: ColumnSpec): string {
  const parts = [quoteIdent(c.name), c.type];
  if (!c.nullable) parts.push("not null");
  const d = defaultSql(c.default, c.type);
  if (d) parts.push(`default ${d}`);
  if (c.unique) parts.push("unique");
  if (c.references) {
    guard(c.references.schema);
    parts.push(
      `references ${quoteIdent(c.references.schema)}.${quoteIdent(c.references.table)} (${quoteIdent(c.references.column)}) on delete ${c.references.onDelete}`,
    );
  }
  return parts.join(" ");
}

/** SQL and a short summary for a schema operation (pure; nothing is executed). */
export function buildSchemaSql(op: SchemaOp): { sql: string; summary: string } {
  guard(op.schema);
  const t = `${quoteIdent(op.schema)}.${quoteIdent(op.table)}`;
  switch (op.op) {
    case "create_table": {
      const reserved = new Set(["id", "tenant_id", "created_at", "updated_at"]);
      for (const c of op.columns)
        if (reserved.has(c.name)) throw bad(`column "${c.name}" is created automatically`);
      if (new Set(op.columns.map((c) => c.name)).size !== op.columns.length)
        throw bad("duplicate column names");
      const cols = [
        op.primaryKey === "uuid"
          ? "id uuid primary key default gen_random_uuid()"
          : "id bigint generated always as identity primary key",
      ];
      if (op.access === "tenant")
        cols.push("tenant_id uuid not null references lorz.tenants (id) on delete cascade");
      cols.push(...op.columns.map(columnSql));
      if (op.timestamps) {
        cols.push(
          "created_at timestamptz not null default now()",
          "updated_at timestamptz not null default now()",
        );
      }
      const lines = [
        `create table ${t} (\n  ${cols.join(",\n  ")}\n);`,
        `alter table ${t} enable row level security;`,
      ];
      if (op.comment) lines.push(`comment on table ${t} is ${quoteLiteral(op.comment)};`);
      const p = (name: string) => quoteIdent(`${op.table}_${name}`.slice(0, 63));
      if (op.access === "tenant") {
        lines.push(
          `create index ${p("tenant_idx")} on ${t} (tenant_id);`,
          `create policy ${p("read")} on ${t} for select to authenticated using (lorz.has_permission(tenant_id, 'data.read'));`,
          `create policy ${p("insert")} on ${t} for insert to authenticated with check (lorz.has_permission(tenant_id, 'data.write'));`,
          `create policy ${p("update")} on ${t} for update to authenticated using (lorz.has_permission(tenant_id, 'data.write')) with check (lorz.has_permission(tenant_id, 'data.write'));`,
          `create policy ${p("delete")} on ${t} for delete to authenticated using (lorz.has_permission(tenant_id, 'data.write'));`,
          `grant usage on schema ${quoteIdent(op.schema)} to authenticated;`,
          `grant select, insert, update, delete on ${t} to authenticated;`,
        );
      } else if (op.access === "public_read") {
        lines.push(
          `create policy ${p("read")} on ${t} for select to anon, authenticated using (true);`,
          `grant usage on schema ${quoteIdent(op.schema)} to anon, authenticated;`,
          `grant select on ${t} to anon, authenticated;`,
        );
      }
      if (op.timestamps) {
        lines.push(
          `create trigger ${p("touch")} before update on ${t} for each row execute function lorz.touch_row();`,
        );
      }
      return { sql: lines.join("\n"), summary: `create table ${op.schema}.${op.table}` };
    }
    case "add_column":
      return {
        sql: `alter table ${t} add column ${columnSql(op.column)};`,
        summary: `add column ${op.table}.${op.column.name}`,
      };
    case "drop_column":
      return {
        sql: `alter table ${t} drop column ${quoteIdent(op.column)};`,
        summary: `drop column ${op.table}.${op.column}`,
      };
    case "rename_column":
      return {
        sql: `alter table ${t} rename column ${quoteIdent(op.column)} to ${quoteIdent(op.to)};`,
        summary: `rename column ${op.table}.${op.column} to ${op.to}`,
      };
    case "alter_column": {
      const c = `alter table ${t} alter column ${quoteIdent(op.column)}`;
      const lines: string[] = [];
      if (op.nullable !== undefined) lines.push(`${c} ${op.nullable ? "drop not null" : "set not null"};`);
      if (op.default) {
        // the type is resolved in apply(); here only "none" or a validated literal/function
        lines.push(`__DEFAULT__`);
      }
      if (!lines.length) throw bad("nothing to change");
      return { sql: lines.join("\n"), summary: `alter column ${op.table}.${op.column}` };
    }
    case "rename_table":
      return {
        sql: `alter table ${t} rename to ${quoteIdent(op.to)};`,
        summary: `rename table ${op.schema}.${op.table} to ${op.to}`,
      };
    case "drop_table":
      return { sql: `drop table ${t};`, summary: `drop table ${op.schema}.${op.table}` };
  }
}

export interface EditorDeps {
  pools: Pools;
  migrateUrl: string;
  ownerRole: string;
}

export class TableEditor {
  constructor(private readonly d: EditorDeps) {}

  private async audit(adminId: string, action: string, metadata: Record<string, unknown>) {
    await withServiceTransaction(this.d.pools.get("service"), (db) =>
      auditAs(db, {
        actorType: "platform_admin",
        actorId: adminId,
        action,
        targetType: "database",
        metadata,
      }),
    );
  }

  private async columnType(schema: string, table: string, column: string): Promise<string> {
    const { rows } = await this.d.pools.get("service").query<{ type: string }>(
      `select format_type(a.atttypid, a.atttypmod) as type from pg_attribute a
       join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and a.attname = $3 and a.attnum > 0 and not a.attisdropped`,
      [schema, table, column],
    );
    if (!rows[0]) throw new LorzError("NOT_FOUND", "column not found");
    return rows[0].type;
  }

  /** SQL for an operation, as it would run (for the confirmation dialog). */
  async preview(op: SchemaOp): Promise<{ sql: string; summary: string }> {
    const built = buildSchemaSql(op);
    if (op.op === "alter_column" && op.default) {
      const type = await this.columnType(op.schema, op.table, op.column);
      const c = `alter table ${quoteIdent(op.schema)}.${quoteIdent(op.table)} alter column ${quoteIdent(op.column)}`;
      const d = defaultSql(op.default, type.replace(/\(.*\)/, ""));
      built.sql = built.sql.replace("__DEFAULT__", d ? `${c} set default ${d};` : `${c} drop default;`);
    }
    return built;
  }

  async apply(adminId: string, op: SchemaOp): Promise<{ name: string; sql: string; summary: string }> {
    const { sql, summary } = await this.preview(op);
    try {
      const r = await applyStudioMigration({
        url: this.d.migrateUrl,
        ownerRole: this.d.ownerRole,
        sql,
        summary,
        createdBy: adminId,
      });
      await this.audit(adminId, "database.schema_changed", { summary, migration: r.name });
      return { ...r, sql, summary };
    } catch (err) {
      throw sqlError(err);
    }
  }

  /** MCP only accepts a typed studio operation and an exact SQL checksum, never free SQL. */
  async applyNamed(
    adminId: string,
    name: string,
    op: SchemaOp,
    expectedChecksum: string,
    provenance?: StudioMigrationProvenance,
  ) {
    const { sql, summary } = await this.preview(op);
    if (sha256Hex(sql) !== expectedChecksum) throw new LorzError("CONFLICT", "migration preview changed");
    const result = await applyStudioMigration({
      url: this.d.migrateUrl,
      ownerRole: this.d.ownerRole,
      sql,
      summary,
      createdBy: adminId,
      name,
      ...(provenance ? { provenance } : {}),
    });
    await this.audit(adminId, "database.schema_changed", { summary, migration: result.name });
    return { ...result, checksum: expectedChecksum };
  }

  async history(limit = 100) {
    // lorz_meta belongs to the owner role: read it like the migration runner does.
    const rows = await this.owner(async (c) => {
      const exists = (await c.query("select to_regclass('lorz_meta.studio_migrations') is not null as ok"))
        .rows[0]?.ok;
      if (!exists) return [];
      return (
        await c.query<{
          name: string;
          summary: string;
          sql: string;
          createdAt: Date;
          created_by: string | null;
        }>(
          `select name, summary, sql, created_at as "createdAt", created_by from lorz_meta.studio_migrations
           order by created_at desc limit $1`,
          [limit],
        )
      ).rows;
    });
    const ids = [...new Set(rows.map((r) => r.created_by).filter(Boolean))];
    const emails = new Map<string, string>();
    if (ids.length) {
      const { rows: users } = await this.d.pools
        .get("service")
        .query<{ id: string; email: string }>(
          "select id::text, email from auth.users where id::text = any($1)",
          [ids],
        );
      for (const u of users) emails.set(u.id, u.email);
    }
    return rows.map(({ created_by, ...r }) => ({
      ...r,
      createdBy: created_by ? (emails.get(created_by) ?? created_by) : null,
    }));
  }

  /* ---------------------------------------------------------------- rows */

  private async columns(schema: string, table: string) {
    const { rows } = await this.d.pools.get("service").query<{
      name: string;
      type: string;
      pk: boolean;
      generated: boolean;
    }>(
      `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
              coalesce((select true from pg_index i where i.indrelid = a.attrelid and i.indisprimary and a.attnum = any(i.indkey)), false) as pk,
              (a.attidentity = 'a' or a.attgenerated <> '') as generated
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and c.relkind in ('r','p') and a.attnum > 0 and not a.attisdropped
       order by a.attnum`,
      [schema, table],
    );
    if (!rows.length) throw new LorzError("NOT_FOUND", "table not found");
    return rows;
  }

  private async owner<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({
      connectionString: this.d.migrateUrl,
      application_name: "lorzobase-table-editor",
    });
    await c.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${quoteIdent(this.d.ownerRole)}`);
      await c.query("set local statement_timeout = '15s'");
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw sqlError(err);
    } finally {
      await c.end();
    }
  }

  /**
   * values: column → string (cast to the column type by PostgreSQL) or null. JSON columns
   * accept the JSON text; arrays the PostgreSQL array literal ({a,b}).
   */
  private assignments(
    cols: { name: string; type: string; generated: boolean }[],
    values: Record<string, unknown>,
  ) {
    const byName = new Map(cols.map((c) => [c.name, c]));
    const out: { col: string; type: string; value: string | null }[] = [];
    for (const [k, v] of Object.entries(values)) {
      const c = byName.get(k);
      if (!c) throw bad(`unknown column "${k}"`);
      if (c.generated) throw bad(`column "${k}" is generated`);
      if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean")
        throw bad(`value for "${k}" must be text, number, boolean or null`);
      out.push({ col: k, type: c.type, value: v === null ? null : String(v) });
    }
    return out;
  }

  private pkWhere(
    cols: { name: string; type: string; pk: boolean }[],
    key: Record<string, unknown>,
    offset: number,
  ) {
    const pks = cols.filter((c) => c.pk);
    if (!pks.length) throw bad("rows can only be edited in tables with a primary key");
    const params: (string | null)[] = [];
    const where = pks.map((c, i) => {
      const v = key[c.name];
      if (v === undefined || v === null) throw bad(`primary key "${c.name}" missing`);
      params.push(String(v));
      return `${quoteIdent(c.name)} = $${offset + i + 1}::${c.type}`;
    });
    return { where: where.join(" and "), params, pkNames: pks.map((c) => c.name) };
  }

  async insertRow(adminId: string, schema: string, table: string, values: Record<string, unknown>) {
    guard(schema);
    const cols = await this.columns(schema, table);
    const a = this.assignments(cols, values);
    const t = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    const sql = a.length
      ? `insert into ${t} (${a.map((x) => quoteIdent(x.col)).join(", ")}) values (${a.map((x, i) => `$${i + 1}::${x.type}`).join(", ")}) returning *`
      : `insert into ${t} default values returning *`;
    const row = await this.owner(
      async (c) =>
        (
          await c.query(
            sql,
            a.map((x) => x.value),
          )
        ).rows[0],
    );
    const pk = Object.fromEntries(cols.filter((c) => c.pk).map((c) => [c.name, row?.[c.name]]));
    await this.audit(adminId, "database.row_inserted", {
      schema,
      table,
      key: pk,
      columns: a.map((x) => x.col),
    });
    return { key: pk };
  }

  async updateRow(
    adminId: string,
    schema: string,
    table: string,
    key: Record<string, unknown>,
    values: Record<string, unknown>,
  ) {
    guard(schema);
    const cols = await this.columns(schema, table);
    const a = this.assignments(cols, values);
    if (!a.length) throw bad("nothing to change");
    const w = this.pkWhere(cols, key, a.length);
    const sql = `update ${quoteIdent(schema)}.${quoteIdent(table)} set ${a
      .map((x, i) => `${quoteIdent(x.col)} = $${i + 1}::${x.type}`)
      .join(", ")} where ${w.where}`;
    const n = await this.owner(
      async (c) => (await c.query(sql, [...a.map((x) => x.value), ...w.params])).rowCount ?? 0,
    );
    if (n !== 1) throw new LorzError("NOT_FOUND", "row not found");
    await this.audit(adminId, "database.row_updated", { schema, table, key, columns: a.map((x) => x.col) });
  }

  async deleteRow(adminId: string, schema: string, table: string, key: Record<string, unknown>) {
    guard(schema);
    const cols = await this.columns(schema, table);
    const w = this.pkWhere(cols, key, 0);
    const n = await this.owner(
      async (c) =>
        (await c.query(`delete from ${quoteIdent(schema)}.${quoteIdent(table)} where ${w.where}`, w.params))
          .rowCount ?? 0,
    );
    if (n !== 1) throw new LorzError("NOT_FOUND", "row not found");
    await this.audit(adminId, "database.row_deleted", { schema, table, key });
  }
}

/** PostgreSQL errors of an edit are answers for the admin (400), not server errors. */
function sqlError(err: unknown): unknown {
  const e = err as { code?: string; message?: string; detail?: string };
  if (e?.code && /^[0-9A-Z]{5}$/.test(e.code) && !e.code.startsWith("08")) {
    return new LorzError("BAD_REQUEST", e.message ?? "database error", {
      sqlState: e.code,
      ...(e.detail ? { detail: e.detail } : {}),
    });
  }
  return err;
}
