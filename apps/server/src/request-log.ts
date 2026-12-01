import { requirePlatformAdmin, typed } from "@lorzobase/http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

export interface RequestEntry {
  at: string;
  requestId: string;
  method: string;
  /** Route template (e.g. /rest/v1/:table) – never the raw URL with ids or query strings. */
  route: string;
  status: number;
  ms: number;
  /** Error code only (e.g. FORBIDDEN, VALIDATION_FAILED); messages may contain user data and are not kept. */
  error: string | null;
  principal: "anonymous" | "user" | "api_key" | "service";
}

const errorCode = new WeakMap<FastifyRequest, string>();

/**
 * In-memory ring buffer of noteworthy requests (status ≥ 400 and slow requests).
 * Per instance, lost on restart, no personal data –
 * a quick diagnostic view; long-term logs belong in the log pipeline (stdout / Loki).
 */
export class RequestLog {
  private readonly buf: RequestEntry[] = [];
  private next = 0;
  private counts = { total: 0, errors: 0, slow: 0 };

  constructor(
    private readonly size = 500,
    private readonly slowMs = 1000,
  ) {}

  register(app: FastifyInstance): void {
    app.addHook("onError", async (req, _reply, err) => {
      const code = (err as { code?: unknown }).code;
      errorCode.set(req, typeof code === "string" && /^[A-Za-z0-9_]{2,64}$/.test(code) ? code : err.name);
    });
    app.addHook("onResponse", async (req, reply) => {
      this.counts.total++;
      const status = reply.statusCode;
      const ms = Math.round(reply.elapsedTime);
      const slow = ms >= this.slowMs;
      if (status < 400 && !slow) return;
      if (status >= 500) this.counts.errors++;
      if (slow) this.counts.slow++;
      const route = req.routeOptions.url ?? "unmatched";
      if (route === "/api/v1/admin/requests") return;
      this.push({
        at: new Date().toISOString(),
        requestId: String(req.id),
        method: req.method,
        route,
        status,
        ms,
        error: errorCode.get(req) ?? null,
        principal: req.principal?.type ?? "anonymous",
      });
    });
  }

  private push(e: RequestEntry): void {
    if (this.buf.length < this.size) this.buf.push(e);
    else this.buf[this.next] = e;
    this.next = (this.next + 1) % this.size;
  }

  /** Newest first. */
  entries(filter: { minStatus?: number; slowOnly?: boolean } = {}): RequestEntry[] {
    const ordered =
      this.buf.length < this.size
        ? [...this.buf].reverse()
        : [...this.buf.slice(0, this.next).reverse(), ...this.buf.slice(this.next).reverse()];
    return ordered.filter(
      (e) =>
        (filter.minStatus === undefined || e.status >= filter.minStatus) &&
        (!filter.slowOnly || e.ms >= this.slowMs),
    );
  }

  stats() {
    return { ...this.counts, kept: this.buf.length, capacity: this.size, slowMs: this.slowMs };
  }
}

export function registerRequestLogRoutes(appRaw: FastifyInstance, log: RequestLog): void {
  const app = typed(appRaw);
  app.get(
    "/api/v1/admin/requests",
    {
      schema: {
        tags: ["platform-admin"],
        querystring: z.object({
          minStatus: z.coerce.number().int().min(100).max(599).optional(),
          slow: z.enum(["true", "false"]).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(200),
        }),
      },
    },
    async (req) => {
      requirePlatformAdmin(req);
      const q = req.query;
      return {
        stats: log.stats(),
        items: log
          .entries({ ...(q.minStatus ? { minStatus: q.minStatus } : {}), slowOnly: q.slow === "true" })
          .slice(0, q.limit),
      };
    },
  );
}
