import { afterEach, describe, expect, it, vi } from "vitest";
import { libpqEnv } from "../src/index";

afterEach(() => vi.unstubAllEnvs());

describe("libpqEnv", () => {
  it("translates node-postgres TLS modes for pg_dump and pg_restore", () => {
    vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
    expect(libpqEnv("postgres://u:p%40w@db:6543/app")).toEqual({
      PGHOST: "db",
      PGPORT: "6543",
      PGDATABASE: "app",
      PGUSER: "u",
      PGPASSWORD: "p@w",
    });
    expect(libpqEnv("postgres://u@db/app?sslmode=no-verify").PGSSLMODE).toBe("require");
    expect(libpqEnv("postgres://u@db/app?sslmode=verify-full")).toMatchObject({
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: "system",
    });
  });

  it("uses the same private CA as Node.js", () => {
    vi.stubEnv("NODE_EXTRA_CA_CERTS", "/certs/ca.pem");
    // A CA would turn libpq's "require" into a certificate check.
    expect(libpqEnv("postgres://u@db/app?sslmode=no-verify").PGSSLROOTCERT).toBeUndefined();
    expect(libpqEnv("postgres://u@db/app?sslmode=verify-full").PGSSLROOTCERT).toBe("/certs/ca.pem");
    expect(libpqEnv("postgres://u@db/app?sslmode=verify-full&sslrootcert=/x.pem").PGSSLROOTCERT).toBe(
      "/x.pem",
    );
  });
});
