import { describeConfig, loadConfig } from "@lorzobase/config";
import { createLogger } from "@lorzobase/core";
import { buildApp } from "./app";
import { runBootstrap, runMigrations } from "./lifecycle";
import { resolveModules } from "./project";

const cfg = loadConfig();
const logger = createLogger({ level: cfg.LOG_LEVEL });

async function main() {
  logger.info({ config: describeConfig(cfg) }, "starting LorzoBase");
  if (cfg.LORZ_DB_AUTO_BOOTSTRAP) await runBootstrap(cfg, logger);
  if (cfg.LORZ_DB_AUTO_MIGRATE && cfg.LORZ_MODE !== "worker") {
    const plan = await runMigrations(cfg, logger, false, await resolveModules(cfg));
    logger.info({ applied: plan.pending.length }, "migrations up to date");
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
  logger.fatal({ err }, "startup failed");
  process.exit(1);
});
