import type pg from "pg";

type Operation = "select" | "insert" | "update" | "delete";

export interface DataApiExport {
  tables: { table: string; schema?: string; operations: Operation[]; anonymous?: boolean }[];
  rpc: { name: string; schema?: string; anonymous?: boolean }[];
}

const OPS: Record<string, Operation> = {
  SELECT: "select",
  INSERT: "insert",
  UPDATE: "update",
  DELETE: "delete",
};

/**
 * data-api.json equivalent to Supabase's PostgREST exposure: every table, view and function of
 * the exposed schemas (Supabase default: `public`) that anon or authenticated may use, with
 * exactly those operations. LorzoBase exposes nothing by default, so without this a migrated
 * client gets 404 on /rest/v1. Grants and RLS stay the real boundary, as in Supabase.
 */
export async function generateDataApi(
  db: pg.ClientBase,
  schemas: string[] = ["public"],
): Promise<DataApiExport> {
  const grants = (
    await db.query<{ schema: string; name: string; grantee: string; privs: string[] }>(
      `select table_schema as schema, table_name as name, grantee, array_agg(distinct privilege_type::text) as privs
       from information_schema.role_table_grants
       where table_schema = any($1) and grantee in ('anon', 'authenticated')
         and privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
       group by 1, 2, 3 order by 1, 2, 3`,
      [schemas],
    )
  ).rows;
  const tables = new Map<string, DataApiExport["tables"][number]>();
  for (const g of grants) {
    const key = `${g.schema}.${g.name}`;
    const t = tables.get(key) ?? {
      table: g.name,
      ...(g.schema !== "public" ? { schema: g.schema } : {}),
      operations: [] as Operation[],
    };
    for (const p of g.privs) {
      const op = OPS[p];
      if (op && !t.operations.includes(op)) t.operations.push(op);
    }
    if (g.grantee === "anon") t.anonymous = true;
    tables.set(key, t);
  }
  for (const t of tables.values())
    t.operations.sort((a, b) => Object.values(OPS).indexOf(a) - Object.values(OPS).indexOf(b));

  const fns = (
    await db.query<{ schema: string; name: string; anon: boolean; overloads: number }>(
      `select n.nspname as schema, p.proname as name, bool_or(has_function_privilege('anon', p.oid, 'execute')) as anon,
              count(*)::int as overloads
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = any($1) and p.prokind = 'f'
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
         and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
         and p.prorettype <> 'trigger'::regtype
       group by 1, 2 order by 1, 2`,
      [schemas],
    )
  ).rows;
  return {
    tables: [...tables.values()],
    rpc: fns.map((f) => ({
      name: f.name,
      ...(f.schema !== "public" ? { schema: f.schema } : {}),
      ...(f.anon ? { anonymous: true } : {}),
    })),
  };
}

/** Merges into an existing data-api.json: entries already configured by hand win. */
export function mergeDataApi(
  existing: Partial<DataApiExport> | null,
  generated: DataApiExport,
): DataApiExport {
  const tables = [...(existing?.tables ?? [])];
  const has = (s: string | undefined, n: string) =>
    tables.some((t) => (t.schema ?? "public") === (s ?? "public") && t.table === n);
  for (const t of generated.tables) if (!has(t.schema, t.table)) tables.push(t);
  const rpc = [...(existing?.rpc ?? [])];
  for (const f of generated.rpc)
    if (!rpc.some((r) => (r.schema ?? "public") === (f.schema ?? "public") && r.name === f.name)) rpc.push(f);
  return { tables, rpc };
}
