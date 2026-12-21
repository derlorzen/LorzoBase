import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { auditAs } from "@lorzobase/audit";
import { type Logger, LorzError } from "@lorzobase/core";
import { quoteIdent, withServiceTransaction } from "@lorzobase/database";
import type { KeyRing } from "@lorzobase/secrets";
import type { StorageDriver } from "@lorzobase/storage";
import pg from "pg";
import {
  LATEST_RECOVERY_KEY,
  RECOVERY_FORMAT,
  type RecoveryFile,
  recoveryFile,
  recoveryKeyFor,
} from "./recovery";

export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export interface BackupSettings {
  /** Connection with owner/superuser rights (DATABASE_URL). Never logged or passed on the command line. */
  databaseUrl: string;
  driver: string;
  keep: number;
  encrypt: boolean;
  pgDump: string;
  pgRestore: string;
  tmpDir?: string | undefined;
  /** Upper bound for a dump/restore run. */
  timeoutMs: number;
  /** Also copy storage files (incremental, from the same snapshot as the dump). */
  files?: boolean;
}

export interface FileSummary {
  objects: number;
  bytes: number;
  copied: number;
  reused: number;
  missing: number;
  missingKeys: string[];
}

export interface RestoreTestResult {
  ok: boolean;
  durationMs: number;
  tables: number;
  rows: number;
  mismatches: { table: string; expected: number; actual: number | null }[];
  files: { checked: number; failed: string[] };
  error?: string;
}

export interface BackupRow {
  id: string;
  status: "running" | "ok" | "failed";
  trigger: "manual" | "schedule" | "cli";
  driver: string;
  storage_key: string | null;
  size: string | null;
  checksum_sha256: string | null;
  encryption: { kekId: string; dek: string; iv: string; tag: string } | null;
  pg_version: string | null;
  entries: number | null;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
  verified_at: Date | null;
  snapshot_at: Date | null;
  /** Exact row count per table ("schema.table") in the backup's snapshot. */
  stats: Record<string, number> | null;
  files: FileSummary | null;
  restore_test: RestoreTestResult | null;
  restore_tested_at: Date | null;
}

/** libpq environment for a connection string: the password goes into PGPASSWORD, not into argv. */
export function libpqEnv(url: string): Record<string, string> {
  const u = new URL(url);
  const env: Record<string, string> = {
    PGHOST: decodeURIComponent(u.hostname || "localhost"),
    PGPORT: u.port || "5432",
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "") || "postgres"),
  };
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const ssl = u.searchParams.get("sslmode");
  if (ssl) {
    // "no-verify" is node-postgres' name for what libpq calls "require".
    env.PGSSLMODE = ssl === "no-verify" ? "require" : ssl;
    // libpq has no built-in CA list: use the given CA, else the operating system's. Not for
    // "no-verify": with a CA, libpq would check the certificate even in mode "require".
    const ca = u.searchParams.get("sslrootcert");
    if (ca && ssl !== "no-verify") env.PGSSLROOTCERT = ca;
    else if (ssl === "verify-full") env.PGSSLROOTCERT = process.env.NODE_EXTRA_CA_CERTS || "system";
    for (const [param, name] of [
      ["sslcert", "PGSSLCERT"],
      ["sslkey", "PGSSLKEY"],
    ] as const) {
      const value = u.searchParams.get(param);
      if (value) env[name] = value;
    }
  }
  const host = u.searchParams.get("host");
  if (host) env.PGHOST = host;
  return env;
}

function run(cmd: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      if (out.length < 4_000_000) out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 8000) err += d.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} could not be started: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      // stderr of pg tools never contains the password (it is only in the environment).
      else reject(new Error(`${cmd} exited with ${code}: ${err.trim().slice(0, 1000)}`));
    });
  });
}

const sha256File = async (path: string) => {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), h);
  return h.digest("hex");
};

/**
 * Logical database backups with pg_dump (custom format), stored through a storage driver
 * (local, S3, FTP, SFTP). Every backup is verified (pg_restore --list) and checksummed
 * before it is marked ok; optional envelope encryption with the master key.
 */
export class BackupService {
  constructor(
    private readonly servicePool: pg.Pool,
    private readonly drivers: Map<string, StorageDriver>,
    private readonly keyring: KeyRing | null,
    private readonly settings: BackupSettings,
    private readonly logger: Logger,
  ) {
    if (!drivers.has(settings.driver))
      throw new Error(`backup driver "${settings.driver}" is not configured`);
    if (settings.encrypt && !keyring) throw new Error("BACKUP_ENCRYPT requires LORZ_MASTER_KEYS");
  }

  private get driver(): StorageDriver {
    return this.drivers.get(this.settings.driver) as StorageDriver;
  }

