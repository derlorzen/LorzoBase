import { describe, expect, it } from "vitest";
import { KeyRing, open, seal } from "../src/keyring";

describe("keyring", () => {
  it("wraps and unwraps with AAD binding", () => {
    const ring = new KeyRing(KeyRing.generate());
    const dek = Buffer.alloc(32, 7);
    const w = ring.wrap(dek, "a");
    expect(ring.unwrap(w, "a").equals(dek)).toBe(true);
    expect(() => ring.unwrap(w, "b")).toThrow();
  });

  it("detects tampering", () => {
    const key = Buffer.alloc(32, 1);
    const blob = seal(key, Buffer.from("secret"), "x");
    blob.writeUInt8((blob.at(-1) as number) ^ 1, blob.length - 1);
    expect(() => open(key, blob, "x")).toThrow();
  });

  it("supports rotation: old keys decrypt, active key encrypts", () => {
    const oldSpec = KeyRing.generate().replace(/^k\d+/, "old");
    const old = new KeyRing(oldSpec);
    const w = old.wrap(Buffer.alloc(32, 3), "z");
    const rotated = new KeyRing(
      `new:${Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64")},${oldSpec}`,
    );
    expect(rotated.activeId).toBe("new");
    expect(rotated.unwrap(w, "z").equals(Buffer.alloc(32, 3))).toBe(true);
    expect(rotated.wrap(Buffer.alloc(32), "z").kekId).toBe("new");
  });

  it("rejects malformed key specs", () => {
    expect(() => new KeyRing("")).toThrow();
    expect(() => new KeyRing("a:short")).toThrow();
    expect(() => new KeyRing(`zero:${Buffer.alloc(32).toString("base64")}`)).toThrow(/not random/);
    expect(() => new KeyRing(`bad id:${Buffer.alloc(32).toString("base64")}`)).toThrow();
  });
});
