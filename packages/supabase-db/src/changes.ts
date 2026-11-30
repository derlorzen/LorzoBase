import type { Logger, Principal } from "@lorzobase/core";
import { withContext } from "@lorzobase/database";
import pg from "pg";

/** One `postgres_changes` binding of a supabase-js channel. */
export interface ChangeBinding {
  event: "*" | "INSERT" | "UPDATE" | "DELETE";
  schema: string;
  table?: string | undefined;
  filter?: string | undefined;
}

/**
 * `data` of a `postgres_changes` message as Supabase Realtime sends it on the wire;
 * supabase-js turns it into `{ eventType, new, old }` and converts values by column type.
 */
export interface ChangePayload {
  schema: string;
  table: string;
  commit_timestamp: string;
  type: "INSERT" | "UPDATE" | "DELETE";
  record?: Record<string, unknown>;
  old_record?: Record<string, unknown>;
  /** Column names with PostgreSQL type names (`int8`, `text`, `uuid`, `_text` …). */
  columns: { name: string; type: string }[];
  errors: null;
}

export interface ChangeSubscription {
  /** Server ids per binding, in the order of the bindings (supabase-js matches on them). */
  ids: number[];
  close(): void;
}

interface Notice {
  s: string;
  t: string;
  op: "INSERT" | "UPDATE" | "DELETE";
  ts: string;
  pk: Record<string, unknown>;
}

interface Sub {
  principal: () => Principal;
  bindings: (ChangeBinding & { id: number; test: ((row: Record<string, unknown>) => boolean) | null })[];
  deliver: (payload: ChangePayload, ids: number[]) => void;
}

export interface PostgresChangesOptions {
  /** API pool: rows are re-read with the subscriber's role and claims (RLS applies). */
  apiPool: pg.Pool;
  /** Owner connection (DATABASE_URL) for LISTEN and for keeping the change triggers in sync. */
  ownerUrl: string;
  ownerRole: string;
  logger: Logger;
  ssl?: pg.ClientConfig["ssl"];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const FILTER = /^([A-Za-z_][A-Za-z0-9_]{0,62})=(eq|neq|lt|lte|gt|gte|in)\.(.*)$/s;

/** Parses a Supabase realtime filter (`column=op.value`) into a row predicate. */
export function parseFilter(filter: string): (row: Record<string, unknown>) => boolean {
  const m = FILTER.exec(filter);
  if (!m) throw new Error(`invalid filter: ${filter}`);
  const [, col, op, raw] = m as unknown as [string, string, string, string];
  const values =
    op === "in"
      ? raw
          .replace(/^\(|\)$/g, "")
          .split(",")
          .map((v) => v.trim().replace(/^"|"$/g, ""))
      : [raw];
  const cmp = (a: unknown, b: string): number => {
    const n = Number(a);
    if (typeof a === "number" || (a !== null && a !== "" && !Number.isNaN(n) && !Number.isNaN(Number(b))))
      return n - Number(b);
    const s = a === null || a === undefined ? "" : String(a);
    return s < b ? -1 : s > b ? 1 : 0;
  };
  return (row) => {
    const v = row[col];
    const str = v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : String(v);
    switch (op) {
      case "eq":
        return str === values[0];
      case "neq":
        return str !== values[0];
      case "in":
        return str !== null && values.includes(str);
      case "lt":
        return str !== null && cmp(v, values[0] as string) < 0;
      case "lte":
        return str !== null && cmp(v, values[0] as string) <= 0;
      case "gt":
        return str !== null && cmp(v, values[0] as string) > 0;
      default:
        return str !== null && cmp(v, values[0] as string) >= 0;
    }
  };
}

/**
 * postgres_changes for supabase-js (module supabase-db). Change triggers exist only on tables
 * of the publication supabase_realtime and send operation + primary key; each change is
 * re-read once per subscriber with that subscriber's RLS (Supabase semantics: a subscriber only
 * receives rows it may read). DELETE carries the primary key only, unfiltered, as in Supabase.
 */
export class PostgresChanges {
  private listener: pg.Client | null = null;
  private subs = new Set<Sub>();
  private nextId = 1;
  private stopped = true;
  private chain: Promise<void> = Promise.resolve();
  private columns = new Map<string, { name: string; type: string; sql: string }[]>();

  constructor(private readonly opts: PostgresChangesOptions) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.syncTriggers();
    await this.listen();
  }

  /** Adds/removes change triggers to match supabase_realtime (startup, after migrations). */
  async syncTriggers(): Promise<{ table_name: string; action: string }[]> {
    const c = new pg.Client({
      connectionString: this.opts.ownerUrl,
      application_name: "lorzobase:changes",
      ssl: this.opts.ssl,
    });
    await c.connect();
    try {
      await c.query(`set role "${this.opts.ownerRole.replace(/"/g, '""')}"`);
      const { rows } = await c.query<{ table_name: string; action: string }>(
        "select * from lorz.supabase_sync_change_triggers()",
      );
      for (const r of rows) this.opts.logger.info(r, "postgres_changes: trigger");
      this.columns.clear();
      return rows;
    } finally {
      await c.end();
    }
  }

