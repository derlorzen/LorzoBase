import { defineFunction } from "@lorzobase/functions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestContext } from "../helpers/harness";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp({ start: true });
});
afterAll(async () => {
  await t?.close();
});

const listeners = async () =>
  (
    await t.admin.query<{ pid: number }>(
      "select pid from pg_stat_activity where datname = current_database() and application_name = $1 and query ilike 'listen%'",
      [`${t.prefix}:realtime`],
    )
  ).rows;

const waitFor = async (fn: () => Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

describe("database connection loss", () => {
  it("re-establishes the realtime LISTEN connection after it is terminated", async () => {
    expect(await waitFor(async () => (await listeners()).length === 1, 5000)).toBe(true);
    const [before] = await listeners();
    // Same effect as a PostgreSQL restart for this connection.
    await t.admin.query("select pg_terminate_backend($1)", [before?.pid]);
    const back = await waitFor(async () => {
      const now = await listeners();
      return now.length === 1 && now[0]?.pid !== before?.pid;
    }, 8000);
    expect(back).toBe(true);
  });

  it("keeps retrying while the database refuses connections (longer outage)", async () => {
    expect(await waitFor(async () => (await listeners()).length === 1, 5000)).toBe(true);
    const role = `${t.prefix}_service`;
    await t.admin.query(`alter role ${role} nologin`);
    try {
      const [before] = await listeners();
      await t.admin.query("select pg_terminate_backend($1)", [before?.pid]);
      // Several reconnect attempts fail during this window.
      await new Promise((r) => setTimeout(r, 3500));
      expect(await listeners()).toHaveLength(0);
    } finally {
      await t.admin.query(`alter role ${role} login`);
    }
    expect(await waitFor(async () => (await listeners()).length === 1, 12_000)).toBe(true);
  }, 30_000);

  it("serves requests again after pooled connections were killed", async () => {
    await t.lorz.app.inject({ method: "GET", url: "/health/ready" });
    await t.admin.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and application_name not like '%realtime'",
    );
    const ok = await waitFor(
      async () => (await t.lorz.app.inject({ method: "GET", url: "/health/ready" })).statusCode === 200,
      5000,
    );
    expect(ok).toBe(true);
    expect((await t.lorz.app.inject({ method: "GET", url: "/api/v1/setup/status" })).statusCode).toBe(200);
  });
});

describe("job queue after connection loss", () => {
  it("still runs background jobs after all database connections were killed", async () => {
    const ran: string[] = [];
    const j = await createTestApp({
      start: true,
      env: { LORZ_MODULES: "auth,tenants,data-api,jobs,mail,supabase-compat,functions" },
      functions: [
        defineFunction({
          name: "resilience-job",
          auth: "internal",
          handler: ({ input }) => {
            ran.push(String((input as { tag: string }).tag));
            return { ok: true };
          },
        }),
      ],
    });
    try {
      const fns = j.lorz.functions;
      if (!fns) throw new Error("functions disabled");
      await fns.enqueue("resilience-job", { tag: "before" });
      expect(await waitFor(async () => ran.includes("before"), 15_000)).toBe(true);
      await j.admin.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
      );
      // The first enqueue after the loss may hit a dead pooled connection; the pool replaces it.
      const enqueued = await waitFor(async () => {
        try {
          await fns.enqueue("resilience-job", { tag: "after" });
          return true;
        } catch {
          return false;
        }
      }, 10_000);
      expect(enqueued).toBe(true);
      expect(await waitFor(async () => ran.includes("after"), 20_000)).toBe(true);
    } finally {
      await j.close();
    }
  }, 60_000);
});
