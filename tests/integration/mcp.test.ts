import { defineFunction } from "@lorzobase/functions";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

let t: TestContext;
let base: string;
let admin: string;
let readToken: string;
let writeToken: string;
let ran = 0;

const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,mcp";

async function connect(token: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
const setTotp = (on: boolean) =>
  t.admin.query(`update auth.users set "twoFactorEnabled" = $1 where email = 'root@example.com'`, [on]);
const pendingApproval = async (tool: string) =>
  (await t.lorz.app.inject({ url: "/api/v1/admin/mcp/approvals", headers: { cookie: admin } }))
    .json()
    .items.find((x: { tool: string; approvedAt: string | null }) => x.tool === tool && !x.approvedAt) as
    | { id: string; preview: string }
    | undefined;
const approve = (id: string) =>
  t.lorz.app.inject({
    method: "POST",
    url: `/api/v1/admin/mcp/approvals/${id}`,
    headers: { cookie: admin, ...ORIGIN },
  });
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "") as string;

beforeAll(async () => {
  t = await createTestApp({
    env: { LORZ_MODULES: MODULES },
    setupSql: () =>
      "create table public.notes (id serial primary key, body text); insert into public.notes (body) values ('hi');",
    functions: [
      defineFunction({
        name: "reindex",
        auth: "internal",
        input: z.object({ full: z.boolean().default(false) }),
        handler: ({ input, principal }) => {
          ran++;
          return { full: input.full, as: principal.type };
        },
      }),
    ],
  });
  const { syncInspectGrants } = await import("@lorzobase/database");
  await syncInspectGrants(t.dbUrl, t.prefix);
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
  admin = await createAdmin(t);
  await setTotp(true); // tokens with actions need an admin with a second factor
  const mk = async (scope: string) => {
    const r = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/mcp/tokens",
      headers: { cookie: admin, ...ORIGIN },
      payload: { name: `assistant ${scope}`, scope },
    });
    expect(r.statusCode).toBe(201);
    return r.json().token as string;
  };
  readToken = await mk("read");
  writeToken = await mk("write");
  await setTotp(false);
});
afterAll(async () => {
  await t?.close();
});

