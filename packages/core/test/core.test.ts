import { describe, expect, it } from "vitest";
import { decodeCursor, deriveKey, EventBus, encodeCursor, orderModules, safeEqual } from "../src/index";

describe("core", () => {
  it("orders modules topologically and detects cycles / disabled deps", () => {
    const mods = [
      { id: "tenants", dependsOn: ["auth"] },
      { id: "auth", dependsOn: ["core"] },
      { id: "core" },
    ];
    expect(orderModules(mods).map((m) => m.id)).toEqual(["core", "auth", "tenants"]);
    expect(() =>
      orderModules([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["a"] },
      ]),
    ).toThrow(/cycle/);
    expect(() => orderModules(mods, new Set(["tenants", "core"]))).toThrow(/disabled/);
  });

  it("round-trips cursors and rejects tampering", () => {
    expect(decodeCursor(encodeCursor(["2026-01-01", "id"]), 2)).toEqual(["2026-01-01", "id"]);
    expect(() => decodeCursor("not-base64-json", 2)).toThrow();
    expect(() => decodeCursor(encodeCursor(["a"]), 2)).toThrow();
  });

  it("derives distinct purpose keys", () => {
    expect(deriveKey("s".repeat(32), "a").equals(deriveKey("s".repeat(32), "b"))).toBe(false);
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
  });

  it("isolates failing event handlers", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("user.created", () => {
      throw new Error("boom");
    });
    bus.on("user.created", (p) => {
      seen.push(p.userId);
    });
    await bus.emit("user.created", { userId: "u1", email: "e" });
    expect(seen).toEqual(["u1"]);
  });
});
