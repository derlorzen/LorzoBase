import { join } from "node:path";
import { MIGRATIONS_DIR as AUDIT } from "@lorzobase/audit";
import { MIGRATIONS_DIR as AUTH } from "@lorzobase/auth";
import { MIGRATIONS_DIR as BACKUPS } from "@lorzobase/backups";
import type { LorzConfig } from "@lorzobase/config";
import { MIGRATIONS_DIR as CORE, type MigrationSource, roleNames } from "@lorzobase/database";
import { MIGRATIONS_DIR as FUNCTIONS } from "@lorzobase/functions";
import { MIGRATIONS_DIR as MAIL } from "@lorzobase/mail";
import { MIGRATIONS_DIR as MCP } from "@lorzobase/mcp";
import { MIGRATIONS_DIR as NOTIFY } from "@lorzobase/notify";
import { MIGRATIONS_DIR as REALTIME } from "@lorzobase/realtime";
import { MIGRATIONS_DIR as SECRETS } from "@lorzobase/secrets";
import { MIGRATIONS_DIR as STORAGE } from "@lorzobase/storage";
import { MIGRATIONS_DIR as COMPAT } from "@lorzobase/supabase-compat";
import { MIGRATIONS_DIR as SUPABASE_DB } from "@lorzobase/supabase-db";
import { MIGRATIONS_DIR as TENANTS } from "@lorzobase/tenants";

/**
 * Migration sources in dependency order. In the bundled Docker image the SQL
 * files live under LORZ_MIGRATIONS_ROOT/<module>.
 */
export function migrationSources(
  cfg: Pick<LorzConfig, "modules" | "LORZ_MIGRATIONS_ROOT">,
  appModules: { name: string; migrationsDir?: string | undefined }[] = [],
): MigrationSource[] {
  const all: [string, string, boolean][] = [
    ["core", CORE, true],
    ["audit", AUDIT, true],
    ["mail", MAIL, true],
    ["auth", AUTH, true],
    ["backups", BACKUPS, true],
    ["tenants", TENANTS, cfg.modules.has("tenants")],
    ["supabase-compat", COMPAT, cfg.modules.has("supabase-compat")],
    // The following modules reference lorz.tenants and therefore require the tenants module.
    ["secrets", SECRETS, cfg.modules.has("secrets") && cfg.modules.has("tenants")],
    ["storage", STORAGE, cfg.modules.has("storage") && cfg.modules.has("tenants")],
    ["functions", FUNCTIONS, cfg.modules.has("functions")],
    ["realtime", REALTIME, cfg.modules.has("realtime") && cfg.modules.has("tenants")],
    ["mcp", MCP, cfg.modules.has("mcp")],
    ["supabase-db", SUPABASE_DB, cfg.modules.has("supabase-db")],
    ["notify", NOTIFY, cfg.modules.has("notify")],
  ];
  const storage = all.find(([m]) => m === "storage")?.[2] ?? false;
  // Parts of supabase-db that build on other modules wait until those are enabled.
  const skip: Record<string, string[]> = {
    "supabase-db": storage ? [] : ["0007_storage_policies.sql"],
  };
  const platform = all
    .filter(([, , enabled]) => enabled)
    .map(([module, dir]) => ({
      module,
      dir: cfg.LORZ_MIGRATIONS_ROOT ? join(cfg.LORZ_MIGRATIONS_ROOT, module) : dir,
      ...(skip[module]?.length ? { skip: skip[module] } : {}),
    }));
  // Application migrations always run after the platform modules they build on.
  const apps = appModules
    .filter((m) => m.migrationsDir)
    .map((m) => ({ module: `app:${m.name}`, dir: m.migrationsDir as string }));
  return [...platform, ...apps];
}

export function migrationRoles(prefix: string): Record<string, string> {
  const n = roleNames(prefix);
  return { owner: n.owner, api: n.api, auth: n.auth, service: n.service };
}
