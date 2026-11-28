import { randomToken, sha256Hex } from "@lorzobase/core";

/** Format: lorz_<kind>_<random>. Only the SHA-256 hash is stored. */
export function generateApiKey(kind: "server" | "device"): { key: string; prefix: string; hash: string } {
  const key = `lorz_${kind === "server" ? "sk" : "dk"}_${randomToken(32)}`;
  return { key, prefix: key.slice(0, 16), hash: hashApiKey(key) };
}

export function hashApiKey(key: string): string {
  return sha256Hex(key);
}

export function looksLikeApiKey(token: string): boolean {
  return /^lorz_(sk|dk)_[A-Za-z0-9_-]{43}$/.test(token);
}
