import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Upload } from "tus-js-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let bob: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;
let base: string;
const tmp = join(tmpdir(), `lorz-tus-test-${process.pid}`);

const b64 = (s: string) => Buffer.from(s).toString("base64");
const meta = (m: Record<string, string>) =>
  Object.entries(m)
    .map(([k, v]) => `${k} ${b64(v)}`)
    .join(",");
const TUS = { "tus-resumable": "1.0.0" };

const inject = (
  method: "POST" | "PATCH" | "HEAD" | "DELETE" | "GET",
  url: string,
  headers: Record<string, string>,
  payload?: Buffer,
) => t.lorz.app.inject({ method, url, headers: { ...ORIGIN, ...headers }, ...(payload ? { payload } : {}) });

const auth = (u: { token: string }) => ({ authorization: `Bearer ${u.token}` });

beforeAll(async () => {
  t = await createTestApp({ start: true, env: { STORAGE_TMP_DIR: tmp } });
  const admin = await createAdmin(t);
  alice = await signUpVerified(t, "alice-tus@example.com");
  bob = await signUpVerified(t, "bob-tus@example.com");
  tenantId = (
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { ...ORIGIN, ...auth(alice) },
      payload: { name: "Tus", slug: "tus-tenant" },
    })
  ).json().id;
  for (const b of [
    { name: "videos", tenantScoped: false, maxFileSize: 200_000 },
    { name: "team", tenantScoped: true },
    { name: "pics", tenantScoped: false, allowedMimeTypes: ["image/*"] },
  ]) {
    const r = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/admin/storage/buckets",
      headers: { cookie: admin, ...ORIGIN },
      payload: b,
    });
    expect(r.statusCode).toBe(201);
  }
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await t?.close();
});

