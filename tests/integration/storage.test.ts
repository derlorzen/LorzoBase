import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let adminCookie: string;
let owner: Awaited<ReturnType<typeof signUpVerified>>;
let outsider: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;
let otherTenant: string;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(2000, 1),
]);

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));
}

const inject = (
  cookie: string,
  method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD",
  url: string,
  extra: { payload?: unknown; headers?: Record<string, string> } = {},
) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie, ...ORIGIN, ...(extra.headers ?? {}) },
    ...(extra.payload !== undefined ? { payload: extra.payload as string } : {}),
  });

beforeAll(async () => {
  t = await createTestApp({ env: { STORAGE_DEFAULT_TENANT_QUOTA_BYTES: "12000" } });
  adminCookie = await createAdmin(t);
  owner = await signUpVerified(t, "owner@example.com");
  outsider = await signUpVerified(t, "outsider@example.com");
  tenantId = (
    await inject(owner.cookie, "POST", "/api/v1/tenants", { payload: { name: "Lorz", slug: "lorz-home" } })
  ).json().id;
  otherTenant = (
    await inject(outsider.cookie, "POST", "/api/v1/tenants", {
      payload: { name: "Other", slug: "other-home" },
    })
  ).json().id;
  for (const b of [
    { name: "receipts", allowedMimeTypes: ["image/*", "application/pdf"], maxFileSize: 5000 },
    { name: "vault", encrypted: true },
    { name: "avatars", public: true, tenantScoped: false },
    { name: "personal", tenantScoped: false },
  ]) {
    const r = await inject(adminCookie, "POST", "/api/v1/admin/storage/buckets", { payload: b });
    expect(r.statusCode).toBe(201);
  }
});
afterAll(async () => {
  await t?.close();
});

