import type { BackupService } from "@lorzobase/backups";
import { LorzError, sha256Hex } from "@lorzobase/core";
import type { Pools } from "@lorzobase/database";
import type { ApiRegistry, RegistryChange } from "./api-registry";
import type { SqlMigrationService } from "./sql-migration";

export type ReleasePlan = {
  target: string;
  version: string;
  expectedRevision: number;
  migrations: { name: string; sql: string; checksum: string }[];
  changes: RegistryChange[];
};

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, canonical(value)]),
    );
  }
  return v;
}

export class McpReleaseService {
  constructor(
    private readonly pools: Pools,
    private readonly registry: ApiRegistry,
    private readonly migrations: SqlMigrationService,
    private readonly backups: BackupService,
    private readonly target: string,
  ) {}

  prepare(plan: ReleasePlan) {
    if (plan.target !== this.target)
      throw new LorzError("CONFLICT", "release target differs from this instance");
    if (plan.migrations.length + plan.changes.length === 0)
      throw new LorzError("VALIDATION_FAILED", "empty release");
    if (new Set(plan.migrations.map((m) => m.name)).size !== plan.migrations.length)
      throw new LorzError("VALIDATION_FAILED", "duplicate migration name");
    for (const m of plan.migrations) {
      if (this.migrations.preview(m.name, m.sql).checksum !== m.checksum)
        throw new LorzError("CONFLICT", "migration checksum differs");
    }
    const manifest = {
      ...plan,
      migrations: plan.migrations.map(({ name, checksum }) => ({ name, checksum })),
    };
    return { id: sha256Hex(JSON.stringify(canonical(manifest))), manifest };
  }

  async apply(plan: ReleasePlan, id: string, backupId: string, actor: string, token: string) {
    const prepared = this.prepare(plan);
    if (prepared.id !== id) throw new LorzError("CONFLICT", "release manifest changed");
    const db = this.pools.get("service");
    if ((db.options.max ?? 10) < 2)
      throw new LorzError("CONFLICT", "release orchestration requires at least two service pool connections");
    const lock = await db.connect();
    let acquired = false;
    try {
      acquired =
        (await lock.query<{ ok: boolean }>("select pg_try_advisory_lock(1279873618,0) as ok")).rows[0]?.ok ===
        true;
      if (!acquired) throw new LorzError("CONFLICT", "another release is running");
      const prior = (
        await lock.query<{ status: string; backup_id: string; token_id: string }>(
          "select status,backup_id,token_id from lorz.mcp_releases where id=$1",
          [id],
        )
      ).rows[0];
      if (prior && prior.token_id !== token)
        throw new LorzError("FORBIDDEN", "release belongs to a different token");
      if (prior?.status === "complete") return this.verify(id, token);
      const backup = await this.backups.get(backupId);
      if (
        backup.status !== "ok" ||
        !backup.finished_at ||
        Date.now() - backup.finished_at.getTime() > 3600_000
      )
        throw new LorzError("CONFLICT", "a successful backup less than one hour old is required");
      await this.backups.verify(backupId);
      const linked = (
        await lock.query<{ revision: number }>(
          "select revision from lorz.mcp_api_registry where release_id=$1",
          [id],
        )
      ).rows[0];
      const state = await this.registry.read();
      if (state.revision !== (linked?.revision ?? plan.expectedRevision))
        throw new LorzError("CONFLICT", "registry revision changed");
      await lock.query(
        "insert into lorz.mcp_releases(id,target,version,token_id,created_by,plan,backup_id,status) values($1,$2,$3,$4,$5,$6,$7,'applying') on conflict(id) do update set status='applying',backup_id=excluded.backup_id,updated_at=now()",
        [id, plan.target, plan.version, token, actor, JSON.stringify(prepared.manifest), backupId],
      );
      try {
        for (const m of plan.migrations)
          await this.migrations.apply(m.name, m.sql, m.checksum, actor, { tokenId: token, backupId });
        let revision = linked?.revision ?? plan.expectedRevision;
        if (!linked && plan.changes.length) {
          const preview = await this.registry.previewBatch(plan.changes, plan.expectedRevision);
          const applied = await this.registry.applyBatch(
            plan.changes,
            plan.expectedRevision,
            preview.checksum,
            actor,
            token,
            id,
          );
          if (applied.revision === undefined) throw new LorzError("CONFLICT", "registry revision missing");
          revision = applied.revision;
        }
        await this.registry.reload();
        await lock.query(
          "update lorz.mcp_releases set status='complete',registry_revision=$2,updated_at=now() where id=$1",
          [id, revision],
        );
      } catch (error) {
        await lock
          .query("update lorz.mcp_releases set status='failed',updated_at=now() where id=$1", [id])
          .catch(() => undefined);
        throw error;
      }
      return this.verify(id, token);
    } finally {
      if (acquired) await lock.query("select pg_advisory_unlock(1279873618,0)").catch(() => undefined);
      lock.release();
    }
  }

  async verify(id: string, token: string) {
    const db = this.pools.get("service");
    const row = (
      await db.query<{
        status: string;
        version: string;
        target: string;
        plan: { migrations: { name: string; checksum: string }[] };
        registry_revision: number | null;
      }>(
        "select status,version,target,plan,registry_revision from lorz.mcp_releases where id=$1 and token_id=$2",
        [id, token],
      )
    ).rows[0];
    if (!row) throw new LorzError("NOT_FOUND", "release not found");
    const history = (
      await db.query<{ name: string; checksum: string }>(
        "select name,checksum from lorz.mcp_migration_history() where module='studio'",
      )
    ).rows;
    const migrations = row.plan.migrations.map((m) => ({
      ...m,
      applied: history.some((h) => h.name === m.name && h.checksum === m.checksum),
    }));
    const registry = await this.registry.reload();
    return {
      id,
      status: row.status,
      version: row.version,
      target: row.target,
      migrations,
      registryRevision: registry.revision,
      valid:
        row.status === "complete" &&
        migrations.every((m) => m.applied) &&
        registry.revision === row.registry_revision,
    };
  }
}