describe("resumable uploads (tus)", () => {
  const data = Buffer.from(Array.from({ length: 150_000 }, (_, i) => i % 251));

  it("creates, resumes and completes an upload through the regular storage checks", async () => {
    const create = await inject("POST", "/api/v1/storage/uploads", {
      ...TUS,
      ...auth(alice),
      "upload-length": String(data.length),
      "upload-metadata": meta({
        bucket: "videos",
        path: "clips/intro.bin",
        contentType: "application/octet-stream",
      }),
    });
    expect(create.statusCode, create.body).toBe(201);
    // ORIGIN is not in CORS_ORIGINS: no CORS grant (and never "*")
    expect(create.headers["access-control-allow-origin"]).toBeUndefined();
    const location = create.headers.location as string;
    expect(location).toMatch(/^\/api\/v1\/storage\/uploads\/[0-9a-f]+$/);

    const part1 = await inject(
      "PATCH",
      location,
      { ...TUS, ...auth(alice), "upload-offset": "0", "content-type": "application/offset+octet-stream" },
      data.subarray(0, 60_000),
    );
    expect(part1.statusCode).toBe(204);
    expect(part1.headers["upload-offset"]).toBe("60000");

    // the connection "breaks": the client asks where to continue
    const head = await inject("HEAD", location, { ...TUS, ...auth(alice) });
    expect(head.headers["upload-offset"]).toBe("60000");
    // other users and anonymous clients cannot see or continue it
    expect((await inject("HEAD", location, { ...TUS, ...auth(bob) })).statusCode).toBe(404);
    expect((await inject("HEAD", location, { ...TUS })).statusCode).toBe(401);
    const hijack = await inject(
      "PATCH",
      location,
      { ...TUS, ...auth(bob), "upload-offset": "60000", "content-type": "application/offset+octet-stream" },
      Buffer.from("evil"),
    );
    expect(hijack.statusCode).toBe(404);

    const part2 = await inject(
      "PATCH",
      location,
      { ...TUS, ...auth(alice), "upload-offset": "60000", "content-type": "application/offset+octet-stream" },
      data.subarray(60_000),
    );
    expect(part2.statusCode, part2.body).toBe(200);
    expect(part2.json()).toMatchObject({ path: "clips/intro.bin", size: data.length });

    const dl = await inject("GET", "/api/v1/storage/videos/object/clips/intro.bin", auth(alice));
    expect(Buffer.compare(dl.rawPayload, data)).toBe(0);
    // staged chunks are gone
    expect(readdirSync(join(tmp, "tus")).filter((f) => !f.startsWith("."))).toEqual([]);
  });

  it("checks limits, permissions and the final file before anything is stored", async () => {
    const create = (who: { token: string }, m: Record<string, string>, len: number, extra = {}) =>
      inject("POST", "/api/v1/storage/uploads", {
        ...TUS,
        ...auth(who),
        "upload-length": String(len),
        "upload-metadata": meta(m),
        ...extra,
      });
    expect((await create(alice, { bucket: "videos", path: "big.bin" }, 300_000)).statusCode).toBe(413);
    expect((await create(alice, { bucket: "videos" }, 10)).statusCode).toBe(400);
    expect((await create(alice, { bucket: "nope", path: "x" }, 10)).statusCode).toBe(404);
    expect((await create(alice, { bucket: "videos", path: "../etc/passwd" }, 10)).statusCode).toBe(400);
    // tenant bucket: needs the tenant header and membership
    expect((await create(alice, { bucket: "team", path: "a.bin" }, 10)).statusCode).toBe(400);
    expect(
      (await create(bob, { bucket: "team", path: "a.bin" }, 10, { "x-lorz-tenant": tenantId })).statusCode,
    ).toBe(403);
    const ok = await create(alice, { bucket: "team", path: "a.bin" }, 4, { "x-lorz-tenant": tenantId });
    expect(ok.statusCode).toBe(201);
    const done = await inject(
      "PATCH",
      ok.headers.location as string,
      {
        ...TUS,
        ...auth(alice),
        "x-lorz-tenant": tenantId,
        "upload-offset": "0",
        "content-type": "application/offset+octet-stream",
      },
      Buffer.from("team"),
    );
    expect(done.statusCode).toBe(200);
    expect(done.json().tenantId).toBe(tenantId);

    // the type check runs on the complete file: text into an image-only bucket is refused
    const txt = await create(alice, { bucket: "pics", path: "fake.png", contentType: "image/png" }, 5);
    const refused = await inject(
      "PATCH",
      txt.headers.location as string,
      { ...TUS, ...auth(alice), "upload-offset": "0", "content-type": "application/offset+octet-stream" },
      Buffer.from("hello"),
    );
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    expect((await inject("GET", "/api/v1/storage/pics/object/fake.png", auth(alice))).statusCode).toBe(404);
    expect(readdirSync(join(tmp, "tus")).filter((f) => !f.startsWith("."))).toEqual([]);
  });

  it("lets the owner cancel an upload", async () => {
    const c = await inject("POST", "/api/v1/storage/uploads", {
      ...TUS,
      ...auth(alice),
      "upload-length": "100",
      "upload-metadata": meta({ bucket: "videos", path: "cancel.bin" }),
    });
    const loc = c.headers.location as string;
    expect((await inject("DELETE", loc, { ...TUS, ...auth(bob) })).statusCode).toBe(404);
    expect((await inject("DELETE", loc, { ...TUS, ...auth(alice) })).statusCode).toBe(204);
    expect((await inject("HEAD", loc, { ...TUS, ...auth(alice) })).statusCode).toBe(404);
  });

  it("works with tus-js-client against the Supabase endpoint", async () => {
    const payload = Buffer.alloc(120_000, 7);
    let chunks = 0;
    await new Promise<void>((resolve, reject) => {
      const up = new Upload(payload, {
        endpoint: `${base}/storage/v1/upload/resumable`,
        chunkSize: 40_000,
        retryDelays: [0],
        headers: { authorization: `Bearer ${alice.token}`, "x-upsert": "true" },
        metadata: {
          bucketName: "videos",
          objectName: "supa/clip.bin",
          contentType: "application/octet-stream",
        },
        onChunkComplete: () => {
          chunks++;
        },
        onSuccess: () => resolve(),
        onError: (e) => reject(e),
      });
      up.start();
    });
    expect(chunks).toBe(3);
    const dl = await inject("GET", "/api/v1/storage/videos/object/supa/clip.bin", auth(alice));
    expect(Buffer.compare(dl.rawPayload, payload)).toBe(0);
  });
});
