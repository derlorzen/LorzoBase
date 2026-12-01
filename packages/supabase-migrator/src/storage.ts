import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import type pg from "pg";
import { hasRelation } from "./source";

/** The subset of the LorzoBase StorageService the import needs. */
export interface StorageTarget {
  bucket(name: string): Promise<{ id: string; tenant_scoped: boolean }>;
  createBucket(b: {
    name: string;
    driver: string;
    public: boolean;
    tenantScoped: boolean;
    encrypted: boolean;
    maxFileSize: number;
    allowedMimeTypes: string[];
    retentionDays: number | null;
  }): Promise<unknown>;
  importObject(input: {
    bucket: string;
    tenantId: string | null;
    ownerId: string | null;
    path: string;
    body: Readable;
    declaredType?: string | undefined;
    upsert?: boolean;
    metadata?: Record<string, unknown>;
  }): Promise<{ size: string; checksum_sha256: string }>;
  importedObject(bucket: string, tenantId: string | null, path: string): Promise<{ size: string } | null>;
  /** Supabase storage policies decide access (module supabase-db); false when unavailable. */
  useSupabasePolicies?(bucket: string): Promise<boolean>;
}

/** Downloads one object from the Supabase Storage API. */
export type ObjectFetcher = (bucket: string, name: string) => Promise<Response>;

/** Fetcher for the Supabase Storage REST API using the service-role (secret) key. */
export function supabaseFetcher(apiUrl: string, serviceKey: string): ObjectFetcher {
  const base = apiUrl.replace(/\/+$/, "");
  return (bucket, name) =>
    fetch(
      `${base}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${name.split("/").map(encodeURIComponent).join("/")}`,
      {
        headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
      },
    );
}

export interface ObjectResult {
  bucket: string;
  name: string;
  status: "copied" | "already-present" | "skipped" | "failed";
  bytes: number;
  detail?: string;
}

