import { decodeCursor } from "@lorzobase/core";
import { quoteIdent as qi } from "@lorzobase/database";
import type { Catalog } from "./catalog";
import type { FilterNode, OrderItem, ParsedQuery, SelectItem } from "./parser";
import { DataApiError, type RpcInfo, type TableInfo } from "./types";

export class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

export interface BuiltQuery {
  text: string;
  values: unknown[];
  /** Resources touched (for anonymous-access checks). */
  resources: Set<string>;
  /** Number of order keys exported as column `k` (cursor mode). */
  cursorKeys?: string[];
}

const table = (t: TableInfo) => `${qi(t.schema)}.${qi(t.table)}`;
const err400 = (msg: string, code = "PGRST100") => new DataApiError(400, code, msg);

function readableColumn(t: TableInfo, col: string): string {
  if (!t.readable.has(col)) {
    throw new DataApiError(400, "42703", `column ${t.resource}.${col} does not exist or is not exposed`);
  }
  return col;
}

class SelectBuilder {
  private n = 0;
  readonly resources = new Set<string>();
  constructor(private readonly catalog: Catalog) {}

  list(t: TableInfo, items: SelectItem[], alias: string, depth: number): string {
    this.resources.add(t.resource);
    const parts: string[] = [];
    for (const it of items) {
      if (it.kind === "star") {
        for (const c of t.readable) parts.push(`${alias}.${qi(c)}`);
      } else if (it.kind === "column") {
        parts.push(`${alias}.${qi(readableColumn(t, it.name))} as ${qi(it.alias ?? it.name)}`);
      } else {
        parts.push(this.embed(t, it, alias, depth));
      }
    }
    if (!parts.length) throw err400("empty select");
    return parts.join(", ");
  }

  private embed(
    t: TableInfo,
    it: Extract<SelectItem, { kind: "embed" }>,
    alias: string,
    depth: number,
  ): string {
    const target = this.catalog.tables.get(it.resource);
    if (!target?.exposure.operations.includes("select")) {
      throw new DataApiError(
        400,
        "PGRST200",
        `could not find a relationship between ${t.resource} and ${it.resource}`,
      );
    }
    let rels = this.catalog.foreignKeys.flatMap((fk) => {
      const out: { kind: "one" | "many"; fk: typeof fk }[] = [];
      if (fk.from === t.resource && fk.to === target.resource) out.push({ kind: "one", fk });
      if (fk.from === target.resource && fk.to === t.resource) out.push({ kind: "many", fk });
      return out;
    });
    if (it.hint)
      rels = rels.filter((r) => r.fk.constraint === it.hint || r.fk.fromColumns.includes(it.hint as string));
    if (rels.length === 0) {
      throw new DataApiError(
        400,
        "PGRST200",
        `could not find a relationship between ${t.resource} and ${it.resource}`,
      );
    }
    if (rels.length > 1) {
      throw new DataApiError(
        300,
        "PGRST201",
        `more than one relationship between ${t.resource} and ${it.resource}; use ${it.resource}!<constraint>`,
        rels.map((r) => r.fk.constraint).join(", "),
      );
    }
    const rel = rels[0] as (typeof rels)[number];
    const k = ++this.n;
    const sub = `e${k}`;
    const inner = this.list(target, it.items, sub, depth + 1);
    const name = qi(it.alias ?? it.resource);
    if (rel.kind === "one") {
      const on = rel.fk.toColumns
        .map((c, i) => `${sub}.${qi(c)} = ${alias}.${qi(rel.fk.fromColumns[i] as string)}`)
        .join(" and ");
      return `(select row_to_json(s${k}) from (select ${inner} from ${table(target)} ${sub} where ${on} limit 1) s${k}) as ${name}`;
    }
    const on = rel.fk.fromColumns
      .map((c, i) => `${sub}.${qi(c)} = ${alias}.${qi(rel.fk.toColumns[i] as string)}`)
      .join(" and ");
    const cap = target.exposure.maxRows ?? 1000;
    return `coalesce((select json_agg(s${k}) from (select ${inner} from ${table(target)} ${sub} where ${on} limit ${cap}) s${k}), '[]'::json) as ${name}`;
  }
}

