/**
 * Dev tool: prints the SQL Better Auth needs for the configured plugins.
 * Usage: DATABASE_URL=postgres://.../empty_db pnpm tsx packages/auth/scripts/generate-schema.ts
 * The output is reviewed and committed as a migration in packages/auth/migrations.
 */

import { createLogger, EventBus } from "@lorzobase/core";
import { LogTransport, Mailer } from "@lorzobase/mail";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import { buildAuthOptions } from "../src/auth";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required");
const pool = new pg.Pool({ connectionString: url, options: "-c search_path=auth" });
await pool.query("create schema if not exists auth");
const logger = createLogger({ level: "silent" });
const mailer = new Mailer({
  transport: new LogTransport(logger, false),
  from: "x@y",
  appName: "x",
  defaultLocale: "en",
  logger,
});
const { options } = buildAuthOptions({
  settings: {
    appName: "LorzoBase",
    publicUrl: "http://localhost:3000",
    trustedOrigins: [],
    secret: "x".repeat(32),
    requireEmailVerification: true,
    allowSignup: true,
    passwordPolicy: { minLength: 10, maxLength: 128, requiredClasses: 2 },
    sessionTtlSeconds: 3600,
    cookieCacheSeconds: 0,
    lockoutThreshold: 5,
    lockoutSeconds: 60,
    rateLimit: true,
  },
  authPool: pool,
  servicePool: pool,
  mailer,
  events: new EventBus(),
  logger,
});
const m = await getMigrations(options);
console.log(await m.compileMigrations());
await pool.end();
