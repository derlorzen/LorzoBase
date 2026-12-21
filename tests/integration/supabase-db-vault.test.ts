import { connectSource, importVault, targetHasVault } from "@lorzobase/supabase-migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeSupabase } from "../helpers/fake-supabase";
import { createTestApp, type TestContext } from "../helpers/harness";

/** Supabase Vault compatibility (module supabase-db). */
let t: TestContext;
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";

beforeAll(async () => {
  t = await createTestApp({
    env: { LORZ_MODULES: MODULES },
    // FridgeOS pattern: a SECURITY DEFINER function (owned by the owner role) reads a vault
    // secret by the id stored in an application table, called by a signed-in user.
    setupSql: (p) => `set role ${p}_owner;
      create table public.ai_credentials (id int primary key, vault_secret_id uuid);
      create function public.ai_key(cred int) returns text language sql security definer set search_path = public as $$
        select d.decrypted_secret from vault.decrypted_secrets d join public.ai_credentials c on c.vault_secret_id = d.id
        where c.id = cred $$;
      grant execute on function public.ai_key(int) to authenticated;
      reset role;`,
  });
});
afterAll(async () => {
  await t?.close();
});

async function as<T>(role: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await t.admin.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${role}`);
    return await fn(c);
  } finally {
    await c.query("rollback");
    c.release();
  }
}

describe("supabase-db: Vault compatibility", () => {
  it("stores secrets encrypted and decrypts them for privileged roles", async () => {
    const id = (await t.admin.query("select vault.create_secret('sk-test-123', 'openai', 'AI key') as id"))
      .rows[0].id;
    const row = (
      await t.admin.query("select secret, name, description from vault.secrets where id = $1", [id])
    ).rows[0];
    expect(row).toMatchObject({ name: "openai", description: "AI key" });
    expect(row.secret).not.toContain("sk-test-123");
    expect(
      (await t.admin.query("select decrypted_secret from vault.decrypted_secrets where name = 'openai'"))
        .rows[0].decrypted_secret,
    ).toBe("sk-test-123");
    await t.admin.query("select vault.update_secret($1, 'sk-test-456')", [id]);
    expect(
      await as(
        "service_role",
        async (c) =>
          (await c.query("select decrypted_secret as v from vault.decrypted_secrets where id = $1", [id]))
            .rows[0].v,
      ),
    ).toBe("sk-test-456");
    await expect(t.admin.query("select vault.create_secret('x', 'openai')")).rejects.toThrow(/duplicate key/);
  });

  it("keeps secrets away from clients but serves SECURITY DEFINER functions", async () => {
    const id = (await t.admin.query("select vault.create_secret('household-key', 'h1') as id")).rows[0].id;
    await t.admin.query("insert into public.ai_credentials values (1, $1)", [id]);
    for (const role of ["authenticated", "anon"]) {
      await as(role, async (c) => {
        await expect(c.query("select * from vault.decrypted_secrets")).rejects.toThrow(/permission denied/);
      });
      await as(role, async (c) => {
        await expect(c.query("select * from vault.secrets")).rejects.toThrow(/permission denied/);
      });
      await as(role, async (c) => {
        await expect(c.query("select vault.create_secret('x')")).rejects.toThrow(/permission denied/);
      });
    }
    expect(
      await as("authenticated", async (c) => (await c.query("select public.ai_key(1) as k")).rows[0].k),
    ).toBe("household-key");
  });

  it("never grants the database inspection role access to Vault secrets", async () => {
    const { syncInspectGrants } = await import("@lorzobase/database");
    // Simulate a previous version that granted inspection access, then upgrade.
    await t.admin.query(`grant usage on schema vault to "${t.prefix}_inspect"`);
    await t.admin.query(`grant select on all tables in schema vault to "${t.prefix}_inspect"`);
    await syncInspectGrants(t.dbUrl, t.prefix);
    const c = await t.lorz.pools.get("inspect").connect();
    try {
      await expect(c.query("select * from vault._lorz_key")).rejects.toThrow(/permission denied/);
      await expect(c.query("select * from vault.decrypted_secrets")).rejects.toThrow(/permission denied/);
    } finally {
      c.release();
    }
  });

  it("imports Supabase Vault secrets with the same ids (migrator)", async () => {
    const fake = await createFakeSupabase();
    const admin = new pg.Client({ connectionString: fake.url });
    await admin.connect();
    const target = new pg.Client({ connectionString: t.databaseUrl });
    await target.connect();
    try {
      const source = await connectSource(fake.url);
      try {
        expect(await targetHasVault(target)).toBe(true);
        const r = await importVault(source, target);
        expect(r.ok).toBe(true);
        expect(r.secrets.map((s) => s.status)).toEqual(["imported", "imported"]);
        expect(JSON.stringify(r)).not.toContain("sk-test-vault-value");
        const src = (await admin.query("select id::text, name from vault.secrets order by name")).rows;
        const dst = (
          await target.query(
            "select id::text, name, decrypted_secret from vault.decrypted_secrets where id = any($1::uuid[]) order by name",
            [src.map((s) => s.id)],
          )
        ).rows;
        expect(dst.map((d) => [d.id, d.name])).toEqual(src.map((s) => [s.id, s.name]));
        expect(dst.find((d) => d.name === "openai api-key")?.decrypted_secret).toBe("sk-test-vault-value");
        const again = await importVault(source, target);
        expect(again.secrets.map((s) => s.status)).toEqual(["unchanged", "unchanged"]);
      } finally {
        await source.end();
      }
    } finally {
      await target.end();
      await admin.end();
      await fake.drop();
    }
  });
});
