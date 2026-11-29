import { Readable } from "node:stream";
import { clampLimit, type Logger, LorzError } from "@lorzobase/core";
import { requireAuthenticated, requirePlatformAdmin, tenantTx, typed } from "@lorzobase/http";
import { requirePermission } from "@lorzobase/permissions";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { isInlineSafe } from "./mime";
import { fileName } from "./paths";
import { registerResumableUploads } from "./resumable";
import { type ObjectRow, parseRange, type StorageService } from "./service";
import { encodeTransform, hasTransform, type TransformParams, transformQuery } from "./transform";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bucketName = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/);
const tags = ["storage"];

/** Tenant for the request: API keys are bound to their tenant; users select one via X-Lorz-Tenant. */
export function requestTenant(req: FastifyRequest): string | null {
  if (req.principal?.type === "api_key") return req.principal.tenantId;
  const h = req.headers["x-lorz-tenant"];
  if (h === undefined) return null;
  if (typeof h !== "string" || !UUID.test(h))
    throw new LorzError("BAD_REQUEST", "invalid X-Lorz-Tenant header");
  return h;
}

export function objectJson(o: ObjectRow) {
  return {
    id: o.id,
    path: o.path,
    tenantId: o.tenant_id,
    size: Number(o.size),
    mimeType: o.mime_type,
    checksumSha256: o.checksum_sha256,
    metadata: o.metadata,
    encrypted: Boolean(o.encryption),
    createdAt: o.created_at.toISOString(),
    updatedAt: o.updated_at.toISOString(),
  };
}

/** Streams an object with safe headers (nosniff, sandbox CSP, attachment for risky types) and Range support. */
export async function sendObject(
  svc: StorageService,
  req: FastifyRequest,
  reply: FastifyReply,
  o: ObjectRow,
  opts: { cache: "private" | "public"; forceDownload?: boolean },
) {
  const size = Number(o.size);
  const etag = `"${o.checksum_sha256}"`;
  reply.header("etag", etag);
  reply.header("accept-ranges", o.encryption ? "none" : "bytes");
  reply.header("x-content-type-options", "nosniff");
  reply.header("content-security-policy", "default-src 'none'; sandbox");
  reply.header(
    "cache-control",
    opts.cache === "public" ? "public, max-age=3600" : "private, max-age=0, must-revalidate",
  );
  const inline = !opts.forceDownload && isInlineSafe(o.mime_type);
  const name = encodeURIComponent(fileName(o.path));
  reply.header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`);
  reply.type(o.mime_type);
  if (req.headers["if-none-match"] === etag) return reply.status(304).send();
  if (req.method === "HEAD") {
    // Fastify recomputes content-length for empty bodies; send it via raw headers.
    reply.hijack();
    reply.raw.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      "content-length": String(size),
    });
    reply.raw.end();
    return reply;
  }
  const range = o.encryption ? null : parseRange(req.headers.range, size);
  if (range === "invalid") {
    reply.header("content-range", `bytes */${size}`);
    return reply.status(416).send();
  }
  if (range) {
    reply.status(206);
    reply.header("content-range", `bytes ${range.start}-${range.end}/${size}`);
    reply.header("content-length", String(range.end - range.start + 1));
    return reply.send(await svc.open(o, range));
  }
  reply.header("content-length", String(size));
  return reply.send(await svc.open(o));
}

/**
 * Like sendObject, but applies an image transformation when one is requested. Without
 * transformation parameters the original is streamed (including Range support).
 */
export async function sendImage(
  svc: StorageService,
  req: FastifyRequest,
  reply: FastifyReply,
  o: ObjectRow,
  t: TransformParams | null,
  opts: { cache: "private" | "public"; forceDownload?: boolean },
) {
  if (!t || !hasTransform(t)) return sendObject(svc, req, reply, o, opts);
  if (!svc.images) throw new LorzError("SERVICE_UNAVAILABLE", "image transformation is disabled");
  const accept = req.headers.accept;
  const out = await svc.images.render(
    `${o.id}:${o.checksum_sha256}`,
    { mime: o.mime_type, size: Number(o.size), open: () => svc.open(o) },
    t,
    accept,
  );
  const etag = `"${o.checksum_sha256.slice(0, 32)}-${encodeTransform(t)}-${out.mime.slice(6)}"`;
  reply.header("etag", etag);
  if (!t.format) reply.header("vary", "accept");
  reply.header("x-content-type-options", "nosniff");
  reply.header("content-security-policy", "default-src 'none'; sandbox");
  reply.header(
    "cache-control",
    opts.cache === "public" ? "public, max-age=3600" : "private, max-age=0, must-revalidate",
  );
  const name = encodeURIComponent(fileName(o.path));
  reply.header(
    "content-disposition",
    `${opts.forceDownload ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
  );
  reply.type(out.mime);
  if (req.headers["if-none-match"] === etag) return reply.status(304).send();
  return reply.send(out.body);
}

