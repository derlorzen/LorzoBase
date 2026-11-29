import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let admin: string;
let owner: Awaited<ReturnType<typeof signUpVerified>>;
let outsider: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(500, 3),
]);

const req = (
  cookie: string,
  method: "GET" | "PUT" | "POST" | "DELETE" | "PATCH",
  url: string,
  extra: { payload?: unknown; headers?: Record<string, string> } = {},
) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie, ...ORIGIN, ...(extra.headers ?? {}) },
    ...(extra.payload !== undefined ? { payload: extra.payload as string } : {}),
  });
const blobs = () =>
  readdirSync(t.storageRoot, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length;

beforeAll(async () => {
  t = await createTestApp();
  admin = await createAdmin(t);
  owner = await signUpVerified(t, "owner@example.com");
  outsider = await signUpVerified(t, "outsider@example.com");
  tenantId = (
    await req(owner.cookie, "POST", "/api/v1/tenants", { payload: { name: "Home", slug: "home-ops" } })
  ).json().id;
  for (const b of [
    { name: "docs" },
    { name: "archive" },
    { name: "sealed", encrypted: true },
    { name: "images-only", allowedMimeTypes: ["image/*"] },
  ]) {
    expect((await req(admin, "POST", "/api/v1/admin/storage/buckets", { payload: b })).statusCode).toBe(201);
  }
});
afterAll(async () => {
  await t?.close();
});

describe("storage move, copy and signed uploads (native API)", () => {
  const T = { "x-lorz-tenant": "" };
  beforeAll(() => {
    T["x-lorz-tenant"] = tenantId;
  });

  it("renames in place without touching the blob and moves across compatible buckets", async () => {
    await req(owner.cookie, "PUT", "/api/v1/storage/docs/object/a.png", {
      payload: PNG,
      headers: { ...T, "content-type": "image/png" },
    });
    const before = blobs();
    const mv = await req(owner.cookie, "POST", "/api/v1/storage/docs/move", {
      payload: { from: "a.png", to: "dir/b.png" },
      headers: T,
    });
    expect(mv.statusCode).toBe(200);
    expect(mv.json().path).toBe("dir/b.png");
    const cross = await req(owner.cookie, "POST", "/api/v1/storage/docs/move", {
      payload: { from: "dir/b.png", to: "kept.png", toBucket: "archive" },
      headers: T,
    });
    expect(cross.statusCode).toBe(200);
    expect(blobs()).toBe(before); // metadata only
    expect(
      (
        await req(owner.cookie, "GET", "/api/v1/storage/archive/object/kept.png", { headers: T })
      ).rawPayload.equals(PNG),
    ).toBe(true);
    expect(
      (await req(owner.cookie, "GET", "/api/v1/storage/docs/object/a.png", { headers: T })).statusCode,
    ).toBe(404);
  });

  it("re-encrypts when moving into an encrypted bucket and respects target rules", async () => {
    const mv = await req(owner.cookie, "POST", "/api/v1/storage/archive/move", {
      payload: { from: "kept.png", to: "secret.png", toBucket: "sealed" },
      headers: T,
    });
    expect(mv.statusCode).toBe(200);
    expect(mv.json().encrypted).toBe(true);
    expect(
      (
        await req(owner.cookie, "GET", "/api/v1/storage/sealed/object/secret.png", { headers: T })
      ).rawPayload.equals(PNG),
    ).toBe(true);
    expect(
      (await req(owner.cookie, "GET", "/api/v1/storage/archive/object/kept.png", { headers: T })).statusCode,
    ).toBe(404);

    await req(owner.cookie, "PUT", "/api/v1/storage/docs/object/note.txt", {
      payload: "hello",
      headers: { ...T, "content-type": "text/plain" },
    });
    const wrongType = await req(owner.cookie, "POST", "/api/v1/storage/docs/copy", {
      payload: { from: "note.txt", to: "note.txt", toBucket: "images-only" },
      headers: T,
    });
    expect(wrongType.statusCode).toBe(400);
    const exists = await req(owner.cookie, "POST", "/api/v1/storage/docs/copy", {
      payload: { from: "note.txt", to: "note.txt" },
      headers: T,
    });
    expect(exists.statusCode).toBe(409);
  });

  it("denies move and copy to outsiders", async () => {
    const r = await req(outsider.cookie, "POST", "/api/v1/storage/docs/move", {
      payload: { from: "note.txt", to: "x.txt" },
      headers: T,
    });
    expect([403, 404]).toContain(r.statusCode);
    expect(
      (await req(owner.cookie, "GET", "/api/v1/storage/docs/object/note.txt", { headers: T })).statusCode,
    ).toBe(200);
  });

  it("issues upload links bound to one object, checked at signing time", async () => {
    const denied = await req(outsider.cookie, "POST", "/api/v1/storage/docs/upload-sign", {
      payload: { path: "x.png" },
      headers: T,
    });
    expect(denied.statusCode).toBe(403);
    const s = await req(owner.cookie, "POST", "/api/v1/storage/docs/upload-sign", {
      payload: { path: "direct/up.png" },
      headers: T,
    });
    expect(s.statusCode).toBe(200);
    const url = s.json().url as string;
    const up = await t.lorz.app.inject({
      method: "PUT",
      url,
      payload: PNG,
      headers: { "content-type": "image/png" },
    });
    expect(up.statusCode).toBe(201);
    expect(up.json()).toMatchObject({ path: "direct/up.png", tenantId });
    const tampered = await t.lorz.app.inject({
      method: "PUT",
      url: url.replace("direct/up.png", "direct/evil.png"),
      payload: PNG,
      headers: { "content-type": "image/png" },
    });
    expect(tampered.statusCode).toBe(403);
    // A download link token is not an upload token.
    const dl = await req(owner.cookie, "POST", "/api/v1/storage/docs/sign", {
      payload: { path: "direct/up.png" },
      headers: T,
    });
    const dlToken = (dl.json().url as string).split("/").pop() as string;
    const wrong = await t.lorz.app.inject({
      method: "PUT",
      url: `/api/v1/storage/docs/signed-upload/direct/up2.png?token=${encodeURIComponent(dlToken)}`,
      payload: PNG,
      headers: { "content-type": "image/png" },
    });
    expect(wrong.statusCode).toBe(403);
  });
});

describe("storage administration", () => {
  it("lists objects across tenants with owner info, downloads and deletes them", async () => {
    const list = await req(admin, "GET", "/api/v1/admin/storage/buckets/docs/objects?prefix=direct/");
    expect(list.statusCode).toBe(200);
    const item = list.json().items[0];
    expect(item).toMatchObject({
      path: "direct/up.png",
      tenantName: "Home",
      ownerEmail: "owner@example.com",
    });
    const dl = await req(admin, "GET", `/api/v1/admin/storage/objects/${item.id}/download`);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-disposition"]).toMatch(/^attachment/);
    expect((await req(admin, "DELETE", `/api/v1/admin/storage/objects/${item.id}`)).statusCode).toBe(204);
    const audit = await t.admin.query(
      "select actor_type from lorz.audit_log where action = 'storage.object.deleted' and target_id = $1",
      [item.id],
    );
    expect(audit.rows[0].actor_type).toBe("platform_admin");
    expect((await req(owner.cookie, "GET", "/api/v1/admin/storage/buckets/docs/objects")).statusCode).toBe(
      403,
    );
  });

  it("updates bucket settings", async () => {
    const r = await req(admin, "PATCH", "/api/v1/admin/storage/buckets/docs", {
      payload: { maxFileSize: 1000, allowedMimeTypes: ["image/png"], retentionDays: 30 },
    });
    expect(r.statusCode).toBe(200);
    const b = (await req(admin, "GET", "/api/v1/admin/storage/buckets"))
      .json()
      .items.find((x: { name: string }) => x.name === "docs");
    expect(b).toMatchObject({ maxFileSize: 1000, allowedMimeTypes: ["image/png"], retentionDays: 30 });
    const tooBig = await req(owner.cookie, "PUT", "/api/v1/storage/docs/object/big.png", {
      payload: Buffer.concat([PNG, Buffer.alloc(2000)]),
      headers: { "x-lorz-tenant": tenantId, "content-type": "image/png" },
    });
    expect(tooBig.statusCode).toBe(413);
    const sealedPublic = await req(admin, "PATCH", "/api/v1/admin/storage/buckets/sealed", {
      payload: { public: true },
    });
    expect(sealedPublic.statusCode).toBe(400);
    expect(
      (await req(admin, "PATCH", "/api/v1/admin/storage/buckets/docs", { payload: { retentionDays: null } }))
        .statusCode,
    ).toBe(200);
  });
});
