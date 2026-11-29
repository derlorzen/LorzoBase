import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { isLorzError, type Logger, LorzError, type Principal } from "@lorzobase/core";
import { requireAuthenticated } from "@lorzobase/http";
import { FileStore } from "@tus/file-store";
import { Server, type Upload } from "@tus/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { objectJson, requestTenant } from "./request";
import type { StorageService } from "./service";

/**
 * Resumable uploads (tus 1.0) with the official @tus/server.
 *
 * Chunks are staged in `<tmpDir>/tus`. When the last chunk arrives, the complete file goes
 * through the regular upload path (type check, quota, malware scan, encryption, target
 * driver) and the staged copy is removed. Every request is authenticated; an upload can only
 * be continued, inspected or cancelled by the principal that created it.
 *
 * Endpoints:
 *  - native   `/api/v1/storage/uploads` – metadata `bucket`, `path`, `contentType`; header X-Lorz-Tenant
 *  - Supabase `/storage/v1/upload/resumable` – metadata `bucketName`, `objectName`, `contentType`; header x-upsert
 */

const CTX_HEADER = "x-lorz-upload-ctx";
const EXPIRES_MS = 24 * 60 * 60 * 1000;

interface Ctx {
  principal: Principal;
  tenantId: string | null;
}

const ownerOf = (p: Principal) =>
  p.type === "user" ? `u:${p.userId}` : p.type === "api_key" ? `k:${p.keyId}` : "anonymous";

/** tus errors carry status_code/body; LorzErrors are mapped onto them. */
function tusError(err: unknown): { status_code: number; body: string } {
  if (isLorzError(err)) return { status_code: err.status, body: JSON.stringify(err.toJSON()) };
  return {
    status_code: 500,
    body: JSON.stringify({ error: { code: "INTERNAL", message: "upload failed" } }),
  };
}

export function registerResumableUploads(
  app: FastifyInstance,
  svc: StorageService,
  opts: { tmpDir: string; hardMaxBytes: number; logger: Logger; corsOrigins?: string[] },
): { deleteExpired: () => Promise<number> } {
  const directory = join(opts.tmpDir, "tus");
  const store = new FileStore({ directory, expirationPeriodInMilliseconds: EXPIRES_MS });
  // Request context (principal) handed from Fastify to the tus hooks via a server-set header.
  const contexts = new Map<string, Ctx>();
  const ctxOf = (req: { headers: Headers }): Ctx => {
    const id = req.headers.get(CTX_HEADER);
    const c = id ? contexts.get(id) : undefined;
    if (!c) throw new LorzError("UNAUTHENTICATED", "authentication required");
    return c;
  };

  const make = (path: string, compat: boolean) =>
    new Server({
      path,
      datastore: store,
      relativeLocation: true,
      // The responses bypass @fastify/cors, so the same origin list applies here (no "*").
      allowedOrigins: (origin) => (opts.corsOrigins ?? []).includes(origin),
      allowedCredentials: true,
      allowedHeaders: ["authorization", "apikey", "x-lorz-tenant", "x-upsert", "x-client-info"],
      maxSize: opts.hardMaxBytes,
      disableTerminationForFinishedUploads: true,
      // In-memory locker (default): a resumable upload must stay on one instance (sticky sessions).
      locker: undefined as never,
      async onUploadCreate(req, upload) {
        try {
          const c = ctxOf(req);
          const m = upload.metadata ?? {};
          const bucket = compat ? m.bucketName : m.bucket;
          const path = compat ? m.objectName : m.path;
          if (!bucket || !path) throw new LorzError("BAD_REQUEST", "metadata needs bucket and path");
          if (upload.size === undefined)
            throw new LorzError(
              "BAD_REQUEST",
              "Upload-Length is required (deferred length is not supported)",
            );
          const checked = await svc.assertResumable(c.principal, bucket, c.tenantId, path, upload.size);
          const upsert = compat ? req.headers.get("x-upsert") === "true" : m.upsert === "true";
          return {
            metadata: {
              ...m,
              lorz_bucket: bucket,
              lorz_path: checked.path,
              lorz_tenant: c.tenantId ?? "",
              lorz_owner: ownerOf(c.principal),
              lorz_upsert: upsert ? "1" : "0",
            },
          };
        } catch (err) {
          throw tusError(err);
        }
      },
      async onIncomingRequest(req, id) {
        if (req.method === "POST" || req.method === "OPTIONS") return;
        const c = ctxOf(req);
        let upload: Upload;
        try {
          upload = await store.getUpload(id);
        } catch {
          throw { status_code: 404, body: "upload not found" };
        }
        // Unknown and foreign uploads look the same (no hint that an id exists).
        if (upload.metadata?.lorz_owner !== ownerOf(c.principal))
          throw { status_code: 404, body: "upload not found" };
      },
      async onUploadFinish(req, upload) {
        const c = ctxOf(req);
        const m = upload.metadata ?? {};
        const file = join(directory, upload.id);
        try {
          const row = await svc.upload({
            principal: c.principal,
            bucket: m.lorz_bucket as string,
            tenantId: m.lorz_tenant ? m.lorz_tenant : null,
            path: m.lorz_path as string,
            body: createReadStream(file),
            declaredType: m.contentType ?? m.filetype ?? undefined,
            upsert: m.lorz_upsert === "1",
          });
          return {
            status_code: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              compat ? { Id: row.id, Key: `${m.lorz_bucket}/${row.path}` } : objectJson(row),
            ),
          };
        } catch (err) {
          throw tusError(err);
        } finally {
          await store.remove(upload.id).catch(() => undefined);
        }
      },
    });

  const servers = [
    { prefix: "/api/v1/storage/uploads", server: make("/api/v1/storage/uploads", false) },
    { prefix: "/storage/v1/upload/resumable", server: make("/storage/v1/upload/resumable", true) },
  ];
  for (const { prefix, server } of servers) {
    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const id = randomUUID();
      // Never trust a client-supplied context header (srvx reads rawHeaders, Node reads headers).
      delete req.raw.headers[CTX_HEADER];
      const raw = req.raw.rawHeaders;
      for (let i = raw.length - 2; i >= 0; i -= 2) {
        if (raw[i]?.toLowerCase() === CTX_HEADER) raw.splice(i, 2);
      }
      if (req.method !== "OPTIONS") {
        const principal = requireAuthenticated(req);
        contexts.set(id, { principal, tenantId: requestTenant(req) });
        req.raw.headers[CTX_HEADER] = id;
        raw.push(CTX_HEADER, id);
      }
      reply.hijack();
      try {
        await server.handle(req.raw, reply.raw);
      } catch (err) {
        opts.logger.error({ err }, "resumable upload failed");
        if (!reply.raw.headersSent) reply.raw.writeHead(500).end();
      } finally {
        contexts.delete(id);
      }
    };
    const methods = ["POST", "HEAD", "PATCH", "DELETE", "OPTIONS"] as const;
    app.route({ method: [...methods], url: prefix, schema: { hide: true }, handler });
    app.route({ method: [...methods], url: `${prefix}/:id`, schema: { hide: true }, handler });
  }

  // Abandoned uploads are removed after 24 hours.
  const timer = setInterval(
    () => void store.deleteExpired().catch((err) => opts.logger.warn({ err }, "tus cleanup failed")),
    60 * 60 * 1000,
  );
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
  return { deleteExpired: () => store.deleteExpired() };
}