describe("storage", () => {
  const T = () => ({ "x-lorz-tenant": tenantId, "content-type": "image/png" });

  it("uploads with sniffed type and checksum, downloads with safe headers and ranges", async () => {
    const up = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/2026/bon 1.png", {
      payload: PNG,
      headers: { ...T(), "content-type": "application/octet-stream" },
    });
    expect(up.statusCode).toBe(201);
    expect(up.json()).toMatchObject({
      path: "2026/bon 1.png",
      size: PNG.length,
      mimeType: "image/png",
      tenantId,
    });
    const dl = await inject(owner.cookie, "GET", "/api/v1/storage/receipts/object/2026/bon%201.png", {
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.equals(PNG)).toBe(true);
    expect(dl.headers["x-content-type-options"]).toBe("nosniff");
    expect(dl.headers["content-disposition"]).toMatch(/^inline/);
    const range = await inject(owner.cookie, "GET", "/api/v1/storage/receipts/object/2026/bon%201.png", {
      headers: { "x-lorz-tenant": tenantId, range: "bytes=0-7" },
    });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload.equals(PNG.subarray(0, 8))).toBe(true);
    const head = await inject(owner.cookie, "HEAD", "/api/v1/storage/receipts/object/2026/bon%201.png", {
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(head.headers["content-length"]).toBe(String(PNG.length));
  });

  it("isolates tenants and refuses uploads into foreign tenants", async () => {
    const r = await inject(outsider.cookie, "GET", "/api/v1/storage/receipts/object/2026/bon%201.png", {
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(r.statusCode).toBe(404);
    const up = await inject(outsider.cookie, "PUT", "/api/v1/storage/receipts/object/x.png", {
      payload: PNG,
      headers: T(),
    });
    expect(up.statusCode).toBe(403);
    const own = await inject(outsider.cookie, "GET", "/api/v1/storage/receipts/object/2026/bon%201.png", {
      headers: { "x-lorz-tenant": otherTenant },
    });
    expect(own.statusCode).toBe(404);
  });

  it("rejects dangerous types, disguised files, oversize files and traversal paths", async () => {
    const html = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/evil.png", {
      payload: "<html><script>alert(1)</script></html>",
      headers: T(),
    });
    expect(html.statusCode).toBe(400);
    expect(html.json().error.details.code).toBe("mime_not_allowed");
    const exe = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/x.pdf", {
      payload: Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100)]),
      headers: T(),
    });
    expect(exe.statusCode).toBe(400);
    const big = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/big.png", {
      payload: Buffer.concat([PNG, Buffer.alloc(5000)]),
      headers: T(),
    });
    expect(big.statusCode).toBe(413);
    for (const p of ["..%2Fsecret.png", "a/../../b.png", "a//b.png", "a%5Cb.png", "%2Fetc%2Fpasswd"]) {
      const r = await inject(owner.cookie, "PUT", `/api/v1/storage/receipts/object/${p}`, {
        payload: PNG,
        headers: T(),
      });
      expect([400, 404]).toContain(r.statusCode);
    }
    // nothing outside the storage root, and only UUID-named blobs inside it
    for (const f of filesUnder(t.storageRoot)) expect(f).toMatch(/\/receipts\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
  });

  it("enforces per-tenant quotas", async () => {
    const a = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/q1.png", {
      payload: Buffer.concat([PNG, Buffer.alloc(2500)]),
      headers: T(),
    });
    expect(a.statusCode).toBe(201);
    const b = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/q2.png", {
      payload: Buffer.concat([PNG, Buffer.alloc(2500)]),
      headers: T(),
    });
    expect(b.statusCode).toBe(201);
    const c = await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/q3.png", {
      payload: Buffer.concat([PNG, Buffer.alloc(2500)]),
      headers: T(),
    });
    expect(c.statusCode).toBe(413);
    expect(c.json().error.details.code).toBe("quota_exceeded");
    const usage = await inject(owner.cookie, "GET", `/api/v1/tenants/${tenantId}/storage/usage`);
    expect(usage.json()).toMatchObject({ objects: 3, quota: 12000 });
  });

  it("issues signed links that expire and cannot be forged", async () => {
    const s = await inject(owner.cookie, "POST", "/api/v1/storage/receipts/sign", {
      payload: { path: "2026/bon 1.png", expiresIn: 60 },
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(s.statusCode).toBe(200);
    const url = s.json().url as string;
    const anon = await t.lorz.app.inject({ method: "GET", url });
    expect(anon.statusCode).toBe(200);
    expect(anon.rawPayload.equals(PNG)).toBe(true);
    const forged = url.slice(0, -2) + (url.endsWith("AA") ? "BB" : "AA");
    expect((await t.lorz.app.inject({ method: "GET", url: forged })).statusCode).toBe(403);
    const objectId = (
      await t.admin.query("select id from lorz.storage_objects where path = '2026/bon 1.png'")
    ).rows[0].id;
    const expired = t.lorz.storage?.sign(objectId, -10, false);
    expect(
      (await t.lorz.app.inject({ method: "GET", url: `/api/v1/storage/signed/${expired}` })).statusCode,
    ).toBe(410);
  });

  it("encrypts objects at rest when the bucket is encrypted", async () => {
    const secret = Buffer.from("very private document contents ".repeat(20));
    const up = await inject(owner.cookie, "PUT", "/api/v1/storage/vault/object/contract.txt", {
      payload: secret,
      headers: { "x-lorz-tenant": tenantId, "content-type": "text/plain" },
    });
    expect(up.statusCode).toBe(201);
    const blob = filesUnder(t.storageRoot).find((f) => f.includes("/vault/")) as string;
    expect(readFileSync(blob).includes(Buffer.from("very private"))).toBe(false);
    expect(statSync(blob).size).toBe(secret.length);
    const ok = await inject(owner.cookie, "GET", "/api/v1/storage/vault/object/contract.txt", {
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(ok.rawPayload.equals(secret)).toBe(true);
    expect(ok.headers["accept-ranges"]).toBe("none");
  });

  it("serves public buckets without authentication and personal buckets only to their owner", async () => {
    const up = await inject(owner.cookie, "PUT", "/api/v1/storage/avatars/object/me.png", {
      payload: PNG,
      headers: { "content-type": "image/png" },
    });
    expect(up.statusCode).toBe(201);
    const pub = await t.lorz.app.inject({ method: "GET", url: "/api/v1/storage/public/avatars/_/me.png" });
    expect(pub.statusCode).toBe(200);
    expect(pub.headers["cache-control"]).toContain("public");
    expect(
      (await t.lorz.app.inject({ method: "GET", url: "/api/v1/storage/public/receipts/_/x.png" })).statusCode,
    ).toBe(404);

    await inject(owner.cookie, "PUT", "/api/v1/storage/personal/object/notes.txt", {
      payload: "hello",
      headers: { "content-type": "text/plain" },
    });
    expect((await inject(owner.cookie, "GET", "/api/v1/storage/personal/object/notes.txt")).body).toBe(
      "hello",
    );
    expect(
      (await inject(outsider.cookie, "GET", "/api/v1/storage/personal/object/notes.txt")).statusCode,
    ).toBe(404);
  });

  it("is compatible with Supabase storage paths", async () => {
    const up = await t.lorz.app.inject({
      method: "POST",
      url: "/storage/v1/object/personal/receipts/r1.png",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "image/png" },
      payload: PNG,
    });
    expect(up.statusCode).toBe(200);
    expect(up.json().Key).toBe("personal/receipts/r1.png");
    const dl = await t.lorz.app.inject({
      method: "GET",
      url: "/storage/v1/object/authenticated/personal/receipts/r1.png",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(dl.rawPayload.equals(PNG)).toBe(true);
  });

  it("lists, overwrites with upsert, deletes and garbage-collects blobs", async () => {
    const list = await inject(owner.cookie, "GET", "/api/v1/storage/receipts/list?prefix=q", {
      headers: { "x-lorz-tenant": tenantId },
    });
    expect(list.json().items.map((i: { path: string }) => i.path)).toEqual(["q1.png", "q2.png"]);
    expect(
      (
        await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/q1.png", {
          payload: PNG,
          headers: T(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await inject(owner.cookie, "PUT", "/api/v1/storage/receipts/object/q1.png?upsert=true", {
          payload: PNG,
          headers: T(),
        })
      ).statusCode,
    ).toBe(201);
    const before = filesUnder(t.storageRoot).length;
    expect(
      (
        await inject(owner.cookie, "DELETE", "/api/v1/storage/receipts/object/q2.png", {
          headers: { "x-lorz-tenant": tenantId },
        })
      ).statusCode,
    ).toBe(204);
    const r = await t.lorz.storage?.maintain();
    expect(r?.collected).toBe(2); // replaced q1 + deleted q2
    expect(filesUnder(t.storageRoot).length).toBe(before - 2);
    const bucketDel = await inject(adminCookie, "DELETE", "/api/v1/admin/storage/buckets/receipts");
    expect(bucketDel.statusCode).toBe(409);
  });

  it("removes all tenant files when the tenant is deleted", async () => {
    const del = await inject(owner.cookie, "DELETE", `/api/v1/tenants/${tenantId}`, {
      payload: { confirmSlug: "lorz-home" },
    });
    expect(del.statusCode).toBe(204);
    await t.lorz.storage?.maintain();
    expect(filesUnder(t.storageRoot).filter((f) => f.includes(tenantId))).toEqual([]);
  });
});