  private async workDir(): Promise<string> {
    const base = this.settings.tmpDir ?? tmpdir();
    await mkdir(base, { recursive: true, mode: 0o700 });
    return mkdtemp(join(base, "lorz-backup-"));
  }

  async list(limit = 50): Promise<BackupRow[]> {
    const { rows } = await this.servicePool.query<BackupRow>(
      "select * from lorz.backups order by started_at desc limit $1",
      [Math.min(Math.max(limit, 1), 500)],
    );
    return rows;
  }

  async get(id: string): Promise<BackupRow> {
    const { rows } = await this.servicePool.query<BackupRow>("select * from lorz.backups where id = $1", [
      id,
    ]);
    if (!rows[0]) throw new LorzError("NOT_FOUND", "backup not found");
    return rows[0];
  }

  async create(trigger: BackupRow["trigger"] = "manual", actorId: string | null = null): Promise<BackupRow> {
    // A crashed process leaves "running" rows behind; they expire after 6 hours.
    await this.servicePool.query(
      "update lorz.backups set status = 'failed', error = 'interrupted', finished_at = now() where status = 'running' and started_at <= now() - interval '6 hours'",
    );
    const running = await this.servicePool.query(
      "select 1 from lorz.backups where status = 'running' and started_at > now() - interval '6 hours'",
    );
    if (running.rowCount) throw new LorzError("CONFLICT", "a backup is already running");
    const { rows } = await this.servicePool.query<{ id: string; started_at: Date }>(
      "insert into lorz.backups (trigger, driver) values ($1, $2) returning id, started_at",
      [trigger, this.settings.driver],
    );
    const { id, started_at: startedAt } = rows[0] as { id: string; started_at: Date };
    const dir = await this.workDir();
    const dump = join(dir, "db.dump");
    // Consistency mark: one exported snapshot for the row counts, the file manifest and pg_dump.
    const snap = new pg.Client({
      connectionString: this.settings.databaseUrl,
      application_name: "lorzobase-backup",
    });
    let inSnapshot = false;
    try {
      await snap.connect();
      await snap.query("begin isolation level repeatable read read only");
      inSnapshot = true;
      const mark = (
        await snap.query<{ id: string; at: Date }>("select pg_export_snapshot() as id, now() as at")
      ).rows[0] as { id: string; at: Date };
      const stats = await this.countRows(snap);
      const manifest = this.settings.files ? await this.manifest(snap) : [];
      const env = libpqEnv(this.settings.databaseUrl);
      await run(
        this.settings.pgDump,
        ["--format=custom", "--compress=6", "--no-password", `--snapshot=${mark.id}`, `--file=${dump}`],
        env,
        this.settings.timeoutMs,
      );
      await snap.query("commit");
      inSnapshot = false;
      const listing = await run(this.settings.pgRestore, ["--list", dump], {}, this.settings.timeoutMs);
      const entries = listing.split("\n").filter((l) => /^\d+;/.test(l)).length;
      const version = /dumped from database version: (\S+)/i.exec(listing)?.[1] ?? null;
      if (entries === 0) throw new Error("dump contains no entries");

      let file = dump;
      let encryption: BackupRow["encryption"] = null;
      const key = `_backups/db/${randomUUID()}`;
      if (this.settings.encrypt && this.keyring) {
        const dek = randomBytes(32);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", dek, iv);
        cipher.setAAD(Buffer.from(key));
        file = `${dump}.enc`;
        await pipeline(createReadStream(dump), cipher, createWriteStream(file, { mode: 0o600 }));
        const wrapped = this.keyring.wrap(dek, key);
        dek.fill(0);
        encryption = {
          kekId: wrapped.kekId,
          dek: wrapped.blob.toString("base64"),
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
        };
      }
      const checksum = await sha256File(file);
      const size = (await stat(file)).size;
      await this.driver.put(key, { path: file, size, contentType: "application/octet-stream" });
      const files = this.settings.files ? await this.copyFiles(id, manifest, dir) : null;
      // Before "ok": a backup that cannot be restored without this database is not a backup.
      await this.writeRecoveryFile(
        {
          id,
          trigger,
          driver: this.settings.driver,
          storage_key: key,
          size: String(size),
          checksum_sha256: checksum,
          encryption,
          pg_version: version,
          entries,
          started_at: startedAt,
          snapshot_at: mark.at,
          stats,
          files,
        },
        dir,
        { latest: true },
      );
      await this.servicePool.query(
        `update lorz.backups set status = 'ok', storage_key = $2, size = $3, checksum_sha256 = $4, encryption = $5,
           pg_version = $6, entries = $7, snapshot_at = $8, stats = $9, files = $10,
           finished_at = now(), verified_at = now() where id = $1`,
        [
          id,
          key,
          size,
          checksum,
          encryption ? JSON.stringify(encryption) : null,
          version,
          entries,
          mark.at,
          JSON.stringify(stats),
          files ? JSON.stringify(files) : null,
        ],
      );
      await this.audit("backup.created", id, actorId, { size, entries, trigger, files: files?.objects ?? 0 });
      this.logger.info({ backup: id, size, entries, files }, "backup created");
      await this.prune();
      await this.addMissingRecoveryFiles(dir);
      return this.get(id);
    } catch (err) {
      const message = (err as Error).message.slice(0, 1000);
      await this.servicePool.query(
        "update lorz.backups set status = 'failed', error = $2, finished_at = now() where id = $1",
        [id, message],
      );
      await this.audit("backup.failed", id, actorId, { trigger });
      this.logger.error({ backup: id, err: message }, "database backup failed");
      throw new LorzError("INTERNAL", `backup failed: ${message}`);
    } finally {
      if (inSnapshot) await snap.query("rollback").catch(() => undefined);
      await snap.end().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Exact row counts of all tables, in the caller's snapshot. */
  private async countRows(c: pg.ClientBase): Promise<Record<string, number>> {
    const { rows } = await c.query<{ s: string; t: string }>(
      `select n.nspname as s, c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r','p') and not c.relispartition and c.relpersistence = 'p'
         and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
       order by 1, 2`,
    );
    const out: Record<string, number> = {};
    for (const r of rows) {
      const q = `select count(*)::bigint as n from ${quoteIdent(r.s)}.${quoteIdent(r.t)}`;
      out[`${r.s}.${r.t}`] = Number((await c.query<{ n: string }>(q)).rows[0]?.n ?? 0);
    }
    return out;
  }

  /** Storage objects in the caller's snapshot (empty without the storage module). */
  private async manifest(c: pg.ClientBase) {
    const exists = (
      await c.query<{ ok: boolean }>("select to_regclass('lorz.storage_objects') is not null as ok")
    ).rows[0]?.ok;
    if (!exists) return [];
    return (
      await c.query<{
        driver: string;
        storage_key: string;
        size: string;
        checksum_sha256: string;
        encrypted: boolean;
      }>(
        "select driver, storage_key, size, checksum_sha256, encryption is not null as encrypted from lorz.storage_objects",
      )
    ).rows;
  }

  private backupKeyFor(driver: string, storageKey: string): string {
    return `_bfiles/${driver}/${storageKey.split("/").at(-1)}`;
  }

  /**
   * Copies blobs that are not yet in the backup store (storage keys are immutable, so a blob
   * is copied once) and records the backup's manifest.
   */
  private async copyFiles(
    backupId: string,
    manifest: Awaited<ReturnType<BackupService["manifest"]>>,
    dir: string,
  ): Promise<FileSummary> {
    const have = new Set(
      (
        await this.servicePool.query<{ k: string }>(
          "select driver || ' ' || storage_key as k from lorz.backup_blobs",
        )
      ).rows.map((r) => r.k),
    );
    const summary: FileSummary = {
      objects: manifest.length,
      bytes: 0,
      copied: 0,
      reused: 0,
      missing: 0,
      missingKeys: [],
    };
    const tmp = join(dir, "blob");
    for (const m of manifest) {
      summary.bytes += Number(m.size);
      if (have.has(`${m.driver} ${m.storage_key}`)) {
        summary.reused++;
        continue;
      }
      const src = this.drivers.get(m.driver);
      try {
        if (!src) throw new Error(`storage driver ${m.driver} is not configured`);
        await pipeline(await src.get(m.storage_key), createWriteStream(tmp, { mode: 0o600 }));
        const size = (await stat(tmp)).size;
        const backupKey = this.backupKeyFor(m.driver, m.storage_key);
        await this.driver.put(backupKey, { path: tmp, size, contentType: "application/octet-stream" });
        await this.servicePool.query(
          `insert into lorz.backup_blobs (driver, storage_key, backup_driver, backup_key, size) values ($1, $2, $3, $4, $5)
           on conflict do nothing`,
          [m.driver, m.storage_key, this.settings.driver, backupKey, size],
        );
        summary.copied++;
      } catch (err) {
        summary.missing++;
        if (summary.missingKeys.length < 20) summary.missingKeys.push(m.storage_key);
        this.logger.warn({ key: m.storage_key, err: (err as Error).message }, "file backup: blob not copied");
      } finally {
        await rm(tmp, { force: true });
      }
    }
    if (manifest.length) {
      await this.servicePool.query(
        `insert into lorz.backup_objects (backup_id, driver, storage_key, size, checksum_sha256, encrypted)
         select $1, * from unnest($2::text[], $3::text[], $4::bigint[], $5::text[], $6::boolean[])`,
        [
          backupId,
          manifest.map((m) => m.driver),
          manifest.map((m) => m.storage_key),
          manifest.map((m) => m.size),
          manifest.map((m) => m.checksum_sha256),
          manifest.map((m) => m.encrypted),
        ],
      );
    }
    return summary;
  }

  /** Writes the recovery file of a backup (see recovery.ts); `latest` also updates the pointer. */
  private async writeRecoveryFile(
    row: Pick<
      BackupRow,
      | "id"
      | "trigger"
      | "driver"
      | "storage_key"
      | "size"
      | "checksum_sha256"
      | "encryption"
      | "pg_version"
      | "entries"
      | "started_at"
      | "snapshot_at"
      | "stats"
      | "files"
    >,
    dir: string,
    opts: { latest?: boolean } = {},
  ): Promise<void> {
    const driver = this.drivers.get(row.driver);
    if (!driver) throw new Error(`storage driver "${row.driver}" is not configured`);
    const { rows: objects } = await this.servicePool.query<{
      driver: string;
      storage_key: string;
      size: string;
      checksum_sha256: string;
      encrypted: boolean;
      backup_driver: string | null;
      backup_key: string | null;
      blob_size: string | null;
    }>(
      `select o.driver, o.storage_key, o.size, o.checksum_sha256, o.encrypted,
              b.backup_driver, b.backup_key, b.size as blob_size
       from lorz.backup_objects o
       left join lorz.backup_blobs b on b.driver = o.driver and b.storage_key = o.storage_key
       where o.backup_id = $1 order by o.driver, o.storage_key`,
      [row.id],
    );
    const content: RecoveryFile = {
      format: RECOVERY_FORMAT,
      id: row.id,
      trigger: row.trigger,
      driver: row.driver,
      storageKey: row.storage_key as string,
      size: Number(row.size),
      checksum: row.checksum_sha256 as string,
      encryption: row.encryption,
      pgVersion: row.pg_version,
      entries: row.entries ?? 0,
      startedAt: row.started_at.toISOString(),
      snapshotAt: row.snapshot_at?.toISOString() ?? null,
      stats: row.stats,
      files: row.files,
      objects: objects.map((o) => ({
        driver: o.driver,
        storageKey: o.storage_key,
        size: Number(o.size),
        checksum: o.checksum_sha256,
        encrypted: o.encrypted,
        backupDriver: o.backup_driver,
        backupKey: o.backup_key,
        blobSize: o.blob_size === null ? null : Number(o.blob_size),
      })),
    };
    const path = join(dir, "recovery.json");
    await writeFile(path, JSON.stringify(recoveryFile.parse(content)), { mode: 0o600 });
    const source = { path, size: (await stat(path)).size, contentType: "application/json" };
    await driver.put(recoveryKeyFor(content.storageKey), source);
    if (opts.latest) {
      // FTP and SFTP servers often refuse to rename onto an existing file.
      await driver.delete(LATEST_RECOVERY_KEY);
      await driver.put(LATEST_RECOVERY_KEY, source);
    }
  }

  /** Backups made before recovery files existed get theirs with the next backup. */
  private async addMissingRecoveryFiles(dir: string): Promise<void> {
    const { rows } = await this.servicePool.query<BackupRow>(
      "select * from lorz.backups where status = 'ok' and storage_key is not null",
    );
    for (const row of rows) {
      try {
        const driver = this.drivers.get(row.driver);
        if (!driver) continue;
        const present = await this.readRecoveryFile(driver, recoveryKeyFor(row.storage_key as string)).then(
          () => true,
          () => false,
        );
        if (!present) await this.writeRecoveryFile(row, dir);
      } catch (err) {
        this.logger.warn(
          { backup: row.id, err: (err as Error).message },
          "backup: recovery file not written",
        );
      }
    }
  }

  private async readRecoveryFile(driver: StorageDriver, key: string): Promise<RecoveryFile> {
    const chunks: Buffer[] = [];
    for await (const chunk of await driver.get(key)) chunks.push(chunk as Buffer);
    return recoveryFile.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  }

  /**
   * Registers a backup from its recovery file, e.g. in a new installation after the database
   * was lost. Afterwards verify, restore and restoreFiles work as usual. `ref` is "latest" or
   * the file name (UUID) of the backup in the backup store. Idempotent.
   */
  async importBackup(ref: string): Promise<BackupRow> {
    if (ref !== "latest" && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ref))
      throw new LorzError("VALIDATION_FAILED", 'expected "latest" or the UUID file name of the backup');
    const key = ref === "latest" ? LATEST_RECOVERY_KEY : recoveryKeyFor(ref);
    let file: RecoveryFile;
    try {
      file = await this.readRecoveryFile(this.driver, key);
    } catch (err) {
      this.logger.error({ key, err: (err as Error).message }, "recovery file not readable");
      throw new LorzError("NOT_FOUND", `no readable recovery file ${key} in "${this.settings.driver}"`);
    }
    await withServiceTransaction(this.servicePool, async (db) => {
      // A restored database lists this backup as "running": that was its state in the snapshot.
      await db.query(
        `insert into lorz.backups (id, status, trigger, driver, storage_key, size, checksum_sha256, encryption,
           pg_version, entries, started_at, finished_at, snapshot_at, stats, files)
         values ($1, 'ok', $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11, $12, $13)
         on conflict (id) do update set status = 'ok', driver = excluded.driver,
           storage_key = excluded.storage_key, size = excluded.size,
           checksum_sha256 = excluded.checksum_sha256, encryption = excluded.encryption,
           pg_version = excluded.pg_version, entries = excluded.entries, finished_at = excluded.finished_at,
           snapshot_at = excluded.snapshot_at, stats = excluded.stats, files = excluded.files, error = null
         where lorz.backups.status <> 'ok'`,
        [
          file.id,
          file.trigger,
          this.settings.driver,
          file.storageKey,
          file.size,
          file.checksum,
          file.encryption ? JSON.stringify(file.encryption) : null,
          file.pgVersion,
          file.entries,
          file.startedAt,
          file.snapshotAt,
          file.stats ? JSON.stringify(file.stats) : null,
          file.files ? JSON.stringify(file.files) : null,
        ],
      );
      await db.query(
        `insert into lorz.backup_objects (backup_id, driver, storage_key, size, checksum_sha256, encrypted)
         select $1, * from unnest($2::text[], $3::text[], $4::bigint[], $5::text[], $6::boolean[])
         on conflict do nothing`,
        [
          file.id,
          file.objects.map((o) => o.driver),
          file.objects.map((o) => o.storageKey),
          file.objects.map((o) => o.size),
          file.objects.map((o) => o.checksum),
          file.objects.map((o) => o.encrypted),
        ],
      );
      const blobs = file.objects.filter((o) => o.backupDriver && o.backupKey);
      await db.query(
        `insert into lorz.backup_blobs (driver, storage_key, backup_driver, backup_key, size)
         select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[])
         on conflict do nothing`,
        [
          blobs.map((o) => o.driver),
          blobs.map((o) => o.storageKey),
          blobs.map((o) => o.backupDriver),
          blobs.map((o) => o.backupKey),
          blobs.map((o) => o.blobSize ?? 0),
        ],
      );
    });
    await this.audit("backup.imported", file.id, null, { objects: file.objects.length });
    return this.get(file.id);
  }

  /** Downloads a backup, checks size + SHA-256, decrypts it and returns the dump path (caller removes `dir`). */
  private async fetch(row: BackupRow): Promise<{ dir: string; dump: string }> {
    if (row.status !== "ok" || !row.storage_key) throw new LorzError("CONFLICT", "backup is not usable");
    const driver = this.drivers.get(row.driver);
    if (!driver)
      throw new LorzError("SERVICE_UNAVAILABLE", `storage driver "${row.driver}" is not configured`);
    const dir = await this.workDir();
    try {
      const raw = join(dir, "download");
      await pipeline(await driver.get(row.storage_key), createWriteStream(raw, { mode: 0o600 }));
      if ((await stat(raw)).size !== Number(row.size) || (await sha256File(raw)) !== row.checksum_sha256) {
        throw new LorzError("CONFLICT", "backup checksum mismatch – file is damaged or was modified");
      }
      if (!row.encryption) return { dir, dump: raw };
      if (!this.keyring)
        throw new LorzError("SERVICE_UNAVAILABLE", "LORZ_MASTER_KEYS required to decrypt the backup");
      const dek = this.keyring.unwrap(
        { kekId: row.encryption.kekId, blob: Buffer.from(row.encryption.dek, "base64") },
        row.storage_key,
      );
      const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(row.encryption.iv, "base64"));
      decipher.setAAD(Buffer.from(row.storage_key));
      decipher.setAuthTag(Buffer.from(row.encryption.tag, "base64"));
      const dump = join(dir, "db.dump");
      await pipeline(createReadStream(raw), decipher, createWriteStream(dump, { mode: 0o600 }));
      dek.fill(0);
      return { dir, dump };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Restore test without touching any database: download, checksum, decrypt, pg_restore --list. */
  async verify(id: string): Promise<{ entries: number }> {
    const row = await this.get(id);
    const { dir, dump } = await this.fetch(row);
    try {
      const listing = await run(this.settings.pgRestore, ["--list", dump], {}, this.settings.timeoutMs);
      const entries = listing.split("\n").filter((l) => /^\d+;/.test(l)).length;
      if (entries !== row.entries)
        throw new LorzError("CONFLICT", `backup lists ${entries} entries, expected ${row.entries}`);
      await this.servicePool.query("update lorz.backups set verified_at = now() where id = $1", [id]);
      return { entries };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Restores a backup into `targetUrl`. Refuses to overwrite the live database unless
   * `allowCurrent` is set (the server should be stopped first).
   */
  async restore(
    id: string,
    targetUrl: string,
    opts: { allowCurrent?: boolean; clean?: boolean } = {},
  ): Promise<void> {
    const target = libpqEnv(targetUrl);
    const live = libpqEnv(this.settings.databaseUrl);
    const same =
      target.PGHOST === live.PGHOST && target.PGPORT === live.PGPORT && target.PGDATABASE === live.PGDATABASE;
    if (same && !opts.allowCurrent) {
      throw new LorzError(
        "CONFLICT",
        "target is the live database – stop the server and pass --overwrite-current",
      );
    }
    const row = await this.get(id);
    const { dir, dump } = await this.fetch(row);
    try {
      const args = [
        "--no-password",
        "--exit-on-error",
        "--single-transaction",
        `--dbname=${target.PGDATABASE}`,
      ];
      if (opts.clean) args.push("--clean", "--if-exists");
      args.push(dump);
      await run(this.settings.pgRestore, args, target, this.settings.timeoutMs);
      this.logger.warn({ backup: id, database: target.PGDATABASE }, "database restored from backup");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Test restore: the backup is restored into a new throw-away database on the same server,
   * the row count of every table is compared with the counts taken in the backup's snapshot,
   * and a sample of up to 20 backed-up files is read back and checked. The database is
   * dropped afterwards; the live database is never touched.
   */
  async testRestore(id: string, actorId: string | null = null): Promise<RestoreTestResult> {
    const row = await this.get(id);
    const started = Date.now();
    const result: RestoreTestResult = {
      ok: false,
      durationMs: 0,
      tables: 0,
      rows: 0,
      mismatches: [],
      files: { checked: 0, failed: [] },
    };
    const name = `lorz_restoretest_${randomBytes(5).toString("hex")}`;
    const target = new URL(this.settings.databaseUrl);
    target.pathname = `/${name}`;
    let created = false;
    let fetched: { dir: string; dump: string } | null = null;
    try {
      fetched = await this.fetch(row);
      await this.adminQuery(`create database ${quoteIdent(name)}`).catch((err: Error) => {
        throw new Error(
          `could not create a test database (${err.message}); the DATABASE_URL user needs CREATEDB`,
        );
      });
      created = true;
      await run(
        this.settings.pgRestore,
        ["--no-password", "--exit-on-error", "--single-transaction", `--dbname=${name}`, fetched.dump],
        libpqEnv(target.toString()),
        this.settings.timeoutMs,
      );
      const c = new pg.Client({
        connectionString: target.toString(),
        application_name: "lorzobase-restore-test",
      });
      await c.connect();
      try {
        for (const [table, expected] of Object.entries(row.stats ?? {})) {
          const [schema, rel] = table.split(/\.(.+)/) as [string, string];
          let actual: number | null = null;
          try {
            actual = Number(
              (
                await c.query<{ n: string }>(
                  `select count(*)::bigint as n from ${quoteIdent(schema)}.${quoteIdent(rel)}`,
                )
              ).rows[0]?.n,
            );
          } catch {
            actual = null;
          }
          result.tables++;
          result.rows += actual ?? 0;
          if (actual !== expected) result.mismatches.push({ table, expected, actual });
        }
      } finally {
        await c.end();
      }
      // Files: read back a sample from the backup store and check size (and SHA-256 when unencrypted).
      const { rows: sample } = await this.servicePool.query<{
        storage_key: string;
        backup_driver: string;
        backup_key: string;
        blob_size: string;
        checksum_sha256: string;
        encrypted: boolean;
      }>(
        `select o.storage_key, b.backup_driver, b.backup_key, b.size as blob_size, o.checksum_sha256, o.encrypted
         from lorz.backup_objects o join lorz.backup_blobs b on b.driver = o.driver and b.storage_key = o.storage_key
         where o.backup_id = $1 order by random() limit 20`,
        [id],
      );
      for (const f of sample) {
        result.files.checked++;
        try {
          const store = this.drivers.get(f.backup_driver);
          if (!store) throw new Error("backup driver missing");
          const h = createHash("sha256");
          let size = 0;
          for await (const chunk of await store.get(f.backup_key)) {
            size += (chunk as Buffer).length;
            h.update(chunk as Buffer);
          }
          if (size !== Number(f.blob_size) || (!f.encrypted && h.digest("hex") !== f.checksum_sha256))
            throw new Error("size or checksum differs");
        } catch {
          result.files.failed.push(f.storage_key);
        }
      }
      const filesMissing = row.files?.missing ?? 0;
      result.ok = result.mismatches.length === 0 && result.files.failed.length === 0 && filesMissing === 0;
      if (filesMissing) result.error = `${filesMissing} file(s) could not be backed up`;
    } catch (err) {
      result.error = (err as Error).message.slice(0, 1000);
    } finally {
      if (created)
        await this.adminQuery(`drop database if exists ${quoteIdent(name)} with (force)`).catch(
          () => undefined,
        );
      if (fetched) await rm(fetched.dir, { recursive: true, force: true });
    }
    result.durationMs = Date.now() - started;
    await this.servicePool.query(
      "update lorz.backups set restore_test = $2, restore_tested_at = now() where id = $1",
      [id, JSON.stringify(result)],
    );
    await this.audit("backup.restore_tested", id, actorId, {
      ok: result.ok,
      mismatches: result.mismatches.length,
    });
    if (!result.ok) this.logger.error({ backup: id, result }, "backup restore test failed");
    return result;
  }

  /** Validate server-generated SQL against a disposable restore of a verified backup.
   * Only callers that generate SQL from trusted structured operations may use this method.
   * No arbitrary SQL from a remote client must be passed here.
   */
  async withValidationDatabase<T>(id: string, validate: (target: URL) => Promise<T>): Promise<T> {
    const row = await this.get(id);
    const name = `lorz_validation_${randomBytes(8).toString("hex")}`;
    const target = new URL(this.settings.databaseUrl);
    target.pathname = `/${name}`;
    let created = false;
    let fetched: { dir: string; dump: string } | null = null;
    try {
      fetched = await this.fetch(row);
      await this.adminQuery(`create database ${quoteIdent(name)}`);
      created = true;
      await run(
        this.settings.pgRestore,
        ["--no-password", "--exit-on-error", "--single-transaction", `--dbname=${name}`, fetched.dump],
        libpqEnv(target.toString()),
        this.settings.timeoutMs,
      );
      return await validate(target);
    } finally {
      try {
        if (created) await this.adminQuery(`drop database ${quoteIdent(name)} with (force)`);
      } finally {
        if (fetched) await rm(fetched.dir, { recursive: true, force: true });
      }
    }
  }

  async validateSchemaChange(id: string, sql: string, ownerRole: string): Promise<{ valid: true }> {
    return this.withValidationDatabase(id, async (target) => {
      const c = new pg.Client({
        connectionString: target.toString(),
        application_name: "lorzobase-migration-validation",
        statement_timeout: 60_000,
      });
      await c.connect();
      try {
        await c.query("begin");
        await c.query(`set local role ${quoteIdent(ownerRole)}`);
        await c.query("set local lock_timeout = '10s'");
        await c.query(sql);
        return { valid: true };
      } finally {
        await c.query("rollback").catch(() => undefined);
        await c.end();
      }
    });
  }

  /** Recover into a NEW, disconnected database. No client-supplied DB identifiers or credentials. */
  async restoreRecovery(id: string, actorId: string): Promise<{ database: string; storageRestored: false }> {
    const row = await this.get(id);
    const name = `lorz_recovery_${randomBytes(8).toString("hex")}`;
    const target = new URL(this.settings.databaseUrl);
    target.pathname = `/${name}`;
    let created = false;
    let fetched: { dir: string; dump: string } | null = null;
    try {
      fetched = await this.fetch(row);
      await this.adminQuery(`create database ${quoteIdent(name)} allow_connections false`);
      created = true;
      await this.adminQuery(`revoke connect on database ${quoteIdent(name)} from public`);
      await this.adminQuery(`alter database ${quoteIdent(name)} allow_connections true`);
      await run(
        this.settings.pgRestore,
        ["--no-password", "--exit-on-error", "--single-transaction", `--dbname=${name}`, fetched.dump],
        libpqEnv(target.toString()),
        this.settings.timeoutMs,
      );
      await this.adminQuery(`alter database ${quoteIdent(name)} allow_connections false`);
      await this.audit("backup.recovery_created", id, actorId, { database: name });
      return { database: name, storageRestored: false };
    } catch {
      if (created)
        await this.adminQuery(`drop database ${quoteIdent(name)} with (force)`).catch(() => undefined);
      throw new LorzError("INTERNAL", "recovery failed; no live database was overwritten");
    } finally {
      if (fetched) await rm(fetched.dir, { recursive: true, force: true });
    }
  }

  /** Restore test of the newest successful backup (scheduled job). */
  async testLatest(): Promise<RestoreTestResult | null> {
    const { rows } = await this.servicePool.query<{ id: string }>(
      "select id from lorz.backups where status = 'ok' order by started_at desc limit 1",
    );
    return rows[0] ? this.testRestore(rows[0].id) : null;
  }

  /**
   * Copies the backed-up files of a backup back into storage where they are missing –
   * after `restore` of the database, so its objects find their blobs again.
   */
  async restoreFiles(id: string): Promise<{ restored: number; present: number; failed: string[] }> {
    const { rows } = await this.servicePool.query<{
      driver: string;
      storage_key: string;
      backup_driver: string;
      backup_key: string;
    }>(
      `select o.driver, o.storage_key, b.backup_driver, b.backup_key from lorz.backup_objects o
       join lorz.backup_blobs b on b.driver = o.driver and b.storage_key = o.storage_key where o.backup_id = $1`,
      [id],
    );
    const out = { restored: 0, present: 0, failed: [] as string[] };
    const dir = await this.workDir();
    try {
      for (const r of rows) {
        const live = this.drivers.get(r.driver);
        const store = this.drivers.get(r.backup_driver);
        if (!live || !store) {
          out.failed.push(r.storage_key);
          continue;
        }
        try {
          (await live.get(r.storage_key, { start: 0, end: 0 })).destroy();
          out.present++;
          continue;
        } catch {
          /* missing: restore it */
        }
        const tmp = join(dir, "blob");
        try {
          await pipeline(await store.get(r.backup_key), createWriteStream(tmp, { mode: 0o600 }));
          await live.put(r.storage_key, {
            path: tmp,
            size: (await stat(tmp)).size,
            contentType: "application/octet-stream",
          });
          out.restored++;
        } catch {
          out.failed.push(r.storage_key);
        } finally {
          await rm(tmp, { force: true });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return out;
  }

  private async adminQuery(sql: string): Promise<void> {
    const c = new pg.Client({
      connectionString: this.settings.databaseUrl,
      application_name: "lorzobase-backup",
    });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }

  /** Keeps the newest `keep` successful backups; removes older blobs and failed entries older than 30 days. */
  async prune(): Promise<number> {
    const { rows } = await this.servicePool.query<{ id: string; driver: string; storage_key: string | null }>(
      `select id, driver, storage_key from lorz.backups where status = 'ok'
       order by started_at desc offset $1`,
      [this.settings.keep],
    );
    let removed = 0;
    for (const r of rows) {
      try {
        if (r.storage_key) {
          await this.drivers.get(r.driver)?.delete(r.storage_key);
          await this.drivers.get(r.driver)?.delete(recoveryKeyFor(r.storage_key));
        }
        await this.servicePool.query("delete from lorz.backups where id = $1", [r.id]);
        removed++;
      } catch (err) {
        this.logger.error({ backup: r.id, err }, "failed to remove old backup");
      }
    }
    await this.servicePool.query(
      "delete from lorz.backups where status = 'failed' and started_at < now() - interval '30 days'",
    );
    // File blobs that no remaining backup lists anymore.
    const { rows: orphans } = await this.servicePool.query<{
      driver: string;
      storage_key: string;
      backup_driver: string;
      backup_key: string;
    }>(
      `select driver, storage_key, backup_driver, backup_key from lorz.backup_blobs b
       where not exists (select 1 from lorz.backup_objects o where o.driver = b.driver and o.storage_key = b.storage_key)
       limit 5000`,
    );
    for (const o of orphans) {
      try {
        await this.drivers.get(o.backup_driver)?.delete(o.backup_key);
        await this.servicePool.query("delete from lorz.backup_blobs where driver = $1 and storage_key = $2", [
          o.driver,
          o.storage_key,
        ]);
      } catch (err) {
        this.logger.error({ key: o.backup_key, err }, "failed to remove backup blob");
      }
    }
    return removed;
  }

  private audit(action: string, id: string, actorId: string | null, metadata: Record<string, unknown>) {
    return withServiceTransaction(this.servicePool, (db) =>
      auditAs(db, {
        actorType: actorId ? "platform_admin" : "system",
        actorId,
        action,
        targetType: "backup",
        targetId: id,
        metadata,
      }),
    ).catch((err) => this.logger.error({ err, action }, "audit write failed"));
  }
}
