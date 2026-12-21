import { z } from "zod";

/**
 * Recovery file, stored next to every backup. The catalogue (lorz.backups) lives in the database
 * that a backup is supposed to replace – without this file an encrypted backup could not be
 * decrypted after losing the database, even with the master key.
 *
 * It holds nothing secret: the data key is wrapped with the master key (LORZ_MASTER_KEYS).
 */
export const RECOVERY_FORMAT = "lorzobase-backup/1";

const key = z.string().regex(/^[a-z0-9_-]{1,64}\/[a-z0-9_-]{1,64}\/[0-9a-f-]{36}$/);
const count = z.number().int().min(0);

export const recoveryFile = z.object({
  format: z.literal(RECOVERY_FORMAT),
  id: z.uuid(),
  trigger: z.enum(["manual", "schedule", "cli"]),
  driver: z.string().min(1).max(32),
  storageKey: key,
  size: count,
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  encryption: z.object({ kekId: z.string(), dek: z.string(), iv: z.string(), tag: z.string() }).nullable(),
  pgVersion: z.string().nullable(),
  entries: count,
  startedAt: z.iso.datetime(),
  snapshotAt: z.iso.datetime().nullable(),
  stats: z.record(z.string(), count).nullable(),
  files: z
    .object({
      objects: count,
      bytes: count,
      copied: count,
      reused: count,
      missing: count,
      missingKeys: z.array(z.string()),
    })
    .nullable(),
  /** Storage files of this backup; backupKey is null if the file could not be copied. */
  objects: z.array(
    z.object({
      driver: z.string(),
      storageKey: z.string(),
      size: count,
      checksum: z.string(),
      encrypted: z.boolean(),
      backupDriver: z.string().nullable(),
      backupKey: key.nullable(),
      blobSize: count.nullable(),
    }),
  ),
});
export type RecoveryFile = z.infer<typeof recoveryFile>;

/** Always a copy of the newest recovery file, so that a restore needs no list of file names. */
export const LATEST_RECOVERY_KEY = "_backups/recovery/00000000-0000-0000-0000-000000000000";

/** `_backups/db/<uuid>` → `_backups/recovery/<uuid>` */
export const recoveryKeyFor = (storageKey: string) => `_backups/recovery/${storageKey.split("/").at(-1)}`;
