/** Isolated CI drill. Only random test databases created by the harness are ever restored. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createClient } from "@lorzobase/sdk";
import pg from "pg";
import { clubOptions, seedClub } from "../tests/helpers/clubs";
import { ADMIN_URL, createAdmin, createTestApp, ORIGIN, type TestContext } from "../tests/helpers/harness";

const target = process.env.RECOVERY_DATABASE_URL;
if (!target) throw Error("Set RECOVERY_DATABASE_URL to a second disposable local PostgreSQL cluster.");
async function cluster(connectionString: string) {
  const u = new URL(connectionString);
  assert(
    ["localhost", "127.0.0.1"].includes(u.hostname) && !u.search,
    "Only local test clusters without connection overrides",
  );
  const c = new pg.Client({ connectionString });
  await c.connect();
  try {
    return (
      await c.query(
        "select system_identifier, current_setting('server_version') as version from pg_control_system()",
      )
    ).rows[0];
  } finally {
    await c.end();
  }
}
const a = await cluster(ADMIN_URL),
  b = await cluster(target);
assert.notEqual(a.system_identifier, b.system_identifier, "Two separate clusters are required");
const password = randomBytes(20).toString("hex") + "Aa!";
const env = { LORZ_MASTER_KEYS: "drill:" + randomBytes(32).toString("hex") };
const fixture = await createTestApp({ ...clubOptions, env });
const contexts: TestContext[] = [fixture];
try {
  const url = await fixture.lorz.app.listen({ host: "127.0.0.1", port: 0 });
  const admin = await createAdmin(fixture);
  const north = await seedClub(fixture, url, "north", password);
  const south = await seedClub(fixture, url, "south", password);
  const bucket = await fixture.lorz.app.inject({
    method: "POST",
    url: "/api/v1/admin/storage/buckets",
    headers: { ...ORIGIN, cookie: admin },
    payload: { name: "roster", tenantScoped: true, encrypted: true },
  });
  assert(bucket.statusCode < 300, bucket.body);
  const contents = "North • opening shift";
  const file = await north.client.storage.upload("roster", "duties.txt", contents, {
    contentType: "text/plain",
  });
  assert.equal(file.encrypted, true);
  const other = "South • closing shift";
  const privateFile = await south.client.storage.upload("roster", "duties.txt", other, {
    contentType: "text/plain",
  });
  assert.equal(privateFile.encrypted, true);
  const backup = await fixture.lorz.backups?.create("cli");
  assert(backup?.encryption);
  const control = await createTestApp({ adminUrl: target, env });
  contexts.push(control);
  const copy = (src: string, root: string) => {
    for (const prefix of ["_backups", "_bfiles"])
      cpSync(join(src, prefix), join(root, prefix), { recursive: true });
  };
  copy(fixture.storageRoot, control.storageRoot);
  const restore = control.lorz.backups;
  assert(restore);
  const withoutKey = await createTestApp({
    adminUrl: target,
    env: { LORZ_MASTER_KEYS: "other:" + randomBytes(32).toString("hex") },
  });
  try {
    copy(fixture.storageRoot, withoutKey.storageRoot);
    const locked = withoutKey.lorz.backups;
    assert(locked);
    const imported = await locked.importBackup("latest");
    await assert.rejects(locked.verify(imported.id), /master key "drill" is not configured/);
  } finally {
    await withoutKey.close();
  }
  const rolePrefix = fixture.prefix;
  await fixture.close();
  contexts.shift();
  const started = performance.now();
  const imported = await restore.importBackup("latest");
  assert.equal(imported.id, backup.id);
  await restore.verify(imported.id);
  const recovered = await createTestApp({
    adminUrl: target,
    rolePrefix,
    env,
    dataApi: clubOptions.dataApi,
    afterBootstrap: async (database, storage) => {
      copy(control.storageRoot, storage);
      await restore.restore(imported.id, database, { clean: true });
    },
  });
  contexts.push(recovered);
  const service = recovered.lorz.backups;
  assert(service);
  await service.importBackup("latest");
  const files = await service.restoreFiles(imported.id);
  assert.deepEqual(files, { restored: 2, present: 0, failed: [] });
  const base = await recovered.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  const client = createClient({
    url: base,
    authMode: "token",
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", ORIGIN.origin);
      return fetch(input, { ...init, headers });
    },
  });
  await client.auth.signIn({ email: "north@example.com", password });
  assert.deepEqual(
    (await client.tenants.list()).map((t) => t.id),
    [north.team.id],
  );
  const duties = await client.from<{ tenant_id: string }>("duties").select("tenant_id");
  assert.deepEqual(
    duties.map((d) => d.tenant_id),
    [north.team.id, north.team.id],
  );
  client.tenants.switch(north.team.id);
  assert.equal(await (await client.storage.download("roster", "duties.txt")).text(), contents);
  client.tenants.switch(null);
  await client.auth.signOut();
  await client.auth.signIn({ email: "south@example.com", password });
  assert.deepEqual(
    (await client.tenants.list()).map((t) => t.id),
    [south.team.id],
  );
  client.tenants.switch(south.team.id);
  assert.equal(await (await client.storage.download("roster", "duties.txt")).text(), other);
  const durationMs = Math.round(performance.now() - started);
  client.tenants.switch(null);
  await client.auth.signOut();
  await client.auth.signIn({ email: "north@example.com", password });
  const idleRssBytes = process.memoryUsage().rss;
  let reads = 0;
  let failures = 0;
  const samples: number[] = [];
  const p95Ms: number[] = [];
  for (let round = 0; round < 3; round++) {
    const times: number[] = [];
    const t = performance.now();
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          const s = performance.now();
          try {
            const rows = await client.from("duties").select("title");
            assert.equal(rows.length, 2);
            reads++;
          } catch {
            failures++;
          }
          times.push(performance.now() - s);
        }),
      );
    }
    samples.push(Math.round(50000 / (performance.now() - t)));
    times.sort((a, b) => a - b);
    p95Ms.push(Number(times[47]?.toFixed(2)));
  }
  assert.equal(reads + failures, 150);
  const report = {
    idleRssBytes,
    rejectedMissingKey: true,
    peakRssKiB: process.resourceUsage().maxRSS,
    architecture: arch(),
    cpu: cpus()[0]?.model,
    version: a.version,
    target: b.version,
    node: process.version,
    durationMs,
    encryptedFiles: files.restored,
    login: true,
    rls: true,
    readsPerSecond: samples,
    requests: reads + failures,
    failures,
    failureRate: failures / (reads + failures),
    concurrency: 5,
    p95Ms,
  };
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/recovery.json", JSON.stringify(report, null, 2));
  console.log(report);
  assert.equal(failures, 0, "Every read must return the two North duties");
} finally {
  for (const t of contexts.reverse()) await t.close();
}
