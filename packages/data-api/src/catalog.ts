import type { Queryable } from "@lorzobase/database";
import type { DataApiConfig, ForeignKey, RpcInfo, TableInfo } from "./types";

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export interface Catalog {
  tables: Map<string, TableInfo>;
  rpc: Map<string, RpcInfo>;
  foreignKeys: ForeignKey[];
}

/**
 * Loads metadata for the explicitly exposed objects only. Fails fast at startup
 * when an exposure points to a missing table, column or function.
 */
export async function loadCatalog(db: Queryable, config: DataApiConfig): Promise<Catalog> {
  const tables = new Map<string, TableInfo>();
  const byQualified = new Map<string, string>();
  for (const exp of config.tables ?? []) {
    const schema = exp.schema ?? "public";
    const resource = exp.name ?? exp.table;
    for (const id of [schema, exp.table, resource]) {
      if (!IDENT.test(id)) throw new Error(`data-api: invalid identifier "${id}"`);
    }
    if (tables.has(resource)) throw new Error(`data-api: duplicate resource "${resource}"`);
    const { rows } = await db.query<{ name: string; type: string }>(
      `select a.attname::text as name, format_type(a.atttypid, a.atttypmod) as type
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped and c.relkind in ('r','v','m','p','f')
       order by a.attnum`,
      [schema, exp.table],
    );
    if (!rows.length) throw new Error(`data-api: table or view ${schema}.${exp.table} not found`);
    const columns = new Map(rows.map((r) => [r.name, r]));
    const readable = new Set(exp.columns ?? rows.map((r) => r.name));
    const writable = new Set(exp.writableColumns ?? [...readable]);
    for (const c of [...readable, ...writable, ...(exp.tenantColumn ? [exp.tenantColumn] : [])]) {
      if (!columns.has(c)) throw new Error(`data-api: column ${schema}.${exp.table}.${c} not found`);
    }
    const pk = await db.query<{ name: string }>(
      `select a.attname::text as name from pg_index i
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = to_regclass($1) and i.indisprimary order by array_position(i.indkey, a.attnum)`,
      [`"${schema}"."${exp.table}"`],
    );
    tables.set(resource, {
      resource,
      schema,
      table: exp.table,
      columns,
      readable,
      writable,
      primaryKey: pk.rows.map((r) => r.name),
      exposure: exp,
    });
    byQualified.set(`${schema}.${exp.table}`, resource);
  }

  const foreignKeys: ForeignKey[] = [];
  if (tables.size) {
    const { rows } = await db.query<{
      conname: string;
      src: string;
      dst: string;
      src_cols: string[];
      dst_cols: string[];
    }>(
      `select con.conname,
              sn.nspname || '.' || sc.relname as src, dn.nspname || '.' || dc.relname as dst,
              array(select attname::text from unnest(con.conkey) with ordinality k(n, o) join pg_attribute on attrelid = con.conrelid and attnum = k.n order by k.o) as src_cols,
              array(select attname::text from unnest(con.confkey) with ordinality k(n, o) join pg_attribute on attrelid = con.confrelid and attnum = k.n order by k.o) as dst_cols
       from pg_constraint con
       join pg_class sc on sc.oid = con.conrelid join pg_namespace sn on sn.oid = sc.relnamespace
       join pg_class dc on dc.oid = con.confrelid join pg_namespace dn on dn.oid = dc.relnamespace
       where con.contype = 'f' and (sn.nspname || '.' || sc.relname) = any($1) and (dn.nspname || '.' || dc.relname) = any($1)`,
      [[...byQualified.keys()]],
    );
    for (const r of rows) {
      foreignKeys.push({
        constraint: r.conname,
        from: byQualified.get(r.src) as string,
        fromColumns: r.src_cols,
        to: byQualified.get(r.dst) as string,
        toColumns: r.dst_cols,
      });
    }
  }

  const rpc = new Map<string, RpcInfo>();
  for (const exp of config.rpc ?? []) {
    const schema = exp.schema ?? "public";
    if (rpc.has(exp.name)) throw new Error(`data-api: duplicate RPC "${exp.name}"`);
    if (!IDENT.test(schema) || !IDENT.test(exp.name))
      throw new Error(`data-api: invalid rpc identifier "${exp.name}"`);
    const { rows } = await db.query<{
      oid: string;
      arg_names: string[] | null;
      arg_types: string[];
      n_defaults: number;
      n_in: number;
      retset: boolean;
      ret_type: string;
      ret_kind: string;
      volatility: string;
    }>(
      `select p.oid::text as oid, p.proargnames as arg_names,
              array(select format_type(t, null) from unnest(p.proargtypes) t) as arg_types,
              p.pronargdefaults as n_defaults, p.pronargs as n_in, p.proretset as retset,
              format_type(p.prorettype, null) as ret_type,
              case when p.prorettype = 'void'::regtype then 'void'
                   when t.typtype = 'c' or p.prorettype = 'record'::regtype then 'composite' else 'scalar' end as ret_kind,
              case p.provolatile when 'i' then 'immutable' when 's' then 'stable' else 'volatile' end as volatility
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_type t on t.oid = p.prorettype
       where n.nspname = $1 and p.proname = $2 and p.prokind = 'f'`,
      [schema, exp.name],
    );
    if (rows.length === 0) throw new Error(`data-api: function ${schema}.${exp.name} not found`);
    if (rows.length > 1)
      throw new Error(`data-api: overloaded function ${schema}.${exp.name} is not supported`);
    const r = rows[0] as (typeof rows)[number];
    if (exp.argumentTypes && JSON.stringify(exp.argumentTypes) !== JSON.stringify(r.arg_types)) {
      throw new Error(`data-api: signature mismatch for ${schema}.${exp.name}`);
    }
    if (exp.serviceRoleOnly) {
      if (exp.anonymous === true || exp.allowGet !== false || !exp.argumentTypes) {
        throw new Error(
          "data-api: service-only RPC requires explicit signature, POST-only and no anonymous access",
        );
      }
      const { rows: grants } = await db.query<{ service: boolean; anon: boolean; authenticated: boolean }>(
        `select has_function_privilege('service_role', $1::oid, 'EXECUTE') as service,
                has_function_privilege('anon', $1::oid, 'EXECUTE') as anon,
                has_function_privilege('authenticated', $1::oid, 'EXECUTE') as authenticated`,
        [r.oid],
      );
      const g = grants[0];
      if (!g?.service || g.anon || g.authenticated) {
        throw new Error(`data-api: unsafe SQL grants for service-only RPC ${schema}.${exp.name}`);
      }
    }
    const names = (r.arg_names ?? []).slice(0, r.n_in);
    if (names.length !== r.n_in || names.some((n) => !n)) {
      throw new Error(`data-api: function ${schema}.${exp.name} must use named arguments`);
    }
    rpc.set(exp.name, {
      name: exp.name,
      schema,
      args: names.map((name, i) => ({
        name,
        type: r.arg_types[i] as string,
        hasDefault: i >= r.n_in - r.n_defaults,
      })),
      returnsSet: r.retset,
      returnKind: r.ret_kind as RpcInfo["returnKind"],
      volatility: r.volatility as RpcInfo["volatility"],
      exposure: exp,
    });
  }
  return { tables, rpc, foreignKeys };
}
