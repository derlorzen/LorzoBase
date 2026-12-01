import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  analyze,
  connectSource,
  copyData,
  copyStorage,
  generateCronFunctions,
  generateDataApi,
  generateGrants,
  importCronJobs,
  importSecrets,
  importUsers,
  mergeDataApi,
  renderReport,
  secretName,
  supabaseFetcher,
  targetHasCron,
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
  t = await createTestApp({
    env: {
      LORZ_MODULES:
        "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db",
    },
    setupSql: (p) => `set role ${p}_owner;\n${appSchema}\nreset role;`,
  });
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
    expect(find("push dispatch")?.category).toBe("adapter"); // pg_net runs unchanged with supabase-db
    expect(find("2 vault secrets")?.category).toBe("adapter");
    expect(find("2 users")?.category).toBe("auto");
    expect(find("1 anonymous users")?.category).toBe("adapter");
    expect(find("1 google identities")?.category).toBe("adapter");
    expect(find("bucket photos")?.item).toContain("3 objects");
    expect(find("supabase_realtime")?.category).toBe("adapter"); // postgres_changes with supabase-db
    // supabase-js Realtime: broadcast/presence unchanged, postgres_changes with supabase-db.
    expect(r.findings.find((f) => f.area === "frontend" && f.item.endsWith("realtime"))?.category).toBe(
      "auto",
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

  it("reports triggers on auth.users: compatible, unsupported columns, write stops", async () => {
    const admin = new pg.Client({ connectionString: fake.url });
    await admin.connect();
    try {
      await admin.query(`
        create function public.ok_new_user() returns trigger language plpgsql as $$
        begin perform new.raw_user_meta_data ->> 'full_name', new.email, new.created_at; return new; end $$;
        create function public.odd_new_user() returns trigger language plpgsql as $$
        begin perform new.confirmation_token; return new; end $$;
        create function public.stop_writes() returns trigger language plpgsql as $$
        begin raise exception 'read-only'; end $$;
        create trigger a_ok after insert on auth.users for each row execute function public.ok_new_user();
        create trigger b_odd after insert on auth.users for each row execute function public.odd_new_user();
        create trigger c_stop before insert or update or delete on auth.users for each row execute function public.stop_writes();`);
      const report = await analyze(source);
      const find = (name: string) => report.findings.find((f) => f.item.startsWith(`trigger ${name} `));
      expect(find("a_ok")?.category).toBe("auto");
      expect(find("b_odd")).toMatchObject({
        category: "manual",
        detail: expect.stringContaining("confirmation_token"),
      });
      expect(find("c_stop")).toMatchObject({
        category: "manual",
        detail: expect.stringMatching(/write stop/),
      });
    } finally {
      await admin.query(`drop trigger a_ok on auth.users; drop trigger b_odd on auth.users; drop trigger c_stop on auth.users;
        drop function public.ok_new_user(); drop function public.odd_new_user(); drop function public.stop_writes();`);
      await admin.end();
    }
  });

  it("imports users with ids and password hashes, idempotently", async () => {
    const dry = await importUsers(source, target, { dryRun: true });
    expect(dry.inserted).toBe(3);
    expect((await target.query("select count(*)::int as n from auth.users")).rows[0].n).toBe(0);

    // Supabase apps bring triggers on auth.users (here: profile on sign-up). The import must not
    // fire them – those rows come with the data copy – and must leave them enabled afterwards.
    await t.admin.query(`
      create table public.mig_profiles (id uuid primary key, full_name text);
      create function public.mig_new_user() returns trigger language plpgsql as $$
      begin insert into public.mig_profiles values (new.id, new.raw_user_meta_data ->> 'full_name'); return new; end $$;
      create trigger on_auth_user_created after insert on auth.users for each row execute function public.mig_new_user();`);
    const r = await importUsers(source, target);
    expect(r.pausedTriggers).toEqual(["on_auth_user_created"]);
    expect(r.supabaseColumns).toBe(true);
    expect((await target.query("select count(*)::int as n from public.mig_profiles")).rows[0].n).toBe(0);
    expect(
      (await target.query("select tgenabled from pg_trigger where tgname = 'on_auth_user_created'")).rows[0]
        .tgenabled,
    ).toBe("O");
    const cols = (
      await target.query(
        `select raw_user_meta_data, email_confirmed_at is not null as confirmed, created_at from auth.users where id = '11111111-1111-4111-8111-111111111111'`,
      )
    ).rows[0];
    expect(cols).toEqual({
      raw_user_meta_data: { full_name: "Alice A." },
      confirmed: true,
      created_at: new Date("2025-01-01T10:00:00Z"),
    });
    await t.admin.query(
      "drop trigger on_auth_user_created on auth.users; drop function public.mig_new_user(); drop table public.mig_profiles",
    );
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
    // Module supabase-db is enabled here: the bucket keeps Supabase's storage policies.
    expect(personal.buckets).toEqual([{ name: "photos", created: true, policies: true }]);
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

  it("imports ownerless objects: always from public buckets, from private ones only when allowed", async () => {
    const storage = t.lorz.storage;
    if (!storage) throw new Error("storage disabled");
    const fetcher = supabaseFetcher(apiUrl, "service-key");
    const admin = new pg.Client({ connectionString: fake.url });
    await admin.connect();
    try {
      // Like SchleiShare: a public bucket with files the service role uploaded (no owner).
      await admin.query(
        `insert into storage.buckets values ('media', 'media', true, null, null) on conflict do nothing`,
      );
      await admin.query(
        `insert into storage.objects (bucket_id, name, owner, metadata) values ('media', 'commercial-sources/a.png', null, $1)`,
        [{ size: FILES["a.png"]?.length, mimetype: "image/png" }],
      );
      const pub = await copyStorage(source, storage, fetcher, {
        driver: "local",
        layout: "personal",
        buckets: ["media"],
      });
      expect(pub.ok).toBe(true);
      expect(pub.objects[0]).toMatchObject({ status: "copied", detail: expect.stringMatching(/public URL/) });
      const row = (
        await t.admin.query(
          "select o.owner_id, o.tenant_id from lorz.storage_objects o join lorz.storage_buckets b on b.id = o.bucket_id where b.name = 'media'",
        )
      ).rows[0];
      expect(row).toEqual({ owner_id: null, tenant_id: null });
      for (const url of [
        "/api/v1/storage/public/media/_/commercial-sources/a.png",
        "/storage/v1/object/public/media/commercial-sources/a.png", // what supabase-js getPublicUrl() returns
      ]) {
        const served = await t.lorz.app.inject({ method: "GET", url });
        expect(served.statusCode, url).toBe(200);
        expect(served.rawPayload.equals(FILES["a.png"] as Buffer)).toBe(true);
      }

      // Private bucket: still a decision (default fails), imported with allowOwnerless.
      FILES["orphan.png"] = FILES["a.png"] as Buffer; // served by the fake Storage API
      const strict = await copyStorage(source, storage, fetcher, {
        driver: "local",
        layout: "personal",
        buckets: ["photos"],
      });
      expect(strict.objects.find((o) => o.name === "orphan.png")?.status).toBe("failed");
      const allowed = await copyStorage(source, storage, fetcher, {
        driver: "local",
        layout: "personal",
        buckets: ["photos"],
        allowOwnerless: true,
      });
      expect(allowed.objects.filter((o) => o.status === "failed")).toEqual([]);
      expect(allowed.ok).toBe(true);
      expect(allowed.objects.find((o) => o.name === "orphan.png")).toMatchObject({
        status: "copied",
        detail: expect.stringMatching(/signed URLs only/),
      });

      // Regular uploads into personal buckets still need a user session.
      await expect(
        storage.upload({
          bucket: "photos",
          tenantId: null,
          path: "x.png",
          body: Readable.from([Buffer.from("x")]),
          principal: { type: "anonymous" },
        } as never),
      ).rejects.toThrow();
    } finally {
      await admin.query(
        "delete from storage.objects where bucket_id = 'media'; delete from storage.buckets where id = 'media'",
      );
      await admin.end();
    }
  });

  it("derives data-api.json from what Supabase's PostgREST exposed", async () => {
    const api = await generateDataApi(source);
    const byName = Object.fromEntries(api.tables.map((t) => [t.table, t]));
    expect(byName.households).toEqual({ table: "households", operations: ["select"], anonymous: true });
    expect(byName.items).toEqual({ table: "items", operations: ["select", "insert", "update", "delete"] });
    expect(byName.item_events).toBeUndefined(); // no client grants: not exposed
    expect(api.rpc.map((f) => f.name)).toContain("my_items");
    expect(api.rpc.map((f) => f.name)).not.toContain("leaky"); // EXECUTE revoked from clients
    const merged = mergeDataApi({ tables: [{ table: "items", operations: ["select"] }], rpc: [] }, api);
    expect(merged.tables.find((t) => t.table === "items")?.operations).toEqual(["select"]); // hand-made wins
  });

  it("copies pg_cron jobs into the module's pg_cron (they run unchanged)", async () => {
    expect(await targetHasCron(target)).toBe(true);
    const r = await importCronJobs(source, target);
    expect(r.ok).toBe(true);
    expect(r.jobs.map((j) => [j.name, j.status])).toEqual([
      ["cleanup-old", "scheduled"],
      ["push dispatch", "scheduled"],
    ]);
    const jobs = (await target.query("select jobname, schedule, active from cron.job order by jobname")).rows;
    expect(jobs).toEqual([
      { jobname: "cleanup-old", schedule: "0 3 * * *", active: true },
      { jobname: "push dispatch", schedule: "*/10 * * * *", active: true },
    ]);
    expect((await importCronJobs(source, target)).jobs.map((j) => j.status)).toEqual([
      "unchanged",
      "unchanged",
    ]);
    await target.query("delete from cron.job");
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
