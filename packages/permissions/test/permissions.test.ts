import { describe, expect, it } from "vitest";
import { PermissionCatalog, permits, SYSTEM_ROLES } from "../src/index";

describe("permissions", () => {
  it("matches wildcards", () => {
    expect(permits(["*"], "tenant.delete")).toBe(true);
    expect(permits(["data.*"], "data.write")).toBe(true);
    expect(permits(["data.*"], "database.read")).toBe(false);
    expect(permits(["member.read"], "member.manage")).toBe(false);
  });

  it("keeps owner-only permissions out of admin", () => {
    expect(permits(SYSTEM_ROLES.admin, "tenant.delete")).toBe(false);
    expect(permits(SYSTEM_ROLES.admin, "ownership.transfer")).toBe(false);
    expect(permits(SYSTEM_ROLES.guest, "data.write")).toBe(false);
  });

  it("validates grants against the catalog", () => {
    const c = new PermissionCatalog();
    c.register("inventory.write");
    expect(c.validateGrants(["inventory.write", "data.*"])).toEqual(["data.*", "inventory.write"]);
    expect(() => c.validateGrants(["*"])).toThrow();
    expect(() => c.validateGrants(["tenant.delete"])).toThrow();
    expect(() => c.validateGrants(["unknown.read"])).toThrow();
    expect(() => c.register("Bad Name")).toThrow();
  });
});
