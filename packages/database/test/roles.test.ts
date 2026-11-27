import { describe, expect, it } from "vitest";
import { renderMigration } from "../src/migrate";
import { connectionStringFor, deriveRolePassword, quoteIdent } from "../src/roles";

describe("database helpers", () => {
  it("quotes only safe identifiers", () => {
    expect(quoteIdent("lorz_api")).toBe('"lorz_api"');
    for (const bad of ['a"b', "a;b", "1abc", "", "x".repeat(64)]) expect(() => quoteIdent(bad)).toThrow();
  });

  it("derives stable, role-specific passwords", () => {
    expect(deriveRolePassword("s".repeat(32), "a_api")).toBe(deriveRolePassword("s".repeat(32), "a_api"));
    expect(deriveRolePassword("s".repeat(32), "a_api")).not.toBe(
      deriveRolePassword("s".repeat(32), "a_auth"),
    );
    expect(connectionStringFor("postgres://x:y@h:5432/db", "r", "p/w")).toBe("postgres://r:p%2Fw@h:5432/db");
  });

  it("renders role placeholders", () => {
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: migration placeholder syntax
    expect(renderMigration("grant select on t to ${role.auth};", { auth: "app_auth" })).toBe(
      'grant select on t to "app_auth";',
    );
    expect(() => renderMigration("${role.nope}", {})).toThrow();
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: migration placeholder syntax
  });
});
