import { LorzError, sha256Hex } from "@lorzobase/core";
import {
  type Catalog,
  type DataApiConfig,
  loadCatalog,
  parseDataApiConfig,
  type RpcExposure,
  type TableExposure,
} from "@lorzobase/data-api";
import { isInternalSchema, type Pools, type Queryable, withServiceTransaction } from "@lorzobase/database";

type State = { revision: number; config: DataApiConfig; base_checksum: string };
export type RegistryChange =
  | { kind: "table"; operation: "register" | "update"; exposure: TableExposure }
  | { kind: "rpc"; operation: "register" | "update"; exposure: RpcExposure }
  | { kind: "table" | "rpc"; operation: "unregister"; name: string };

const tableName = (e: TableExposure) => e.name ?? e.table;
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}
const checksum = (config: DataApiConfig) => sha256Hex(JSON.stringify(canonical(config)));
const protectedSchema = (s: string) =>
  isInternalSchema(s) || ["private", "vault", "storage", "net", "cron", "realtime"].includes(s);
const bad = (message: string) => new LorzError("VALIDATION_FAILED", message);

export class ApiRegistry {
  private cached: { revision: number; catalog: Catalog } | undefined;
  private readonly baseChecksum: string;

  constructor(
    private readonly pools: Pools,
    private readonly base: DataApiConfig,
  ) {
    this.baseChecksum = checksum(base);
  }

  private async state(db: Queryable = this.pools.get("service")): Promise<State> {
    const row = (
      await db.query<State>(
        "select revision, config, base_checksum from lorz.mcp_api_registry order by revision desc limit 1",
      )
    ).rows[0];
    if (!row) return { revision: 0, config: this.base, base_checksum: this.baseChecksum };
    return row;
  }

  async read() {
    const { revision, config, base_checksum } = await this.state();
    return { revision, config, baselineChanged: base_checksum !== this.baseChecksum };
  }

  /** Each request uses its own immutable catalog snapshot. Revocations are observed on every
   * new request across replicas. Already in-flight operations may finish on the old revision.
   */
  async catalog(): Promise<Catalog> {
    const s = await this.state();
    if (this.cached?.revision === s.revision) return this.cached.catalog;
    const catalog = await loadCatalog(this.pools.get("service"), s.config);
    this.cached = { revision: s.revision, catalog };
    return catalog;
  }

  private candidate(state: State, change: RegistryChange): DataApiConfig {
    const tables = [...(state.config.tables ?? [])];
    const rpc = [...(state.config.rpc ?? [])];
    const name =
      "exposure" in change
        ? change.kind === "table"
          ? tableName(change.exposure)
          : change.exposure.name
        : change.name;
    const entries = change.kind === "table" ? tables : rpc;
    const index =
      change.kind === "table"
        ? tables.findIndex((e) => tableName(e) === name)
        : rpc.findIndex((e) => e.name === name);
    if (change.operation === "register" && index >= 0) throw bad("entry already exists");
    if (change.operation !== "register" && index < 0) throw bad("entry does not exist");
    if (change.operation === "unregister") entries.splice(index, 1);
    else {
      if (protectedSchema(change.exposure.schema ?? "public")) throw bad("protected schema");
      if (change.kind === "table") {
        if (index >= 0) tables[index] = change.exposure;
        else tables.push(change.exposure);
      } else {
        if (!change.exposure.argumentTypes) throw bad("RPC signature is required");
        if (index >= 0) rpc[index] = change.exposure;
        else rpc.push(change.exposure);
      }
    }
    return parseDataApiConfig({ tables, rpc });
  }

  private async validate(db: Queryable, state: State, change: RegistryChange) {
    const config = this.candidate(state, change);
    if (change.kind === "table" && change.operation !== "unregister" && change.exposure.tenantColumn) {
      const row = (
        await db.query<{ rls: boolean; kind: string }>(
          `select c.relrowsecurity as rls, c.relkind as kind
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = $1 and c.relname = $2`,
          [change.exposure.schema ?? "public", change.exposure.table],
        )
      ).rows[0];
      if (!row?.rls || !["r", "p"].includes(row.kind)) throw bad("tenant table must have RLS enabled");
    }
    // Existing catalog validation: no automatic grants or changes to RLS.
    await loadCatalog(db, config);
    return config;
  }

