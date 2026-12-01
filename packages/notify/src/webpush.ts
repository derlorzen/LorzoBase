import { createCipheriv, createECDH, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { importJWK, SignJWT } from "jose";

/**
 * Web Push without extra dependencies: message encryption per RFC 8291 (aes128gcm, RFC 8188)
 * and VAPID authentication per RFC 8292, built on node:crypto and jose.
 */

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export interface VapidKeys {
  /** Uncompressed P-256 public key (65 bytes), base64url – the browser's applicationServerKey. */
  publicKey: string;
  /** Private scalar d (32 bytes), base64url. */
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ format: "jwk" });
  const priv = privateKey.export({ format: "jwk" });
  return {
    publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(pub.x as string), unb64u(pub.y as string)])),
    privateKey: priv.d as string,
  };
}

/** Throws unless the pair is a valid P-256 key pair whose halves belong together. */
export function checkVapidKeys(k: VapidKeys): void {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(unb64u(k.privateKey));
  if (!ecdh.getPublicKey().equals(unb64u(k.publicKey)))
    throw new Error("VAPID public key does not match the private key");
}

export interface PushTarget {
  endpoint: string;
  /** Browser's P-256 public key (keys.p256dh), base64url. */
  p256dh: string;
  /** Browser's authentication secret (keys.auth), base64url. */
  auth: string;
}

/** Validates a browser subscription's keys; returns an error message or null. */
export function invalidKeys(p256dh: string, auth: string): string | null {
  const pub = unb64u(p256dh);
  if (pub.length !== 65 || pub[0] !== 4) return "keys.p256dh must be an uncompressed P-256 public key";
  if (unb64u(auth).length !== 16) return "keys.auth must be 16 bytes";
  try {
    // Rejects points that are not on the curve (RFC 8291, section 6).
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(pub);
  } catch {
    return "keys.p256dh is not a valid P-256 point";
  }
  return null;
}

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/**
 * Encrypts one push message (single aes128gcm record of 4096 bytes). `salt` and `senderPrivate`
 * are only passed in tests (RFC 8291 appendix A); normally both are random per message.
 */
export function encryptPayload(
  target: Pick<PushTarget, "p256dh" | "auth">,
  plaintext: Buffer,
  fixed?: { salt: Buffer; senderPrivate: Buffer },
): Buffer {
  if (plaintext.length > 3993) throw new Error("push payload too large (max 3993 bytes)");
  const uaPublic = unb64u(target.p256dh);
  const authSecret = unb64u(target.auth);
  const ecdh = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.senderPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(hmac(authSecret, ecdhSecret), keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

/** VAPID Authorization header value for a push service origin (valid 12 hours). */
export async function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
): Promise<string> {
  const pub = unb64u(keys.publicKey);
  const key = await importJWK(
    {
      kty: "EC",
      crv: "P-256",
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
      d: keys.privateKey,
    },
    "ES256",
  );
  const jwt = await new SignJWT({ sub: subject })
    .setProtectedHeader({ typ: "JWT", alg: "ES256" })
    .setAudience(new URL(endpoint).origin)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 12 * 3600)
    .sign(key);
  return `vapid t=${jwt}, k=${keys.publicKey}`;
}

/** Push services of the major browsers (Chrome/Edge/Opera via FCM, Firefox, Safari, Windows). */
export const DEFAULT_PUSH_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.services.mozilla.com",
  "web.push.apple.com",
  "*.push.apple.com",
  "*.notify.windows.com",
];

/** Whether an endpoint is an https URL on an allowed push service host. */
export function allowedEndpoint(endpoint: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || endpoint.length > 2048) return false;
  const h = u.hostname.toLowerCase();
  return hosts.some((p) =>
    p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p,
  );
}
