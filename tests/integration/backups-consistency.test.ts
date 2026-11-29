import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let admin: string;
let user: Awaited<ReturnType<typeof signUpVerified>>;

const put = (bucket: string, path: string, body: string) =>
  t.lorz.app.inject({
    method: "PUT",
    url: `/api/v1/storage/${bucket}/object/${path}`,
    headers: { cookie: user.cookie, ...ORIGIN, "content-type": "text/plain" },
    payload: body,
  });
const get = (bucket: string, path: string) =>
  t.lorz.app.inject({
    method: "GET",
    url: `/api/v1/storage/${bucket}/object/${path}`,
    headers: { cookie: user.cookie },
  });
const svc = () => {
  if (!t.lorz.backups) throw new Error("backups disabled");
  return t.lorz.backups;
};
const local = (key: string) => join(t.storageRoot, ...key.split("/"));

beforeAll(async () => {
  // GC grace on: deleted blobs stay for an hour (consistency window for file backups).
  t = await createTestApp({ env: { BACKUP_KEEP: "2", STORAGE_GC_GRACE_SECONDS: "3600" } });
  admin = await createAdmin(t);
  user = await signUpVerified(t, "files@example.com");
  for (const b of [
    { name: "docs", tenantScoped: false },
    { name: "secret", tenantScoped: false, encrypted: true },
  ]) {
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/storage/buckets",
      headers: { cookie: admin, ...ORIGIN },
      payload: b,
    });
  }
  expect((await put("docs", "a.txt", "alpha")).statusCode).toBe(201);
  expect((await put("docs", "b.txt", "bravo")).statusCode).toBe(201);
  expect((await put("secret", "c.txt", "charlie")).statusCode).toBe(201);
});
afterAll(async () => {
  await t?.close();
});

describe("backups: consistency mark, files and restore tests", () => {
  let first: Awaited<ReturnType<ReturnType<typeof svc>["create"]>>;

  it("records exact row counts and a file manifest from the dump's snapshot", async () => {
    first = await svc().create("cli");
    expect(first.snapshot_at).toBeInstanceOf(Date);
    expect(first.stats?.["lorz.storage_objects"]).toBe(3);
    expect(first.stats?.["auth.users"]).toBe(2);
    expect(first.files).toMatchObject({ objects: 3, copied: 3, reused: 0, missing: 0 });
    const { rows } = await t.admin.query("select backup_key from lorz.backup_blobs order by backup_key");
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(existsSync(local(r.backup_key))).toBe(true);
  });

  it("copies only new files in the next backup (incremental)", async () => {
    expect((await put("docs", "d.txt", "delta")).statusCode).toBe(201);
    const second = await svc().create("cli");
    expect(second.files).toMatchObject({ objects: 4, copied: 1, reused: 3, missing: 0 });
  });

  it("test-restores into a throw-away database and compares everything", async () => {
    const r = await svc().testRestore(first.id);
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ ok: true, mismatches: [], files: { checked: 3, failed: [] } });
    expect(r.tables).toBeGreaterThan(20);
    const { rows } = await t.admin.query(
      "select datname from pg_database where datname like 'lorz_restoretest_%'",
    );
    expect(rows).toEqual([]); // dropped again
    const row = await svc().get(first.id);
    expect(row.restore_test?.ok).toBe(true);
    expect(row.restore_tested_at).toBeInstanceOf(Date);
  }, 60_000);

  it("reports wrong row counts and damaged files", async () => {
    await t.admin.query(
      "update lorz.backups set stats = jsonb_set(stats, '{lorz.storage_objects}', '99') where id = $1",
      [first.id],
    );
    const { rows } = await t.admin.query(
      "select b.backup_key from lorz.backup_blobs b join lorz.backup_objects o using (driver, storage_key) where o.backup_id = $1 and not o.encrypted limit 1",
      [first.id],
    );
    const blob = local(rows[0].backup_key);
    const original = readFileSync(blob);
    writeFileSync(blob, "tampered");
    const r = await svc().testRestore(first.id);
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual([{ table: "lorz.storage_objects", expected: 99, actual: 3 }]);
    expect(r.files.failed).toHaveLength(1);
    writeFileSync(blob, original);
  }, 60_000);

  it("restores missing files from the backup store", async () => {
    const { rows } = await t.admin.query(
      "select o.storage_key from lorz.storage_objects o where o.path = 'a.txt'",
    );
    rmSync(local(rows[0].storage_key));
    expect((await get("docs", "a.txt")).statusCode).toBeGreaterThanOrEqual(400);
    const r = await svc().restoreFiles(first.id);
    expect(r).toEqual({ restored: 1, present: 2, failed: [] });
    expect((await get("docs", "a.txt")).body).toBe("alpha");
  });

  it("keeps deleted blobs during the grace period and prunes unreferenced backup copies", async () => {
    const del = await t.lorz.app.inject({
      method: "DELETE",
      url: "/api/v1/storage/docs/object/b.txt",
      headers: { cookie: user.cookie, ...ORIGIN },
    });
    expect(del.statusCode).toBe(204);
    const [gcRow] = (await t.admin.query("select storage_key from lorz.storage_gc")).rows;
    expect((await t.lorz.storage?.maintain())?.collected).toBe(0);
    expect(existsSync(local(gcRow.storage_key))).toBe(true); // still there for running backups

    // b.txt is in backups 1 and 2; after two more backups (keep = 2) no backup lists it.
    await svc().create("cli");
    await svc().create("cli");
    const { rows } = await t.admin.query("select backup_key from lorz.backup_blobs where storage_key = $1", [
      gcRow.storage_key,
    ]);
    expect(rows).toEqual([]);
    expect((await t.admin.query("select count(*)::int as n from lorz.backup_blobs")).rows[0].n).toBe(3);
  }, 60_000);

  it("offers the restore test to admins", async () => {
    const [latest] = await svc().list(1);
    const r = await t.lorz.app.inject({
      method: "POST",
      url: `/api/v1/admin/backups/${latest?.id}/test-restore`,
      headers: { cookie: admin, ...ORIGIN },
      payload: {},
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().ok).toBe(true);
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/backups",
      headers: { cookie: admin },
    });
    expect(list.json().items[0]).toMatchObject({ restoreTest: { ok: true }, files: { objects: 3 } });
  }, 60_000);
});
