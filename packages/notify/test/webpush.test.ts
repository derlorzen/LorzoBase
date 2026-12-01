import { createDecipheriv, createECDH, createHmac } from "node:crypto";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import {
  allowedEndpoint,
  checkVapidKeys,
  DEFAULT_PUSH_HOSTS,
  encryptPayload,
  generateVapidKeys,
  invalidKeys,
  vapidAuthorization,
} from "../src/webpush";

const u = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "base64url");

// RFC 8291, section 5 and appendix A.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  body: `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
    mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
    pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`,
};

/** Receiver side (what the browser does), written independently from the sender code. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ua = createECDH("prime256v1");
  ua.setPrivateKey(uaPrivate);
  const secret = ua.computeSecret(asPublic);
  const h = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
  const prkKey = h(auth, secret);
  const ikm = h(
    prkKey,
    Buffer.concat([
      Buffer.from("WebPush: info"),
      Buffer.from([0]),
      ua.getPublicKey(),
      asPublic,
      Buffer.from([1]),
    ]),
  );
  const prk = h(salt, ikm);
  const cek = h(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm"), Buffer.from([0, 1])]),
  ).subarray(0, 16);
  const nonce = h(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce"), Buffer.from([0, 1])])).subarray(
    0,
    12,
  );
  const ct = body.subarray(21 + idlen);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain.at(-1)).toBe(2); // padding delimiter of the last record
  return plain.subarray(0, -1).toString();
}

describe("web push encryption (RFC 8291)", () => {
  it("reproduces the RFC 8291 example byte for byte", () => {
    const out = encryptPayload({ p256dh: RFC.uaPublic, auth: RFC.auth }, Buffer.from(RFC.plaintext), {
      salt: u(RFC.salt),
      senderPrivate: u(RFC.asPrivate),
    });
    expect(out.toString("base64url")).toBe(RFC.body.replace(/\s+/g, ""));
  });

  it("random salt and sender key: a browser can decrypt it", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = Buffer.from("0123456789abcdef");
    const msg = JSON.stringify({ title: "Training", body: "Heute 18 Uhr – Halle 2 ✓" });
    const a = encryptPayload(
      { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
      Buffer.from(msg),
    );
    const b = encryptPayload(
      { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
      Buffer.from(msg),
    );
    expect(a.equals(b)).toBe(false);
    expect(decrypt(a, ua.getPrivateKey(), auth)).toBe(msg);
    expect(() =>
      encryptPayload(
        { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
        Buffer.alloc(4000),
      ),
    ).toThrow(/too large/);
  });

  it("validates browser keys", () => {
    expect(invalidKeys(RFC.uaPublic, RFC.auth)).toBeNull();
    expect(invalidKeys(RFC.auth, RFC.auth)).toMatch(/uncompressed/);
    expect(invalidKeys(RFC.uaPublic, "abc")).toMatch(/16 bytes/);
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    expect(invalidKeys(offCurve, RFC.auth)).toMatch(/valid P-256/);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("signs an ES256 JWT for the push service origin that verifies with the public key", async () => {
    const keys = generateVapidKeys();
    checkVapidKeys(keys);
    expect(() => checkVapidKeys({ ...keys, publicKey: generateVapidKeys().publicKey })).toThrow(
      /does not match/,
    );
    const header = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc",
      keys,
      "mailto:ops@example.com",
    );
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(m?.[2]).toBe(keys.publicKey);
    const jwt = m?.[1] as string;
    expect(decodeProtectedHeader(jwt)).toMatchObject({ alg: "ES256", typ: "JWT" });
    const claims = decodeJwt(jwt);
    expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "mailto:ops@example.com" });
    expect((claims.exp as number) - Date.now() / 1000).toBeLessThanOrEqual(24 * 3600);
    const pub = u(keys.publicKey);
    const key = await importJWK(
      {
        kty: "EC",
        crv: "P-256",
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33).toString("base64url"),
      },
      "ES256",
    );
    await expect(jwtVerify(jwt, key)).resolves.toBeTruthy();
  });

  it("only accepts https endpoints of known push services", () => {
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/x", DEFAULT_PUSH_HOSTS)).toBe(true);
    expect(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x", DEFAULT_PUSH_HOSTS)).toBe(
      true,
    );
    expect(allowedEndpoint("https://web.push.apple.com/x", DEFAULT_PUSH_HOSTS)).toBe(true);
    expect(allowedEndpoint("https://db5p.notify.windows.com/w/?token=x", DEFAULT_PUSH_HOSTS)).toBe(true);
    expect(allowedEndpoint("http://fcm.googleapis.com/x", DEFAULT_PUSH_HOSTS)).toBe(false);
    expect(allowedEndpoint("https://169.254.169.254/latest", DEFAULT_PUSH_HOSTS)).toBe(false);
    expect(allowedEndpoint("https://evilnotify.windows.com.attacker.net/x", DEFAULT_PUSH_HOSTS)).toBe(false);
    expect(allowedEndpoint("https://user:pw@fcm.googleapis.com/x", DEFAULT_PUSH_HOSTS)).toBe(false);
  });
});
