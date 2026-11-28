import { LorzError } from "@lorzobase/core";

export interface PasswordPolicy {
  minLength: number;
  maxLength: number;
  /** Number of character classes required (lower, upper, digit, symbol). */
  requiredClasses: number;
}

const COMMON = new Set([
  "password",
  "passwort",
  "123456789",
  "1234567890",
  "qwertzuiop",
  "qwertyuiop",
  "letmein123",
  "iloveyou12",
  "password123",
  "passwort123",
  "hallo12345",
  "welcome123",
  "admin12345",
]);

export function checkPassword(
  password: string,
  policy: PasswordPolicy,
  context: { email?: string } = {},
): void {
  const problems: string[] = [];
  if (password.length < policy.minLength) problems.push(`at least ${policy.minLength} characters`);
  if (password.length > policy.maxLength) problems.push(`at most ${policy.maxLength} characters`);
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  if (classes < policy.requiredClasses) {
    problems.push(`${policy.requiredClasses} of: lowercase, uppercase, digit, symbol`);
  }
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) problems.push("not a commonly used password");
  const local = context.email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) problems.push("must not contain your email name");
  if (/^(.)\1+$/.test(password)) problems.push("not a single repeated character");
  if (problems.length) {
    throw new LorzError("VALIDATION_FAILED", "password does not meet the policy", {
      code: "weak_password",
      problems,
    });
  }
}
