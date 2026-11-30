import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyze,
  connectSource,
  copyData,
  copyStorage,
  generateCronFunctions,
  generateGrants,
  importSecrets,
  importUsers,
  renderReport,
  secretName,
  supabaseFetcher,
} from "@lorzobase/supabase-migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appSchema, createFakeSupabase, FILES } from "../helpers/fake-supabase";
import { createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

let t: TestContext;
let fake: Awaited<ReturnType<typeof createFakeSupabase>>;
let source: pg.Client;
let target: pg.Client;
let api: Server;
let apiUrl = "";
const apiCalls: string[] = [];

beforeAll(async () => {
  fake = await createFakeSupabase();
  t = await createTestApp({ setupSql: (p) => `set role ${p}_owner;\n${appSchema}\nreset role;` });
  source = await connectSource(fake.url);
  target = new pg.Client({ connectionString: t.dbUrl });
  await target.connect();
  // Fake Supabase Storage API: serves FILES for authenticated (service key) requests only.
  api = createServer((req, res) => {
    apiCalls.push(req.url ?? "");
    if (req.headers.authorization !== "Bearer service-key") return res.writeHead(401).end();
    const file =
      FILES[
        decodeURIComponent(req.url ?? "")
          .split("/")
          .pop() ?? ""
      ];
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => api?.close(r));
  await source?.end();
  await target?.end();
  await t?.close();
  await fake?.drop();
});

describe("supabase migrator", () => {
  it("opens the source read-only", async () => {
    await expect(source.query("create table public.x (id int)")).rejects.toThrow(/read-only/);
    await expect(source.query("delete from public.items")).rejects.toThrow(/read-only/);
  });

  it("produces a categorized compatibility report", async () => {
    const src = mkdtempSync(join(tmpdir(), "lorz-src-"));
    writeFileSync(
      join(src, "app.ts"),
      `sb.from("items").select(); sb.rpc("my_items"); sb.auth.signInWithPassword({}); sb.channel("x").on("postgres_changes", {});`,
    );
    const r = await analyze(source, { srcDir: src });
    rmSync(src, { recursive: true, force: true });
    const find = (s: string) => r.findings.find((f) => f.item.includes(s));
    expect(find("5 tables")?.category).toBe("auto");
    expect(find("3 functions (2 SECURITY DEFINER)")?.category).toBe("auto"); // extension functions excluded
    expect(find("public.categories without RLS")?.category).toBe("manual"); // readable by anon without RLS
    expect(find("public.item_events without RLS")?.category).toBe("auto"); // no client grants
    expect(find("without fixed search_path")?.category).toBe("manual");
    expect(find("cleanup-old")?.category).toBe("adapter");
    expect(find("push dispatch")?.category).toBe("manual");
    expect(find("2 vault secrets")?.category).toBe("adapter");
    expect(find("2 users")?.category).toBe("auto");
    expect(find("1 anonymous users")?.category).toBe("adapter");
    expect(find("1 google identities")?.category).toBe("adapter");
    expect(find("bucket photos")?.item).toContain("3 objects");
    expect(find("supabase_realtime")?.category).toBe("manual");
    expect(r.findings.find((f) => f.area === "frontend" && f.item.endsWith("realtime"))?.category).toBe(
      "unsupported",
    );
    expect(find("× rpc")?.category).toBe("auto");
    expect(JSON.stringify(r)).not.toContain("example.invalid"); // vault values are never read
    const md = renderReport(r);
    expect(md).toContain("## Manuelle Anpassung notwendig");
    expect(r.summary.auto + r.summary.adapter + r.summary.manual + r.summary.unsupported).toBe(
      r.findings.length,
    );
  });

  it("generates grants that mirror the source privileges", async () => {
    const sql = await generateGrants(source, ["public"]);
    expect(sql).toContain('grant usage on schema "public" to anon, authenticated;');
    expect(sql).toContain('grant select on table "public"."households" to anon;');
    expect(sql).toContain('grant delete, insert, select, update on table "public"."items" to authenticated;');
    expect(sql).toContain('grant usage on sequence "public"."items_id_seq" to authenticated;');
    expect(sql).toContain("grant execute on function public.my_items() to anon, authenticated;");
    expect(sql).not.toContain("leaky");
    expect(sql).not.toContain("item_events");
  });

  it("generates function modules for pg_cron jobs", async () => {
    const mods = await generateCronFunctions(source);
    expect(mods.map((m) => [m.file, m.manual])).toEqual([
      ["cron-cleanup-old.mjs", false],
      ["cron-push-dispatch.mjs", true],
    ]);
    const dir = mkdtempSync(join(tmpdir(), "lorz-cron-"));
    const file = join(dir, mods[0]?.file ?? "");
    writeFileSync(file, mods[0]?.content ?? "");
    const def = (await import(file)).default;
    rmSync(dir, { recursive: true, force: true });
    expect(def).toMatchObject({
      name: "cron-cleanup-old",
      auth: "internal",
      privileged: true,
      cron: "0 3 * * *",
    });
    const queries: string[] = [];
    await def.handler({
      serviceDb: (fn: (c: unknown) => unknown) => fn({ query: (s: string) => queries.push(s) }),
    });
    expect(queries).toEqual(["delete from public.item_events where id < 0"]);
  });

  it("refuses the data copy before users exist (FK to auth.users) without committing", async () => {
    const r = await copyData(source, target, { schemas: ["public"] });
    expect(r.ok).toBe(false);
    expect(r.tables.find((x) => x.table === "public.household_members")?.status).toBe("failed");
    const { rows } = await target.query("select count(*)::int as n from public.household_members");
    expect(rows[0].n).toBe(0);
    // reset partially copied tables for the next test
    await target.query(
      "truncate public.item_events, public.items, public.household_members, public.households, public.categories cascade",
    );
  });

  it("imports users with ids and password hashes, idempotently", async () => {
    const dry = await importUsers(source, target, { dryRun: true });
    expect(dry.inserted).toBe(3);
    expect((await target.query("select count(*)::int as n from auth.users")).rows[0].n).toBe(0);

    const r = await importUsers(source, target);
    expect(r).toMatchObject({
      source: 3,
      inserted: 3,
      unchanged: 0,
      identities: 1,
      verified: true,
      conflicts: [],
      skipped: [],
      appMetadataKeys: [],
    });
    // Anonymous users are kept (their rows reference them) but cannot sign in.
    expect(r.withoutSignIn).toEqual([
      { id: "33333333-3333-4333-8333-333333333333", reason: "anonymous user" },
    ]);
    const anon = (
      await target.query(
        `select email, "isAnonymous" from auth.users where id = '33333333-3333-4333-8333-333333333333'`,
      )
    ).rows[0];
    expect(anon).toEqual({
      email: "anon-33333333-3333-4333-8333-333333333333@anonymous.invalid",
      isAnonymous: true,
    });
    const alice = (
      await target.query(
        `select name, email, "emailVerified" from auth.users where id = '11111111-1111-4111-8111-111111111111'`,
      )
    ).rows[0];
    expect(alice).toEqual({ name: "Alice A.", email: "alice@example.com", emailVerified: true });

    const login = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "alice@example.com", password: "Alice-Passw0rd!" },
    });
    expect(login.statusCode).toBe(200);

    const again = await importUsers(source, target);
    expect(again).toMatchObject({ inserted: 0, unchanged: 3, verified: true });
  });

  it("copies data in FK order with checksums, keeps values and triggers out of the way", async () => {
    const r = await copyData(source, target, { schemas: ["public"] });
    expect(r.ok).toBe(true);
    expect(r.tables.every((x) => x.status === "copied" && x.checksumMatch)).toBe(true);
    const order = r.tables.map((x) => x.table);
    expect(order.indexOf("public.households")).toBeLessThan(order.indexOf("public.items"));
    expect(order.indexOf("public.items")).toBeLessThan(order.indexOf("public.item_events"));

    const items = (
      await target.query("select id, name, qty::text, note, touched_at from public.items order by id")
    ).rows;
    expect(items[1]).toMatchObject({
      name: "Line\nbreak",
      qty: "0.001",
      note: "back\\slash",
      touched_at: null,
    });
    // sequence and identity continue after the imported values
    const next = await target.query(
      "insert into public.items (household_id, name, qty) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'New', 1) returning id",
    );
    expect(Number(next.rows[0].id)).toBe(4);
    await target.query("delete from public.items where id = 4");
    const ev = await target.query(
      "insert into public.item_events (item_id, kind) values (1, 'x') returning id",
    );
    expect(Number(ev.rows[0].id)).toBe(4);
    await target.query("delete from public.item_events where id = 4");

    const again = await copyData(source, target, { schemas: ["public"] });
    expect(again.tables.every((x) => x.status === "already-synced")).toBe(true);

    await target.query("update public.categories set name = 'changed' where id = 1");
    const drift = await copyData(source, target, { schemas: ["public"] });
    expect(drift.ok).toBe(false);
    expect(drift.tables.find((x) => x.table === "public.categories")?.detail).toMatch(/--truncate/);
    const fixed = await copyData(source, target, { schemas: ["public"], truncate: true });
    expect(fixed.ok).toBe(true);
    expect(fixed.tables.find((x) => x.table === "public.categories")?.status).toBe("copied");

    // A changed parent row that child rows already reference is replaced by primary key
    // (seed data created by migrations) – deleting it would violate the foreign keys.
    await target.query("update public.households set name = 'seeded by a migration' where name = 'Home'");
    const parent = await copyData(source, target, { schemas: ["public"], truncate: true });
    expect(parent.tables.find((x) => x.table === "public.households")).toMatchObject({
      status: "copied",
      checksumMatch: true,
    });
    expect(parent.ok).toBe(true);
  });

  it("refuses tables whose rows RLS hides from the source user", async () => {
    const admin = new pg.Client({ connectionString: fake.url });
    await admin.connect();
    await admin.query(`do $$ begin create role lorz_ro_test login password 'ro-test-pw'; exception when duplicate_object or unique_violation then null; end $$;
      grant usage on schema public to lorz_ro_test; grant select on all tables in schema public to lorz_ro_test;`);
    await admin.end();
    const u = new URL(fake.url);
    u.username = "lorz_ro_test";
    u.password = "ro-test-pw";
    const ro = await connectSource(u.toString());
    try {
      const r = await copyData(ro, target, { schemas: ["public"] });
      expect(r.ok).toBe(false);
      expect(r.tables.find((x) => x.table === "public.items")?.detail).toMatch(
        /row level security hides rows/,
      );
      expect(r.tables.find((x) => x.table === "public.categories")?.status).toBe("already-synced");
    } finally {
      await ro.end();
      const c = new pg.Client({ connectionString: fake.url });
      await c.connect();
      await c.query("drop owned by lorz_ro_test; drop role lorz_ro_test");
      await c.end();
    }
  });

  it("copies storage objects with checksum verification (personal and tenant layout)", async () => {
    const storage = t.lorz.storage;
    if (!storage) throw new Error("storage disabled");
    const fetcher = supabaseFetcher(apiUrl, "service-key");
    const personal = await copyStorage(source, storage, fetcher, {
      driver: "local",
      layout: "personal",
      buckets: ["photos"],
    });
    expect(personal.buckets).toEqual([{ name: "photos", created: true }]);
    expect(personal.objects.map((o) => [o.name, o.status])).toEqual([
      ["11111111-1111-4111-8111-111111111111/a.png", "copied"],
      ["orphan.png", "failed"],
    ]);
    expect(personal.ok).toBe(false); // orphan needs a decision – never silently dropped

    await t.admin.query(
      `insert into lorz.tenants (id, slug, name, owner_user_id) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'home', 'Home', '11111111-1111-4111-8111-111111111111')`,
    );
    const tenant = await copyStorage(source, storage, fetcher, {
      driver: "local",
      layout: "tenant",
      buckets: ["household-files"],
    });
    expect(tenant.ok).toBe(true);
    const row = (
      await t.admin.query(
        `select o.path, o.tenant_id, o.owner_id, o.size::int, o.mime_type from lorz.storage_objects o join lorz.storage_buckets b on b.id = o.bucket_id where b.name = 'household-files'`,
      )
    ).rows[0];
    expect(row).toEqual({
      path: "lists/shopping.txt",
      tenant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      owner_id: "22222222-2222-4222-8222-222222222222",
      size: FILES["shopping.txt"]?.length,
      mime_type: "text/plain",
    });
    const audit = await t.admin.query(
      "select count(*)::int as n from lorz.audit_log where action = 'storage.object.imported'",
    );
    expect(audit.rows[0].n).toBe(2);

    const calls = apiCalls.length;
    const again = await copyStorage(source, storage, fetcher, {
      driver: "local",
      layout: "tenant",
      buckets: ["household-files"],
    });
    expect(again.objects.map((o) => o.status)).toEqual(["already-present"]);
    expect(apiCalls.length).toBe(calls); // nothing downloaded again

    const denied = await copyStorage(source, storage, supabaseFetcher(apiUrl, "wrong"), {
      driver: "local",
      layout: "personal",
      buckets: ["photos"],
    });
    expect(denied.objects.find((o) => o.name.endsWith("a.png"))?.status).toBe("already-present");
  });

  it("imports vault secrets re-encrypted, without exposing values", async () => {
    const secrets = t.lorz.secrets;
    if (!secrets) throw new Error("secrets disabled");
    expect(secretName("openai api-key")).toBe("OPENAI_API_KEY");
    expect(secretName("1st")).toBe("S_1ST");
    const r = await importSecrets(source, secrets);
    expect(r.ok).toBe(true);
    expect(r.secrets.map((x) => [x.target, x.status])).toEqual([
      ["OPENAI_API_KEY", "imported"],
      ["URL", "imported"],
    ]);
    expect(JSON.stringify(r)).not.toContain("sk-test-vault-value");
    expect(await secrets.get({ name: "OPENAI_API_KEY", tenantId: null })).toBe("sk-test-vault-value");
    const stored = await t.admin.query(
      "select count(*)::int as n from lorz.secret_versions where position(convert_to('sk-test', 'UTF8') in ciphertext) > 0",
    );
    expect(stored.rows[0].n).toBe(0);
    const again = await importSecrets(source, secrets);
    expect(again.secrets.every((x) => x.status === "unchanged")).toBe(true);
  });

  it("never modified the source", async () => {
    const c = new pg.Client({ connectionString: fake.url });
    await c.connect();
    const { rows } = await c.query(
      "select (select count(*) from public.items)::int as i, (select count(*) from auth.users)::int as u",
    );
    await c.end();
    expect(rows[0]).toEqual({ i: 3, u: 4 });
    expect(readFileSync(new URL(import.meta.url), "utf8")).toContain("never modified");
  });
});