describe("MCP server", () => {
  it("requires a valid token", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const post = (auth?: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(auth ? { authorization: auth } : {}),
        },
        body: JSON.stringify(body),
      });
    expect((await post()).status).toBe(401);
    expect((await post("Bearer lorz_mcp_nope")).status).toBe(401);
    expect((await post(`Bearer ${readToken}`)).status).toBe(200);
    // tokens are stored hashed only
    const { rows } = await t.admin.query("select token_hash from lorz.mcp_tokens");
    expect(JSON.stringify(rows)).not.toContain(readToken);
  });

  it("offers inspection tools to read tokens and actions only to write tokens", async () => {
    const r = await connect(readToken);
    const names = (await r.listTools()).tools.map((x) => x.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "overview",
        "list_tables",
        "describe_table",
        "query",
        "list_users",
        "audit_log",
      ]),
    );
    expect(names).not.toContain("invoke_function");
    const w = await connect(writeToken);
    expect((await w.listTools()).tools.map((x) => x.name)).toContain("invoke_function");
    await r.close();
    await w.close();
  });

  it("inspects schema and data, read-only and without secrets", async () => {
    const c = await connect(readToken);
    const ov = JSON.parse(textOf(await c.callTool({ name: "overview", arguments: {} })));
    expect(ov.modules).toContain("mcp");
    expect(textOf(await c.callTool({ name: "list_tables", arguments: { schema: "public" } }))).toContain(
      "notes",
    );
    const q = JSON.parse(
      textOf(await c.callTool({ name: "query", arguments: { sql: "select body from notes" } })),
    );
    expect(q.rows).toEqual([["hi"]]);
    const denied = await c.callTool({ name: "query", arguments: { sql: "select * from auth.accounts" } });
    expect(denied.isError).toBe(true);
    const write = await c.callTool({ name: "query", arguments: { sql: "delete from notes" } });
    expect(write.isError).toBe(true);
    const users = textOf(await c.callTool({ name: "list_users", arguments: {} }));
    expect(users).toContain("root@example.com");
    expect(users.toLowerCase()).not.toContain("password");
    const { rows } = await t.admin.query(
      "select metadata from lorz.audit_log where action = 'database.query' and metadata->>'via' like 'mcp:%'",
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
    await c.close();
  });

  it("tokens with actions need a second factor and an expiry", async () => {
    const create = (payload: object) =>
      t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/admin/mcp/tokens",
        headers: { cookie: admin, ...ORIGIN },
        payload: { name: "x", scope: "write", ...payload },
      });
    expect((await create({})).statusCode).toBe(403);
    await setTotp(true);
    expect((await create({ expiresInDays: null })).statusCode).toBe(403);
    await setTotp(false);
  });

  it("runs actions only after an admin approved them in the browser, audited", async () => {
    const c = await connect(writeToken);
    const args = { name: "reindex", input: { full: true } };
    const first = textOf(await c.callTool({ name: "invoke_function", arguments: args }));
    expect(first).toContain("Not executed");
    expect(ran).toBe(0);
    const code = /confirmation: "([^"]+)"/.exec(first)?.[1] as string;
    // a code for other arguments does not work
    const other = textOf(
      await c.callTool({
        name: "invoke_function",
        arguments: { ...args, input: { full: false }, confirmation: code },
      }),
    );
    expect(other).toContain("Not executed");
    expect(ran).toBe(0);
    // The assistant receives the code itself: without the approval it is worth nothing.
    const alone = textOf(
      await c.callTool({ name: "invoke_function", arguments: { ...args, confirmation: code } }),
    );
    expect(alone).toContain("awaiting admin approval");
    expect(ran).toBe(0);
    const request = await pendingApproval("invoke_function");
    expect(request?.preview).toContain('"full": true'); // the values, not only the field names
    expect((await approve(request?.id as string)).statusCode).toBe(403); // no second factor
    await setTotp(true);
    expect((await approve(request?.id as string)).statusCode).toBe(200);
    await setTotp(false);
    const done = JSON.parse(
      textOf(await c.callTool({ name: "invoke_function", arguments: { ...args, confirmation: code } })),
    );
    expect(done).toEqual({ output: { full: true, as: "user" } });
    expect(ran).toBe(1);
    const replay = textOf(
      await c.callTool({ name: "invoke_function", arguments: { ...args, confirmation: code } }),
    );
    expect(replay).toContain("Not executed");
    expect(ran).toBe(1);
    const { rows } = await t.admin.query(
      "select count(*)::int as n from lorz.audit_log where action = 'mcp.action_executed'",
    );
    expect(rows[0].n).toBe(1);
    await c.close();
  });

  it("scoped read tokens see only explicitly permitted tools", async () => {
    const response = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/mcp/tokens",
      headers: { cookie: admin, ...ORIGIN },
      payload: { name: "registry viewer", scope: "read", permissions: ["api:read"] },
    });
    expect(response.statusCode).toBe(201);
    const client = await connect(response.json().token);
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).toContain("export_api_registry");
    expect(names).not.toContain("list_users");
    expect(names).not.toContain("query");
    expect(names).not.toContain("apply_api_registry");
    await client.close();
  });

  it("requires a separate browser approval for scoped registry writes and consumes the code once", async () => {
    const issue = () =>
      t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/admin/mcp/tokens",
        headers: { cookie: admin, ...ORIGIN },
        payload: {
          name: "scoped registry writer",
          scope: "write",
          permissions: ["api:manage"],
          expiresInDays: 1,
        },
      });
    expect((await issue()).statusCode).toBe(403);
    await t.admin.query("update auth.users set \"twoFactorEnabled\"=true where email='root@example.com'");
    try {
      const issued = await issue();
      expect(issued.statusCode).toBe(201);
      const token = issued.json().token as string;
      const tokenId = issued.json().id as string;
      const client = await connect(token);
      const args = {
        expectedRevision: 0,
        change: {
          kind: "table",
          operation: "register",
          exposure: { table: "notes", operations: ["select"] },
        },
      };
      const first = textOf(await client.callTool({ name: "apply_api_registry", arguments: args }));
      const code = /confirmation: "([^"]+)"/.exec(first)?.[1] as string;
      expect(code).toBeTruthy();
      const before = textOf(
        await client.callTool({ name: "apply_api_registry", arguments: { ...args, confirmation: code } }),
      );
      expect(before).toContain("awaiting admin approval");
      const pending = await t.lorz.app.inject({
        method: "GET",
        url: "/api/v1/admin/mcp/approvals",
        headers: { cookie: admin },
      });
      const approval = pending.json().items.find((x: { tool: string }) => x.tool === "apply_api_registry");
      expect(approval).toBeTruthy();
      const denied = await t.lorz.app.inject({
        method: "POST",
        url: `/api/v1/admin/mcp/approvals/${approval.id}`,
        headers: { authorization: `Bearer ${token}`, ...ORIGIN },
      });
      expect(denied.statusCode).toBe(401);
      const approved = await t.lorz.app.inject({
        method: "POST",
        url: `/api/v1/admin/mcp/approvals/${approval.id}`,
        headers: { cookie: admin, ...ORIGIN },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      const done = JSON.parse(
        textOf(
          await client.callTool({ name: "apply_api_registry", arguments: { ...args, confirmation: code } }),
        ),
      );
      expect(done.revision).toBe(1);
      expect(
        textOf(
          await client.callTool({ name: "apply_api_registry", arguments: { ...args, confirmation: code } }),
        ),
      ).toContain("Not executed");
      await client.close();
      await t.lorz.app.inject({
        method: "DELETE",
        url: `/api/v1/admin/mcp/tokens/${tokenId}`,
        headers: { cookie: admin, ...ORIGIN },
      });
    } finally {
      await t.admin.query("update auth.users set \"twoFactorEnabled\"=false where email='root@example.com'");
    }
  });

  it("stops working when the token is revoked or its admin loses the role", async () => {
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/mcp/tokens",
      headers: { cookie: admin },
    });
    const items = list.json().items as {
      id: string;
      name: string;
      scope: string;
      lastUsedAt: string | null;
    }[];
    expect(items.find((i) => i.scope === "read")?.lastUsedAt).not.toBeNull();
    const writeId = items.find((i) => i.name === "assistant write")?.id as string;
    const del = await t.lorz.app.inject({
      method: "DELETE",
      url: `/api/v1/admin/mcp/tokens/${writeId}`,
      headers: { cookie: admin, ...ORIGIN },
    });
    expect(del.statusCode).toBe(204);
    await expect(connect(writeToken)).rejects.toThrow();
    await t.admin.query("update auth.users set role = 'user' where email = 'root@example.com'");
    await expect(connect(readToken)).rejects.toThrow();
    await t.admin.query("update auth.users set role = 'admin' where email = 'root@example.com'");
  });
});
