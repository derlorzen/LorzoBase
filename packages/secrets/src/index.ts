import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { auditAs } from "@lorzobase/audit";
import { LorzError } from "@lorzobase/core";
import { withServiceTransaction } from "@lorzobase/database";
import type pg from "pg";
import { type KeyRing, open, seal } from "./keyring";

export * from "./keyring";
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_VALUE_BYTES = 64 * 1024;

export interface SecretRef {
  name: string;
  /** null = global/app secret */
  tenantId: string | null;
}

export interface SecretMeta {
  id: string;
  scope: "global" | "tenant";
  tenantId: string | null;
  name: string;
  description: string | null;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface Actor {
  type: "user" | "platform_admin" | "system";
  id: string | null;
}

const aadFor = (secretId: string, version: number) => `lorz-secret:${secretId}:${version}`;

/**
 * Server-side secret manager. There is deliberately no API that returns secret
 * values to clients; values are only resolved inside the server (functions, adapters).
 */
export class SecretStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly ring: KeyRing,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  private validate(ref: SecretRef): void {
    if (!SECRET_NAME_RE.test(ref.name)) {
      throw new LorzError("VALIDATION_FAILED", "secret names use UPPER_SNAKE_CASE (2-64 chars)");
    }
  }

  /** Creates the secret or adds a new version (rotation). Returns the new version number. */
  async set(ref: SecretRef, value: string, actor: Actor, description?: string): Promise<number> {
    this.validate(ref);
    const plain = Buffer.from(value, "utf8");
    if (plain.length === 0 || plain.length > MAX_VALUE_BYTES) {
      throw new LorzError("VALIDATION_FAILED", `secret value must be 1..${MAX_VALUE_BYTES} bytes`);
    }
    return withServiceTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{ id: string; current_version: number }>(
        `insert into lorz.secrets (scope, tenant_id, name, description, created_by)
         values ($1, $2, $3, $4, $5)
         on conflict (tenant_id, name) do update set
           description = coalesce(excluded.description, lorz.secrets.description), updated_at = now()
         returning id, current_version`,
        [
          ref.tenantId ? "tenant" : "global",
          ref.tenantId,
          ref.name,
          description ?? null,
          actor.type === "system" ? null : actor.id,
        ],
      );
      const row = rows[0] as { id: string; current_version: number };
      const version = row.current_version + 1;
      const dek = randomBytes(32);
      const aad = aadFor(row.id, version);
      const wrapped = this.ring.wrap(dek, aad);
      const ciphertext = seal(dek, plain, aad);
      dek.fill(0);
      await db.query(
        `insert into lorz.secret_versions (secret_id, version, kek_id, wrapped_dek, ciphertext, created_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [row.id, version, wrapped.kekId, wrapped.blob, ciphertext, actor.type === "system" ? null : actor.id],
      );
      await db.query("update lorz.secrets set current_version = $2, updated_at = now() where id = $1", [
        row.id,
        version,
      ]);
      await auditAs(db, {
        actorType: actor.type,
        actorId: actor.id,
        tenantId: ref.tenantId,
        action: version === 1 ? "secret.created" : "secret.rotated",
        targetType: "secret",
        targetId: ref.name,
        metadata: { version },
      });
      return version;
    });
  }

  /**
   * Resolves a secret value: tenant secret → global secret → environment variable
   * `LORZ_SECRET_<NAME>` (or Docker secret via `LORZ_SECRET_<NAME>_FILE`, resolved by config).
   */
  async get(ref: SecretRef, opts: { version?: number; accessor?: string } = {}): Promise<string | null> {
    this.validate(ref);
    const scopes = ref.tenantId ? [ref.tenantId, null] : [null];
    for (const tenantId of scopes) {
      const { rows } = await this.pool.query<{
        id: string;
        version: number;
        kek_id: string;
        wrapped_dek: Buffer;
        ciphertext: Buffer;
      }>(
        `select s.id, v.version, v.kek_id, v.wrapped_dek, v.ciphertext
         from lorz.secrets s join lorz.secret_versions v on v.secret_id = s.id and v.version = coalesce($3, s.current_version)
         where s.name = $1 and s.tenant_id is not distinct from $2`,
        [ref.name, tenantId, opts.version ?? null],
      );
      const r = rows[0];
      if (r) {
        const aad = aadFor(r.id, r.version);
        const dek = this.ring.unwrap({ kekId: r.kek_id, blob: r.wrapped_dek }, aad);
        try {
          return open(dek, r.ciphertext, aad).toString("utf8");
        } finally {
          dek.fill(0);
        }
      }
    }
    const fromEnv = this.env[`LORZ_SECRET_${ref.name}`];
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    const file = this.env[`LORZ_SECRET_${ref.name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return null;
  }

  async list(tenantId: string | null): Promise<SecretMeta[]> {
    const { rows } = await this.pool.query<{
      id: string;
      scope: "global" | "tenant";
      tenant_id: string | null;
      name: string;
      description: string | null;
      current_version: number;
      created_at: Date;
      updated_at: Date;
    }>(
      `select id, scope, tenant_id, name, description, current_version, created_at, updated_at
       from lorz.secrets where tenant_id is not distinct from $1 order by name`,
      [tenantId],
    );
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      tenantId: r.tenant_id,
      name: r.name,
      description: r.description,
      currentVersion: r.current_version,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  async delete(ref: SecretRef, actor: Actor): Promise<boolean> {
    this.validate(ref);
    return withServiceTransaction(this.pool, async (db) => {
      const { rowCount } = await db.query(
        "delete from lorz.secrets where name = $1 and tenant_id is not distinct from $2",
        [ref.name, ref.tenantId],
      );
      if (rowCount) {
        await auditAs(db, {
          actorType: actor.type,
          actorId: actor.id,
          tenantId: ref.tenantId,
          action: "secret.deleted",
          targetType: "secret",
          targetId: ref.name,
        });
      }
      return Boolean(rowCount);
    });
  }

  /** Removes old versions, keeping the newest `keep` (default 3). */
  async prune(ref: SecretRef, keep = 3): Promise<number> {
    const { rowCount } = await this.pool.query(
      `delete from lorz.secret_versions v using lorz.secrets s
       where v.secret_id = s.id and s.name = $1 and s.tenant_id is not distinct from $2 and v.version <= s.current_version - $3`,
      [ref.name, ref.tenantId, keep],
    );
    return rowCount ?? 0;
  }

  /** Key rotation: re-wraps every data key that is not wrapped with the active master key. */
  async rewrapAll(batchSize = 500): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await withServiceTransaction(this.pool, async (db) => {
        const { rows } = await db.query<{
          secret_id: string;
          version: number;
          kek_id: string;
          wrapped_dek: Buffer;
        }>(
          `select secret_id, version, kek_id, wrapped_dek from lorz.secret_versions
           where kek_id <> $1 limit $2 for update skip locked`,
          [this.ring.activeId, batchSize],
        );
        for (const r of rows) {
          const aad = aadFor(r.secret_id, r.version);
          const dek = this.ring.unwrap({ kekId: r.kek_id, blob: r.wrapped_dek }, aad);
          const w = this.ring.wrap(dek, aad);
          dek.fill(0);
          await db.query(
            "update lorz.secret_versions set kek_id = $3, wrapped_dek = $4 where secret_id = $1 and version = $2",
            [r.secret_id, r.version, w.kekId, w.blob],
          );
        }
        return rows.length;
      });
      total += n;
      if (n < batchSize) return total;
    }
  }
}
