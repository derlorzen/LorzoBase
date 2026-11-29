import type { LorzConfig } from "@lorzobase/config";
import type { Logger } from "@lorzobase/core";
import { bootstrapDatabase, migrate, roleNames, syncInspectGrants } from "@lorzobase/database";
import { migrationRoles, migrationSources } from "./migrations";

export async function runBootstrap(cfg: LorzConfig, logger: Logger): Promise<void> {
  if (!cfg.LORZ_DB_ROLE_SECRET) throw new Error("LORZ_DB_ROLE_SECRET is required for bootstrap");
  await bootstrapDatabase({
    adminUrl: cfg.DATABASE_URL,
    prefix: cfg.dbRolePrefix,
    roleSecret: cfg.LORZ_DB_ROLE_SECRET,
    logger,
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
  }
  return result;
}
