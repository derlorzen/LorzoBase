import type { Queryable } from "@lorzobase/database";

export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export interface AuditEntry {
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  tenantId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Records an audit entry inside the caller's transaction (atomic with the change).
 * The actor is taken from the request identity by the database function.
 */
export async function audit(db: Queryable, e: AuditEntry): Promise<void> {
  await db.query("select lorz.audit($1, $2, $3, $4::jsonb, $5)", [
    e.action,
    e.targetType ?? null,
    e.targetId ?? null,
    JSON.stringify(e.metadata ?? {}),
    e.tenantId ?? null,
  ]);
}

export interface SystemAuditEntry extends AuditEntry {
  actorType: "system" | "platform_admin" | "user" | "anonymous";
  actorId?: string | null;
  ipHash?: string | null;
}

/** For privileged contexts (service pool): explicit actor. */
export async function auditAs(db: Queryable, e: SystemAuditEntry): Promise<void> {
  await db.query(
    `insert into lorz.audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id, ip_hash, metadata)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      e.tenantId ?? null,
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      e.ipHash ?? null,
      JSON.stringify(e.metadata ?? {}),
    ],
  );
}
