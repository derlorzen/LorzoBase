import { LorzError } from "@lorzobase/core";
import type { FastifyRequest } from "fastify";
import type { ObjectRow } from "./service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
