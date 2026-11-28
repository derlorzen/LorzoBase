import { KeyRing, SecretStore } from "@lorzobase/secrets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createAdmin,
  createTestApp,
  ORIGIN,
  signUpVerified,
  TEST_MASTER_KEY,
  type TestContext,
} from "../helpers/harness";

let t: TestContext;
let adminCookie: string;
let owner: Awaited<ReturnType<typeof signUpVerified>>;
let member: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;

beforeAll(async () => {
  t = await createTestApp();
  adminCookie = await createAdmin(t);
  owner = await signUpVerified(t, "owner@example.com");
  member = await signUpVerified(t, "member@example.com");
  const res = await t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/tenants",
    headers: { cookie: owner.cookie, ...ORIGIN },
    payload: { name: "Acme", slug: "acme" },
  });
  tenantId = res.json().id;
  const inv = await t.lorz.app.inject({
    method: "POST",
    url: `/api/v1/tenants/${tenantId}/invitations`,
    headers: { cookie: owner.cookie, ...ORIGIN },
    payload: { email: "member@example.com", role: "member", sendEmail: false },
  });
  const token = new URL(inv.json().inviteUrl).searchParams.get("token");
  await t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/invitations/accept",
    headers: { cookie: member.cookie, ...ORIGIN },
    payload: { token },
  });
});
afterAll(async () => {
  await t?.close();
});

describe("secrets", () => {
  it("stores global secrets encrypted and never returns values", async () => {
    const put = await t.lorz.app.inject({
      method: "PUT",
      url: "/api/v1/admin/secrets/GROQ_API_KEY",
      headers: { cookie: adminCookie, ...ORIGIN },
      payload: { value: "gsk_live_super_secret_value", description: "AI provider" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ name: "GROQ_API_KEY", version: 1 });
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/secrets",
      headers: { cookie: adminCookie },
    });
    expect(list.json().items[0]).toMatchObject({ name: "GROQ_API_KEY", currentVersion: 1, scope: "global" });
    expect(list.body).not.toContain("gsk_live");
    const raw = await t.admin.query(
      "select encode(ciphertext, 'escape') as c, encode(wrapped_dek, 'hex') as d from lorz.secret_versions",
    );
    expect(JSON.stringify(raw.rows)).not.toContain("gsk_live");
    expect(await t.lorz.secrets?.get({ name: "GROQ_API_KEY", tenantId: null })).toBe(
      "gsk_live_super_secret_value",
    );
  });

  it("rotates (versions) and audits", async () => {
    await t.lorz.app.inject({
      method: "PUT",
      url: "/api/v1/admin/secrets/GROQ_API_KEY",
      headers: { cookie: adminCookie, ...ORIGIN },
      payload: { value: "gsk_v2" },
    });
    expect(await t.lorz.secrets?.get({ name: "GROQ_API_KEY", tenantId: null })).toBe("gsk_v2");
    expect(await t.lorz.secrets?.get({ name: "GROQ_API_KEY", tenantId: null }, { version: 1 })).toBe(
      "gsk_live_super_secret_value",
    );
    const audit = await t.admin.query(
      "select action from lorz.audit_log where target_type = 'secret' order by id",
    );
    expect(audit.rows.map((r) => r.action)).toEqual(["secret.created", "secret.rotated"]);
  });

  it("supports tenant secrets (BYOK) that override global ones, guarded by secret.manage", async () => {
    const denied = await t.lorz.app.inject({
      method: "PUT",
      url: `/api/v1/tenants/${tenantId}/secrets/GROQ_API_KEY`,
      headers: { cookie: member.cookie, ...ORIGIN },
      payload: { value: "member-key" },
    });
    expect(denied.statusCode).toBe(403);
    const ok = await t.lorz.app.inject({
      method: "PUT",
      url: `/api/v1/tenants/${tenantId}/secrets/GROQ_API_KEY`,
      headers: { cookie: owner.cookie, ...ORIGIN },
      payload: { value: "tenant-own-key" },
    });
    expect(ok.statusCode).toBe(200);
    expect(await t.lorz.secrets?.get({ name: "GROQ_API_KEY", tenantId })).toBe("tenant-own-key");
    expect(await t.lorz.secrets?.get({ name: "GROQ_API_KEY", tenantId: null })).toBe("gsk_v2");
    // the platform-wide list does not show tenant secrets
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/admin/secrets",
      headers: { cookie: adminCookie },
    });
    expect(list.json().items).toHaveLength(1);
  });

  it("falls back to environment variables", async () => {
    const store = new SecretStore(t.lorz.pools.get("service"), new KeyRing(TEST_MASTER_KEY), {
      LORZ_SECRET_VAPID_PRIVATE: "from-env",
    });
    expect(await store.get({ name: "VAPID_PRIVATE", tenantId: null })).toBe("from-env");
    expect(await store.get({ name: "UNKNOWN_SECRET", tenantId: null })).toBeNull();
  });

  it("re-wraps all data keys after master key rotation", async () => {
    const newKey = `next:${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 53 + 3) % 256)).toString("base64")}`;
    const rotated = new SecretStore(t.lorz.pools.get("service"), new KeyRing(`${newKey},${TEST_MASTER_KEY}`));
    expect(await rotated.rewrapAll()).toBe(3);
    const onlyNew = new SecretStore(t.lorz.pools.get("service"), new KeyRing(newKey));
    expect(await onlyNew.get({ name: "GROQ_API_KEY", tenantId })).toBe("tenant-own-key");
    const oldOnly = new SecretStore(t.lorz.pools.get("service"), new KeyRing(TEST_MASTER_KEY));
    await expect(oldOnly.get({ name: "GROQ_API_KEY", tenantId: null })).rejects.toThrow(/not configured/);
  });

  it("keeps secret tables unreachable for the API role", async () => {
    const { withContext } = await import("@lorzobase/database");
    await expect(
      withContext(
        t.lorz.pools.get("api"),
        {
          principal: {
            type: "user",
            userId: owner.userId,
            sessionId: "s",
            email: "e",
            emailVerified: true,
            platformRole: "user",
          },
        },
        (db) => db.query("select * from lorz.secret_versions"),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});