export interface StorageCopyResult {
  /** `policies`: access follows the migrated Supabase storage policies (module supabase-db). */
  buckets: { name: string; created: boolean; policies: boolean }[];
  objects: ObjectResult[];
  ok: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Copies Supabase Storage buckets and objects into LorzoBase storage.
 *
 * - Bucket and object lists come from the read-only source database; bytes come from
 *   the Storage API (Supabase keeps blobs in S3, not in Postgres).
 * - `layout: "personal"` keeps `storage.objects.owner` as owner (users must be imported
 *   first); `layout: "tenant"` takes the first path segment as tenant id (e.g.
 *   `<household_id>/photo.jpg`) – that tenant must exist in LorzoBase. Objects uploaded by the
 *   service role have no owner: in public buckets they are imported without owner (served
 *   via the public URL, as before); in private buckets only with `allowOwnerless`, because
 *   their access in Supabase came from storage policies.
 * - Every object is verified: the SHA-256 computed while downloading must match the
 *   checksum LorzoBase stored, and the size must match Supabase's metadata.
 * - Resumable: objects already present with the same size are skipped.
 */
export async function copyStorage(
  source: pg.ClientBase,
  target: StorageTarget,
  fetcher: ObjectFetcher,
  opts: {
    driver: string;
    layout: "personal" | "tenant";
    /** Import ownerless objects of private buckets too (public buckets always import them). */
    allowOwnerless?: boolean;
    buckets?: string[];
    maxFileSize?: number;
    onObject?: (r: ObjectResult) => void;
  },
): Promise<StorageCopyResult> {
  const res: StorageCopyResult = { buckets: [], objects: [], ok: true };
  if (!(await hasRelation(source, "storage.buckets"))) return res;
  // storage.objects has RLS in Supabase: a user without BYPASSRLS would list only some objects.
  const hidden = (
    await source.query<{ hidden: boolean }>(
      `select c.relrowsecurity and not ((select rolsuper or rolbypassrls from pg_roles where rolname = current_user)
         or (pg_has_role(current_user, c.relowner, 'USAGE') and not c.relforcerowsecurity)) as hidden
       from pg_class c where c.oid = 'storage.objects'::regclass`,
    )
  ).rows[0]?.hidden;
  if (hidden)
    throw new Error(
      "row level security hides storage objects from the source user – connect as postgres or a role with BYPASSRLS",
    );
  const buckets = (
    await source.query<{ id: string; public: boolean; limit: string | null; mime: string[] | null }>(
      "select id, public, file_size_limit::text as limit, allowed_mime_types as mime from storage.buckets order by id",
    )
  ).rows.filter((b) => !opts.buckets || opts.buckets.includes(b.id));

  for (const b of buckets) {
    let created = false;
    try {
      await target.bucket(b.id);
    } catch {
      await target.createBucket({
        name: b.id,
        driver: opts.driver,
        public: b.public,
        tenantScoped: opts.layout === "tenant",
        encrypted: false,
        maxFileSize: Number(b.limit ?? opts.maxFileSize ?? 50 * 1024 * 1024),
        allowedMimeTypes: b.mime ?? [],
        retentionDays: null,
      });
      created = true;
    }
    // Personal layout + module supabase-db: the project's own storage policies keep deciding
    // (exactly like Supabase, where buckets without a matching policy are service-only).
    const policies =
      opts.layout === "personal" && target.useSupabasePolicies
        ? await target.useSupabasePolicies(b.id)
        : false;
    res.buckets.push({ name: b.id, created, policies });

    const objects = (
      await source.query<{
        name: string;
        owner: string | null;
        size: string | null;
        mime: string | null;
        meta: Record<string, unknown> | null;
      }>(
        `select name, coalesce(to_jsonb(o) ->> 'owner_id', to_jsonb(o) ->> 'owner') as owner,
                o.metadata ->> 'size' as size, o.metadata ->> 'mimetype' as mime, to_jsonb(o) -> 'user_metadata' as meta
         from storage.objects o
         where bucket_id = $1 and name is not null and name not like '%/.emptyFolderPlaceholder' order by name`,
        [b.id],
      )
    ).rows;

    for (const o of objects) {
      const report = (r: Omit<ObjectResult, "bucket" | "name">) => {
        const full = { bucket: b.id, name: o.name, ...r };
        res.objects.push(full);
        if (r.status === "failed") res.ok = false;
        opts.onObject?.(full);
      };
      let tenantId: string | null = null;
      let path = o.name;
      if (opts.layout === "tenant") {
        const [first, ...rest] = o.name.split("/");
        if (!first || !UUID.test(first) || !rest.length) {
          report({ status: "failed", bytes: 0, detail: "first path segment is not a tenant id" });
          continue;
        }
        tenantId = first.toLowerCase();
        path = rest.join("/");
      } else if ((!o.owner || !UUID.test(o.owner)) && !b.public && !opts.allowOwnerless) {
        report({
          status: "failed",
          bytes: 0,
          detail:
            "object has no owner (service-role upload) in a private bucket – its Supabase access came from storage policies LorzoBase does not replicate: use --layout tenant, assign an owner, or --allow-ownerless (server-side and signed-URL access only)",
        });
        continue;
      }
      const ownerId = o.owner && UUID.test(o.owner) ? o.owner : null;
      const expectedSize = o.size === null ? null : Number(o.size);

      const existing = await target.importedObject(b.id, tenantId, path);
      if (existing && expectedSize !== null && Number(existing.size) === expectedSize) {
        report({ status: "already-present", bytes: expectedSize });
        continue;
      }

      try {
        const resp = await fetcher(b.id, o.name);
        if (!resp.ok || !resp.body) throw new Error(`download failed: HTTP ${resp.status}`);
        const hash = createHash("sha256");
        let bytes = 0;
        // Hash in a Transform (not a "data" listener) so the stream stays paused until consumed.
        const body = Readable.fromWeb(resp.body as import("node:stream/web").ReadableStream).pipe(
          new Transform({
            transform(chunk: Buffer, _enc, cb) {
              bytes += chunk.length;
              hash.update(chunk);
              cb(null, chunk);
            },
          }),
        );
        const row = await target.importObject({
          bucket: b.id,
          tenantId,
          ownerId,
          path,
          body,
          declaredType: o.mime ?? undefined,
          upsert: Boolean(existing),
          metadata: o.meta ?? {},
        });
        const sha = hash.digest("hex");
        if (
          row.checksum_sha256 !== sha ||
          Number(row.size) !== bytes ||
          (expectedSize !== null && bytes !== expectedSize)
        ) {
          report({ status: "failed", bytes, detail: "verification failed (size or checksum)" });
          continue;
        }
        report({
          status: "copied",
          bytes,
          ...(opts.layout === "personal" && !ownerId
            ? {
                detail: b.public
                  ? "no owner (service-role upload): imported without owner, served via public URL"
                  : "no owner (service-role upload): imported without owner, reachable server-side and via signed URLs only",
              }
            : {}),
        });
      } catch (e) {
        report({ status: "failed", bytes: 0, detail: (e as Error).message });
      }
    }
  }
  return res;
}
