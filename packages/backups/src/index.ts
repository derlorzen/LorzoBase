import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { auditAs } from "@lorzobase/audit";
import { type Logger, LorzError } from "@lorzobase/core";
import { withServiceTransaction } from "@lorzobase/database";
import type { KeyRing } from "@lorzobase/secrets";
import type { StorageDriver } from "@lorzobase/storage";
import type pg from "pg";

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
  if (ssl) env.PGSSLMODE = ssl;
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
    const { rows } = await this.servicePool.query<{ id: string }>(
      "insert into lorz.backups (trigger, driver) values ($1, $2) returning id",
      [trigger, this.settings.driver],
    );
    const id = (rows[0] as { id: string }).id;
    const dir = await this.workDir();
    const dump = join(dir, "db.dump");
    try {
      const env = libpqEnv(this.settings.databaseUrl);
      await run(
        this.settings.pgDump,
        ["--format=custom", "--compress=6", "--no-password", `--file=${dump}`],
        env,
        this.settings.timeoutMs,
      );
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
      await this.servicePool.query(
        `update lorz.backups set status = 'ok', storage_key = $2, size = $3, checksum_sha256 = $4, encryption = $5,
           pg_version = $6, entries = $7, finished_at = now(), verified_at = now() where id = $1`,
        [id, key, size, checksum, encryption ? JSON.stringify(encryption) : null, version, entries],
      );
      await this.audit("backup.created", id, actorId, { size, entries, trigger });
      this.logger.info({ backup: id, size, entries }, "database backup created");
      await this.prune();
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
      await rm(dir, { recursive: true, force: true });
    }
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
        if (r.storage_key) await this.drivers.get(r.driver)?.delete(r.storage_key);
        await this.servicePool.query("delete from lorz.backups where id = $1", [r.id]);
        removed++;
      } catch (err) {
        this.logger.error({ backup: r.id, err }, "failed to remove old backup");
      }
    }
    await this.servicePool.query(
      "delete from lorz.backups where status = 'failed' and started_at < now() - interval '30 days'",
    );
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
