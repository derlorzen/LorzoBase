import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig, loadedPresence } from "../src/index";

const base = {
  DATABASE_URL: "postgres://u:p@db:5432/myapp",
  AUTH_SECRET: "a".repeat(32),
  LORZ_DB_ROLE_SECRET: "b".repeat(32),
};

describe("config", () => {
  it("reports which setup settings have an effective value", () => {
    const env = { ...base, NODE_ENV: "development" };
    const set = loadedPresence(
      loadConfig({
        env: {
          ...env,
          TRUST_PROXY: "1",
          AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
          CORS_ORIGINS: "https://a.example",
        },
      }),
    );
    expect(set).toMatchObject({
      TRUST_PROXY: true,
      AUTH_REQUIRE_EMAIL_VERIFICATION: true,
      CORS_ORIGINS: true,
      LORZ_MODULES: true,
    });
    const unset = loadedPresence(loadConfig({ env }));
    expect(unset).toMatchObject({ TRUST_PROXY: false, CORS_ORIGINS: false, SMTP_URL: false });
  });

  it("applies defaults and derives the role prefix from the database name", () => {
    const c = loadConfig({ env: { ...base, NODE_ENV: "development" } });
    expect(c.dbRolePrefix).toBe("myapp");
    expect(c.PORT).toBe(3000);
    expect(c.modules.has("tenants")).toBe(true);
  });

  it("puts DB_SSL into every connection string", () => {
    const url = (env: Record<string, string>, key: "DATABASE_URL" | "DATABASE_API_URL" = "DATABASE_URL") =>
      loadConfig({ env: { ...base, NODE_ENV: "development", ...env } })[key];
    expect(url({})).toBe(base.DATABASE_URL);
    expect(url({ DB_SSL: "require" })).toBe(`${base.DATABASE_URL}?sslmode=no-verify`);
    expect(url({ DB_SSL: "verify-full" })).toBe(`${base.DATABASE_URL}?sslmode=verify-full`);
    expect(
      url({ DB_SSL: "require", DATABASE_API_URL: "postgres://a:b%40c@db/x?foo=1" }, "DATABASE_API_URL"),
    ).toBe("postgres://a:b%40c@db/x?foo=1&sslmode=no-verify");
    // An explicit mode wins; Unix sockets have no TLS.
    const explicit = "postgres://u:p@db/x?sslmode=verify-full";
    expect(url({ DB_SSL: "require", DATABASE_URL: explicit })).toBe(explicit);
    const socket = "postgres://u:p@localhost/x?host=/var/run/postgresql";
    expect(url({ DB_SSL: "require", DATABASE_URL: socket })).toBe(socket);
  });

  it("reads *_FILE secrets (Docker secrets)", () => {
    const c = loadConfig({
      env: {
        ...base,
        NODE_ENV: "development",
        AUTH_SECRET: undefined,
        AUTH_SECRET_FILE: "/run/secrets/auth",
      },
      readFile: () => `${"z".repeat(40)}\n`,
    });
    expect(c.AUTH_SECRET).toBe("z".repeat(40));
  });

  it("ignores unrelated *_FILE variables of the host environment", () => {
    const c = loadConfig({
      env: { ...base, NODE_ENV: "development", SOME_TOOL_FILE: "1" },
      readFile: () => {
        throw new Error("must not read");
      },
    });
    expect(c.PORT).toBe(3000);
  });

  it("rejects insecure or inconsistent configuration", () => {
    expect(() => loadConfig({ env: { ...base, AUTH_SECRET: "short" } })).toThrow(ConfigError);
    expect(() => loadConfig({ env: { ...base, LORZ_MODULES: "auth,nope" } })).toThrow(/unknown module/);
    expect(() => loadConfig({ env: { ...base, NODE_ENV: "production" } })).toThrow(/MAIL_TRANSPORT/);
    expect(() => loadConfig({ env: { ...base, GOOGLE_CLIENT_ID: "x" } })).toThrow(/GOOGLE/);
  });

  it("masks secrets when described", () => {
    const d = describeConfig(loadConfig({ env: { ...base, NODE_ENV: "development" } }));
    expect(d.AUTH_SECRET).toBe("***");
    expect(JSON.stringify(d)).not.toContain("aaaa");
  });
});
