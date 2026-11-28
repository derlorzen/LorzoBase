import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type DataEngine, type DataResult, parsePrefer, type RequestInput } from "./engine";
import { DataApiError } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ErrorStyle = "lorz" | "postgrest";

export function sendResult(reply: FastifyReply, r: DataResult): FastifyReply {
  reply.status(r.status);
  for (const [k, v] of Object.entries(r.headers)) reply.header(k, v);
  if (r.body === null) return reply.send();
  return reply.type("application/json; charset=utf-8").send(r.body);
}

/** PostgREST semantics for `Accept: application/vnd.pgrst.object+json` (supabase-js `.single()`). */
export function singleObject(r: DataResult): DataResult {
  if (r.body === null || !r.body.startsWith("[")) return r;
  const rows = JSON.parse(r.body) as unknown[];
  if (rows.length !== 1) {
    throw new DataApiError(
      406,
      "PGRST116",
      "JSON object requested, multiple (or no) rows returned",
      `The result contains ${rows.length} rows`,
    );
  }
  return { ...r, body: JSON.stringify(rows[0]) };
}

export function sendDataError(reply: FastifyReply, err: DataApiError, style: ErrorStyle): FastifyReply {
  const status = err.status;
  if (style === "postgrest") {
    return reply
      .status(status)
      .send({ code: err.code, message: err.message, details: err.details, hint: err.hint });
  }
  return reply.status(status).send({
    error: {
      code: err.code,
      message: err.message,
      ...(err.details ? { details: { detail: err.details, hint: err.hint } } : {}),
    },
  });
}

export function inputFrom(req: FastifyRequest): RequestInput {
  const tenantHeader = req.headers["x-lorz-tenant"];
  const tenantId = typeof tenantHeader === "string" && UUID.test(tenantHeader) ? tenantHeader : null;
  return {
    principal: req.principal,
    tenantId,
    query: req.query as Record<string, string | string[] | undefined>,
    prefer: parsePrefer(req.headers.prefer),
    body: req.body,
  };
}

/** Registers the data API under a prefix (native: /api/v1, compat: /rest/v1). */
export function registerDataRoutes(
  app: FastifyInstance,
  engine: DataEngine,
  opts: { prefix: string; tablePath: string; style: ErrorStyle },
): void {
  const handle =
    (fn: (req: FastifyRequest) => Promise<DataResult>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const result = await fn(req);
        if (String(req.headers.accept ?? "").includes("application/vnd.pgrst.object+json")) {
          return sendResult(reply, singleObject(result));
        }
        return sendResult(reply, result);
      } catch (err) {
        if (err instanceof DataApiError) return sendDataError(reply, err, opts.style);
        throw err;
      }
    };
  const base = `${opts.prefix}${opts.tablePath}`;
  const name = (req: FastifyRequest) => (req.params as { name: string }).name;
  const hide = { schema: { hide: true } };
  app.get(
    `${opts.prefix}/rpc/:name`,
    hide,
    handle((req) => engine.rpc(name(req), "GET", inputFrom(req))),
  );
  app.post(
    `${opts.prefix}/rpc/:name`,
    hide,
    handle((req) => engine.rpc(name(req), "POST", inputFrom(req))),
  );
  app.get(
    `${base}/:name`,
    hide,
    handle((req) => engine.select(name(req), inputFrom(req))),
  );
  app.post(
    `${base}/:name`,
    hide,
    handle((req) => engine.insert(name(req), inputFrom(req))),
  );
  app.patch(
    `${base}/:name`,
    hide,
    handle((req) => engine.update(name(req), inputFrom(req))),
  );
  app.delete(
    `${base}/:name`,
    hide,
    handle((req) => engine.delete(name(req), inputFrom(req))),
  );
}
