import type { BackupRow, BackupService } from "@lorzobase/backups";
import { iso } from "@lorzobase/core";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

const tags = ["platform-admin"];

const view = (b: BackupRow) => ({
  id: b.id,
  status: b.status,
  trigger: b.trigger,
  driver: b.driver,
  size: b.size === null ? null : Number(b.size),
  checksumSha256: b.checksum_sha256,
  encrypted: b.encryption !== null,
  pgVersion: b.pg_version,
  entries: b.entries,
  error: b.error,
  startedAt: iso(b.started_at),
  finishedAt: b.finished_at ? iso(b.finished_at) : null,
  verifiedAt: b.verified_at ? iso(b.verified_at) : null,
});

/** Admin API for backups. Restores are CLI-only (`lorz backup:restore`) by design. */
export function registerBackupRoutes(appRaw: FastifyInstance, backups: BackupService): void {
  const app = typed(appRaw);

  app.get("/api/v1/admin/backups", { schema: { tags } }, async (req) => {
    requirePlatformAdmin(req);
    return { items: (await backups.list(100)).map(view) };
  });

  app.post(
    "/api/v1/admin/backups",
    { schema: { tags }, config: { rateLimit: { max: 3, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      // Runs in the background; the list shows status "running" until it is finished.
      const started = backups.create("manual", admin.userId);
      started.catch(() => undefined); // failure is recorded in lorz.backups and the audit log
      return reply.status(202).send({ status: "started" });
    },
  );

  app.post(
    "/api/v1/admin/backups/:id/verify",
    { schema: { tags, params: z.object({ id: z.string().uuid() }) } },
    async (req) => {
      requirePlatformAdmin(req);
      return backups.verify(req.params.id);
    },
  );
}