  private async listen(): Promise<void> {
    const c = new pg.Client({
      connectionString: this.opts.ownerUrl,
      application_name: "lorzobase:changes-listen",
      ssl: this.opts.ssl,
    });
    c.on("notification", (n) => {
      if (!n.payload || !this.subs.size) return;
      let notice: Notice;
      try {
        notice = JSON.parse(n.payload) as Notice;
      } catch {
        return;
      }
      // One at a time: subscribers receive changes in commit order.
      this.chain = this.chain
        .then(() => this.dispatch(notice))
        .catch((err: Error) =>
          this.opts.logger.warn({ err: err.message }, "postgres_changes: dispatch failed"),
        );
    });
    c.on("error", (err) => {
      this.opts.logger.warn({ err: err.message }, "postgres_changes: listen connection lost, reconnecting");
      this.listener = null;
      if (!this.stopped) setTimeout(() => void this.listen().catch(() => undefined), 2_000).unref();
    });
    await c.connect();
    await c.query("listen lorz_changes");
    this.listener = c;
  }

  /** Validates bindings and registers them; throws a client-facing message on bad input. */
  subscribe(
    principal: () => Principal,
    bindings: ChangeBinding[],
    deliver: (payload: ChangePayload, ids: number[]) => void,
  ): ChangeSubscription {
    if (bindings.length > 20) throw new Error("too many postgres_changes bindings");
    const sub: Sub = {
      principal,
      deliver,
      bindings: bindings.map((b) => {
        if (!["*", "INSERT", "UPDATE", "DELETE"].includes(b.event))
          throw new Error(`invalid event ${b.event}`);
        if (!IDENT.test(b.schema) || (b.table !== undefined && b.table !== "*" && !IDENT.test(b.table)))
          throw new Error("invalid schema or table");
        return { ...b, id: this.nextId++, test: b.filter ? parseFilter(b.filter) : null };
      }),
    };
    this.subs.add(sub);
    return { ids: sub.bindings.map((b) => b.id), close: () => this.subs.delete(sub) };
  }

  /** Columns with the type name supabase-js converts by (`int8`) and the SQL type for casts. */
  private async tableColumns(
    schema: string,
    table: string,
  ): Promise<{ name: string; type: string; sql: string }[]> {
    const key = `${schema}.${table}`;
    const hit = this.columns.get(key);
    if (hit) return hit;
    const { rows } = await this.opts.apiPool.query<{ name: string; type: string; sql: string }>(
      `select a.attname as name, t.typname as type, format_type(a.atttypid, a.atttypmod) as sql
       from pg_attribute a join pg_type t on t.oid = a.atttypid
       where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped order by a.attnum`,
      [`"${schema.replace(/"/g, '""')}"."${table.replace(/"/g, '""')}"`],
    );
    this.columns.set(key, rows);
    return rows;
  }

  /** Delivers one change to every matching subscriber (re-read with each subscriber's RLS). */
  async dispatch(n: Notice): Promise<void> {
    const matching = [...this.subs]
      .map((s) => ({
        s,
        bindings: s.bindings.filter(
          (b) =>
            b.schema === n.s &&
            (b.table === undefined || b.table === "*" || b.table === n.t) &&
            (b.event === "*" || b.event === n.op),
        ),
      }))
      .filter((x) => x.bindings.length);
    if (!matching.length) return;
    const columns = await this.tableColumns(n.s, n.t);
    const keys = Object.keys(n.pk);
    if (!keys.length || keys.some((k) => !IDENT.test(k))) return;
    // Compare with the column's own type so the primary key index is used.
    const typeOf = (k: string) => columns.find((c) => c.name === k)?.sql ?? "text";
    const where = keys.map((k, i) => `t."${k}" = $${i + 1}::${typeOf(k)}`).join(" and ");
    const params = keys.map((k) =>
      n.pk[k] === null ? null : typeof n.pk[k] === "object" ? JSON.stringify(n.pk[k]) : String(n.pk[k]),
    );
    const sql = `select to_jsonb(t.*) as r from "${n.s}"."${n.t}" t where ${where}`;
    for (const { s, bindings } of matching) {
      let row: Record<string, unknown> | null = null;
      if (n.op !== "DELETE") {
        try {
          row = await withContext(
            this.opts.apiPool,
            { principal: s.principal(), tenantId: null },
            async (db) => {
              const { rows } = await db.query<{ r: Record<string, unknown> }>(sql, params);
              return rows[0]?.r ?? null;
            },
          );
        } catch {
          row = null; // no grant / no access: nothing to deliver
        }
        if (!row) continue;
      }
      const ids = bindings
        .filter((b) => n.op === "DELETE" || !b.test || b.test(row as Record<string, unknown>))
        .map((b) => b.id);
      if (!ids.length) continue;
      s.deliver(
        {
          schema: n.s,
          table: n.t,
          commit_timestamp: n.ts,
          type: n.op,
          ...(n.op === "DELETE" ? {} : { record: row as Record<string, unknown> }),
          ...(n.op === "INSERT" ? {} : { old_record: n.pk }),
          columns: columns.map((c) => ({ name: c.name, type: c.type })),
          errors: null,
        },
        ids,
      );
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.subs.clear();
    const c = this.listener;
    this.listener = null;
    await c?.end().catch(() => undefined);
  }
}
