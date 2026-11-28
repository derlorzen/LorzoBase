import { type ConfigError, loadConfig } from "@lorzobase/config";
import { createLogger } from "@lorzobase/core";
import { describe, expect, it } from "vitest";
import {
  configDiagnostics,
  diagnosticsFor,
  safeDbError,
  startSetupServer,
} from "../../apps/server/src/setup-mode";
import { createAdmin, createTestApp } from "../helpers/harness";

const logger = createLogger({ level: "silent" });

describe("setup mode (invalid configuration)", () => {
  const env = {
    DATABASE_URL: "postgres://app:super-secret-db-pw@db.internal:5432/app",
    AUTH_SECRET: "too-short-secret-value",
    LORZ_MASTER_KEYS: "",
  };

  it("reports missing and invalid variables without their values", async () => {
    let details: ConfigError["details"] = [];
    try {
      loadConfig({ env });
    } catch (e) {
      details = (e as ConfigError).details;
    }
    expect(details.map((d) => d.key)).toEqual(expect.arrayContaining(["AUTH_SECRET", "LORZ_DB_ROLE_SECRET"]));

    const app = await startSetupServer({
      env,
      logger,
      host: "127.0.0.1",
      port: 0,
      diagnostics: () => diagnosticsFor(null, env, { config: configDiagnostics(env, details) }),
    });
    try {
      const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const status = (await (await fetch(`${base}/api/v1/setup/status`)).json()) as {
        mode: string;
        required: boolean;
        diagnostics: { config: { ok: boolean; present: Record<string, boolean> } };
      };
      expect(status).toMatchObject({ mode: "setup", required: true });
      expect(status.diagnostics.config.ok).toBe(false);
      expect(status.diagnostics.config.present).toMatchObject({
        DATABASE_URL: true,
        AUTH_SECRET: true,
        LORZ_DB_ROLE_SECRET: false,
        LORZ_MASTER_KEYS: false,
      });
      const text = JSON.stringify(status);
      expect(text).not.toContain("super-secret-db-pw");
      expect(text).not.toContain("too-short-secret-value");
      expect(text).not.toContain("db.internal");

      const other = await fetch(`${base}/api/v1/tenants`);
      expect(other.status).toBe(503);
      expect(((await other.json()) as { error: { code: string } }).error.code).toBe("SETUP_REQUIRED");
      expect((await fetch(`${base}/health/ready`)).status).toBe(503);
      expect((await fetch(`${base}/health/live`)).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("strips connection strings from database errors", () => {
    const msg = safeDbError(
      Object.assign(new Error("connect to postgres://u:pw@host/db failed"), { code: "ECONNREFUSED" }),
    );
    expect(msg).toBe("ECONNREFUSED: connect to postgres://*** failed");
  });
});

describe("setup status in normal mode", () => {
  it("shows diagnostics only until the first admin exists", async () => {
    const t = await createTestApp({
      env: { LORZ_MODULES: "auth,tenants,data-api,mail,supabase-compat,secrets,storage" },
    });
    try {
      const before = (await t.lorz.app.inject({ method: "GET", url: "/api/v1/setup/status" })).json();
      expect(before).toMatchObject({ mode: "normal", required: true });
      const ids = before.diagnostics.checks.map((c: { id: string }) => c.id);
      expect(ids).toEqual(
        expect.arrayContaining(["master_keys", "mail", "storage_writable", "compat_key", "migration_module"]),
      );
      expect(before.diagnostics.checks.find((c: { id: string }) => c.id === "migration_module").status).toBe(
        "warn",
      );
      expect(before.diagnostics.checks.find((c: { id: string }) => c.id === "compat_key").status).toBe("ok");
      expect(JSON.stringify(before)).not.toContain("sb_publishable_test_key");

      await createAdmin(t);
      const after = (await t.lorz.app.inject({ method: "GET", url: "/api/v1/setup/status" })).json();
      expect(after).toEqual({ mode: "normal", required: false, adminRequire2fa: false });
    } finally {
      await t.close();
    }
  });
});
