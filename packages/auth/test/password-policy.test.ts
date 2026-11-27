import { describe, expect, it } from "vitest";
import { checkPassword } from "../src/password-policy";

const policy = { minLength: 10, maxLength: 128, requiredClasses: 2 };

describe("password policy", () => {
  it("accepts strong passwords", () => {
    expect(() => checkPassword("Correct-Horse-9", policy)).not.toThrow();
  });
  it("rejects weak passwords with reasons", () => {
    for (const pw of ["short1A", "aaaaaaaaaaaaaa", "passwort123", "alleslowercase"]) {
      expect(() => checkPassword(pw, policy)).toThrow(/policy/);
    }
    expect(() =>
      checkPassword("maxmustermann-2026", policy, { email: "maxmustermann@example.com" }),
    ).toThrow();
  });
});
