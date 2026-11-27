import { ConfigError, loadConfig } from "@lorzsaas/config";
import { createLogger } from "@lorzsaas/core";
import { runBootstrap, runMigrations } from "./lifecycle";

const [command, ...args] = process.argv.slice(2);
const usage = `usage: lorzsaas <command>
  db:bootstrap          create roles, lock down privileges (idempotent)
  db:migrate [--dry-run] apply pending migrations
  db:status             list applied / pending migrations`;

async function main() {
  const cfg = loadConfig();
  const logger = createLogger({ level: cfg.LOG_LEVEL });
  switch (command) {
    case "db:bootstrap":
      await runBootstrap(cfg, logger);
      break;
    case "db:migrate": {
      const plan = await runMigrations(cfg, logger, args.includes("--dry-run"));
      console.log(
        `${args.includes("--dry-run") ? "pending" : "applied"}: ${plan.pending.map((m) => `${m.module}/${m.name}`).join(", ") || "none"}`,
      );
      break;
    }
    case "db:status": {
      const plan = await runMigrations(cfg, logger, true);
      console.log(
        `applied: ${plan.applied.length}, pending: ${plan.pending.length}, unknown: ${plan.unknown.length}`,
      );
      for (const m of plan.pending) console.log(`  pending ${m.module}/${m.name}`);
      break;
    }
    default:
      console.log(usage);
      process.exit(command ? 1 : 0);
  }
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
