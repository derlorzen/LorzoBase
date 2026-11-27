import { randomBytes } from "node:crypto";
import { loadConfig } from "@lorzsaas/config";
import { createLogger } from "@lorzsaas/core";
import type { DataApiConfig } from "@lorzsaas/data-api";
import { LogTransport } from "@lorzsaas/mail";
import { buildApp, type LorzApp } from "@lorzsaas/server";
import pg from "pg";
import { runBootstrap, runMigrations } from "../../apps/server/src/lifecycle";

export const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";

export interface TestContext {
  lorz: LorzApp;
  outbox: LogTransport["outbox"];
  dbUrl: string;
  prefix: string;
  /** Superuser connection to the test database (for assertions and fixtures). */
  admin: pg.Pool;
  close(): Promise<void>;
}

export async function createTestApp(
  opts: { dataApi?: DataApiConfig; setupSql?: (prefix: string) => string; env?: Record<string, string> } = {},
): Promise<TestContext> {
  const id = randomBytes(5).toString("hex");
  const dbName = `lorz_test_${id}`;
  const prefix = `t${id}`;
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  await root.query(`create database ${dbName}`);
  await root.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  const dbUrl = u.toString();
  const cfg = loadConfig({
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? "silent",
      DATABASE_URL: dbUrl,
      LORZ_DB_ROLE_SECRET: "test-role-secret-0123456789abcdefghijklmnop",
      LORZ_DB_ROLE_PREFIX: prefix,
      AUTH_SECRET: "test-auth-secret-0123456789abcdefghijklmnop",
      PUBLIC_URL: "http://localhost:3000",
      MAIL_TRANSPORT: "log",
      COMPAT_PUBLISHABLE_KEY: "sb_publishable_test_key_123456",
      LORZ_SETUP_TOKEN: "setup-token-for-tests-0123456789",
      LORZ_MODULES: "auth,tenants,data-api,mail,supabase-compat",
      ...opts.env,
    },
  });
  const logger = createLogger({ level: cfg.LOG_LEVEL });
  await runBootstrap(cfg, logger);
  await runMigrations(cfg, logger);
  const admin = new pg.Pool({ connectionString: dbUrl, max: 2 });
  if (opts.setupSql) await admin.query(opts.setupSql(prefix));
  const transport = new LogTransport(logger, true, 500);
  const lorz = await buildApp(cfg, {
    logger,
    mailTransport: transport,
    dataApi: opts.dataApi,
    disableAuthRateLimit: true,
  });
  await lorz.app.ready();
  return {
    lorz,
    outbox: transport.outbox,
    dbUrl,
    prefix,
    admin,
    async close() {
      await lorz.close();
      await admin.end();
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`drop database if exists ${dbName} with (force)`);
      for (const r of ["owner", "api", "auth", "service"]) {
        await c.query(`drop role if exists ${prefix}_${r}`).catch(() => undefined);
      }
      await c.end();
    },
  };
}

export function cookieFrom(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return list.map((c) => c.split(";")[0]).join("; ");
}

export const ORIGIN = { origin: "http://localhost:3000" };

/** Signs up, verifies the email via the link from the outbox and returns a session cookie. */
export async function signUpVerified(t: TestContext, email: string, password = "Sup3r-Secret-Pw!") {
  const res = await t.lorz.app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: ORIGIN,
    payload: { email, password, name: email.split("@")[0] },
  });
  if (res.statusCode !== 200) throw new Error(`sign-up failed ${res.statusCode} ${res.body}`);
  const mail = [...t.outbox].reverse().find((m) => m.to === email && m.text.includes("http"));
  const link = mail?.text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error("no verification link");
  const verify = await t.lorz.app.inject({
    method: "GET",
    url: new URL(link).pathname + new URL(link).search,
  });
  if (verify.statusCode >= 400) throw new Error(`verify failed ${verify.statusCode} ${verify.body}`);
  const signIn = await t.lorz.app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: ORIGIN,
    payload: { email, password },
  });
  if (signIn.statusCode !== 200) throw new Error(`sign-in failed ${signIn.statusCode} ${signIn.body}`);
  const body = signIn.json() as { user: { id: string }; token: string };
  return {
    cookie: cookieFrom(signIn.headers["set-cookie"]),
    userId: body.user.id,
    token: body.token,
    password,
  };
}
