import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open as openFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { audit } from "@lorzobase/audit";
import { type Logger, LorzError, type Principal } from "@lorzobase/core";
import { mapPgError, type Pools, withContext, withServiceTransaction } from "@lorzobase/database";
import type { KeyRing } from "@lorzobase/secrets";
import type pg from "pg";
import type { StorageDriver } from "./drivers/types";
import { mimeAllowed, resolveMime, sniffMime } from "./mime";
import { normalizeObjectPath } from "./paths";
import { clamScan } from "./scan";

export interface Bucket {
  id: string;
  name: string;
  driver: string;
  public: boolean;
  tenant_scoped: boolean;
  encrypted: boolean;
  max_file_size: string;
  allowed_mime_types: string[];
  retention_days: number | null;
}

export interface ObjectRow {
  id: string;
  bucket_id: string;
  tenant_id: string | null;
  owner_id: string | null;
  path: string;
  storage_key: string;
  driver: string;
  size: string;
  mime_type: string;
  checksum_sha256: string;
  metadata: Record<string, unknown>;
  encryption: { kekId: string; dek: string; iv: string; tag: string } | null;
  created_at: Date;
  updated_at: Date;
}

export interface StorageSettings {
  tmpDir?: string;
  /** Default per-tenant quota in bytes (0 = unlimited); tenants.limits.storage_bytes overrides. */
  defaultTenantQuota: number;
  signingSecret: Buffer;
  clamav?: { host: string; port: number } | undefined;
  /** Absolute upper bound for any upload. */
  hardMaxBytes: number;
}

export interface UploadInput {
  principal: Principal;
  bucket: string;
  tenantId: string | null;
  path: string;
  body: Readable;
  declaredType?: string | undefined;
  upsert?: boolean;
  metadata?: Record<string, unknown>;
}

const COLS = `o.id, o.bucket_id, o.tenant_id, o.owner_id, o.path, o.storage_key, o.driver, o.size, o.mime_type,
  o.checksum_sha256, o.metadata, o.encryption, o.created_at, o.updated_at`;

export class StorageService {
  constructor(
    private readonly pools: Pools,
    private readonly drivers: Map<string, StorageDriver>,
    private readonly settings: StorageSettings,
    private readonly logger: Logger,
    private readonly keyring: KeyRing | null,
  ) {}

  apiPool(): pg.Pool {
    return this.pools.get("api");
  }

  driverNames(): string[] {
    return [...this.drivers.keys()];
  }

  private driver(name: string): StorageDriver {
    const d = this.drivers.get(name);
    if (!d) throw new LorzError("SERVICE_UNAVAILABLE", `storage driver "${name}" is not configured`);
    return d;
  }

