import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LorzConfig } from "@lorzobase/config";
import type { EventBus, Logger } from "@lorzobase/core";
import { type DataApiConfig, loadDataApiConfig, mergeConfigs } from "@lorzobase/data-api";
import type { Pools } from "@lorzobase/database";
import { type FunctionDefinition, FunctionRuntime } from "@lorzobase/functions";
import type { Jobs } from "@lorzobase/jobs";
import type { PermissionCatalog } from "@lorzobase/permissions";
import type { RealtimeHub } from "@lorzobase/realtime";
import type { SecretStore } from "@lorzobase/secrets";
import type { StorageService } from "@lorzobase/storage";
import type { FastifyInstance } from "fastify";

/** Everything an application module can use when registering its own routes. */
export interface ModuleContext {
  config: LorzConfig;
  pools: Pools;
  logger: Logger;
  events: EventBus;
  catalog: PermissionCatalog;
  jobs: Jobs | null;
  secrets: SecretStore | null;
  storage: StorageService | null;
  realtime: RealtimeHub | null;
}

/**
 * An application module (e.g. "fridgeos"): its own SQL migrations, permissions,
 * data API exposures, server functions and optional extra routes. Modules are
 * trusted application code, loaded at startup.
 */
export interface AppModule {
  name: string;
  description?: string;
  /** Directory with SQL migrations ("0001_x.sql" or Supabase-style "20260820060251_x.sql"). */
  migrationsDir?: string;
  /** Additional permission names, e.g. ["inventory.write"]. */
  permissions?: string[];
  dataApi?: DataApiConfig;
  functions?: FunctionDefinition[];
  /** Extra HTTP routes. Use requireUser/tenantTx from @lorzobase/http for authorization. */
  routes?(app: FastifyInstance, ctx: ModuleContext): void | Promise<void>;
}

const NAME_RE = /^[a-z][a-z0-9-]{1,40}$/;

export function defineModule(m: AppModule): AppModule {
  if (!NAME_RE.test(m.name)) throw new Error(`invalid module name "${m.name}" (lowercase, digits, dashes)`);
  return m;
}

/**
 * Loads a project directory in the layout of a Supabase project:
 *
 *   <dir>/migrations/*.sql      → module "app" migrations
 *   <dir>/functions/*.mjs       → server functions
 *   <dir>/data-api.json         → data API exposures
 *   <dir>/lorz.config.mjs       → optional: default export AppModule | AppModule[]
 */
export async function loadProject(dir: string): Promise<AppModule[]> {
  const root = resolve(dir);
  if (!existsSync(root)) throw new Error(`project directory ${root} does not exist`);
  const modules: AppModule[] = [];
  const implicit: AppModule = { name: "project" };
  if (existsSync(join(root, "migrations"))) implicit.migrationsDir = join(root, "migrations");
  if (existsSync(join(root, "data-api.json")))
    implicit.dataApi = loadDataApiConfig(join(root, "data-api.json"));
  if (existsSync(join(root, "functions"))) {
    // Collect definitions with a throw-away runtime (validation + duplicate detection).
    const collector = new FunctionRuntime({} as never);
    await collector.loadDirectory(join(root, "functions"));
    implicit.functions = collector.list();
  }
  if (implicit.migrationsDir || implicit.dataApi || implicit.functions?.length) modules.push(implicit);
  const configFile = join(root, "lorz.config.mjs");
  if (existsSync(configFile)) {
    const mod = (await import(pathToFileURL(configFile).href)) as { default?: AppModule | AppModule[] };
    const list = Array.isArray(mod.default) ? mod.default : mod.default ? [mod.default] : [];
    for (const m of list) modules.push(defineModule(m));
  }
  const names = new Set<string>();
  for (const m of modules) {
    if (names.has(m.name)) throw new Error(`duplicate module name "${m.name}"`);
    names.add(m.name);
  }
  return modules;
}

export async function resolveModules(
  cfg: Pick<LorzConfig, "LORZ_PROJECT_DIR">,
  extra: AppModule[] = [],
): Promise<AppModule[]> {
  const fromDir = cfg.LORZ_PROJECT_DIR ? await loadProject(cfg.LORZ_PROJECT_DIR) : [];
  return [...fromDir, ...extra.map(defineModule)];
}

export function moduleDataApi(modules: AppModule[]): DataApiConfig {
  return mergeConfigs(...modules.map((m) => m.dataApi ?? {}));
}

/** Reads the project name from package.json if present (used by `init` / docs). */
export function projectName(dir: string): string {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name ?? "app";
  } catch {
    return "app";
  }
}
