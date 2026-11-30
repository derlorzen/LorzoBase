import { pipeline } from "node:stream/promises";
import type pg from "pg";
import { from as copyFrom, to as copyTo } from "pg-copy-streams";

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export interface TableResult {
  table: string;
  sourceRows: number;
  targetRows: number;
  checksumMatch: boolean;
  status: "copied" | "already-synced" | "skipped" | "failed";
  detail?: string;
}

export interface DataCopyResult {
  tables: TableResult[];
  cycles: string[];
  ok: boolean;
}

interface Tbl {
  oid: number;
  schema: string;
  name: string;
  q: string;
  /** Row level security hides rows from the source session (would copy – and verify – a subset). */
  hidden: boolean;
}

/** Topological order by foreign keys (parents first). Returns cyclic leftovers separately. */
export function orderByForeignKeys<T extends { oid: number }>(
  tables: T[],
  edges: { child: number; parent: number }[],
) {
  const ids = new Set(tables.map((t) => t.oid));
  const deps = new Map<number, Set<number>>(tables.map((t) => [t.oid, new Set()]));
  for (const e of edges)
    if (e.child !== e.parent && ids.has(e.child) && ids.has(e.parent)) deps.get(e.child)?.add(e.parent);
  const ordered: T[] = [];
  const left = new Map(tables.map((t) => [t.oid, t]));
  while (left.size) {
    const ready = [...left.values()].filter((t) => [...(deps.get(t.oid) ?? [])].every((p) => !left.has(p)));
    if (!ready.length) break;
    for (const t of ready) {
      ordered.push(t);
      left.delete(t.oid);
    }
  }
  return { ordered, cyclic: [...left.values()] };
}

async function columns(db: pg.ClientBase, q: string): Promise<string[]> {
  return (
    await db.query<{ c: string }>(
      `select attname as c from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped
         and attgenerated = '' order by attnum`,
      [q],
    )
  ).rows.map((r) => r.c);
}

async function primaryKey(db: pg.ClientBase, q: string): Promise<string[]> {
  return (
    await db.query<{ c: string }>(
      `select a.attname as c from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey, a.attnum)`,
      [q],
    )
  ).rows.map((r) => r.c);
}

async function fingerprint(
  db: pg.ClientBase,
  q: string,
  cols: string[],
): Promise<{ n: number; md5: string }> {
  const list = cols.map(ident).join(", ");
  const { rows } = await db.query<{ n: string; md5: string | null }>(
    // collate "C": the order (and so the checksum) must not depend on each database's locale.
    `select count(*)::text as n, md5(coalesce(string_agg(r, E'\\n' order by r collate "C"), '')) as md5
     from (select (row(${list}))::text as r from ${q}) t`,
  );
  return { n: Number(rows[0]?.n ?? 0), md5: rows[0]?.md5 ?? "" };
}

/**
 * Copies application data with COPY (binary-safe text format) in foreign-key order and
 * verifies every table by row count and an md5 over the ordered row texts on both sides.
 *
 * - The source is only read (read-only session). The target schema must exist already
 *   (project migrations applied first).
 * - Resumable: tables whose target content already matches are skipped; non-empty
 *   differing tables are refused unless `truncate` is set.
 * - User triggers on the target tables are disabled during the copy so that audit
 *   or updated_at triggers do not rewrite imported rows. FK constraints stay active.
 */