/** Adds the verified-tenant predicate (see TableExposure.tenantColumn). */
function tenantScope(
  t: TableInfo,
  alias: string,
  params: Params,
  tenantId: string | null | undefined,
): string {
  const col = t.exposure.tenantColumn;
  if (!col || !tenantId) return "";
  return ` and ${alias}.${qi(col)} = ${params.add(tenantId)}`;
}

export function buildWhere(t: TableInfo, nodes: FilterNode[], alias: string, params: Params): string {
  const one = (n: FilterNode): string => {
    if (n.kind === "logic") {
      if (!n.children.length) throw err400("empty logical filter");
      const inner = n.children.map(one).join(n.op === "and" ? " and " : " or ");
      return n.negate ? `not (${inner})` : `(${inner})`;
    }
    const col = `${alias}.${qi(readableColumn(t, n.column))}`;
    let sql: string;
    switch (n.op) {
      case "eq":
        sql = `${col} = ${params.add(n.value)}`;
        break;
      case "neq":
        sql = `${col} <> ${params.add(n.value)}`;
        break;
      case "gt":
        sql = `${col} > ${params.add(n.value)}`;
        break;
      case "gte":
        sql = `${col} >= ${params.add(n.value)}`;
        break;
      case "lt":
        sql = `${col} < ${params.add(n.value)}`;
        break;
      case "lte":
        sql = `${col} <= ${params.add(n.value)}`;
        break;
      case "like":
      case "ilike":
        sql = `${col}::text ${n.op} ${params.add(String(n.value).replace(/\*/g, "%"))}`;
        break;
      case "in":
        sql = `${col} = any(${params.add(n.value)})`;
        break;
      case "is":
        sql = `${col} is ${{ null: "null", true: "true", false: "false", unknown: "unknown" }[n.value as string]}`;
        break;
    }
    return n.negate ? `not (${sql})` : sql;
  };
  return nodes.length ? nodes.map(one).join(" and ") : "true";
}

function buildOrder(t: TableInfo, order: OrderItem[], alias: string): string {
  if (!order.length) return "";
  return ` order by ${order
    .map((o) => `${alias}.${qi(readableColumn(t, o.column))} ${o.dir}${o.nulls ? ` nulls ${o.nulls}` : ""}`)
    .join(", ")}`;
}

export function resolveTable(
  catalog: Catalog,
  resource: string,
  op: "select" | "insert" | "update" | "delete",
): TableInfo {
  const t = catalog.tables.get(resource);
  if (!t) throw new DataApiError(404, "PGRST205", `resource "${resource}" not found`);
  if (!t.exposure.operations.includes(op)) {
    throw new DataApiError(405, "PGRST105", `${op} is not allowed on "${resource}"`);
  }
  return t;
}

export function buildSelect(
  catalog: Catalog,
  resource: string,
  q: ParsedQuery,
  tenantId?: string | null,
): BuiltQuery {
  const t = resolveTable(catalog, resource, "select");
  const params = new Params();
  const sb = new SelectBuilder(catalog);
  const list = sb.list(t, q.select, "t0", 0);
  const max = t.exposure.maxRows ?? 1000;
  const limit = Math.min(q.limit ?? max, max);
  const where = buildWhere(t, q.filters, "t0", params) + tenantScope(t, "t0", params, tenantId);

  if (q.cursor !== undefined) {
    // Keyset pagination: uniform direction, primary key appended as tie breaker.
    const order = [...q.order];
    if (!order.length && !t.primaryKey.length)
      throw err400("cursor pagination requires an order or a primary key");
    const dir = order[0]?.dir ?? "asc";
    if (order.some((o) => o.dir !== dir || o.nulls))
      throw err400("cursor pagination requires one sort direction without nulls modifiers");
    for (const pk of t.primaryKey) if (!order.some((o) => o.column === pk)) order.push({ column: pk, dir });
    const keys = order.map((o) => readableColumn(t, o.column));
    let cond = "";
    if (q.cursor !== "") {
      const vals = decodeCursor(q.cursor, keys.length);
      if (vals.some((v) => v === null)) throw err400("cursor contains null sort values");
      cond = ` and (${keys.map((k) => `t0.${qi(k)}`).join(", ")}) ${dir === "asc" ? ">" : "<"} (${vals
        .map((v, i) => `${params.add(v)}::${t.columns.get(keys[i] as string)?.type ?? "text"}`)
        .join(", ")})`;
    }
    const text = `select (select row_to_json(_x)::text from (select ${list}) _x) as j, json_build_array(${keys
      .map((k) => `t0.${qi(k)}`)
      .join(
        ", ",
      )})::text as k from ${table(t)} t0 where ${where}${cond}${buildOrder(t, order, "t0")} limit ${limit + 1}`;
    return { text, values: params.values, resources: sb.resources, cursorKeys: keys };
  }

  const offset = q.offset ? ` offset ${q.offset}` : "";
  const text = `select row_to_json(_s)::text as j from (select ${list} from ${table(t)} t0 where ${where}${buildOrder(t, q.order, "t0")} limit ${limit}${offset}) _s`;
  return { text, values: params.values, resources: sb.resources };
}

