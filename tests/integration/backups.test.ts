import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, createAdmin, createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
let restoreDb = "";

beforeAll(async () => {
  t = await createTestApp({ env: { BACKUP_KEEP: "2" } });
});
afterAll(async () => {
  await t?.close();
  if (restoreDb) {
    const c = new pg.Client({ connectionString: ADMIN_URL });
    await c.connect();
    await c.query(`drop database if exists ${restoreDb} with (force)`);
    await c.end();
  }
});

const dbUrl = (name: string) => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
};

describe("database backups", () => {
  it("creates, verifies and encrypts a backup", async () => {
    const backups = t.lorz.backups;
    if (!backups) throw new Error("backups disabled");
    const b = await backups.create("cli");
    expect(b.status).toBe("ok");
    expect(b.encryption).not.toBeNull(); // master key configured → encrypted by default
    expect(b.entries).toBeGreaterThan(50);
    expect(b.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
    const file = join(t.storageRoot, ...(b.storage_key ?? "").split("/"));
    expect(readFileSync(file).subarray(0, 5).toString()).not.toBe("PGDMP"); // not a plain dump
    expect(await backups.verify(b.id)).toEqual({ entries: b.entries });
  });

  it("validates generated schema changes on a disposable restore only", async () => {
    const backups = t.lorz.backups;
    if (!backups) throw new Error("backups disabled");
    const [latest] = await backups.list(1);
    if (!latest) throw new Error("no backup");
    const owner = `${t.prefix}_owner`;
    await expect(
      backups.validateSchemaChange(latest.id, "create table public.validation_fixture (id int)", owner),
    ).resolves.toEqual({ valid: true });
    await expect(
      backups.validateSchemaChange(latest.id, "alter table public.missing_fixture add column id int", owner),
    ).rejects.toThrow();
    expect(
      (await t.admin.query("select to_regclass('public.validation_fixture') as name")).rows[0].name,
    ).toBeNull();
    expect(
      (await t.admin.query("select datname from pg_database where datname like 'lorz_validation_%'")).rows,
    ).toEqual([]);
  }, 60_000);

  it("creates a disconnected recovery database without changing the source", async () => {
    const backups = t.lorz.backups;
    if (!backups) throw new Error("backups disabled");
    const [latest] = await backups.list(1);
    if (!latest) throw new Error("no backup");
    const recovered = await backups.restoreRecovery(latest.id, "fixture");
    expect(recovered.database).toMatch(/^lorz_recovery_[a-f0-9]+$/);
    try {
      expect(recovered.storageRestored).toBe(false);
      const result = await t.admin.query("select datallowconn from pg_database where datname=$1", [
        recovered.database,
      ]);
      expect(result.rows).toEqual([{ datallowconn: false }]);
      expect((await t.admin.query("select current_database() as db")).rows[0].db).not.toBe(
        recovered.database,
      );
    } finally {
      await t.admin.query(`drop database ${recovered.database} with (force)`);
    }
  }, 60_000);

  it("detects a damaged backup file", async () => {
    const backups = t.lorz.backups;
    if (!backups) throw new Error("backups disabled");
    const [latest] = await backups.list(1);
    if (!latest?.storage_key) throw new Error("no backup");
    const file = join(t.storageRoot, ...latest.storage_key.split("/"));
    const original = readFileSync(file);
    const damaged = Buffer.from(original);
    const mid = Math.floor(damaged.length / 2);
    damaged[mid] = (damaged[mid] ?? 0) ^ 0xff;
    writeFileSync(file, damaged);
    await expect(backups.verify(latest.id)).rejects.toThrow(/checksum mismatch/);
    writeFileSync(file, original);
  });

  it("restores into a separate database and refuses the live one", async () => {
    const backups = t.lorz.backups;
    if (!backups) throw new Error("backups disabled");
    const [latest] = await backups.list(1);
    if (!latest) throw new Error("no backup");
    await expect(backups.restore(latest.id, t.dbUrl)).rejects.toThrow(/live database/);

    restoreDb = `lorz_restore_${Date.now().toString(36)}`;
    const root = new pg.Client({ connectionString: ADMIN_URL });
    await root.connect();
    await root.query(`create database ${restoreDb}`);
    await root.end();
    await backups.restore(latest.id, dbUrl(restoreDb));
    const c = new pg.Client({ connectionString: dbUrl(restoreDb) });
    await c.connect();
    const tables = await c.query(
      "select count(*)::int as n from pg_tables where schemaname in ('lorz', 'auth')",
    );
    const live = await t.admin.query(
      "select count(*)::int as n from pg_tables where schemaname in ('lorz', 'auth')",
    );
    const migrations = await c.query("select count(*)::int as n from lorz_meta.schema_migrations");
    await c.end();
    expect(tables.rows[0].n).toBe(live.rows[0].n);
    expect(migrations.rows[0].n).toBeGreaterThan(5);
  });

  it("is available to admins and keeps only the newest backups", async () => {
    const cookie = await createAdmin(t);
    const start = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/backups",
      headers: { cookie, origin: "http://localhost:3000" },
    });
    expect(start.statusCode).toBe(202);
    let items: { status: string; trigger: string }[] = [];
    for (let i = 0; i < 100; i++) {
      const res = await t.lorz.app.inject({
        method: "GET",
        url: "/api/v1/admin/backups",
        headers: { cookie },
      });
      items = res.json().items;
      if (items.some((x) => x.trigger === "manual" && x.status !== "running")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(items.find((x) => x.trigger === "manual")?.status).toBe("ok");
    await t.lorz.backups?.create("cli");
    const ok = (await t.lorz.backups?.list(10))?.filter((b) => b.status === "ok") ?? [];
    expect(ok).toHaveLength(2); // BACKUP_KEEP=2
    const anon = await t.lorz.app.inject({ method: "GET", url: "/api/v1/admin/backups" });
    expect(anon.statusCode).toBe(401);
  });
});
