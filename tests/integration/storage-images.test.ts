import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let user: Awaited<ReturnType<typeof signUpVerified>>;
let photo: Buffer;

const req = (
  method: "GET" | "PUT" | "POST",
  url: string,
  extra: { payload?: unknown; headers?: Record<string, string>; cookie?: string | null } = {},
) =>
  t.lorz.app.inject({
    method,
    url,
    headers: {
      ...(extra.cookie === null ? {} : { cookie: extra.cookie ?? user.cookie }),
      ...ORIGIN,
      ...(extra.headers ?? {}),
    },
    ...(extra.payload !== undefined ? { payload: extra.payload as string } : {}),
  });

const meta = (b: Buffer | string) => sharp(Buffer.isBuffer(b) ? b : Buffer.from(b, "binary")).metadata();

beforeAll(async () => {
  t = await createTestApp({ env: { STORAGE_TRANSFORM_MAX_PIXELS: "4000000" } });
  const admin = await createAdmin(t);
  user = await signUpVerified(t, "img@example.com");
  for (const b of [
    { name: "photos", tenantScoped: false },
    { name: "pub", tenantScoped: false, public: true },
  ]) {
    const r = await req("POST", "/api/v1/admin/storage/buckets", { payload: b, cookie: admin });
    expect(r.statusCode).toBe(201);
  }
  // 800 × 600 JPEG with EXIF data (copyright and a GPS-ish comment) and orientation 6 (rotated).
  photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#3a7" } })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Copyright: "secret-owner", ImageDescription: "gps 52.5,13.4" } } })
    .toBuffer();
  const up = async (bucket: string, path: string, body: Buffer | string, type: string) => {
    const r = await req("PUT", `/api/v1/storage/${bucket}/object/${path}`, {
      payload: body,
      headers: { "content-type": type },
    });
    expect(r.statusCode, r.body).toBe(201);
  };
  await up("photos", "a.jpg", photo, "image/jpeg");
  await up("pub", "a.jpg", photo, "image/jpeg");
  await up("photos", "note.txt", "hello", "text/plain");
  await up(
    "photos",
    "big.png",
    await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#000" } })
      .png()
      .toBuffer(),
    "image/png",
  );
});
afterAll(async () => {
  await t?.close();
});

describe("image transformations", () => {
  it("resizes and converts to WebP when the client accepts it; metadata is stripped", async () => {
    const r = await req("GET", "/api/v1/storage/photos/object/a.jpg?width=200", {
      headers: { accept: "image/avif,image/webp,*/*" },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("image/webp");
    expect(r.headers.vary).toBe("accept");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    const m = await meta(r.rawPayload);
    expect([m.format, m.width, m.height]).toEqual(["webp", 200, 150]);
    expect(m.exif).toBeUndefined();
    expect(r.rawPayload.includes(Buffer.from("secret-owner"))).toBe(false);
  });

  it("keeps the source format without Accept, honours format, resize modes and never enlarges", async () => {
    const jpeg = await req("GET", "/api/v1/storage/photos/object/a.jpg?width=100");
    expect(jpeg.headers["content-type"]).toBe("image/jpeg");
    const cases: [string, [string, number, number]][] = [
      ["width=100&height=100", ["png", 100, 100]],
      ["width=100&height=100&resize=contain", ["png", 100, 75]],
      ["width=100&height=100&resize=fill", ["png", 100, 100]],
      ["width=2000", ["png", 800, 600]],
    ];
    for (const [q, expected] of cases) {
      const r = await req("GET", `/api/v1/storage/photos/object/a.jpg?${q}&format=png`);
      expect(r.statusCode, q).toBe(200);
      const m = await meta(r.rawPayload);
      expect([m.format, m.width, m.height], q).toEqual(expected);
    }
    const avif = await req("GET", "/api/v1/storage/photos/object/a.jpg?width=64&format=avif&quality=50");
    expect(avif.headers["content-type"]).toBe("image/avif");
    // no parameters: the original bytes
    const orig = await req("GET", "/api/v1/storage/photos/object/a.jpg");
    expect(Buffer.compare(orig.rawPayload, photo)).toBe(0);
  });

  it("supports conditional requests on transformed images", async () => {
    const a = await req("GET", "/api/v1/storage/photos/object/a.jpg?width=120&format=webp");
    const etag = a.headers.etag as string;
    expect(etag).toMatch(/-w120_fwebp-webp"$/);
    const b = await req("GET", "/api/v1/storage/photos/object/a.jpg?width=120&format=webp", {
      headers: { "if-none-match": etag },
    });
    expect(b.statusCode).toBe(304);
  });

  it("rejects invalid parameters, non-images and oversized sources", async () => {
    expect((await req("GET", "/api/v1/storage/photos/object/a.jpg?width=3000")).statusCode).toBe(400);
    expect((await req("GET", "/api/v1/storage/photos/object/a.jpg?quality=5&width=10")).statusCode).toBe(400);
    expect((await req("GET", "/api/v1/storage/photos/object/note.txt?width=10")).statusCode).toBe(400);
    // 6 megapixels > STORAGE_TRANSFORM_MAX_PIXELS (4 MP): refused before decoding everything
    const bomb = await req("GET", "/api/v1/storage/photos/object/big.png?width=10");
    expect(bomb.statusCode).toBe(400);
    // the original is still downloadable
    expect((await req("GET", "/api/v1/storage/photos/object/big.png")).statusCode).toBe(200);
  });

  it("binds transformations to signed links", async () => {
    const s = await req("POST", "/api/v1/storage/photos/sign", {
      payload: { path: "a.jpg", expiresIn: 60, transform: { width: 120, format: "png" } },
    });
    expect(s.statusCode).toBe(200);
    // query parameters cannot change the signed transformation
    const r = await req("GET", `${s.json().url}?width=40`, { cookie: null });
    expect(r.statusCode).toBe(200);
    const m = await meta(r.rawPayload);
    expect([m.format, m.width]).toEqual(["png", 120]);
    const plain = await req("POST", "/api/v1/storage/photos/sign", { payload: { path: "a.jpg" } });
    const orig = await req("GET", plain.json().url, { cookie: null });
    expect(Buffer.compare(orig.rawPayload, photo)).toBe(0);
  });

  it("transforms public objects without a session", async () => {
    const r = await req("GET", "/api/v1/storage/public/pub/_/a.jpg?width=50&format=webp", { cookie: null });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("public, max-age=3600");
    expect((await meta(r.rawPayload)).width).toBe(50);
  });
});
