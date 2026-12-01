import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, signUpVerified, type TestContext } from "../helpers/harness";

/** Supabase-shaped JWT claims (module supabase-db): iss, aud, app_metadata, user_metadata. */
const MODULES = "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db";
const ISSUER = "https://frtczvsxztxgqjgcgpfo.supabase.co/auth/v1";
let t: TestContext;
let user: Awaited<ReturnType<typeof signUpVerified>>;

beforeAll(async () => {
  t = await createTestApp({ env: { LORZ_MODULES: MODULES, COMPAT_JWT_ISSUER: ISSUER } });
  user = await signUpVerified(t, "claims@example.com");
  await t.admin.query(
    `update auth.users set raw_user_meta_data = raw_user_meta_data || '{"club":"HSG"}', raw_app_meta_data = raw_app_meta_data || '{"plan":"pro"}' where id = $1`,
    [user.userId],
  );
});
afterAll(async () => {
  await t?.close();
});

async function jwtAs(claims: Record<string, unknown>, role: string, sql = "select auth.jwt() as j") {
  const c = await t.admin.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await c.query(`set local role ${role}`);
    return (await c.query(sql)).rows;
  } finally {
    await c.query("rollback");
    c.release();
  }
}

describe("supabase-db: JWT claims", () => {
  it("issues access tokens with the configured issuer", async () => {
    const r = await t.lorz.app.inject({
      method: "POST",
      url: "/auth/v1/token?grant_type=password",
      headers: { apikey: "sb_publishable_test_key_123456", "content-type": "application/json" },
      payload: { email: "claims@example.com", password: user.password },
    });
    expect(r.statusCode).toBe(200);
    const token = r.json().access_token as string;
    const payload = JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString());
    expect(payload.iss).toBe(ISSUER);
  });

  it("enriches auth.jwt() with iss, aud and the user's metadata", async () => {
    const [row] = await jwtAs(
      { sub: user.userId, role: "authenticated", email: "claims@example.com" },
      "authenticated",
    );
    expect(row.j).toMatchObject({
      sub: user.userId,
      role: "authenticated",
      iss: ISSUER,
      aud: "authenticated",
      app_metadata: { provider: "email", plan: "pro" },
      user_metadata: { club: "HSG", email: "claims@example.com" },
      is_anonymous: false,
    });
  });

  it("caches per transaction and stays correct for anon and unknown users", async () => {
    const rows = await jwtAs(
      { sub: user.userId, role: "authenticated" },
      "authenticated",
      "select auth.jwt() -> 'user_metadata' ->> 'club' as club from generate_series(1, 3)",
    );
    expect(rows.map((r) => r.club)).toEqual(["HSG", "HSG", "HSG"]);
    const [anon] = await jwtAs({ role: "anon" }, "anon");
    expect(anon.j).toEqual({ role: "anon", iss: ISSUER, aud: "authenticated" });
    const [nobody] = await jwtAs({ sub: "not-a-uuid", role: "authenticated" }, "authenticated");
    expect(nobody.j.user_metadata).toBeUndefined();
  });
});
