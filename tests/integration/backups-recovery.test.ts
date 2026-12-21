import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, createTestApp, signUpVerified, type TestContext } from "../helpers/harness";

/** Losing the whole database: a new installation restores from the backup store alone. */
let old: TestContext;
let fresh: TestContext;
const restored = `lorz_recovered_${Date.now()}`;

const url = (name: string) => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
};
async function sql(db: string, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: url(db) });
  await c.connect();
  try {
    return (await c.query(text, values)).rows;
  } finally {
    await c.end();
  }
}
const service = (t: TestContext) => {
  if (!t.lorz.backups) throw new Error("backups disabled");
  return t.lorz.backups;
};

beforeAll(async () => {
  old = await createTestApp({ env: { BACKUP_KEEP: "2" } });
  // The new installation knows only the backup store and the master key.
  fresh = await createTestApp({ env: { STORAGE_LOCAL_ROOT: old.storageRoot } });
});
afterAll(async () => {
  await fresh?.close();
  await old?.close();
  await sql("postgres", `drop database if exists ${restored} with (force)`);
});

describe("recovery without the original database", () => {
  it("imports, verifies and restores the latest encrypted backup", async () => {
    await signUpVerified(old, "survivor@example.com");
    const b = await service(old).create("cli");
    expect(b.encryption).not.toBeNull();

    expect(await service(fresh).list()).toEqual([]);
    const imported = await service(fresh).importBackup("latest");
    expect(imported).toMatchObject({
      id: b.id,
      status: "ok",
      storage_key: b.storage_key,
      checksum_sha256: b.checksum_sha256,
      encryption: b.encryption,
      stats: b.stats,
    });
    expect(await service(fresh).verify(b.id)).toEqual({ entries: b.entries });

    await sql("postgres", `create database ${restored}`);
    await service(fresh).restore(b.id, url(restored));
    expect(await sql(restored, "select email from auth.users")).toEqual([{ email: "survivor@example.com" }]);
    // Importing again changes nothing.
    await service(fresh).importBackup(b.storage_key?.split("/").at(-1) ?? "");
    expect(await service(fresh).list()).toHaveLength(1);
  });

  it("completes the catalogue entry that is still 'running' in the restored state", async () => {
    const b = (await service(old).list(1))[0];
    if (!b) throw new Error("no backup");
    await old.admin.query(
      "update lorz.backups set status = 'running', storage_key = null, encryption = null where id = $1",
      [b.id],
    );
    expect(await service(old).importBackup("latest")).toMatchObject({ id: b.id, status: "ok" });
    expect(await service(old).verify(b.id)).toEqual({ entries: b.entries });
  });

  it("keeps the master key out of the file and removes it together with the backup", async () => {
    const dir = join(old.storageRoot, "_backups", "recovery");
    const first = (await service(old).list(1))[0]?.storage_key?.split("/").at(-1) ?? "";
    const text = readFileSync(join(dir, first), "utf8");
    expect(JSON.parse(text)).toMatchObject({ format: "lorzobase-backup/1", encryption: { kekId: "test" } });
    // A backup from an earlier version gets its recovery file with the next backup.
    rmSync(join(dir, first));
    await service(old).create("cli");
    expect(existsSync(join(dir, first))).toBe(true);
    await service(old).create("cli"); // BACKUP_KEEP=2: the first one is pruned
    expect(existsSync(join(dir, first))).toBe(false);
    expect(readdirSync(dir)).toHaveLength(3); // two backups and "latest"
  });

  it("explains a missing or invalid reference", async () => {
    await expect(service(fresh).importBackup("../../etc/passwd")).rejects.toThrow(/expected "latest"/);
    await expect(service(fresh).importBackup("11111111-1111-4111-8111-111111111111")).rejects.toThrow(
      /no readable recovery file/,
    );
  });
});
