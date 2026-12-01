import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

/** Unmodified Supabase Edge Functions in Deno (module supabase-db). Needs `deno` (DENO_PATH). */
const DENO = process.env.DENO_PATH ?? "deno";
const hasDeno = (() => {
  try {
    execFileSync(DENO, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const KEY = "sb_publishable_test_key_123456";
const SERVICE_KEY = "edge-service-key-0123456789abcdefghijklmnop";
const PORT = 3987;
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";
let t: TestContext;
const base = `http://127.0.0.1:${PORT}`;

describe.skipIf(!hasDeno)("supabase-db: Edge Functions (Deno)", () => {
  beforeAll(async () => {
    t = await createTestApp({
      env: {
        LORZ_MODULES: MODULES,
        PORT: String(PORT),
        LORZ_EDGE_FUNCTIONS_DIR: join(__dirname, "../fixtures/edge/functions"),
        DENO_PATH: DENO,
        EDGE_FUNCTIONS_CACHE_DIR: process.env.DENO_DIR ?? mkdtempSync(join(tmpdir(), "lorz-deno-")),
        COMPAT_SERVICE_ROLE_KEYS: SERVICE_KEY,
      },
      setupSql: (p) => `set role ${p}_owner;
        create table public.edge_items (id int primary key, name text);
        alter table public.edge_items enable row level security;
        grant select on public.edge_items to anon, authenticated, service_role;
        insert into public.edge_items values (1, 'eins'), (2, 'zwei');
        reset role;`,
      dataApi: { tables: [{ table: "edge_items", operations: ["select"], anonymous: true }] },
      start: true,
    });
    await t.lorz.app.listen({ port: PORT, host: "127.0.0.1" });
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it("discovers functions and reads verify_jwt from config.toml", () => {
    expect([...(t.lorz.edge?.names ?? [])].sort()).toEqual(["db", "hello", "webhook"]);
    expect(t.lorz.edge?.requiresJwt("hello")).toBe(true);
    expect(t.lorz.edge?.requiresJwt("webhook")).toBe(false);
  });

  it("invokes a function with supabase-js like on Supabase", async () => {
    const sb = createClient(base, KEY, { auth: { persistSession: false } });
    const { data, error } = await sb.functions.invoke("hello/sub?x=1", { body: { a: 1 } });
    expect(error).toBeNull();
    expect(data).toEqual({
      path: "/hello/sub?x=1",
      method: "POST",
      body: { a: 1 },
      supabaseUrl: base,
      hasServiceKey: true,
      secret: "abc123",
    });
  }, 60_000);

  it("requires a credential unless verify_jwt = false", async () => {
    expect((await fetch(`${base}/functions/v1/hello`)).status).toBe(401);
    expect(
      (await fetch(`${base}/functions/v1/hello`, { headers: { authorization: "Bearer nope" } })).status,
    ).toBe(401);
    const hook = await fetch(`${base}/functions/v1/webhook`, {
      headers: { authorization: "Signature t=1,v1=abc" },
    });
    expect(hook.status).toBe(200);
    expect(await hook.json()).toEqual({ authorization: "Signature t=1,v1=abc" });
  }, 60_000);

  it("runs npm:@supabase/supabase-js inside Deno with the service key (bypasses RLS)", async () => {
    const sb = createClient(base, KEY, { auth: { persistSession: false } });
    const { data, error } = await sb.functions.invoke("db");
    expect(error).toBeNull();
    expect(data).toEqual({
      data: [
        { id: 1, name: "eins" },
        { id: 2, name: "zwei" },
      ],
      error: null,
    });
  }, 120_000);
});