export async function copyData(
  source: pg.ClientBase,
  target: pg.ClientBase,
  opts: { schemas: string[]; exclude?: string[]; truncate?: boolean; onTable?: (r: TableResult) => void },
): Promise<DataCopyResult> {
  for (const db of [source, target])
    await db.query(
      "set timezone = 'UTC'; set extra_float_digits = 3; set datestyle = 'ISO, YMD'; set intervalstyle = 'postgres'",
    );
  const exclude = new Set(opts.exclude ?? []);
  const tables = (
    await source.query<Tbl>(
      `select c.oid::int as oid, n.nspname as schema, c.relname as name, format('%I.%I', n.nspname, c.relname) as q,
              c.relrowsecurity and not (
                (select rolsuper or rolbypassrls from pg_roles where rolname = current_user)
                or (pg_has_role(current_user, c.relowner, 'USAGE') and not c.relforcerowsecurity)) as hidden
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = any($1) and c.relkind in ('r','p') and not c.relispartition
         and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
       order by 2, 3`,
      [opts.schemas],
    )
  ).rows.filter((t) => !exclude.has(`${t.schema}.${t.name}`) && !exclude.has(t.name));
  const edges = (
    await source.query<{ child: number; parent: number }>(
      "select conrelid::int as child, confrelid::int as parent from pg_constraint where contype = 'f'",
    )
  ).rows;
  const { ordered, cyclic } = orderByForeignKeys(tables, edges);
  const res: DataCopyResult = { tables: [], cycles: cyclic.map((t) => t.q), ok: cyclic.length === 0 };

  for (const t of [...ordered, ...cyclic]) {
    const report = (r: TableResult) => {
      res.tables.push(r);
      if (r.status === "failed") res.ok = false;
      opts.onTable?.(r);
    };
    if (t.hidden) {
      report({
        table: t.q,
        sourceRows: 0,
        targetRows: 0,
        checksumMatch: false,
        status: "failed",
        detail:
          "row level security hides rows from the source user – connect as postgres or a role with BYPASSRLS",
      });
      continue;
    }
    const exists = (await target.query<{ ok: boolean }>("select to_regclass($1) is not null as ok", [t.q]))
      .rows[0]?.ok;
    if (!exists) {
      report({
        table: t.q,
        sourceRows: 0,
        targetRows: 0,
        checksumMatch: false,
        status: "failed",
        detail: "table missing on target – apply schema migrations first",
      });
      continue;
    }
    const srcCols = await columns(source, t.q);
    const tgtCols = new Set(await columns(target, t.q));
    const missing = srcCols.filter((c) => !tgtCols.has(c));
    if (missing.length) {
      report({
        table: t.q,
        sourceRows: 0,
        targetRows: 0,
        checksumMatch: false,
        status: "failed",
        detail: `columns missing on target: ${missing.join(", ")}`,
      });
      continue;
    }
    const src = await fingerprint(source, t.q, srcCols);
    const before = await fingerprint(target, t.q, srcCols);
    if (before.n === src.n && before.md5 === src.md5) {
      report({
        table: t.q,
        sourceRows: src.n,
        targetRows: before.n,
        checksumMatch: true,
        status: "already-synced",
      });
      continue;
    }
    if (before.n > 0 && !opts.truncate) {
      report({
        table: t.q,
        sourceRows: src.n,
        targetRows: before.n,
        checksumMatch: false,
        status: "failed",
        detail:
          "target table not empty and differs – rerun with --truncate (replaces it; rows with a primary key are updated in place)",
      });
      continue;
    }
    const list = srcCols.map(ident).join(", ");
    try {
      await target.query("begin");
      await target.query(`alter table ${t.q} disable trigger user`);
      const pk = before.n > 0 ? await primaryKey(target, t.q) : [];
      if (before.n > 0 && pk.length) {
        // Replace by primary key (update, insert, delete missing) instead of deleting everything:
        // rows referenced by already copied child tables (e.g. seed data) keep their identity.
        await target.query(
          `create temp table _lorz_copy on commit drop as select ${list} from ${t.q} with no data`,
        );
        await pipeline(
          source.query(copyTo(`copy (select ${list} from ${t.q}) to stdout`)),
          target.query(copyFrom(`copy _lorz_copy (${list}) from stdin`)),
        );
        const keys = pk.map(ident).join(", ");
        const rest = srcCols.filter((c) => !pk.includes(c));
        await target.query(
          `delete from ${t.q} t where not exists (select 1 from _lorz_copy c where ${pk.map((k) => `c.${ident(k)} is not distinct from t.${ident(k)}`).join(" and ")})`,
        );
        await target.query(
          `insert into ${t.q} (${list}) overriding system value select ${list} from _lorz_copy
           on conflict (${keys}) do ${rest.length ? `update set ${rest.map((c) => `${ident(c)} = excluded.${ident(c)}`).join(", ")}` : "nothing"}`,
        );
      } else {
        if (before.n > 0) await target.query(`delete from ${t.q}`);
        await pipeline(
          source.query(copyTo(`copy (select ${list} from ${t.q}) to stdout`)),
          target.query(copyFrom(`copy ${t.q} (${list}) from stdin`)),
        );
      }
      await target.query(`alter table ${t.q} enable trigger user`);
      // Advance sequences / identity columns past the imported values.
      const seqs = (
        await target.query<{ col: string; seq: string }>(
          `select a.attname as col, pg_get_serial_sequence($1, a.attname) as seq from pg_attribute a
           where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and pg_get_serial_sequence($1, a.attname) is not null`,
          [t.q],
        )
      ).rows;
      for (const s of seqs) {
        await target.query(
          `select setval($1, coalesce((select max(${ident(s.col)}) from ${t.q}), 0) + 1, false)`,
          [s.seq],
        );
      }
      const after = await fingerprint(target, t.q, srcCols);
      const match = after.n === src.n && after.md5 === src.md5;
      if (!match) {
        await target.query("rollback");
        report({
          table: t.q,
          sourceRows: src.n,
          targetRows: after.n,
          checksumMatch: false,
          status: "failed",
          detail: "checksum mismatch after copy – rolled back",
        });
        continue;
      }
      await target.query("commit");
      report({ table: t.q, sourceRows: src.n, targetRows: after.n, checksumMatch: true, status: "copied" });
    } catch (e) {
      await target.query("rollback").catch(() => undefined);
      report({
        table: t.q,
        sourceRows: src.n,
        targetRows: before.n,
        checksumMatch: false,
        status: "failed",
        detail: (e as Error).message,
      });
    }
  }
  return res;
}
