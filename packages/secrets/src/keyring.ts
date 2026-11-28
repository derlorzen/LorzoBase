import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Master key ring (KEKs). Keys come only from the environment / Docker secrets –
 * never from the database that holds the encrypted data.
 *
 * Format of LORZ_MASTER_KEYS: "<id>:<base64 or hex 32 bytes>[,<id>:<key>...]".
 * The first entry is the active key; further entries are kept for decryption
 * until all data has been re-wrapped (key rotation).
 */
export interface WrappedKey {
  kekId: string;
  /** iv(12) | tag(16) | ciphertext(32) */
  blob: Buffer;
}

export class KeyRing {
  private readonly keys = new Map<string, Buffer>();
  readonly activeId: string;

  constructor(spec: string) {
    const entries = spec
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!entries.length) throw new Error("LORZ_MASTER_KEYS is empty");
    for (const e of entries) {
      const idx = e.indexOf(":");
      if (idx < 1) throw new Error("LORZ_MASTER_KEYS entries must look like <id>:<key>");
      const id = e.slice(0, idx);
      const raw = e.slice(idx + 1);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`invalid master key id "${id}"`);
      const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
      if (key.length !== 32) throw new Error(`master key "${id}" must be 32 bytes (base64 or hex)`);
      if (key.every((b) => b === key[0]))
        throw new Error(`master key "${id}" is not random – generate one with secrets:generate-key`);
      if (this.keys.has(id)) throw new Error(`duplicate master key id "${id}"`);
      this.keys.set(id, key);
    }
    this.activeId = entries[0]?.split(":")[0] as string;
  }

  static generate(): string {
    return `k${new Date().toISOString().slice(0, 10).replace(/-/g, "")}:${randomBytes(32).toString("base64")}`;
  }

  has(id: string): boolean {
    return this.keys.has(id);
  }

  ids(): string[] {
    return [...this.keys.keys()];
  }

  wrap(dek: Buffer, aad: string): WrappedKey {
    const kek = this.keys.get(this.activeId) as Buffer;
    return { kekId: this.activeId, blob: seal(kek, dek, aad) };
  }

  unwrap(w: WrappedKey, aad: string): Buffer {
    const kek = this.keys.get(w.kekId);
    if (!kek) throw new Error(`master key "${w.kekId}" is not configured (needed for decryption)`);
    return open(kek, w.blob, aad);
  }
}

/** AES-256-GCM: returns iv | tag | ciphertext. */
export function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  if (blob.length < 28) throw new Error("ciphertext too short");
  const d = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}
