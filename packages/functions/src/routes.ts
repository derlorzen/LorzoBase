import { LorzError } from "@lorzobase/core";
import { requirePlatformAdmin } from "@lorzobase/http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FunctionRuntime } from "./runtime";

const CLIENT_IP_HEADER = "x-lorz-client-ip";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function registerFunctionRoutes(
  app: FastifyInstance,
  runtime: FunctionRuntime,
  opts: { bodyLimit: number },
): void {
  app.register(async (scope) => {
    // Keep the raw body: webhook signatures are computed over the exact bytes.
    if (scope.hasContentTypeParser("application/json")) scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: opts.bodyLimit },
      (req, body, done) => {
        req.rawBody = body as Buffer;
        if (!(body as Buffer).length) return done(null, {});
        try {
          done(null, JSON.parse((body as Buffer).toString("utf8")));
        } catch {
          done(new LorzError("BAD_REQUEST", "invalid JSON body"), undefined);
        }
      },
    );
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: opts.bodyLimit }, (req, body, done) => {
      req.rawBody = body as Buffer;
      done(null, undefined);
    });

    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const name = (req.params as { name: string }).name;
      const d = runtime.get(name);
      if (!d || d.auth === "internal") throw new LorzError("NOT_FOUND", `function "${name}" not found`);
      const methods = d.methods ?? ["POST"];
      if (!methods.includes(req.method as "GET" | "POST"))
        throw new LorzError("BAD_REQUEST", `use ${methods.join(" or ")}`);
      const principal = req.principal;
      const header = req.headers["x-lorz-tenant"];
      const tenantId =
        principal.type === "api_key"
          ? principal.tenantId
          : typeof header === "string" && UUID.test(header)
            ? header
            : null;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      headers[CLIENT_IP_HEADER] = req.ip;
      const inv = {
        trigger: d.auth === "webhook" ? ("webhook" as const) : ("http" as const),
        input: req.method === "GET" ? req.query : req.body,
        principal,
        tenantId,
        headers,
        ...(req.rawBody ? { rawBody: req.rawBody } : {}),
      };
      await runtime.authorize(d, inv);
      const prefer = String(req.headers.prefer ?? "");
      if (prefer.includes("respond-async")) {
        const jobId = await runtime.enqueue(d.name, inv.input, { tenantId, principal });
        return reply.status(202).send({ jobId });
      }
      const out = await runtime.run(d, inv);
      if (out === undefined || out === null) return reply.status(204).send();
      return reply.send(out);
    };
    const hide = { schema: { hide: true } };
    for (const prefix of ["/api/v1/functions", "/functions/v1"]) {
      scope.post(`${prefix}/:name`, hide, handler);
      scope.get(`${prefix}/:name`, hide, handler);
    }

    scope.get("/api/v1/admin/functions", { schema: { tags: ["functions"] } }, async (req) => {
      requirePlatformAdmin(req);
      const stats = await runtime.stats(24);
      return {
        items: runtime.list().map((d) => {
          const s = stats.get(d.name);
          return {
            name: d.name,
            description: d.description ?? null,
            auth: d.auth,
            methods: d.methods ?? ["POST"],
            cron: d.cron ?? null,
            events: d.events ?? [],
            timeoutMs: d.timeoutMs ?? 30_000,
            privileged: Boolean(d.privileged),
            secrets: d.secrets ?? [],
            calls24h: Number(s?.calls ?? 0),
            errors24h: Number(s?.errors ?? 0),
            p50Ms: s ? Math.round(s.p50) : null,
            p95Ms: s ? Math.round(s.p95) : null,
            lastRun: s?.last ? s.last.toISOString() : null,
          };
        }),
      };
    });
  });
}
