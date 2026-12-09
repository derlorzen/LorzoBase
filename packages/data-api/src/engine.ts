import { encodeCursor, type Principal } from "@lorzobase/core";
import { withContext } from "@lorzobase/database";
import type pg from "pg";
import {
  type BuiltQuery,
  buildCount,
  buildDelete,
  buildInsert,
  buildRpc,
  buildSelect,
  buildUpdate,
} from "./builder";
import type { Catalog } from "./catalog";
import { parseQuery } from "./parser";
import { DataApiError } from "./types";

export interface Prefer {
  returnRepresentation: boolean;
  count: boolean;
  resolution?: "merge" | "ignore";
}

export function parsePrefer(header: string | string[] | undefined): Prefer {
  const raw = (Array.isArray(header) ? header.join(",") : (header ?? "")).toLowerCase();
  const parts = new Set(raw.split(/[,;]/).map((s) => s.trim()));
  return {
    returnRepresentation: parts.has("return=representation"),
    count: parts.has("count=exact"),
    ...(parts.has("resolution=merge-duplicates")
      ? { resolution: "merge" as const }
      : parts.has("resolution=ignore-duplicates")
        ? { resolution: "ignore" as const }
        : {}),
  };
}

export interface DataResult {
  status: number;
  /** JSON text (already serialized by PostgreSQL) or null for 204. */
  body: string | null;
  headers: Record<string, string>;
}

export interface RequestInput {
  principal: Principal;
  tenantId?: string | null;
  query: Record<string, string | string[] | undefined>;
  prefer: Prefer;
  body?: unknown;
}

/** Maps PostgreSQL errors to PostgREST-style errors without leaking internals of unexpected failures. */
export function toDataApiError(err: unknown, onUnexpected?: (err: unknown) => void): DataApiError {
  if (err instanceof DataApiError) return err;
  const e = err as { code?: string; message?: string; detail?: string; hint?: string };
  const code = e?.code ?? "";
  const passthrough = (status: number) =>
    new DataApiError(status, code, e.message ?? "error", e.detail ?? null, e.hint ?? null);
  if (code === "42501") return passthrough(403);
  if (code === "P0001" || code.startsWith("22")) return passthrough(400);
  if (code === "23505" || code === "23503" || code === "23P01") return passthrough(409);
  if (code.startsWith("23")) return passthrough(400);
  if (code === "40001" || code === "40P01") return passthrough(409);
  if (code === "57014") return new DataApiError(504, code, "statement timeout");
  onUnexpected?.(err);
  return new DataApiError(500, "PGRST000", "internal error");
}

export class DataEngine {
  constructor(
    private readonly pool: pg.Pool,
    private catalog: Catalog,
    private readonly onUnexpected?: (err: unknown) => void,
    private readonly currentCatalog?: () => Promise<Catalog>,
  ) {}

  setCatalog(c: Catalog): void {
    this.catalog = c;
  }

  private checkAnonymous(principal: Principal, q: BuiltQuery, catalog: Catalog) {
    if (principal.type !== "anonymous") return;
    for (const r of q.resources) {
      if (!catalog.tables.get(r)?.exposure.anonymous) {
        throw new DataApiError(401, "PGRST301", "authentication required");
      }
    }
  }

  private async run<T>(input: RequestInput, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    try {
      return await withContext(
        this.pool,
        { principal: input.principal, tenantId: input.tenantId ?? null },
        async (db) => {
          if (input.tenantId) {
            // The tenant hint from the client is only applied after proving access in this transaction.
            const { rows } = await db.query<{ ok: boolean }>(
              "select cardinality(lorz.tenant_permissions($1::uuid)) > 0 as ok",
              [input.tenantId],
            );
            if (!rows[0]?.ok) throw new DataApiError(403, "LORZ_TENANT", "no access to this tenant");
          }
          return fn(db);
        },
      );
    } catch (err) {
      throw toDataApiError(err, this.onUnexpected);
    }
  }

  /** Tenant proven for this request: API key tenant or verified X-Lorz-Tenant. */
  private scope(input: RequestInput): string | null {
    return input.principal.type === "api_key" ? input.principal.tenantId : (input.tenantId ?? null);
  }

