import { safeEqual } from "@lorzobase/core";
import type { Pools } from "@lorzobase/database";
import type { FastifyInstance } from "fastify";
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";

export interface MetricsDeps {
  pools: Pools;
  /** Bearer token required for /metrics. Without it only loopback clients are allowed. */
  token?: string | undefined;
  realtimeConnections?: () => number;
  version: string;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Prometheus metrics (prom-client): process/runtime defaults, HTTP requests by route
 * template (bounded cardinality: unmatched URLs are grouped), DB pool usage, realtime
 * connections. Exposed on GET /metrics; never contains user data.
 */
export function registerMetrics(app: FastifyInstance, deps: MetricsDeps): Registry {
  const register = new Registry();
  register.setDefaultLabels({ service: "lorzobase" });
  collectDefaultMetrics({ register, prefix: "lorz_" });

  new Gauge({
    name: "lorz_build_info",
    help: "LorzoBase version",
    labelNames: ["version"],
    registers: [register],
  }).set({ version: deps.version }, 1);

  const requests = new Counter({
    name: "lorz_http_requests_total",
    help: "HTTP requests by method, route template and status class",
    labelNames: ["method", "route", "status"],
    registers: [register],
  });
  const duration = new Histogram({
    name: "lorz_http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [register],
  });
  new Gauge({
    name: "lorz_db_pool_connections",
    help: "Database pool connections by pool and state",
    labelNames: ["pool", "state"],
    registers: [register],
    collect() {
      this.reset();
      for (const [pool, s] of Object.entries(deps.pools.stats())) {
        this.set({ pool, state: "total" }, s.total);
        this.set({ pool, state: "idle" }, s.idle);
        this.set({ pool, state: "waiting" }, s.waiting);
      }
    },
  });
  if (deps.realtimeConnections) {
    const get = deps.realtimeConnections;
    new Gauge({
      name: "lorz_realtime_connections",
      help: "Open realtime (SSE) connections",
      registers: [register],
      collect() {
        this.set(get());
      },
    });
  }

  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions.url ?? "unmatched";
    if (route === "/metrics") return;
    const status = `${Math.floor(reply.statusCode / 100)}xx`;
    requests.inc({ method: req.method, route, status });
    duration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });

  app.get("/metrics", { schema: { hide: true }, config: { rateLimit: false } }, async (req, reply) => {
    const auth = req.headers.authorization;
    const allowed = deps.token
      ? typeof auth === "string" && auth.startsWith("Bearer ") && safeEqual(auth.slice(7), deps.token)
      : // Loopback only for direct scrapes: a reverse proxy on the same host also connects via
        // 127.0.0.1, so any forwarding header means "external client" and is refused.
        LOOPBACK.has(req.socket.remoteAddress ?? "") &&
        !req.headers["x-forwarded-for"] &&
        !req.headers.forwarded &&
        !req.headers["x-real-ip"];
    if (!allowed)
      return reply
        .status(deps.token ? 401 : 403)
        .send({ error: { code: "FORBIDDEN", message: "metrics access denied" } });
    reply.header("content-type", register.contentType);
    reply.header("cache-control", "no-store");
    return register.metrics();
  });
  return register;
}
