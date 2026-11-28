import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
type U = Awaited<ReturnType<typeof signUpVerified>>;
let owner: U;
let member: U;
let outsider: U;
let tenantId: string;
let otherTenantId: string;

const req = (u: U, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie: u.cookie, ...ORIGIN },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });

beforeAll(async () => {
  t = await createTestApp();
  owner = await signUpVerified(t, "owner@example.com");
  member = await signUpVerified(t, "member@example.com");
  outsider = await signUpVerified(t, "outsider@example.com");
  const a = await req(owner, "POST", "/api/v1/tenants", {
    name: "Familie Lorz",
    slug: "familie-lorz",
    kind: "household",
  });
  expect(a.statusCode).toBe(201);
  tenantId = a.json().id;
  const b = await req(outsider, "POST", "/api/v1/tenants", { name: "Other", slug: "other-co" });
  otherTenantId = b.json().id;
});
afterAll(async () => {
  await t?.close();
});

describe("tenancy", () => {
  it("lists only own tenants with role", async () => {
    const res = await req(owner, "GET", "/api/v1/tenants");
    expect(res.json().items).toEqual([
      expect.objectContaining({ id: tenantId, role: "owner", kind: "household" }),
    ]);
  });

  it("denies access to foreign tenants (IDOR/BOLA)", async () => {
    expect((await req(outsider, "GET", `/api/v1/tenants/${tenantId}`)).statusCode).toBe(403);
    expect((await req(outsider, "GET", `/api/v1/tenants/${tenantId}/members`)).statusCode).toBe(403);
    expect(
      (await req(owner, "PATCH", `/api/v1/tenants/${otherTenantId}`, { version: 1, name: "hacked" }))
        .statusCode,
    ).toBe(403);
  });

  it("enforces RLS even when the service layer is bypassed", async () => {
    // Direct SQL as the API role with the outsider identity: no rows visible, no rows updatable.
    const { withContext } = await import("@lorzobase/database");
    const rows = await withContext(
      t.lorz.pools.get("api"),
      {
        principal: {
          type: "user",
          userId: outsider.userId,
          sessionId: "x",
          email: "o",
          emailVerified: true,
          platformRole: "user",
        },
      },
      async (db) => {
        const sel = await db.query("select id from lorz.tenants where id = $1", [tenantId]);
        const upd = await db.query("update lorz.tenants set name = 'x' where id = $1", [tenantId]);
        const mem = await db.query("select * from lorz.memberships where tenant_id = $1", [tenantId]);
        return { sel: sel.rowCount, upd: upd.rowCount, mem: mem.rowCount };
      },
    );
    expect(rows).toEqual({ sel: 0, upd: 0, mem: 0 });
  });

  it("does not leak tenant context between pooled connections", async () => {
    const { withContext } = await import("@lorzobase/database");
    const pool = t.lorz.pools.get("api");
    await withContext(
      pool,
      {
        principal: {
          type: "user",
          userId: owner.userId,
          sessionId: "s",
          email: "e",
          emailVerified: true,
          platformRole: "user",
        },
        tenantId,
      },
      async () => undefined,
    );
    // Same pool, no identity: settings must be gone.
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        "select current_user as role, current_setting('request.jwt.claim.sub', true) as sub, current_setting('lorz.tenant_id', true) as tenant",
      );
      expect(rows[0].role).toBe(`${t.prefix}_api`);
      expect(rows[0].sub || "").toBe("");
      expect(rows[0].tenant || "").toBe("");
      // The API login role itself has no table privileges.
      await expect(client.query("select * from lorz.tenants")).rejects.toThrow(/permission denied/);
      await expect(client.query("select * from auth.users")).rejects.toThrow(/permission denied/);
    } finally {
      client.release();
    }
  });

  it("invites a member who accepts with a verified, matching email", async () => {
    const inv = await req(owner, "POST", `/api/v1/tenants/${tenantId}/invitations`, {
      email: "member@example.com",
      role: "member",
    });
    expect(inv.statusCode).toBe(201);
    const token = new URL(inv.json().inviteUrl).searchParams.get("token") as string;
    expect(t.outbox.some((m) => m.to === "member@example.com" && m.subject.includes("Familie Lorz"))).toBe(
      true,
    );
    // Another user cannot accept it.
    expect((await req(outsider, "POST", "/api/v1/invitations/accept", { token })).statusCode).toBe(403);
    const acc = await req(member, "POST", "/api/v1/invitations/accept", { token });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().tenantId).toBe(tenantId);
    // Single use.
    expect((await req(member, "POST", "/api/v1/invitations/accept", { token })).statusCode).toBe(400);
    const members = await req(owner, "GET", `/api/v1/tenants/${tenantId}/members`);
    expect(
      members
        .json()
        .items.map((m: { email: string }) => m.email)
        .sort(),
    ).toEqual(["member@example.com", "owner@example.com"]);
  });

  it("prevents privilege escalation by members", async () => {
    // member cannot manage members, invite, or create keys
    expect(
      (await req(member, "PATCH", `/api/v1/tenants/${tenantId}/members/${member.userId}`, { role: "admin" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await req(member, "POST", `/api/v1/tenants/${tenantId}/invitations`, { email: "x@example.com" }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await req(member, "POST", `/api/v1/tenants/${tenantId}/api-keys`, {
          name: "k",
          permissions: ["data.read"],
        })
      ).statusCode,
    ).toBe(403);
    // nobody can assign the owner role or remove the owner via plain updates
    expect(
      (await req(owner, "PATCH", `/api/v1/tenants/${tenantId}/members/${member.userId}`, { role: "owner" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await req(owner, "DELETE", `/api/v1/tenants/${tenantId}/members/${owner.userId}`)).statusCode,
    ).toBe(400);
  });

  it("supports custom roles limited to the catalog and own permissions", async () => {
    expect(
      (
        await req(owner, "POST", `/api/v1/tenants/${tenantId}/roles`, {
          key: "chef",
          name: "Chef",
          permissions: ["*"],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await req(owner, "POST", `/api/v1/tenants/${tenantId}/roles`, {
          key: "chef",
          name: "Chef",
          permissions: ["nope.read"],
        })
      ).statusCode,
    ).toBe(400);
    const ok = await req(owner, "POST", `/api/v1/tenants/${tenantId}/roles`, {
      key: "chef",
      name: "Chef",
      permissions: ["data.*", "member.read", "tenant.read"],
    });
    expect(ok.statusCode).toBe(201);
    expect(
      (await req(owner, "PATCH", `/api/v1/tenants/${tenantId}/members/${member.userId}`, { role: "chef" }))
        .statusCode,
    ).toBe(204);
  });

  it("uses optimistic locking for tenant updates", async () => {
    const cur = (await req(owner, "GET", `/api/v1/tenants/${tenantId}`)).json();
    expect(
      (await req(owner, "PATCH", `/api/v1/tenants/${tenantId}`, { version: cur.version, name: "Familie L." }))
        .statusCode,
    ).toBe(200);
    const stale = await req(owner, "PATCH", `/api/v1/tenants/${tenantId}`, {
      version: cur.version,
      name: "Lost update",
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("VERSION_CONFLICT");
  });

  it("issues tenant API keys that are scoped to their tenant and revocable", async () => {
    const created = await req(owner, "POST", `/api/v1/tenants/${tenantId}/api-keys`, {
      name: "Kitchen hub",
      kind: "device",
      permissions: ["data.read"],
      subjectId: "hub-1",
    });
    expect(created.statusCode).toBe(201);
    const key = created.json().key as string;
    expect(key).toMatch(/^lorz_dk_/);
    const stored = await t.admin.query("select key_hash from lorz.api_keys where id = $1", [
      created.json().id,
    ]);
    expect(stored.rows[0].key_hash).not.toContain(key.slice(8));

    const headers = { authorization: `Bearer ${key}` };
    const me = await t.lorz.app.inject({ method: "GET", url: "/api/v1/me", headers });
    expect(me.json()).toMatchObject({
      type: "api_key",
      tenantId,
      kind: "device",
      permissions: ["data.read"],
    });
    expect(
      (await t.lorz.app.inject({ method: "GET", url: `/api/v1/tenants/${tenantId}`, headers })).statusCode,
    ).toBe(200);
    expect(
      (await t.lorz.app.inject({ method: "GET", url: `/api/v1/tenants/${otherTenantId}`, headers }))
        .statusCode,
    ).toBe(403);
    expect(
      (await t.lorz.app.inject({ method: "GET", url: `/api/v1/tenants/${tenantId}/members`, headers }))
        .statusCode,
    ).toBe(403);

    const list = await req(owner, "GET", `/api/v1/tenants/${tenantId}/api-keys`);
    expect(JSON.stringify(list.json())).not.toContain(key);
    expect(
      (await req(owner, "DELETE", `/api/v1/tenants/${tenantId}/api-keys/${created.json().id}`)).statusCode,
    ).toBe(204);
    expect((await t.lorz.app.inject({ method: "GET", url: "/api/v1/me", headers })).statusCode).toBe(401);
  });

  it("transfers ownership and records audit entries", async () => {
    expect(
      (await req(member, "POST", `/api/v1/tenants/${tenantId}/transfer-ownership`, { userId: member.userId }))
        .statusCode,
    ).toBe(403);
    expect(
      (await req(owner, "POST", `/api/v1/tenants/${tenantId}/transfer-ownership`, { userId: member.userId }))
        .statusCode,
    ).toBe(204);
    const roles = await req(member, "GET", `/api/v1/tenants/${tenantId}/members`);
    const byEmail = Object.fromEntries(
      roles.json().items.map((m: { email: string; role: string }) => [m.email, m.role]),
    );
    expect(byEmail).toEqual({ "member@example.com": "owner", "owner@example.com": "admin" });
    const audit = await req(member, "GET", `/api/v1/tenants/${tenantId}/audit?limit=100`);
    const actions = audit.json().items.map((a: { action: string }) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "tenant.created",
        "tenant.invitation.accepted",
        "tenant.ownership.transferred",
        "tenant.api_key.created",
      ]),
    );
  });

  it("exports personal data and blocks deleting accounts that own tenants", async () => {
    const exp = await req(member, "GET", "/api/v1/me/export");
    expect(exp.statusCode).toBe(200);
    expect(exp.json().profile.email).toBe("member@example.com");
    expect(JSON.stringify(exp.json())).not.toMatch(/token|password/i);
    const del = await req(member, "DELETE", "/api/v1/me", { confirm: "DELETE" });
    expect(del.statusCode).toBe(409);
    const ok = await req(owner, "DELETE", "/api/v1/me", { confirm: "DELETE" });
    expect(ok.statusCode).toBe(204);
    const left = await t.admin.query("select count(*)::int as n from lorz.audit_log where actor_id = $1", [
      owner.userId,
    ]);
    expect(left.rows[0].n).toBe(0);
  });
});
