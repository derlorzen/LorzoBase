import { parseFilter } from "@lorzobase/supabase-db";
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, signUpVerified, type TestContext } from "../helpers/harness";

/** postgres_changes (module supabase-db), checked with the official supabase-js client. */
const KEY = "sb_publishable_test_key_123456";
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";
let t: TestContext;
let base: string;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let bob: Awaited<ReturnType<typeof signUpVerified>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const subscribed = (ch: RealtimeChannel) =>
  new Promise<string>((res) => ch.subscribe((status) => status !== "CLOSED" && res(status)));

async function signedIn(email: string, password: string): Promise<SupabaseClient> {
  const c = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw error;
  await c.realtime.setAuth();
  return c;
}

beforeAll(async () => {
  t = await createTestApp({
    start: true,
    env: { LORZ_MODULES: MODULES },
    // Typical Supabase app: RLS per owner, table published for realtime (in a migration).
    setupSql: (p) => `set role ${p}_owner;
      create table public.notes (id bigint generated always as identity primary key, owner uuid not null,
        body text not null, prio int not null default 0);
      alter table public.notes enable row level security;
      create policy notes_own on public.notes for select to authenticated using (owner = auth.uid());
      grant select on public.notes to authenticated;
      create table public.unpublished (id int primary key, body text);
      alter publication supabase_realtime add table public.notes;
      reset role;`,
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
  alice = await signUpVerified(t, "alice-pg@example.com");
  bob = await signUpVerified(t, "bob-pg@example.com");
});
afterAll(async () => {
  await t?.close();
});

describe("supabase-db: postgres_changes", () => {
  it("adds change triggers only to published tables", async () => {
    const { rows } = await t.admin.query(
      "select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname = 'lorz_postgres_changes'",
    );
    expect(rows.map((r) => r.relname)).toEqual(["notes"]);
  });

  it("delivers changes with RLS per subscriber, filters and DELETE keys", async () => {
    const a = await signedIn("alice-pg@example.com", alice.password);
    const b = await signedIn("bob-pg@example.com", bob.password);
    const gotA: { eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }[] = [];
    const gotB: unknown[] = [];
    const filtered: unknown[] = [];
    const chA = a
      .channel("db-a")
      .on("postgres_changes", { event: "*", schema: "public", table: "notes" }, (p) =>
        gotA.push({
          eventType: p.eventType,
          new: p.new as Record<string, unknown>,
          old: p.old as Record<string, unknown>,
        }),
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "notes", filter: "prio=gte.5" },
        (p) => filtered.push(p.new),
      );
    const chB = b
      .channel("db-b")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "notes" }, (p) => gotB.push(p.new));
    expect(await subscribed(chA)).toBe("SUBSCRIBED");
    expect(await subscribed(chB)).toBe("SUBSCRIBED");

    const id = (
      await t.admin.query(
        "insert into public.notes (owner, body, prio) values ($1, 'für Alice', 7) returning id",
        [alice.userId],
      )
    ).rows[0].id;
    await t.admin.query("insert into public.notes (owner, body, prio) values ($1, 'leise', 1)", [
      alice.userId,
    ]);
    // Rows are re-read at delivery (with the subscriber's RLS): give each change time to arrive
    // before the next one changes the row, as with user-paced edits.
    await sleep(200);
    await t.admin.query("update public.notes set body = 'geändert' where id = $1", [id]);
    await sleep(200);
    await t.admin.query("delete from public.notes where id = $1", [id]);
    await sleep(500);

    expect(gotA.map((g) => g.eventType)).toEqual(["INSERT", "INSERT", "UPDATE", "DELETE"]);
    expect(gotA[0]?.new).toMatchObject({ id: Number(id), body: "für Alice", prio: 7, owner: alice.userId });
    expect(gotA[2]?.new).toMatchObject({ body: "geändert" });
    expect(gotA[3]?.old).toEqual({ id: Number(id) });
    expect(filtered).toHaveLength(1); // only prio >= 5
    expect(gotB).toEqual([]); // RLS: Bob may not read Alice's rows
    await a.removeAllChannels();
    await b.removeAllChannels();
  });

  it("does not leak rows to anonymous clients without a grant", async () => {
    const anon = createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const got: unknown[] = [];
    const ch = anon
      .channel("db-anon")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "notes" }, (p) => got.push(p.new));
    expect(await subscribed(ch)).toBe("SUBSCRIBED");
    await t.admin.query("insert into public.notes (owner, body) values ($1, 'geheim')", [alice.userId]);
    await sleep(400);
    expect(got).toEqual([]);
    await anon.removeAllChannels();
  });

  it("parses Supabase realtime filters", () => {
    expect(parseFilter("id=eq.5")({ id: 5 })).toBe(true);
    expect(parseFilter("status=in.(open,done)")({ status: "done" })).toBe(true);
    expect(parseFilter("prio=lt.3")({ prio: 10 })).toBe(false);
    expect(parseFilter("name=neq.x")({ name: "y" })).toBe(true);
    expect(() => parseFilter("id;drop=eq.1")).toThrow(/invalid filter/);
  });
});