  async select(resource: string, input: RequestInput): Promise<DataResult> {
    const catalog = this.currentCatalog ? await this.currentCatalog() : this.catalog;
    const q = parseQuery(input.query);
    const built = buildSelect(catalog, resource, q, this.scope(input));
    this.checkAnonymous(input.principal, built, catalog);
    return this.run(input, async (db) => {
      const { rows } = await db.query<{ j: string; k?: string }>(built.text, built.values);
      const headers: Record<string, string> = {};
      let page = rows;
      if (built.cursorKeys) {
        const limit = Math.min(q.limit ?? catalog.tables.get(resource)?.exposure.maxRows ?? 1000, 1000);
        page = rows.slice(0, limit);
        const last = page.at(-1);
        if (rows.length > limit && last?.k) headers["x-next-cursor"] = encodeCursor(JSON.parse(last.k));
      }
      if (input.prefer.count) {
        const c = buildCount(catalog, resource, q, this.scope(input));
        const n = (await db.query<{ n: string }>(c.text, c.values)).rows[0]?.n ?? "0";
        const from = q.offset ?? 0;
        headers["content-range"] = page.length ? `${from}-${from + page.length - 1}/${n}` : `*/${n}`;
      }
      return { status: 200, body: `[${page.map((r) => r.j).join(",")}]`, headers };
    });
  }

  async insert(resource: string, input: RequestInput): Promise<DataResult> {
    const catalog = this.currentCatalog ? await this.currentCatalog() : this.catalog;
    const q = parseQuery(input.query);
    const built = buildInsert(catalog, resource, q, input.body, {
      returnRows: input.prefer.returnRepresentation,
      ...(input.prefer.resolution ? { upsert: input.prefer.resolution } : {}),
    });
    this.checkAnonymous(input.principal, built, catalog);
    return this.run(input, async (db) => {
      const { rows } = await db.query<{ j: string | null }>(built.text, built.values);
      return input.prefer.returnRepresentation
        ? { status: 201, body: `[${rows.map((r) => r.j).join(",")}]`, headers: {} }
        : { status: 201, body: null, headers: {} };
    });
  }

  async update(resource: string, input: RequestInput): Promise<DataResult> {
    const catalog = this.currentCatalog ? await this.currentCatalog() : this.catalog;
    const q = parseQuery(input.query);
    const built = buildUpdate(
      catalog,
      resource,
      q,
      input.body,
      input.prefer.returnRepresentation,
      this.scope(input),
    );
    this.checkAnonymous(input.principal, built, catalog);
    return this.run(input, async (db) => {
      const { rows } = await db.query<{ j: string | null }>(built.text, built.values);
      return input.prefer.returnRepresentation
        ? { status: 200, body: `[${rows.map((r) => r.j).join(",")}]`, headers: {} as Record<string, string> }
        : { status: 204, body: null, headers: { "x-affected-rows": String(rows.length) } };
    });
  }

  async delete(resource: string, input: RequestInput): Promise<DataResult> {
    const catalog = this.currentCatalog ? await this.currentCatalog() : this.catalog;
    const q = parseQuery(input.query);
    const built = buildDelete(
      catalog,
      resource,
      q,
      input.prefer.returnRepresentation,
      this.scope(input),
    );
    this.checkAnonymous(input.principal, built, catalog);
    return this.run(input, async (db) => {
      const { rows } = await db.query<{ j: string | null }>(built.text, built.values);
      return input.prefer.returnRepresentation
        ? { status: 200, body: `[${rows.map((r) => r.j).join(",")}]`, headers: {} as Record<string, string> }
        : { status: 204, body: null, headers: { "x-affected-rows": String(rows.length) } };
    });
  }

  async rpc(name: string, method: "GET" | "POST", input: RequestInput): Promise<DataResult> {
    const catalog = this.currentCatalog ? await this.currentCatalog() : this.catalog;
    const fn = catalog.rpc.get(name);
    if (!fn) throw new DataApiError(404, "PGRST202", `function "${name}" not found`);
    if (fn.exposure.serviceRoleOnly && input.principal.type !== "service") {
      throw new DataApiError(403, "42501", "service role required");
    }
    if (input.principal.type === "anonymous" && !fn.exposure.anonymous) {
      throw new DataApiError(401, "PGRST301", "authentication required");
    }
    let args: Record<string, unknown>;
    if (method === "GET") {
      if (fn.volatility === "volatile" || fn.exposure.allowGet === false) {
        throw new DataApiError(405, "PGRST101", "volatile functions must be called with POST");
      }
      args = Object.fromEntries(
        Object.entries(input.query).filter(([, v]) => typeof v === "string"),
      ) as Record<string, string>;
    } else {
      args = (input.body ?? {}) as Record<string, unknown>;
    }
    const built = buildRpc(fn, args);
    return this.run(input, async (db) => {
      const { rows } = await db.query<{ j: string | null }>(built.text, built.values);
      if (built.kind === "void") return { status: 204, body: null, headers: {} };
      if (built.kind === "rows")
        return { status: 200, body: `[${rows.map((r) => r.j).join(",")}]`, headers: {} };
      return { status: 200, body: rows[0]?.j ?? "null", headers: {} };
    });
  }
}
