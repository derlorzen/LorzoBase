import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import type { LorzConfig } from "@lorzobase/config";

export type CheckStatus = "ok" | "warn" | "error" | "info";
export interface SetupCheck {
  id: string;
  status: CheckStatus;
  /** Environment variable to change, if any. */
  key?: string;
  /** Which installation path the check matters for. */
  path: "both" | "new" | "migrate";
}

/**
 * Installation checks shown by the setup assistant. Only booleans/derived states are
 * reported – never configuration values.
 */
export function setupChecks(cfg: LorzConfig): SetupCheck[] {
  const checks: SetupCheck[] = [];
  const add = (id: string, status: CheckStatus, key?: string, path: SetupCheck["path"] = "both") =>
    checks.push({ id, status, ...(key ? { key } : {}), path });

  const url = new URL(cfg.PUBLIC_URL);
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (cfg.isProduction && local) add("public_url_localhost", "warn", "PUBLIC_URL");
  else if (!local && url.protocol !== "https:") add("public_url_http", "warn", "PUBLIC_URL");
  else add("public_url", "ok", "PUBLIC_URL");

  if (!local && url.protocol === "https:" && cfg.trustProxy === false)
    add("trust_proxy", "info", "TRUST_PROXY");

  add("master_keys", cfg.LORZ_MASTER_KEYS ? "ok" : "warn", "LORZ_MASTER_KEYS");
  add(
    "mail",
    cfg.MAIL_TRANSPORT === "smtp" ? "ok" : "warn",
    cfg.MAIL_TRANSPORT === "smtp" ? "SMTP_URL" : "MAIL_TRANSPORT",
  );
  if (cfg.isProduction && !cfg.AUTH_REQUIRE_EMAIL_VERIFICATION)
    add("email_verification", "warn", "AUTH_REQUIRE_EMAIL_VERIFICATION");

  try {
    mkdirSync(cfg.STORAGE_LOCAL_ROOT, { recursive: true });
    accessSync(cfg.STORAGE_LOCAL_ROOT, constants.W_OK);
    add("storage_writable", "ok", "STORAGE_LOCAL_ROOT");
  } catch {
    add("storage_writable", "error", "STORAGE_LOCAL_ROOT");
  }

  const dump = spawnSync(cfg.PG_DUMP_PATH, ["--version"], { timeout: 3000, encoding: "utf8" });
  add("pg_dump", dump.status === 0 ? "ok" : "warn", "PG_DUMP_PATH");
  add("setup_token", cfg.LORZ_SETUP_TOKEN ? "ok" : "info", "LORZ_SETUP_TOKEN");

  // Supabase migration path
  add("compat_key", cfg.COMPAT_PUBLISHABLE_KEY ? "ok" : "warn", "COMPAT_PUBLISHABLE_KEY", "migrate");
  add("migration_module", cfg.modules.has("migration") ? "ok" : "warn", "LORZ_MODULES", "migrate");
  add("compat_module", cfg.modules.has("supabase-compat") ? "ok" : "error", "LORZ_MODULES", "migrate");
  return checks;
}