export function buildCount(
  catalog: Catalog,
  resource: string,
  q: ParsedQuery,
  tenantId?: string | null,
): BuiltQuery {
  const t = resolveTable(catalog, resource, "select");
  if (t.exposure.allowCount === false)
    throw new DataApiError(400, "PGRST102", "count is disabled for this resource");
  const params = new Params();
  const where = buildWhere(t, q.filters, "t0", params) + tenantScope(t, "t0", params, tenantId);
  return {
    text: `select count(*)::bigint as n from ${table(t)} t0 where ${where}`,
    values: params.values,
    resources: new Set([t.resource]),
  };
}

function returning(catalog: Catalog, t: TableInfo, q: ParsedQuery, cte: string, returnRows: boolean) {
  if (!returnRows) return { tail: `select null::text as j from _m`, resources: new Set([t.resource]) };
  const sb = new SelectBuilder(catalog);
  const list = sb.list(t, q.select, "t0", 0);
  return {
    tail: `select row_to_json(_s)::text as j from (select ${list} from ${cte} t0) _s`,
    resources: sb.resources,
  };
}

function bodyColumns(t: TableInfo, rows: Record<string, unknown>[]): string[] {
  const cols = new Set<string>();
  for (const r of rows) {
    if (typeof r !== "object" || r === null || Array.isArray(r))
      throw err400("body must be an object or an array of objects", "PGRST102");
    for (const k of Object.keys(r)) {
      if (!t.writable.has(k))
        throw new DataApiError(400, "PGRST204", `column "${k}" of "${t.resource}" is not writable`);
      cols.add(k);
    }
  }
  if (!cols.size) throw err400("body has no columns", "PGRST102");
  return [...cols];
}

export function buildInsert(
  catalog: Catalog,
  resource: string,
  q: ParsedQuery,
  body: unknown,
  opts: { returnRows: boolean; upsert?: "merge" | "ignore" },
): BuiltQuery {
  const t = resolveTable(catalog, resource, "insert");
  const rows = (Array.isArray(body) ? body : [body]) as Record<string, unknown>[];
  if (rows.length === 0) throw err400("empty body", "PGRST102");
  if (rows.length > 10_000) throw err400("at most 10000 rows per request", "PGRST102");
  const cols = bodyColumns(t, rows);
  const params = new Params();
  const p = params.add(JSON.stringify(rows));
  const colList = cols.map(qi).join(", ");
  let conflict = "";
  if (opts.upsert) {
    if (!t.exposure.operations.includes("update") && opts.upsert === "merge") {
      throw new DataApiError(405, "PGRST105", `upsert requires update on "${resource}"`);
    }
    const target = q.onConflict ?? t.primaryKey;
    if (!target.length) throw err400("on_conflict is required for upserts");
    for (const c of target) readableColumn(t, c);
    const updates = cols.filter((c) => !target.includes(c));
    conflict =
      opts.upsert === "ignore" || !updates.length
        ? ` on conflict (${target.map(qi).join(", ")}) do nothing`
        : ` on conflict (${target.map(qi).join(", ")}) do update set ${updates.map((c) => `${qi(c)} = excluded.${qi(c)}`).join(", ")}`;
  }
  const ret = returning(catalog, t, q, "_m", opts.returnRows);
  const text = `with _m as (insert into ${table(t)} (${colList}) select ${colList} from json_populate_recordset(null::${table(t)}, ${p}::json)${conflict} returning *) ${ret.tail}`;
  return { text, values: params.values, resources: ret.resources };
}

