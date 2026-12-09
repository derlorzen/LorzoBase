import { ConfigError, describeConfig, type LorzConfig, loadConfig } from "@lorzobase/config";
import { createLogger, type Logger } from "@lorzobase/core";
import { Pools } from "@lorzobase/database";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { buildApp } from "./app";
import { runBootstrap, runMigrations } from "./lifecycle";
import { applyManagedSettings, McpConfigService } from "./mcp-config";
import { resolveModules } from "./project";
import {
  configDiagnostics,
  diagnosticsFor,
  type SetupDiagnostics,
  safeDbError,
  startSetupServer,
} from "./setup-mode";

const RETRY_MS = 10_000;

/** Database reachable, roles bootstrapped and migrations applied – or a diagnosis why not. */
async function prepareDatabase(cfg: LorzConfig, logger: Logger): Promise<SetupDiagnostics["database"]> {
  let stage: "connect" | "bootstrap" | "migrate" = "connect";
  try {
    const probe = new pg.Client({ connectionString: cfg.DATABASE_URL, connectionTimeoutMillis: 5000 });
    await probe.connect();
    await probe.end();
    stage = "bootstrap";
    if (cfg.LORZ_DB_AUTO_BOOTSTRAP) await runBootstrap(cfg, logger);
    stage = "migrate";
    if (cfg.LORZ_DB_AUTO_MIGRATE && cfg.LORZ_MODE !== "worker") {
      const plan = await runMigrations(cfg, logger, false, await resolveModules(cfg));
      logger.info({ applied: plan.pending.length }, "migrations up to date");
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, stage, error: safeDbError(err) };
  }
}

async function main() {
  const bootLogger = createLogger({ level: process.env.LOG_LEVEL === "silent" ? "silent" : "info" });
  let cfg: LorzConfig;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError) || process.env.LORZ_MODE === "worker") throw err;
    // Invalid configuration: serve the setup assistant until the operator fixes it and restarts.
    bootLogger.error({ issues: err.issues }, "invalid configuration – starting setup assistant");
    const config = configDiagnostics(process.env, err.details);
    await startSetupServer({
      env: process.env,
      logger: bootLogger,
      diagnostics: () => diagnosticsFor(null, process.env, { config }),
    });
    return;
  }
  const logger = createLogger({ level: cfg.LOG_LEVEL });
  logger.info({ config: describeConfig(cfg) }, "starting LorzoBase");

  let database = await prepareDatabase(cfg, logger);
  let setupServer: FastifyInstance | null = null;
  if (!database.ok) {
    if (cfg.LORZ_MODE === "worker") throw new Error(`database not ready: ${database.error}`);
    logger.error(
      { stage: database.stage, error: database.error },
      "database not ready – starting setup assistant",
    );
    setupServer = await startSetupServer({
      env: process.env,
      logger,
      host: cfg.HOST,
      port: cfg.PORT,
      diagnostics: () => diagnosticsFor(cfg, process.env, { database }),
    });
    // Keep retrying: e.g. PostgreSQL is still starting or was just created.
    while (!database.ok) {
      await new Promise((r) => setTimeout(r, RETRY_MS));
      database = await prepareDatabase(cfg, logger);
    }
    await setupServer.close();
    logger.info("database ready – leaving setup mode");
  }
  if (cfg.modules.has("mcp") && cfg.MCP_CONFIG_MANAGEMENT_ENABLED) {
    const pools = new Pools(cfg, logger, cfg.dbRolePrefix);
    try {
      const current = await new McpConfigService(pools, cfg).read();
      cfg = applyManagedSettings(cfg, current.settings);
    } finally {
      await pools.close();
    }
    const managedDatabase = await prepareDatabase(cfg, logger);
    if (!managedDatabase.ok)
      throw new Error(
        "managed configuration database preparation failed; disable MCP_CONFIG_MANAGEMENT_ENABLED to recover",
      );
  }
  const lorz = await buildApp(cfg, { logger });
  await lorz.start();
  if (cfg.LORZ_MODE !== "worker") {
    await lorz.app.listen({ host: cfg.HOST, port: cfg.PORT });
    logger.info({ url: cfg.PUBLIC_URL, port: cfg.PORT, mode: cfg.LORZ_MODE }, "LorzoBase ready");
    const setup = await lorz.pools
      .get("service")
      .query("select 1 from auth.users where role = 'admin' limit 1");
    if (!setup.rowCount) {
      // Printed once so the operator can complete the first-run setup at /admin/setup.
      logger.warn(
        {
          setupUrl: new URL("/admin/setup", cfg.PUBLIC_URL).toString(),
          setupToken: cfg.LORZ_SETUP_TOKEN ? "(from LORZ_SETUP_TOKEN)" : lorz.setupToken,
        },
        "first-run setup required",
      );
    }
  } else {
    logger.info({ mode: "worker" }, "LorzoBase worker ready");
  }

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, "graceful shutdown");
    const timer = setTimeout(() => {
      logger.error("shutdown timed out");
      process.exit(1);
    }, 25_000);
    timer.unref();
    try {
      await lorz.close();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("startup failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