  // ---------------------------------------------------------------- buckets
  async createBucket(b: {
    name: string;
    driver: string;
    public: boolean;
    tenantScoped: boolean;
    encrypted: boolean;
    maxFileSize: number;
    allowedMimeTypes: string[];
    retentionDays: number | null;
  }): Promise<Bucket> {
    this.driver(b.driver);
    if (["sign", "list", "public", "authenticated", "info", "upload", "move", "copy"].includes(b.name)) {
      throw new LorzError("VALIDATION_FAILED", `"${b.name}" is reserved (Supabase storage path segment)`);
    }
    if (b.encrypted && !this.keyring)
      throw new LorzError("VALIDATION_FAILED", "encrypted buckets require LORZ_MASTER_KEYS");
    if (b.encrypted && b.public)
      throw new LorzError("VALIDATION_FAILED", "a bucket cannot be both public and encrypted");
    if (b.maxFileSize > this.settings.hardMaxBytes) {
      throw new LorzError(
        "VALIDATION_FAILED",
        `maxFileSize exceeds the server limit of ${this.settings.hardMaxBytes} bytes`,
      );
    }
    try {
      const { rows } = await this.pools.get("service").query<Bucket>(
        `insert into lorz.storage_buckets (name, driver, public, tenant_scoped, encrypted, max_file_size, allowed_mime_types, retention_days)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
        [
          b.name,
          b.driver,
          b.public,
          b.tenantScoped,
          b.encrypted,
          b.maxFileSize,
          b.allowedMimeTypes,
          b.retentionDays,
        ],
      );
      return rows[0] as Bucket;
    } catch (err) {
      throw mapPgError(err) ?? err;
    }
  }

  async listBuckets(): Promise<(Bucket & { objects: string; bytes: string })[]> {
    const { rows } = await this.pools.get("service").query<Bucket & { objects: string; bytes: string }>(
      `select b.*, count(o.id) as objects, coalesce(sum(o.size), 0) as bytes
       from lorz.storage_buckets b left join lorz.storage_objects o on o.bucket_id = b.id
       group by b.id order by b.name`,
    );
    return rows;
  }

  async deleteBucket(name: string): Promise<void> {
    const { rows } = await this.pools
      .get("service")
      .query<{ n: string }>(
        "select count(*) as n from lorz.storage_objects o join lorz.storage_buckets b on b.id = o.bucket_id where b.name = $1",
        [name],
      );
    if (Number(rows[0]?.n ?? 0) > 0) throw new LorzError("CONFLICT", "bucket is not empty");
    const res = await this.pools
      .get("service")
      .query("delete from lorz.storage_buckets where name = $1", [name]);
    if (!res.rowCount) throw new LorzError("NOT_FOUND", "bucket not found");
  }

  async bucket(name: string): Promise<Bucket> {
    const { rows } = await this.pools
      .get("service")
      .query<Bucket>("select * from lorz.storage_buckets where name = $1", [name]);
    if (!rows[0]) throw new LorzError("NOT_FOUND", "bucket not found");
    return rows[0];
  }

  private checkScope(bucket: Bucket, tenantId: string | null): void {
    if (bucket.tenant_scoped && !tenantId)
      throw new LorzError("TENANT_REQUIRED", "this bucket stores tenant files: send X-Lorz-Tenant");
    if (!bucket.tenant_scoped && tenantId)
      throw new LorzError("BAD_REQUEST", "this bucket is not tenant-scoped");
  }

  // ---------------------------------------------------------------- upload
  /**
   * Streams the body to a temp file, enforcing the size limit and computing SHA-256 + magic bytes.
   * On overflow the rest of the body is discarded (not destroyed), so the client receives a
   * proper 413 response instead of a connection reset.
   */
  private async receive(body: Readable, limit: number) {
    const dir = this.settings.tmpDir ?? join(tmpdir(), "lorz-uploads");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, randomUUID());
    const hash = createHash("sha256");
    const out = createWriteStream(tmp, { mode: 0o600 });
    let size = 0;
    let head = Buffer.alloc(0);
    try {
      await new Promise<void>((resolve, reject) => {
        let failed = false;
        const fail = (err: Error) => {
          if (failed) return;
          failed = true;
          body.removeAllListeners("data");
          body.on("data", () => undefined); // drain and discard
          body.resume();
          out.destroy();
          reject(err);
        };
        body.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) return fail(new LorzError("PAYLOAD_TOO_LARGE", `file exceeds ${limit} bytes`));
          if (head.length < 4100) head = Buffer.concat([head, chunk.subarray(0, 4100 - head.length)]);
          hash.update(chunk);
          if (!out.write(chunk)) {
            body.pause();
            out.once("drain", () => body.resume());
          }
        });
        body.on("end", () => {
          if (failed) return;
          out.end(() => resolve());
        });
        body.on("error", (err) => fail(err));
        out.on("error", (err) => fail(err));
      });
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    return { tmp, size, sha256: hash.digest("hex"), head };
  }

  private async encryptFile(src: string, aad: string) {
    if (!this.keyring) throw new LorzError("SERVICE_UNAVAILABLE", "encryption keys are not configured");
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dek, iv);
    cipher.setAAD(Buffer.from(aad));
    const out = `${src}.enc`;
    await pipeline(createReadStream(src), cipher, createWriteStream(out, { mode: 0o600 }));
    const wrapped = this.keyring.wrap(dek, aad);
    dek.fill(0);
    return {
      path: out,
      info: {
        kekId: wrapped.kekId,
        dek: wrapped.blob.toString("base64"),
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
      },
    };
  }

  async upload(input: UploadInput): Promise<ObjectRow> {
    return this.store(input, null);
  }

  /**
   * Administrative import (migration tools, CLI only – never exposed over HTTP): stores an
   * object on behalf of `ownerId` without a session, permission check or quota limit.
   * MIME checks, malware scan, encryption and audit still apply.
   */
  async importObject(input: Omit<UploadInput, "principal"> & { ownerId: string | null }): Promise<ObjectRow> {
    return this.store({ ...input, principal: { type: "anonymous" } }, { ownerId: input.ownerId });
  }

  /** Administrative lookup for import tools (service context, no RLS). */
  async importedObject(
    bucketName: string,
    tenantId: string | null,
    rawPath: string,
  ): Promise<{ size: string; checksum_sha256: string } | null> {
    const { rows } = await this.pools.get("service").query<{ size: string; checksum_sha256: string }>(
      `select o.size, o.checksum_sha256 from lorz.storage_objects o join lorz.storage_buckets b on b.id = o.bucket_id
       where b.name = $1 and o.tenant_id is not distinct from $2 and o.path = $3`,
      [bucketName, tenantId, normalizeObjectPath(rawPath)],
    );
    return rows[0] ?? null;
  }

  private async store(input: UploadInput, imp: { ownerId: string | null } | null): Promise<ObjectRow> {
    const bucket = await this.bucket(input.bucket);
    this.checkScope(bucket, input.tenantId);
    if (!imp && input.principal.type === "anonymous")
      throw new LorzError("UNAUTHENTICATED", "authentication required");
    const ownerId = imp ? imp.ownerId : input.principal.type === "user" ? input.principal.userId : null;
    if (!bucket.tenant_scoped && !ownerId)
      throw new LorzError("FORBIDDEN", "personal buckets require a user session");
    const path = normalizeObjectPath(input.path);
    const ctx = { principal: input.principal, tenantId: input.tenantId };
    const run = <T>(fn: (db: pg.PoolClient) => Promise<T>) =>
      imp
        ? withServiceTransaction(this.pools.get("service"), fn)
        : withContext(this.pools.get("api"), ctx, fn);

    // Fail fast before receiving bytes: caller must be allowed to write.
    if (!imp && input.tenantId) {
      await withContext(this.pools.get("api"), ctx, async (db) => {
        const { rows } = await db.query<{ ok: boolean }>(
          "select lorz.has_permission($1, 'storage.write') as ok",
          [input.tenantId],
        );
        if (!rows[0]?.ok) throw new LorzError("FORBIDDEN", 'missing permission "storage.write"');
      });
    }

    const limit = Math.min(Number(bucket.max_file_size), this.settings.hardMaxBytes);
    const file = await this.receive(input.body, limit);
    const cleanup: string[] = [file.tmp];
    const key = `${bucket.name}/${input.tenantId ?? `u-${ownerId}`.slice(0, 64)}/${randomUUID()}`;
    const driver = this.driver(bucket.driver);
    let stored = false;
    try {
      const mime = resolveMime(sniffMime(file.head), input.declaredType);
      if (!mimeAllowed(mime, bucket.allowed_mime_types)) {
        throw new LorzError("VALIDATION_FAILED", `file type ${mime} is not allowed in this bucket`, {
          code: "mime_not_allowed",
          mime,
        });
      }
      if (this.settings.clamav) {
        const r = await clamScan(file.tmp, this.settings.clamav.host, this.settings.clamav.port);
        if (!r.clean) {
          this.logger.warn(
            { bucket: bucket.name, signature: r.signature },
            "upload rejected by malware scan",
          );
          throw new LorzError("VALIDATION_FAILED", "file rejected by malware scan", {
            code: "malware_detected",
          });
        }
      }
      let source = file.tmp;
      let encryption: Record<string, string> | null = null;
      if (bucket.encrypted) {
        const enc = await this.encryptFile(file.tmp, key);
        cleanup.push(enc.path);
        source = enc.path;
        encryption = enc.info;
      }
      await driver.put(key, {
        path: source,
        size: file.size,
        contentType: bucket.encrypted ? "application/octet-stream" : mime,
      });
      stored = true;

      const quota = imp ? 0 : await this.quotaFor(input.tenantId);
      const row = await run(async (db) => {
        const existing = await db.query<{ size: string }>(
          "select size from lorz.storage_objects where bucket_id = $1 and tenant_id is not distinct from $2 and path = $3 for update",
          [bucket.id, input.tenantId, path],
        );
        if (existing.rowCount && !input.upsert)
          throw new LorzError("ALREADY_EXISTS", "object exists; use upsert to replace it");
        const replacedBytes = Number(existing.rows[0]?.size ?? 0);
        if (input.tenantId)
          await db.query("select lorz.storage_reserve($1, $2, $3)", [
            input.tenantId,
            file.size - replacedBytes,
            quota,
          ]);
        const params = [
          bucket.id,
          input.tenantId,
          ownerId,
          path,
          key,
          bucket.driver,
          file.size,
          mime,
          file.sha256,
          JSON.stringify(input.metadata ?? {}),
          encryption ? JSON.stringify(encryption) : null,
          bucket.retention_days,
        ];
        const insert = `insert into lorz.storage_objects as o (bucket_id, tenant_id, owner_id, path, storage_key, driver, size, mime_type,
            checksum_sha256, metadata, encryption, expires_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb, case when $12::int is null then null else now() + make_interval(days => $12::int) end)`;
        if (existing.rowCount) {
          // Replacing deletes the old row (its blob goes to GC) and inserts the new version.
          await db.query(
            "delete from lorz.storage_objects where bucket_id = $1 and tenant_id is not distinct from $2 and path = $3",
            [bucket.id, input.tenantId, path],
          );
        }
        const { rows } = await db.query<ObjectRow>(`${insert} returning ${COLS}`, params);
        await audit(db, {
          action: imp ? "storage.object.imported" : "storage.object.uploaded",
          targetType: "storage_object",
          targetId: (rows[0] as ObjectRow).id,
          tenantId: input.tenantId,
          metadata: { bucket: bucket.name, size: file.size, mime },
        });
        return rows[0] as ObjectRow;
      });
      return row;
    } catch (err) {
      if (stored)
        await driver
          .delete(key)
          .catch((e) => this.logger.error({ err: e, key }, "failed to remove orphaned blob"));
      const mapped = mapPgError(err);
      if (mapped?.code === "ALREADY_EXISTS")
        throw new LorzError("ALREADY_EXISTS", "object exists; use upsert to replace it");
      if ((err as { hint?: string }).hint === "quota_exceeded") {
        throw new LorzError("PAYLOAD_TOO_LARGE", "storage quota exceeded", { code: "quota_exceeded" });
      }
      throw mapped ?? err;
    } finally {
      await Promise.all(cleanup.map((p) => rm(p, { force: true })));
    }
  }

  private async quotaFor(tenantId: string | null): Promise<number> {
    if (!tenantId) return 0;
    const { rows } = await this.pools
      .get("service")
      .query<{ q: string | null }>("select limits->>'storage_bytes' as q from lorz.tenants where id = $1", [
        tenantId,
      ]);
    const q = rows[0]?.q;
    return q !== null && q !== undefined && /^\d+$/.test(q) ? Number(q) : this.settings.defaultTenantQuota;
  }

  // ---------------------------------------------------------------- read
  /** Looks up an object with the caller's identity (RLS decides). */
  async find(
    principal: Principal,
    bucketName: string,
    tenantId: string | null,
    rawPath: string,
  ): Promise<ObjectRow> {
    const bucket = await this.bucket(bucketName);
    this.checkScope(bucket, tenantId);
    const path = normalizeObjectPath(rawPath);
    if (principal.type === "anonymous") throw new LorzError("UNAUTHENTICATED", "authentication required");
    const row = await withContext(this.pools.get("api"), { principal, tenantId }, async (db) => {
      const { rows } = await db.query<ObjectRow>(
        `select ${COLS} from lorz.storage_objects o where o.bucket_id = $1 and o.tenant_id is not distinct from $2 and o.path = $3`,
        [bucket.id, tenantId, path],
      );
      return rows[0];
    });
    if (!row) throw new LorzError("NOT_FOUND", "object not found");
    return row;
  }

  /** Public buckets only; no identity needed. */
  async findPublic(bucketName: string, tenantId: string | null, rawPath: string): Promise<ObjectRow> {
    const bucket = await this.bucket(bucketName);
    if (!bucket.public) throw new LorzError("NOT_FOUND", "object not found");
    const path = normalizeObjectPath(rawPath);
    const { rows } = await this.pools
      .get("service")
      .query<ObjectRow>(
        `select ${COLS} from lorz.storage_objects o where o.bucket_id = $1 and o.tenant_id is not distinct from $2 and o.path = $3`,
        [bucket.id, tenantId, path],
      );
    if (!rows[0]) throw new LorzError("NOT_FOUND", "object not found");
    return rows[0];
  }

  async findById(id: string): Promise<ObjectRow | null> {
    const { rows } = await this.pools
      .get("service")
      .query<ObjectRow>(`select ${COLS} from lorz.storage_objects o where o.id = $1`, [id]);
    return rows[0] ?? null;
  }

  /** Opens the blob; transparently decrypts encrypted objects (no range support for those). */
  async open(row: ObjectRow, range?: { start: number; end: number }): Promise<Readable> {
    const driver = this.driver(row.driver);
    if (!row.encryption) return driver.get(row.storage_key, range);
    if (!this.keyring) throw new LorzError("SERVICE_UNAVAILABLE", "encryption keys are not configured");
    const e = row.encryption;
    const dek = this.keyring.unwrap({ kekId: e.kekId, blob: Buffer.from(e.dek, "base64") }, row.storage_key);
    const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(e.iv, "base64"));
    dek.fill(0);
    decipher.setAAD(Buffer.from(row.storage_key));
    decipher.setAuthTag(Buffer.from(e.tag, "base64"));
    const out = new PassThrough();
    const src = await driver.get(row.storage_key);
    pipeline(src, decipher, out).catch((err) => {
      this.logger.error({ err, object: row.id }, "decryption failed (tampered or wrong key)");
      out.destroy(err);
    });
    return out;
  }

  async list(
    principal: Principal,
    bucketName: string,
    tenantId: string | null,
    prefix: string,
    limit: number,
    after: string | null,
  ) {
    const bucket = await this.bucket(bucketName);
    this.checkScope(bucket, tenantId);
    return withContext(this.pools.get("api"), { principal, tenantId }, async (db) => {
      const { rows } = await db.query<ObjectRow>(
        `select ${COLS} from lorz.storage_objects o
         where o.bucket_id = $1 and o.tenant_id is not distinct from $2 and o.path like $3 and ($4::text is null or o.path > $4)
         order by o.path limit $5`,
        [bucket.id, tenantId, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, after, limit + 1],
      );
      return rows;
    });
  }

  async remove(
    principal: Principal,
    bucketName: string,
    tenantId: string | null,
    rawPath: string,
  ): Promise<void> {
    const row = await this.find(principal, bucketName, tenantId, rawPath);
    await withContext(this.pools.get("api"), { principal, tenantId }, async (db) => {
      const res = await db.query("delete from lorz.storage_objects where id = $1", [row.id]);
      if (!res.rowCount) throw new LorzError("FORBIDDEN", 'missing permission "storage.write"');
      await audit(db, {
        action: "storage.object.deleted",
        targetType: "storage_object",
        targetId: row.id,
        tenantId,
      });
    });
  }

  async usage(tenantId: string): Promise<{ bytes: number; objects: number; quota: number }> {
    const { rows } = await this.pools
      .get("service")
      .query<{ b: string; n: string }>(
        "select coalesce(sum(size),0) as b, count(*) as n from lorz.storage_objects where tenant_id = $1",
        [tenantId],
      );
    return {
      bytes: Number(rows[0]?.b ?? 0),
      objects: Number(rows[0]?.n ?? 0),
      quota: await this.quotaFor(tenantId),
    };
  }

  // ---------------------------------------------------------------- signed URLs
  sign(objectId: string, expiresInSeconds: number, download: boolean): string {
    const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const payload = `${objectId}.${exp}.${download ? 1 : 0}`;
    const mac = createHmac("sha256", this.settings.signingSecret).update(payload).digest("base64url");
    return `${Buffer.from(payload).toString("base64url")}.${mac}`;
  }

  verify(token: string): { objectId: string; download: boolean } {
    const [p, mac] = token.split(".");
    if (!p || !mac) throw new LorzError("FORBIDDEN", "invalid link");
    const payload = Buffer.from(p, "base64url").toString("utf8");
    const expected = createHmac("sha256", this.settings.signingSecret).update(payload).digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      throw new LorzError("FORBIDDEN", "invalid link");
    const [objectId, exp, dl] = payload.split(".");
    if (!objectId || Number(exp) < Date.now() / 1000) throw new LorzError("GONE", "link expired");
    return { objectId, download: dl === "1" };
  }

  // ---------------------------------------------------------------- maintenance
  /** Deletes expired objects (retention) and removes blobs queued for garbage collection. */
  async maintain(batch = 200): Promise<{ expired: number; collected: number; failed: number }> {
    const svc = this.pools.get("service");
    const expired =
      (
        await svc.query(
          "delete from lorz.storage_objects where id in (select id from lorz.storage_objects where expires_at < now() limit $1)",
          [batch],
        )
      ).rowCount ?? 0;
    let collected = 0;
    let failed = 0;
    await withServiceTransaction(svc, async (db: pg.PoolClient) => {
      const { rows } = await db.query<{ id: string; driver: string; storage_key: string }>(
        "select id, driver, storage_key from lorz.storage_gc where attempts < 10 order by id limit $1 for update skip locked",
        [batch],
      );
      for (const r of rows) {
        try {
          await this.driver(r.driver).delete(r.storage_key);
          await db.query("delete from lorz.storage_gc where id = $1", [r.id]);
          collected++;
        } catch (err) {
          failed++;
          await db.query(
            "update lorz.storage_gc set attempts = attempts + 1, last_error = $2 where id = $1",
            [r.id, (err as Error).message.slice(0, 300)],
          );
        }
      }
    });
    return { expired, collected, failed };
  }
}

/** Parses an HTTP Range header ("bytes=a-b") against a size. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return "invalid";
  return { start, end };
}

export async function fileHead(path: string, n = 4100): Promise<Buffer> {
  const fh = await openFile(path, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
