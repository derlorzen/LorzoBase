import { type Logger, maskConnectionString } from "@lorzobase/core";
import pg from "pg";
import { connectionStringFor, deriveRolePassword, roleNames } from "./roles";

// Note: no global type parsers – Better Auth shares the `pg` module and expects Date objects.

export interface DatabaseSettings {
  DATABASE_URL: string;
  DATABASE_API_URL?: string | undefined;
  DATABASE_AUTH_URL?: string | undefined;
  DATABASE_SERVICE_URL?: string | undefined;
  DATABASE_INSPECT_URL?: string | undefined;
  LORZ_DB_ROLE_SECRET?: string | undefined;
  dbRolePrefix: string;
  DB_POOL_MAX: number;
  DB_AUTH_POOL_MAX: number;
  DB_SERVICE_POOL_MAX: number;
  DB_STATEMENT_TIMEOUT_MS: number;
  DB_IDLE_TIMEOUT_MS: number;
  DB_SSL: "disable" | "require" | "verify-full";
}

export type PoolKind = "api" | "auth" | "service" | "inspect";

export function resolveConnectionStrings(s: DatabaseSettings): Record<PoolKind | "migrate", string> {
  const names = roleNames(s.dbRolePrefix);
  const derive = (role: string) => {
    if (!s.LORZ_DB_ROLE_SECRET) throw new Error(`no connection string for role ${role}`);
    return connectionStringFor(s.DATABASE_URL, role, deriveRolePassword(s.LORZ_DB_ROLE_SECRET, role));
  };
  return {
    migrate: s.DATABASE_URL,
    api: s.DATABASE_API_URL ?? derive(names.api),
    auth: s.DATABASE_AUTH_URL ?? derive(names.auth),
    service: s.DATABASE_SERVICE_URL ?? derive(names.service),
    // Optional: the read-only admin database browser is unavailable without it.
    inspect: s.DATABASE_INSPECT_URL ?? (s.LORZ_DB_ROLE_SECRET ? derive(names.inspect) : ""),
  };
}

/**
 * Lazily created connection pools. A pool (and its connections) only exists once
 * something actually uses it; idle connections are closed after DB_IDLE_TIMEOUT_MS.
 */
export class Pools {
  private pools = new Map<PoolKind, pg.Pool>();
  readonly urls: Record<PoolKind | "migrate", string>;

  constructor(
    private readonly settings: DatabaseSettings,
    private readonly logger?: Logger,
    private readonly appName = "lorzobase",
  ) {
    this.urls = resolveConnectionStrings(settings);
  }

  /** Whether a connection for this pool is configured (only "inspect" is optional). */
  has(kind: PoolKind): boolean {
    return this.urls[kind] !== "";
  }

  get(kind: PoolKind): pg.Pool {
    let pool = this.pools.get(kind);
    if (pool) return pool;
    if (!this.has(kind)) throw new Error(`no connection configured for the ${kind} pool`);
    const max =
      kind === "api"
        ? this.settings.DB_POOL_MAX
        : kind === "auth"
          ? this.settings.DB_AUTH_POOL_MAX
          : kind === "inspect"
            ? 2
            : this.settings.DB_SERVICE_POOL_MAX;
    pool = new pg.Pool({
      connectionString: this.urls[kind],
      max,
      idleTimeoutMillis: this.settings.DB_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: 10_000,
      statement_timeout:
        kind === "inspect"
          ? Math.min(10_000, this.settings.DB_STATEMENT_TIMEOUT_MS)
          : this.settings.DB_STATEMENT_TIMEOUT_MS,
      application_name: `${this.appName}:${kind}`,
      ssl: sslOption(this.settings.DB_SSL),
      allowExitOnIdle: false,
    });
    pool.on("error", (err) => this.logger?.error({ err, pool: kind }, "idle database client error"));
    this.logger?.debug(
      { pool: kind, max, url: maskConnectionString(this.urls[kind]) },
      "database pool created",
    );
    this.pools.set(kind, pool);
    return pool;
  }

  stats(): Record<string, { total: number; idle: number; waiting: number }> {
    const out: Record<string, { total: number; idle: number; waiting: number }> = {};
    for (const [k, p] of this.pools)
      out[k] = { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
    return out;
  }

  async close(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.end()));
    this.pools.clear();
  }
}

export function sslOption(mode: DatabaseSettings["DB_SSL"]): pg.PoolConfig["ssl"] {
  if (mode === "disable") return false;
  if (mode === "require") return { rejectUnauthorized: false };
  return { rejectUnauthorized: true };
}