/** Transformation parameters of a query string (unknown keys are ignored). */
function queryTransform(q: unknown): TransformParams | null {
  const r = transformQuery.safeParse(q);
  if (!r.success)
    throw new LorzError("VALIDATION_FAILED", "invalid image transformation", { issues: r.error.issues });
  return hasTransform(r.data) ? r.data : null;
}

async function uploadBody(req: FastifyRequest): Promise<{ stream: Readable; type?: string }> {
  if (req.isMultipart()) {
    const file = await req.file();
    if (!file) throw new LorzError("BAD_REQUEST", "multipart upload without file");
    return { stream: file.file, type: file.mimetype };
  }
  const body = req.body as unknown;
  if (body instanceof Readable) return { stream: body, type: req.headers["content-type"] };
  if (Buffer.isBuffer(body)) return { stream: Readable.from(body), type: req.headers["content-type"] };
  if (body !== undefined && body !== null) {
    return {
      stream: Readable.from(Buffer.from(typeof body === "string" ? body : JSON.stringify(body))),
      type: req.headers["content-type"],
    };
  }
  throw new LorzError("BAD_REQUEST", "empty upload");
}

export function registerStorageRoutes(
  appRaw: FastifyInstance,
  svc: StorageService,
  hardMaxBytes: number,
  resumable?: { tmpDir: string; logger: Logger; corsOrigins?: string[] },
): void {
  appRaw.register(async (scopeRaw) => {
    await scopeRaw.register(import("@fastify/multipart"), {
      limits: { files: 1, fileSize: hardMaxBytes, fields: 10, parts: 12 },
    });
    // Raw uploads: stream the body instead of buffering it (size limits are enforced while streaming).
    scopeRaw.addContentTypeParser("*", { bodyLimit: hardMaxBytes }, (_req, payload, done) =>
      done(null, payload),
    );
    const app = typed(scopeRaw);
    if (resumable) registerResumableUploads(scopeRaw, svc, { ...resumable, hardMaxBytes });
    const objParams = z.object({ bucket: bucketName, "*": z.string().min(1).max(2048) });

    const upload = async (
      req: FastifyRequest<{ Params: { bucket: string; "*": string }; Querystring: { upsert?: string } }>,
      reply: FastifyReply,
    ) => {
      const principal = requireAuthenticated(req);
      const { stream, type } = await uploadBody(req);
      try {
        const row = await svc.upload({
          principal,
          bucket: req.params.bucket,
          tenantId: requestTenant(req),
          path: req.params["*"],
          body: stream,
          declaredType: type,
          upsert: req.query.upsert === "true" || req.headers["x-upsert"] === "true",
        });
        return reply.status(201).send(objectJson(row));
      } catch (err) {
        // Unread upload bytes may still be in flight: close the connection after the error response.
        if (!stream.readableEnded) reply.header("connection", "close");
        throw err;
      }
    };

    app.put(
      "/api/v1/storage/:bucket/object/*",
      {
        schema: {
          tags,
          summary: "Upload (raw body or multipart)",
          params: objParams,
          querystring: z.object({ upsert: z.enum(["true", "false"]).optional() }),
        },
      },
      upload as never,
    );
    app.post(
      "/api/v1/storage/:bucket/object/*",
      {
        schema: {
          tags,
          params: objParams,
          querystring: z.object({ upsert: z.enum(["true", "false"]).optional() }),
        },
      },
      upload as never,
    );

    const download = async (
      req: FastifyRequest<{ Params: { bucket: string; "*": string }; Querystring: { download?: string } }>,
      reply: FastifyReply,
    ) => {
      const o = await svc.find(
        requireAuthenticated(req),
        req.params.bucket,
        requestTenant(req),
        req.params["*"],
      );
      const forceDownload = req.query.download === "1";
      if (req.method === "GET")
        return sendImage(svc, req, reply, o, queryTransform(req.query), { cache: "private", forceDownload });
      return sendObject(svc, req, reply, o, { cache: "private", forceDownload });
    };
    app.get(
      "/api/v1/storage/:bucket/object/*",
      {
        exposeHeadRoute: false,
        schema: {
          tags,
          params: objParams,
          querystring: transformQuery.extend({ download: z.enum(["0", "1"]).optional() }),
        },
      },
      download as never,
    );
    app.head(
      "/api/v1/storage/:bucket/object/*",
      { schema: { hide: true, params: objParams } },
      download as never,
    );

    app.delete(
      "/api/v1/storage/:bucket/object/*",
      { schema: { tags, params: objParams } },
      async (req, reply) => {
        await svc.remove(requireAuthenticated(req), req.params.bucket, requestTenant(req), req.params["*"]);
        return reply.status(204).send();
      },
    );

    app.get(
      "/api/v1/storage/:bucket/list",
      {
        schema: {
          tags,
          params: z.object({ bucket: bucketName }),
          querystring: z.object({
            prefix: z.string().max(1024).default(""),
            limit: z.coerce.number().int().optional(),
            cursor: z.string().max(1024).optional(),
          }),
        },
      },
      async (req) => {
        const limit = clampLimit(req.query.limit, 100, 1000);
        const rows = await svc.list(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.query.prefix,
          limit,
          req.query.cursor ?? null,
        );
        const page = rows.slice(0, limit);
        return {
          items: page.map(objectJson),
          nextCursor: rows.length > limit ? (page.at(-1)?.path ?? null) : null,
        };
      },
    );

    app.post(
      "/api/v1/storage/:bucket/sign",
      {
        schema: {
          tags,
          summary: "Create a time-limited download link (authorization is checked now)",
          params: z.object({ bucket: bucketName }),
          body: z.object({
            path: z.string().min(1).max(1024),
            expiresIn: z.number().int().min(10).max(604_800).default(3600),
            download: z.boolean().default(false),
            /** Image transformation bound to the link (width, height, resize, quality, format). */
            transform: transformQuery.optional(),
          }),
        },
      },
      async (req) => {
        const o = await svc.find(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.body.path,
        );
        const token = svc.sign(o.id, req.body.expiresIn, req.body.download, req.body.transform);
        return { url: `/api/v1/storage/signed/${token}`, expiresIn: req.body.expiresIn };
      },
    );

    const moveBody = z.object({
      from: z.string().min(1).max(1024),
      to: z.string().min(1).max(1024),
      toBucket: bucketName.optional(),
    });
    app.post(
      "/api/v1/storage/:bucket/move",
      {
        schema: {
          tags,
          summary: "Move or rename an object",
          params: z.object({ bucket: bucketName }),
          body: moveBody,
        },
      },
      async (req) => {
        const row = await svc.move(
          requireAuthenticated(req),
          { bucket: req.params.bucket, path: req.body.from },
          { bucket: req.body.toBucket ?? req.params.bucket, path: req.body.to },
          requestTenant(req),
        );
        return objectJson(row);
      },
    );
    app.post(
      "/api/v1/storage/:bucket/copy",
      {
        schema: { tags, summary: "Copy an object", params: z.object({ bucket: bucketName }), body: moveBody },
      },
      async (req, reply) => {
        const row = await svc.copy(
          requireAuthenticated(req),
          { bucket: req.params.bucket, path: req.body.from },
          { bucket: req.body.toBucket ?? req.params.bucket, path: req.body.to },
          requestTenant(req),
        );
        return reply.status(201).send(objectJson(row));
      },
    );
    app.post(
      "/api/v1/storage/:bucket/upload-sign",
      {
        schema: {
          tags,
          summary: "Create a one-object upload link (e.g. for direct browser uploads)",
          params: z.object({ bucket: bucketName }),
          body: z.object({
            path: z.string().min(1).max(1024),
            expiresIn: z.number().int().min(60).max(86_400).default(7200),
            upsert: z.boolean().default(false),
          }),
        },
      },
      async (req) => {
        const r = await svc.signUpload(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.body.path,
          {
            expiresIn: req.body.expiresIn,
            upsert: req.body.upsert,
          },
        );
        return {
          url: `/api/v1/storage/${req.params.bucket}/signed-upload/${r.path}?token=${encodeURIComponent(r.token)}`,
          token: r.token,
          path: r.path,
          expiresAt: new Date(r.expiresAt * 1000).toISOString(),
        };
      },
    );
    const signedUpload = async (
      req: FastifyRequest<{ Params: { bucket: string; "*": string }; Querystring: { token: string } }>,
      reply: FastifyReply,
    ) => {
      const { stream, type } = await uploadBody(req);
      try {
        const row = await svc.uploadSigned(
          req.query.token,
          { bucket: req.params.bucket, path: req.params["*"] },
          stream,
          type,
        );
        return reply.status(201).send(objectJson(row));
      } catch (err) {
        if (!stream.readableEnded) reply.header("connection", "close");
        throw err;
      }
    };
    app.put(
      "/api/v1/storage/:bucket/signed-upload/*",
      { schema: { tags, params: objParams, querystring: z.object({ token: z.string().max(2000) }) } },
      signedUpload as never,
    );

    app.get(
      "/api/v1/storage/signed/:token",
      { schema: { tags, params: z.object({ token: z.string().max(400) }) } },
      async (req, reply) => {
        const t = svc.verify(req.params.token);
        const o = await svc.findById(t.objectId);
        if (!o) throw new LorzError("NOT_FOUND", "object not found");
        // The transformation comes from the signed token only, never from the query string.
        return sendImage(svc, req, reply, o, t.transform, { cache: "private", forceDownload: t.download });
      },
    );

    app.get(
      "/api/v1/storage/public/:bucket/:scope/*",
      {
        schema: {
          tags,
          summary: "Objects in public buckets (scope = tenant id or '_')",
          params: z.object({
            bucket: bucketName,
            scope: z.string().max(40),
            "*": z.string().min(1).max(2048),
          }),
          querystring: transformQuery,
        },
      },
      async (req, reply) => {
        const tenant = req.params.scope === "_" ? null : req.params.scope;
        if (tenant !== null && !UUID.test(tenant)) throw new LorzError("NOT_FOUND");
        const o = await svc.findPublic(req.params.bucket, tenant, req.params["*"]);
        return sendImage(svc, req, reply, o, queryTransform(req.query), { cache: "public" });
      },
    );

    app.get(
      "/api/v1/tenants/:tenantId/storage/usage",
      { schema: { tags, params: z.object({ tenantId: z.uuid() }) } },
      async (req) => {
        await tenantTx(svc.apiPool(), req, req.params.tenantId, async (_db, perms) =>
          requirePermission(perms, "storage.read"),
        );
        return svc.usage(req.params.tenantId);
      },
    );

    // --- platform administration --------------------------------------------------
    app.get("/api/v1/admin/storage/buckets", { schema: { tags } }, async (req) => {
      requirePlatformAdmin(req);
      const rows = await svc.listBuckets();
      return {
        drivers: svc.driverNames(),
        items: rows.map((b) => ({
          name: b.name,
          driver: b.driver,
          public: b.public,
          tenantScoped: b.tenant_scoped,
          encrypted: b.encrypted,
          maxFileSize: Number(b.max_file_size),
          allowedMimeTypes: b.allowed_mime_types,
          retentionDays: b.retention_days,
          objects: Number(b.objects),
          bytes: Number(b.bytes),
        })),
      };
    });
    app.post(
      "/api/v1/admin/storage/buckets",
      {
        schema: {
          tags,
          body: z.object({
            name: bucketName,
            driver: z
              .string()
              .regex(/^[a-z0-9]{2,16}$/)
              .default("local"),
            public: z.boolean().default(false),
            tenantScoped: z.boolean().default(true),
            encrypted: z.boolean().default(false),
            maxFileSize: z.number().int().positive().default(52_428_800),
            allowedMimeTypes: z
              .array(z.string().regex(/^[a-z0-9.+-]+\/(\*|[a-z0-9.+-]+)$/))
              .max(50)
              .default([]),
            retentionDays: z.number().int().positive().nullable().default(null),
          }),
        },
      },
      async (req, reply) => {
        requirePlatformAdmin(req);
        const b = await svc.createBucket(req.body);
        return reply.status(201).send({ name: b.name });
      },
    );
    app.patch(
      "/api/v1/admin/storage/buckets/:name",
      {
        schema: {
          tags,
          params: z.object({ name: bucketName }),
          body: z.object({
            public: z.boolean().optional(),
            maxFileSize: z.number().int().positive().optional(),
            allowedMimeTypes: z
              .array(z.string().regex(/^[a-z0-9.+-]+\/(\*|[a-z0-9.+-]+)$/))
              .max(50)
              .optional(),
            retentionDays: z.number().int().positive().nullable().optional(),
          }),
        },
      },
      async (req) => {
        requirePlatformAdmin(req);
        const b = await svc.updateBucket(req.params.name, req.body);
        return { name: b.name };
      },
    );
    app.get(
      "/api/v1/admin/storage/buckets/:name/objects",
      {
        schema: {
          tags,
          params: z.object({ name: bucketName }),
          querystring: z.object({
            prefix: z.string().max(1024).default(""),
            limit: z.coerce.number().int().optional(),
            cursor: z.string().max(1024).optional(),
          }),
        },
      },
      async (req) => {
        requirePlatformAdmin(req);
        const limit = clampLimit(req.query.limit, 100, 500);
        const rows = await svc.adminObjects(
          req.params.name,
          req.query.prefix,
          req.query.cursor ?? null,
          limit,
        );
        const page = rows.slice(0, limit);
        return {
          items: page.map((o) => ({
            ...objectJson(o),
            tenantName: o.tenant_name,
            ownerEmail: o.owner_email,
          })),
          nextCursor: rows.length > limit ? (page.at(-1)?.path ?? null) : null,
        };
      },
    );
    app.get(
      "/api/v1/admin/storage/objects/:id/download",
      { schema: { tags, params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        requirePlatformAdmin(req);
        const o = await svc.findById(req.params.id);
        if (!o) throw new LorzError("NOT_FOUND", "object not found");
        return sendObject(svc, req, reply, o, { cache: "private", forceDownload: true });
      },
    );
    app.delete(
      "/api/v1/admin/storage/objects/:id",
      { schema: { tags, params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        const admin = requirePlatformAdmin(req);
        await svc.adminRemove(req.params.id, admin.userId);
        return reply.status(204).send();
      },
    );
    app.delete(
      "/api/v1/admin/storage/buckets/:name",
      { schema: { tags, params: z.object({ name: bucketName }) } },
      async (req, reply) => {
        requirePlatformAdmin(req);
        await svc.deleteBucket(req.params.name);
        return reply.status(204).send();
      },
    );

    // --- Supabase Storage compatibility (personal, non-tenant buckets) -----------
    const compatParams = z.object({ bucket: bucketName, "*": z.string().min(1).max(2048) });
    const compatUpload = async (
      req: FastifyRequest<{ Params: { bucket: string; "*": string } }>,
      reply: FastifyReply,
    ) => {
      const principal = requireAuthenticated(req);
      const { stream, type } = await uploadBody(req);
      const row = await svc.upload({
        principal,
        bucket: req.params.bucket,
        tenantId: requestTenant(req),
        path: req.params["*"],
        body: stream,
        declaredType: type,
        upsert: req.headers["x-upsert"] === "true",
      });
      return reply.send({ Id: row.id, Key: `${req.params.bucket}/${row.path}` });
    };
    app.post(
      "/storage/v1/object/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      compatUpload as never,
    );
    app.put(
      "/storage/v1/object/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      compatUpload as never,
    );
    app.get(
      "/storage/v1/object/authenticated/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      async (req, reply) => {
        const o = await svc.find(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.params["*"],
        );
        return sendObject(svc, req, reply, o, { cache: "private" });
      },
    );
    app.get(
      "/storage/v1/object/public/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      async (req, reply) => {
        const o = await svc.findPublic(req.params.bucket, null, req.params["*"]);
        return sendObject(svc, req, reply, o, { cache: "public" });
      },
    );
    // supabase-js: download() uses GET /object/<bucket>/<path>
    app.get(
      "/storage/v1/object/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      async (req, reply) => {
        const o = await svc.find(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.params["*"],
        );
        return sendObject(svc, req, reply, o, { cache: "private" });
      },
    );
    // supabase-js: createSignedUrl() → POST /object/sign/<bucket>/<path> {expiresIn} → { signedURL }
    app.post(
      "/storage/v1/object/sign/:bucket/*",
      {
        schema: {
          hide: true,
          params: compatParams,
          body: z
            .object({ expiresIn: z.number().int().min(1).max(604_800), transform: transformQuery.optional() })
            .loose(),
        },
      },
      async (req) => {
        const o = await svc.find(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.params["*"],
        );
        const t = req.body.transform && hasTransform(req.body.transform) ? req.body.transform : undefined;
        const token = svc.sign(o.id, req.body.expiresIn, false, t);
        const kind = t ? "render/image/sign" : "object/sign";
        return { signedURL: `/${kind}/${req.params.bucket}/${req.params["*"]}?token=${token}` };
      },
    );
    app.get(
      "/storage/v1/object/sign/:bucket/*",
      {
        schema: {
          hide: true,
          params: compatParams,
          querystring: z.object({ token: z.string().max(400), download: z.string().optional() }),
        },
      },
      async (req, reply) => {
        const v = svc.verify(req.query.token);
        const o = await svc.findById(v.objectId);
        if (!o) throw new LorzError("NOT_FOUND", "object not found");
        return sendObject(svc, req, reply, o, {
          cache: "private",
          forceDownload: req.query.download !== undefined || v.download,
        });
      },
    );
    // supabase-js image transformations: download({ transform }), getPublicUrl({ transform }),
    // createSignedUrl({ transform }).
    const renderQuery = transformQuery.extend({ download: z.string().optional() });
    app.get(
      "/storage/v1/render/image/authenticated/:bucket/*",
      { schema: { hide: true, params: compatParams, querystring: renderQuery } },
      async (req, reply) => {
        const o = await svc.find(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.params["*"],
        );
        return sendImage(svc, req, reply, o, queryTransform(req.query), {
          cache: "private",
          forceDownload: req.query.download !== undefined,
        });
      },
    );
    app.get(
      "/storage/v1/render/image/public/:bucket/*",
      { schema: { hide: true, params: compatParams, querystring: renderQuery } },
      async (req, reply) => {
        const o = await svc.findPublic(req.params.bucket, null, req.params["*"]);
        return sendImage(svc, req, reply, o, queryTransform(req.query), {
          cache: "public",
          forceDownload: req.query.download !== undefined,
        });
      },
    );
    app.get(
      "/storage/v1/render/image/sign/:bucket/*",
      {
        schema: {
          hide: true,
          params: compatParams,
          querystring: z.object({ token: z.string().max(400), download: z.string().optional() }),
        },
      },
      async (req, reply) => {
        const v = svc.verify(req.query.token);
        const o = await svc.findById(v.objectId);
        if (!o) throw new LorzError("NOT_FOUND", "object not found");
        return sendImage(svc, req, reply, o, v.transform, {
          cache: "private",
          forceDownload: req.query.download !== undefined || v.download,
        });
      },
    );
    // supabase-js: move()/copy() → POST /object/move|copy {bucketId, sourceKey, destinationKey, destinationBucket?}
    const compatMoveBody = z
      .object({
        bucketId: bucketName,
        sourceKey: z.string().min(1).max(1024),
        destinationKey: z.string().min(1).max(1024),
        destinationBucket: bucketName.optional(),
      })
      .loose();
    app.post("/storage/v1/object/move", { schema: { hide: true, body: compatMoveBody } }, async (req) => {
      await svc.move(
        requireAuthenticated(req),
        { bucket: req.body.bucketId, path: req.body.sourceKey },
        { bucket: req.body.destinationBucket ?? req.body.bucketId, path: req.body.destinationKey },
        requestTenant(req),
      );
      return { message: "Successfully moved" };
    });
    app.post("/storage/v1/object/copy", { schema: { hide: true, body: compatMoveBody } }, async (req) => {
      const to = req.body.destinationBucket ?? req.body.bucketId;
      const row = await svc.copy(
        requireAuthenticated(req),
        { bucket: req.body.bucketId, path: req.body.sourceKey },
        { bucket: to, path: req.body.destinationKey },
        requestTenant(req),
      );
      return { Id: row.id, Key: `${to}/${row.path}` };
    });
    // supabase-js: createSignedUploadUrl() → POST /object/upload/sign/<bucket>/<path> → { url }
    app.post(
      "/storage/v1/object/upload/sign/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      async (req) => {
        const r = await svc.signUpload(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          req.params["*"],
          {
            upsert: req.headers["x-upsert"] === "true",
          },
        );
        return {
          url: `/object/upload/sign/${req.params.bucket}/${r.path}?token=${encodeURIComponent(r.token)}`,
          token: r.token,
        };
      },
    );
    // supabase-js: uploadToSignedUrl() → PUT /object/upload/sign/<bucket>/<path>?token=…
    app.put(
      "/storage/v1/object/upload/sign/:bucket/*",
      {
        schema: {
          hide: true,
          params: compatParams,
          querystring: z.object({ token: z.string().max(2000) }).loose(),
        },
      },
      async (req, reply) => {
        const { stream, type } = await uploadBody(req);
        try {
          const row = await svc.uploadSigned(
            req.query.token,
            { bucket: req.params.bucket, path: req.params["*"] },
            stream,
            type,
          );
          return reply.send({ Id: row.id, Key: `${req.params.bucket}/${row.path}` });
        } catch (err) {
          if (!stream.readableEnded) reply.header("connection", "close");
          throw err;
        }
      },
    );
    // supabase-js: list() → POST /object/list/<bucket> {prefix, limit, offset}
    app.post(
      "/storage/v1/object/list/:bucket",
      {
        schema: {
          hide: true,
          params: z.object({ bucket: bucketName }),
          body: z
            .object({
              prefix: z.string().max(1024).default(""),
              limit: z.number().int().min(1).max(1000).default(100),
              offset: z.number().int().min(0).default(0),
            })
            .loose(),
        },
      },
      async (req) => {
        const prefix = req.body.prefix ? `${req.body.prefix.replace(/\/+$/, "")}/` : "";
        const rows = await svc.list(
          requireAuthenticated(req),
          req.params.bucket,
          requestTenant(req),
          prefix,
          req.body.limit + req.body.offset,
          null,
        );
        return rows.slice(req.body.offset, req.body.offset + req.body.limit).map((o) => ({
          name: o.path.slice(prefix.length),
          id: o.id,
          created_at: o.created_at.toISOString(),
          updated_at: o.updated_at.toISOString(),
          last_accessed_at: o.updated_at.toISOString(),
          metadata: {
            size: Number(o.size),
            mimetype: o.mime_type,
            eTag: `"${o.checksum_sha256}"`,
            cacheControl: "max-age=0",
          },
        }));
      },
    );
    // supabase-js: remove([paths]) → DELETE /object/<bucket> {prefixes}
    app.delete(
      "/storage/v1/object/:bucket",
      {
        schema: {
          hide: true,
          params: z.object({ bucket: bucketName }),
          body: z.object({ prefixes: z.array(z.string().min(1).max(1024)).min(1).max(1000) }),
        },
      },
      async (req) => {
        const principal = requireAuthenticated(req);
        const removed: { name: string; bucket_id: string }[] = [];
        for (const path of req.body.prefixes) {
          try {
            await svc.remove(principal, req.params.bucket, requestTenant(req), path);
            removed.push({ name: path, bucket_id: req.params.bucket });
          } catch (err) {
            if ((err as { code?: string }).code !== "NOT_FOUND") throw err;
          }
        }
        return removed;
      },
    );
    app.delete(
      "/storage/v1/object/:bucket/*",
      { schema: { hide: true, params: compatParams } },
      async (req, reply) => {
        await svc.remove(requireAuthenticated(req), req.params.bucket, requestTenant(req), req.params["*"]);
        return reply.send({ message: "Successfully deleted" });
      },
    );
  });
}