export function buildUpdate(
  catalog: Catalog,
  resource: string,
  q: ParsedQuery,
  body: unknown,
  returnRows: boolean,
  tenantId?: string | null,
): BuiltQuery {
  const t = resolveTable(catalog, resource, "update");
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw err400("body must be an object", "PGRST102");
  if (!q.filters.length && !t.exposure.allowUnfilteredWrites) {
    throw new DataApiError(400, "PGRST106", "update without filters is not allowed");
  }
  const cols = bodyColumns(t, [body as Record<string, unknown>]);
  const params = new Params();
  const p = params.add(JSON.stringify(body));
  const where = buildWhere(t, q.filters, "t0", params) + tenantScope(t, "t0", params, tenantId);
  const ret = returning(catalog, t, q, "_m", returnRows);
  const text = `with _m as (update ${table(t)} t0 set ${cols.map((c) => `${qi(c)} = _v.${qi(c)}`).join(", ")} from json_populate_record(null::${table(t)}, ${p}::json) _v where ${where} returning t0.*) ${ret.tail}`;
  return { text, values: params.values, resources: ret.resources };
}

export function buildDelete(
  catalog: Catalog,
  resource: string,
  q: ParsedQuery,
  returnRows: boolean,
  tenantId?: string | null,
): BuiltQuery {
  const t = resolveTable(catalog, resource, "delete");
  if (!q.filters.length && !t.exposure.allowUnfilteredWrites) {
    throw new DataApiError(400, "PGRST106", "delete without filters is not allowed");
  }
  const params = new Params();
  const where = buildWhere(t, q.filters, "t0", params) + tenantScope(t, "t0", params, tenantId);
  const ret = returning(catalog, t, q, "_m", returnRows);
  return {
    text: `with _m as (delete from ${table(t)} t0 where ${where} returning t0.*) ${ret.tail}`,
    values: params.values,
    resources: ret.resources,
  };
}

export function buildRpc(
  fn: RpcInfo,
  args: Record<string, unknown>,
): BuiltQuery & { kind: "rows" | "single" | "void" } {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw err400("rpc arguments must be an object", "PGRST102");
  const known = new Map(fn.args.map((a) => [a.name, a]));
  for (const k of Object.keys(args)) {
    if (!known.has(k)) throw new DataApiError(404, "PGRST202", `function ${fn.name} has no argument "${k}"`);
  }
  const missing = fn.args.filter((a) => !a.hasDefault && !(a.name in args));
  if (missing.length) {
    throw new DataApiError(
      400,
      "PGRST202",
      `missing argument(s) for ${fn.name}: ${missing.map((a) => a.name).join(", ")}`,
    );
  }
  const provided = fn.args.filter((a) => a.name in args);
  const params = new Params();
  const call = `${qi(fn.schema)}.${qi(fn.name)}(${provided.map((a) => `${qi(a.name)} => _a.${qi(a.name)}`).join(", ")})`;
  const from = provided.length
    ? ` from json_to_record(${params.add(JSON.stringify(args))}::json) as _a(${provided.map((a) => `${qi(a.name)} ${a.type}`).join(", ")})`
    : "";
  const resources = new Set<string>();
  if (fn.returnKind === "void")
    return { text: `select ${call}${from}`, values: params.values, resources, kind: "void" };
  if (fn.returnsSet) {
    const cap = fn.exposure.maxRows ?? 10_000;
    const src = provided.length ? `${from}, lateral ${call} _r` : ` from ${call} _r`;
    return {
      text: `select to_json(_r)::text as j${src} limit ${cap}`,
      values: params.values,
      resources,
      kind: "rows",
    };
  }
  return {
    text: `select to_json(${call})::text as j${from}`,
    values: params.values,
    resources,
    kind: "single",
  };
}