  async preview(change: RegistryChange, expectedRevision: number) {
    const db = this.pools.get("service");
    const s = await this.state(db);
    if (s.revision !== expectedRevision) throw new LorzError("CONFLICT", "registry revision changed");
    const config = await this.validate(db, s, change);
    return { valid: true, revision: s.revision, checksum: checksum(config) };
  }

  async apply(change: RegistryChange, expectedRevision: number, actor: string, token: string) {
    return withServiceTransaction(this.pools.get("service"), async (db) => {
      // Separate from the migration advisory lock; serializes registry writers on every replica.
      await db.query("select pg_advisory_xact_lock($1)", [0x4c6f727b]);
      const s = await this.state(db);
      if (s.revision !== expectedRevision) throw new LorzError("CONFLICT", "registry revision changed");
      const config = await this.validate(db, s, change);
      const row = (
        await db.query<{ revision: number }>(
          `insert into lorz.mcp_api_registry (base_checksum, config, created_by, token_id)
          values ($1, $2::jsonb, $3, $4) returning revision`,
          [s.base_checksum, JSON.stringify(config), actor, token],
        )
      ).rows[0];
      return { revision: row?.revision, checksum: checksum(config) };
    });
  }

  /** Validate and publish several exposures as a single immutable revision. */
  private async validateBatch(db: Queryable, state: State, changes: readonly RegistryChange[]) {
    if (changes.length === 0 || changes.length > 50) throw bad("expected 1 to 50 registry changes");
    let config = state.config;
    for (const change of changes) {
      config = await this.validate(db, { ...state, config }, change);
    }
    return config;
  }

  async previewBatch(changes: readonly RegistryChange[], expectedRevision: number) {
    const db = this.pools.get("service");
    const s = await this.state(db);
    if (s.revision !== expectedRevision) throw new LorzError("CONFLICT", "registry revision changed");
    const config = await this.validateBatch(db, s, changes);
    return { valid: true, revision: s.revision, checksum: checksum(config) };
  }

  async applyBatch(
    changes: readonly RegistryChange[],
    expectedRevision: number,
    expectedChecksum: string,
    actor: string,
    token: string,
    releaseId?: string,
  ) {
    return withServiceTransaction(this.pools.get("service"), async (db) => {
      await db.query("select pg_advisory_xact_lock($1)", [0x4c6f727b]);
      if (releaseId) {
        const existing = (
          await db.query<{ revision: number; config: DataApiConfig }>(
            "select revision, config from lorz.mcp_api_registry where release_id=$1",
            [releaseId],
          )
        ).rows[0];
        if (existing) return { revision: existing.revision, checksum: checksum(existing.config) };
      }
      const s = await this.state(db);
      if (s.revision !== expectedRevision) throw new LorzError("CONFLICT", "registry revision changed");
      const config = await this.validateBatch(db, s, changes);
      if (checksum(config) !== expectedChecksum) throw new LorzError("CONFLICT", "registry preview changed");
      const row = (
        await db.query<{ revision: number }>(
          `insert into lorz.mcp_api_registry (base_checksum, config, created_by, token_id, release_id)
           values ($1, $2::jsonb, $3, $4, $5) returning revision`,
          [s.base_checksum, JSON.stringify(config), actor, token, releaseId ?? null],
        )
      ).rows[0];
      return { revision: row?.revision, checksum: expectedChecksum };
    });
  }

  async reload() {
    const s = await this.state();
    const catalog = await loadCatalog(this.pools.get("service"), s.config);
    this.cached = { revision: s.revision, catalog };
    return { revision: s.revision, valid: true };
  }
}
