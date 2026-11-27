import { DataApiError } from "./types";

/** PostgREST-compatible query syntax (subset). Only parses – validation happens in the builder. */

export type SelectItem =
  | { kind: "column"; name: string; alias?: string | undefined }
  | { kind: "star" }
  | {
      kind: "embed";
      resource: string;
      alias?: string | undefined;
      hint?: string | undefined;
      items: SelectItem[];
    };

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "like" | "ilike" | "is" | "in";
export interface Condition {
  kind: "cond";
  column: string;
  op: FilterOp;
  negate: boolean;
  value: string | string[];
}
export interface Logic {
  kind: "logic";
  op: "and" | "or";
  negate: boolean;
  children: (Condition | Logic)[];
}
export type FilterNode = Condition | Logic;

export interface OrderItem {
  column: string;
  dir: "asc" | "desc";
  nulls?: "first" | "last" | undefined;
}

const bad = (msg: string, details?: string) => new DataApiError(400, "PGRST100", msg, details ?? null);
const NAME = /^[a-z_][a-z0-9_]{0,62}$/i;

/** Splits on `sep` at nesting depth 0, honouring double quotes. */
export function splitTopLevel(input: string, sep = ","): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (ch === '"' && input[i - 1] !== "\\") quoted = !quoted;
    if (!quoted) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth < 0) throw bad("unbalanced parentheses");
      if (ch === sep && depth === 0) {
        out.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (depth !== 0 || quoted) throw bad("unbalanced parentheses or quotes");
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

export function parseSelect(input: string | undefined, depth = 0): SelectItem[] {
  if (depth > 3) throw bad("embedding is limited to 3 levels");
  if (!input || input.trim() === "" || input.trim() === "*") return [{ kind: "star" }];
  if (input.length > 2000) throw bad("select is too long");
  return splitTopLevel(input).map((raw) => {
    if (raw === "*") return { kind: "star" } as const;
    const paren = raw.indexOf("(");
    if (paren !== -1) {
      if (!raw.endsWith(")")) throw bad(`invalid embed "${raw}"`);
      const head = raw.slice(0, paren);
      const inner = raw.slice(paren + 1, -1);
      const [aliasPart, rest] = head.includes(":")
        ? (head.split(":", 2) as [string, string])
        : [undefined, head];
      const [resource, hint] = rest.split("!", 2) as [string, string | undefined];
      for (const n of [aliasPart, resource, hint])
        if (n !== undefined && !NAME.test(n)) throw bad(`invalid name in "${raw}"`);
      return {
        kind: "embed",
        resource,
        alias: aliasPart,
        hint,
        items: parseSelect(inner, depth + 1),
      } as const;
    }
    if (raw.includes("::") || raw.includes("->"))
      throw bad(`casts and JSON paths are not supported ("${raw}")`);
    const [alias, name] = raw.includes(":") ? (raw.split(":", 2) as [string, string]) : [undefined, raw];
    if (!NAME.test(name) || (alias !== undefined && !NAME.test(alias))) throw bad(`invalid column "${raw}"`);
    return { kind: "column", name, alias } as const;
  });
}

function unquote(v: string): string {
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\"/g, '"') : v;
}

const OPS = new Set<FilterOp>(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in"]);

/** Parses "op.value" / "not.op.value" for a column. */
export function parseCondition(column: string, expr: string): Condition {
  if (!NAME.test(column)) throw bad(`invalid filter column "${column}"`);
  let negate = false;
  let rest = expr;
  if (rest.startsWith("not.")) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot = rest.indexOf(".");
  if (dot === -1) throw bad(`invalid filter "${column}=${expr}"`, "expected <operator>.<value>");
  const op = rest.slice(0, dot) as FilterOp;
  const raw = rest.slice(dot + 1);
  if (!OPS.has(op)) throw bad(`unsupported operator "${op}"`);
  if (op === "in") {
    if (!raw.startsWith("(") || !raw.endsWith(")")) throw bad("in() expects a parenthesised list");
    const items = splitTopLevel(raw.slice(1, -1)).map(unquote);
    if (items.length > 1000) throw bad("in() supports at most 1000 values");
    return { kind: "cond", column, op, negate, value: items };
  }
  if (op === "is" && !["null", "true", "false", "unknown"].includes(raw))
    throw bad("is. expects null, true, false or unknown");
  return { kind: "cond", column, op, negate, value: unquote(raw) };
}

/** Parses or=(a.eq.1,and(b.gt.2,c.lt.3)) style logic trees. */
export function parseLogic(op: "and" | "or", negate: boolean, expr: string, depth = 0): Logic {
  if (depth > 5) throw bad("logical filters are limited to 5 levels");
  if (!expr.startsWith("(") || !expr.endsWith(")")) throw bad(`${op} expects a parenthesised list`);
  const children = splitTopLevel(expr.slice(1, -1)).map((part): FilterNode => {
    const m = /^(not\.)?(and|or)(\(.*\))$/s.exec(part);
    if (m) return parseLogic(m[2] as "and" | "or", Boolean(m[1]), m[3] as string, depth + 1);
    const dot = part.indexOf(".");
    if (dot === -1) throw bad(`invalid condition "${part}"`);
    return parseCondition(part.slice(0, dot), part.slice(dot + 1));
  });
  return { kind: "logic", op, negate, children };
}

export function parseOrder(input: string | undefined): OrderItem[] {
  if (!input) return [];
  return splitTopLevel(input).map((part) => {
    const [column, ...mods] = part.split(".");
    if (!column || !NAME.test(column)) throw bad(`invalid order column "${part}"`);
    const item: OrderItem = { column, dir: "asc" };
    for (const m of mods) {
      if (m === "asc" || m === "desc") item.dir = m;
      else if (m === "nullsfirst") item.nulls = "first";
      else if (m === "nullslast") item.nulls = "last";
      else throw bad(`invalid order modifier "${m}"`);
    }
    return item;
  });
}

export const RESERVED_PARAMS = new Set([
  "select",
  "order",
  "limit",
  "offset",
  "on_conflict",
  "columns",
  "cursor",
]);

export interface ParsedQuery {
  select: SelectItem[];
  filters: FilterNode[];
  order: OrderItem[];
  limit?: number | undefined;
  offset?: number | undefined;
  onConflict?: string[] | undefined;
  cursor?: string | undefined;
}

export function parseQuery(params: Record<string, string | string[] | undefined>): ParsedQuery {
  const filters: FilterNode[] = [];
  const one = (k: string) => {
    const v = params[k];
    if (Array.isArray(v)) throw bad(`parameter "${k}" given more than once`);
    return v;
  };
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || RESERVED_PARAMS.has(key)) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      const logic = /^(not\.)?(and|or)$/.exec(key);
      if (logic) filters.push(parseLogic(logic[2] as "and" | "or", Boolean(logic[1]), v));
      else if (key.includes(".")) throw bad(`filters on embedded resources are not supported ("${key}")`);
      else filters.push(parseCondition(key, v));
    }
  }
  const int = (k: string) => {
    const v = one(k);
    if (v === undefined) return undefined;
    if (!/^\d{1,9}$/.test(v)) throw bad(`"${k}" must be a non-negative integer`);
    return Number(v);
  };
  const onConflict = one("on_conflict");
  return {
    select: parseSelect(one("select")),
    filters,
    order: parseOrder(one("order")),
    limit: int("limit"),
    offset: int("offset"),
    onConflict: onConflict ? onConflict.split(",").map((s) => s.trim()) : undefined,
    cursor: one("cursor"),
  };
}
