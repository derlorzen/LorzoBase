import { LorzError } from "@lorzobase/core";

/**
 * Permission strings have the form "<resource>.<action>". Grants may use
 * "<resource>.*" or "*" as wildcards. Applications extend the catalog with
 * `registerPermissions` (e.g. "inventory.write").
 */
export const CORE_PERMISSIONS = [
  "tenant.read",
  "tenant.update",
  "tenant.delete",
  "ownership.transfer",
  "member.read",
  "member.invite",
  "member.manage",
  "member.remove",
  "role.read",
  "role.manage",
  "api_key.read",
  "api_key.manage",
  "audit.read",
  "settings.read",
  "settings.manage",
  "data.read",
  "data.write",
  "storage.read",
  "storage.write",
  "secret.manage",
  "function.invoke",
  "realtime.subscribe",
] as const;

export type CorePermission = (typeof CORE_PERMISSIONS)[number];

const PERMISSION_RE = /^[a-z][a-z0-9_]{0,40}\.(\*|[a-z][a-z0-9_]{0,40})$/;

export class PermissionCatalog {
  private readonly perms = new Set<string>(CORE_PERMISSIONS);

  register(...permissions: string[]): void {
    for (const p of permissions) {
      if (!PERMISSION_RE.test(p) || p.endsWith(".*")) throw new Error(`invalid permission name "${p}"`);
      this.perms.add(p);
    }
  }

  has(p: string): boolean {
    return this.perms.has(p);
  }

  list(): string[] {
    return [...this.perms].sort();
  }

  /** Validates grant patterns (for custom roles). Owner-only permissions can never be granted. */
  validateGrants(grants: readonly string[]): string[] {
    const out = new Set<string>();
    for (const g of grants) {
      if (g === "*") throw new LorzError("VALIDATION_FAILED", "wildcard '*' is reserved for the owner role");
      if (OWNER_ONLY.includes(g as CorePermission)) {
        throw new LorzError("VALIDATION_FAILED", `permission "${g}" is reserved for the owner`);
      }
      if (g.endsWith(".*")) {
        const prefix = g.slice(0, -1);
        if (!this.list().some((p) => p.startsWith(prefix))) {
          throw new LorzError("VALIDATION_FAILED", `unknown permission group "${g}"`);
        }
      } else if (!this.perms.has(g)) {
        throw new LorzError("VALIDATION_FAILED", `unknown permission "${g}"`);
      }
      out.add(g);
    }
    return [...out].sort();
  }
}

export const OWNER_ONLY: readonly CorePermission[] = ["tenant.delete", "ownership.transfer"];

export const SYSTEM_ROLES = {
  owner: ["*"],
  admin: CORE_PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p)),
  member: [
    "tenant.read",
    "member.read",
    "role.read",
    "settings.read",
    "data.read",
    "data.write",
    "storage.read",
    "storage.write",
    "function.invoke",
    "realtime.subscribe",
  ],
  guest: ["tenant.read", "data.read", "storage.read", "realtime.subscribe"],
} as const satisfies Record<string, readonly string[]>;

export type SystemRoleKey = keyof typeof SYSTEM_ROLES;

/** True when any grant covers the required permission. Mirrors lorz.permission_matches() in SQL. */
export function permits(grants: readonly string[], required: string): boolean {
  for (const g of grants) {
    if (g === "*" || g === required) return true;
    if (g.endsWith(".*") && required.startsWith(g.slice(0, -1))) return true;
  }
  return false;
}

export function requirePermission(grants: readonly string[], required: string): void {
  if (!permits(grants, required)) {
    throw new LorzError("FORBIDDEN", `missing permission "${required}"`, { permission: required });
  }
}
