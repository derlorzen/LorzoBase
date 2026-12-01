import type { LorzConfig } from "@lorzobase/config";
import type { Logger } from "@lorzobase/core";
import { bootstrapDatabase, migrate, roleNames, syncInspectGrants } from "@lorzobase/database";
import pg from "pg";
import { migrationRoles, migrationSources } from "./migrations";

export async function runBootstrap(cfg: LorzConfig, logger: Logger): Promise<void> {
  if (!cfg.LORZ_DB_ROLE_SECRET) throw new Error("LORZ_DB_ROLE_SECRET is required for bootstrap");
  await bootstrapDatabase({
    adminUrl: cfg.DATABASE_URL,
    prefix: cfg.dbRolePrefix,
    roleSecret: cfg.LORZ_DB_ROLE_SECRET,
    logger,
    apiMayActAsService: cfg.modules.has("supabase-db"),
  });
}

export async function runMigrations(
  cfg: LorzConfig,
  logger: Logger,
  dryRun = false,
  appModules: { name: string; migrationsDir?: string | undefined }[] = [],
) {
  const result = await migrate({
    url: cfg.DATABASE_URL,
    ownerRole: roleNames(cfg.dbRolePrefix).owner,
    roles: migrationRoles(cfg.dbRolePrefix),
    sources: migrationSources(cfg, appModules),
    dryRun,
    logger,
  });
  if (!dryRun) {
    await syncInspectGrants(cfg.DATABASE_URL, cfg.dbRolePrefix, (schema, reason) =>
      logger.warn({ schema, reason }, "database browser: schema not readable by the inspect role"),
    ).catch((err: Error) => logger.warn({ err: err.message }, "database browser: grant sync failed"));
    if (cfg.modules.has("supabase-db")) {
      // Tables added to supabase_realtime by these migrations get their postgres_changes trigger.
      const c = new pg.Client({ connectionString: cfg.DATABASE_URL, application_name: "lorzobase-migrate" });
      await c.connect();
      try {
        await c.query(`set role "${roleNames(cfg.dbRolePrefix).owner.replace(/"/g, '""')}"`);
        await c.query("select lorz.supabase_sync_change_triggers()");
        // auth.jwt() reports the same issuer as the access tokens.
        await c.query(
          "insert into lorz.supabase_settings (key, value) values ('jwt_issuer', $1) on conflict (key) do update set value = excluded.value",
          [cfg.COMPAT_JWT_ISSUER ?? new URL("/auth/v1", cfg.PUBLIC_URL).toString()],
        );
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "postgres_changes: trigger sync failed");
      } finally {
        await c.end();
      }
    }
  }
  return result;
}
