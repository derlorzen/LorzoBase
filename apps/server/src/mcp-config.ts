import type { LorzConfig, ModuleId } from "@lorzobase/config";
import { LorzError } from "@lorzobase/core";
import { type Pools, withServiceTransaction } from "@lorzobase/database";
import { z } from "zod";

// Operator-owned credentials, auth, CORS, network destinations, filesystem paths and core
// modules are deliberately excluded. No arbitrary environment variables or code are accepted.
export const managedModules = ["functions", "realtime", "notify", "migration"] as const;
export const managedPatch = z.strictObject({
  RATE_LIMIT_PER_MINUTE: z.number().int().min(60).max(10000).optional(),
  DB_STATEMENT_TIMEOUT_MS: z.number().int().min(100).max(120000).optional(),
  DB_IDLE_TIMEOUT_MS: z.number().int().min(1000).max(300000).optional(),
  JOBS_CONCURRENCY: z.number().int().min(1).max(20).optional(),
  BACKUP_KEEP: z.number().int().min(1).max(365).optional(),
  REALTIME_MAX_CONNECTIONS: z.number().int().min(1).max(10000).optional(),
  REALTIME_MAX_PER_PRINCIPAL: z.number().int().min(1).max(100).optional(),
  MAIL_DEFAULT_LOCALE: z.enum(["de", "en"]).optional(),
});
const stored = z.strictObject({
  values: managedPatch,
  modules: z.partialRecord(z.enum(managedModules), z.boolean()),
});
type Settings = z.infer<typeof stored>;
type Patch = z.infer<typeof managedPatch>;
type ManagedModule = (typeof managedModules)[number];

export function applyManagedSettings(base: LorzConfig, raw: unknown): LorzConfig {
  const settings = stored.parse(raw);
  const modules = new Set(base.modules);
  for (const [name, enabled] of Object.entries(settings.modules)) {
    if (enabled) modules.add(name as ModuleId);
    else modules.delete(name as ModuleId);
  }
  if (modules.has("notify") && (!modules.has("secrets") || !base.LORZ_MASTER_KEYS))
    throw new LorzError("VALIDATION_FAILED", "notify requires secrets and a configured master key");
  if (modules.has("functions") && !modules.has("data-api"))
    throw new LorzError("VALIDATION_FAILED", "functions require data-api");
  if (modules.has("realtime") && (!modules.has("tenants") || !modules.has("auth")))
    throw new LorzError("VALIDATION_FAILED", "realtime requires auth and tenants");
  const values = Object.fromEntries(Object.entries(settings.values).filter(([, v]) => v !== undefined));
  return { ...base, ...values, modules };
}

export class McpConfigService {
  constructor(
    private readonly pools: Pools,
    private readonly active: LorzConfig,
  ) {}

  async read() {
    const row = (
      await this.pools
        .get("service")
        .query<{ revision: number; settings: Settings }>(
          "select revision,settings from lorz.mcp_config_revisions order by revision desc limit 1",
        )
    ).rows[0];
    const settings = stored.parse(row?.settings ?? { values: {}, modules: {} });
    const desired = applyManagedSettings(this.active, settings);
    const activeValues = Object.fromEntries(
      Object.keys(managedPatch.shape).map((k) => [k, this.active[k as keyof Patch]]),
    );
    const pending =
      Object.entries(settings.values).some(([k, v]) => this.active[k as keyof Patch] !== v) ||
      managedModules.some((m) => desired.modules.has(m) !== this.active.modules.has(m));
    return {
      revision: row?.revision ?? 0,
      settings,
      activeValues,
      activeModules: [...this.active.modules],
      desiredModules: [...desired.modules],
      restartRequired: pending,
    };
  }

  async change(
    revision: number,
    patch: Patch,
    module: { name: ManagedModule; enabled: boolean } | null,
    actor: string,
    token: string,
  ) {
    return withServiceTransaction(this.pools.get("service"), async (db) => {
      await db.query("select pg_advisory_xact_lock($1)", [0x4c6f727c]);
      const row = (
        await db.query<{ revision: number; settings: Settings }>(
          "select revision,settings from lorz.mcp_config_revisions order by revision desc limit 1",
        )
      ).rows[0];
      if ((row?.revision ?? 0) !== revision)
        throw new LorzError("CONFLICT", "configuration revision changed");
      const prev = stored.parse(row?.settings ?? { values: {}, modules: {} });
      const next = stored.parse({
        values: { ...prev.values, ...patch },
        modules: { ...prev.modules, ...(module ? { [module.name]: module.enabled } : {}) },
      });
      applyManagedSettings(this.active, next);
      const result = (
        await db.query<{ revision: number }>(
          "insert into lorz.mcp_config_revisions(settings,created_by,token_id) values($1,$2,$3) returning revision",
          [JSON.stringify(next), actor, token],
        )
      ).rows[0];
      return { revision: result?.revision, settings: next, restartRequired: true };
    });
  }
}
