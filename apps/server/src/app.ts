import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkPassword, createAuth, type LorzAuth, registerAuthRoutes } from "@lorzsaas/auth";
import type { LorzConfig } from "@lorzsaas/config";
import { createLogger, EventBus, isLorzError, type Logger, LorzError, randomToken } from "@lorzsaas/core";
import {
  type DataApiConfig,
  DataEngine,
  loadCatalog,
  loadDataApiConfig,
  mergeConfigs,
  registerDataRoutes,
} from "@lorzsaas/data-api";
import { mapPgError, Pools, sslOption } from "@lorzsaas/database";
import { Jobs } from "@lorzsaas/jobs";
import { LogTransport, Mailer, type MailTransport, SmtpTransport } from "@lorzsaas/mail";
import { PermissionCatalog } from "@lorzsaas/permissions";
import { AccessTokens, registerCompatRoutes, SessionStore } from "@lorzsaas/supabase-compat";
import { registerTenantRoutes } from "@lorzsaas/tenants";
import Fastify, { type FastifyInstance } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { registerAccountRoutes, registerSetupRoutes } from "./account-routes";
import { registerAdminRoutes } from "./admin-routes";
import { type AuthMethod, resolvePrincipal } from "./principal";

export const VERSION = "0.1.0";

export interface BuildOptions {
  logger?: Logger;
  /** Replace the mail transport (tests). */
  mailTransport?: MailTransport;
  /** Additional data API exposures registered in code by the application. */
  dataApi?: DataApiConfig;
  /** Disable Better Auth's rate limiter (tests only). */
  disableAuthRateLimit?: boolean;
}

export interface LorzApp {
  app: FastifyInstance;
  pools: Pools;
  auth: LorzAuth;
  mailer: Mailer;
  jobs: Jobs | null;
  events: EventBus;
  catalog: PermissionCatalog;
  setupToken: string;
  start(): Promise<void>;
  close(): Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    authMethod: AuthMethod;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export async function buildApp(cfg: LorzConfig, opts: BuildOptions = {}): Promise<LorzApp> {
  const logger = opts.logger ?? createLogger({ level: cfg.LOG_LEVEL });
  const startedAt = Date.now();
  const pools = new Pools(cfg, logger, cfg.dbRolePrefix);
  const events = new EventBus(logger);
  const catalog = new PermissionCatalog();
  const transport: MailTransport =
    opts.mailTransport ??
    (cfg.MAIL_TRANSPORT === "smtp" && cfg.SMTP_URL
      ? new SmtpTransport(cfg.SMTP_URL)
      : new LogTransport(logger, !cfg.isProduction));
  const mailer = new Mailer({
    transport,
    from: cfg.MAIL_FROM,
    appName: cfg.LORZ_APP_NAME,
    defaultLocale: cfg.MAIL_DEFAULT_LOCALE,
    logger,
    servicePool: pools.get("service"),
  });

  const passwordPolicy = {
    minLength: cfg.AUTH_PASSWORD_MIN_LENGTH,
    maxLength: 128,
    requiredClasses: cfg.AUTH_PASSWORD_REQUIRE_CLASSES,
  };
  const { auth } = createAuth({
    settings: {
      appName: cfg.LORZ_APP_NAME,
      publicUrl: cfg.PUBLIC_URL,
      trustedOrigins: cfg.CORS_ORIGINS,
      secret: cfg.AUTH_SECRET,
      requireEmailVerification: cfg.AUTH_REQUIRE_EMAIL_VERIFICATION,
      allowSignup: cfg.AUTH_ALLOW_SIGNUP,
      passwordPolicy,
      sessionTtlSeconds: cfg.AUTH_SESSION_TTL_SECONDS,
      cookieCacheSeconds: cfg.AUTH_SESSION_COOKIE_CACHE_SECONDS,
      lockoutThreshold: cfg.AUTH_LOCKOUT_THRESHOLD,
      lockoutSeconds: cfg.AUTH_LOCKOUT_SECONDS,
      google:
        cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET
          ? { clientId: cfg.GOOGLE_CLIENT_ID, clientSecret: cfg.GOOGLE_CLIENT_SECRET }
          : undefined,
      rateLimit: !opts.disableAuthRateLimit,
    },
    authPool: pools.get("auth"),
    servicePool: pools.get("service"),
    mailer,
    events,
    logger,
  });

  const runWorkers = cfg.LORZ_MODE !== "api";
  const jobs = cfg.modules.has("jobs")
    ? new Jobs({
        connectionString: pools.urls.service,
        max: cfg.JOBS_POOL_MAX,
        concurrency: cfg.JOBS_CONCURRENCY,
        runWorkers,
        ssl: sslOption(cfg.DB_SSL),
        logger,
      })
    : null;
  if (jobs) {
    jobs.define({
      name: "maintenance.audit",
      cron: "17 3 * * *",
      options: { concurrency: 1, retryLimit: 2 },
      handler: async () => {
        const db = pools.get("service");
        await db.query("select lorz.ensure_audit_partitions(2)");
        const { rows } = await db.query<{ n: number }>("select lorz.prune_audit_partitions($1) as n", [
          cfg.AUDIT_RETENTION_DAYS,
        ]);
        logger.info({ droppedPartitions: rows[0]?.n ?? 0 }, "audit retention applied");
      },
    });
    jobs.define({
      name: "maintenance.auth",
      cron: "*/30 * * * *",
      options: { concurrency: 1, retryLimit: 1 },
      handler: async () => {
        // Expired sessions/verifications and stale lockout records (data minimisation).
        await pools
          .get("auth")
          .query(`delete from auth.sessions where "expiresAt" < now() - interval '1 day'`);
        await pools
          .get("auth")
          .query(`delete from auth.verifications where "expiresAt" < now() - interval '1 day'`);
        await pools
          .get("auth")
          .query(`delete from auth.login_failures where last_failure_at < now() - interval '7 days'`);
        await pools
          .get("service")
          .query("delete from lorz.mail_log where created_at < now() - interval '90 days'");
      },
    });
  }

  // ---------------------------------------------------------------------------
  const app = Fastify({
    // Per-request info logs are off (resource usage); slow and failed requests are logged in onResponse.
    loggerInstance: logger.child(
      { component: "http" },
      { level: logger.isLevelEnabled("debug") ? "debug" : "warn" },
    ),
    trustProxy: cfg.trustProxy as boolean | string,
    bodyLimit: cfg.BODY_LIMIT_BYTES,
    requestIdHeader: "x-request-id",
    genReqId: () => randomToken(12),
    routerOptions: { maxParamLength: 200 },
  }) as unknown as FastifyInstance;
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("principal", null as never);
  app.decorateRequest("authMethod", "none");

  await app.register(import("@fastify/helmet"), {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: cfg.PUBLIC_URL.startsWith("https://")
      ? { maxAge: 31_536_000, includeSubDomains: true }
      : false,
  });
  await app.register(import("@fastify/compress"), { threshold: 2048, encodings: ["br", "gzip"] });
  await app.register(import("@fastify/cors"), {
    origin: cfg.CORS_ORIGINS.length ? cfg.CORS_ORIGINS : false,
    credentials: true,
    allowedHeaders: [
      "authorization",
      "content-type",
      "apikey",
      "prefer",
      "x-lorz-tenant",
      "x-client-info",
      "range",
    ],
    exposedHeaders: ["content-range", "x-next-cursor", "x-request-id"],
    maxAge: 600,
  });
  if (cfg.RATE_LIMIT_PER_MINUTE > 0) {
    await app.register(import("@fastify/rate-limit"), {
      global: true,
      max: cfg.RATE_LIMIT_PER_MINUTE,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.ip,
      allowList: (req) => req.url.startsWith("/health"),
    });
  }

  await app.register(import("@fastify/swagger"), {
    openapi: {
      info: {
        title: `${cfg.LORZ_APP_NAME} API`,
        version: VERSION,
        description: "LorzSaaS REST API. Error codes: see docs/api/error-codes.md",
      },
      servers: [{ url: cfg.PUBLIC_URL }],
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: "lorz.session_token" },
          bearer: { type: "http", scheme: "bearer" },
        },
      },
      security: [{ session: [] }, { bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });

  const trustedOrigins = new Set([new URL(cfg.PUBLIC_URL).origin, ...cfg.CORS_ORIGINS]);
  const compatEnabled = cfg.modules.has("supabase-compat");
  const compat = compatEnabled
    ? {
        tokens: new AccessTokens(cfg.AUTH_SECRET, cfg.PUBLIC_URL, cfg.COMPAT_JWT_TTL_SECONDS),
        sessions: new SessionStore(pools.get("auth")),
      }
    : null;

  // Identity resolution for everything except Better Auth's own endpoints.
  app.addHook("onRequest", async (req, reply) => {
    if (req.url.startsWith("/api/auth/") || req.url.startsWith("/health") || req.url.startsWith("/admin")) {
      req.principal = { type: "anonymous" };
      return;
    }
    const resolved = await resolvePrincipal(req, {
      auth,
      apiPool: pools.get("api"),
      compat,
      tenantsEnabled: cfg.modules.has("tenants"),
    });
    if (!resolved) {
      if (req.url.startsWith("/rest/v1") || req.url.startsWith("/auth/v1")) {
        return reply
          .status(401)
          .send({ code: "PGRST301", message: "invalid or expired token", details: null, hint: null });
      }
      return reply
        .status(401)
        .send(new LorzError("UNAUTHENTICATED", "invalid or expired credentials").toJSON());
    }
    req.principal = resolved.principal;
    req.authMethod = resolved.method;
    // CSRF: cookie-authenticated state changes must come from a trusted origin.
    if (resolved.method === "cookie" && !SAFE_METHODS.has(req.method)) {
      const origin =
        req.headers.origin ?? (req.headers.referer ? new URL(req.headers.referer).origin : undefined);
      if (!origin || !trustedOrigins.has(origin)) {
        return reply.status(403).send(new LorzError("FORBIDDEN", "cross-site request rejected").toJSON());
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send(
        new LorzError("VALIDATION_FAILED", "request validation failed", {
          issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        }).toJSON(),
      );
    }
    const e = isLorzError(err) ? err : mapPgError(err);
    if (e) {
      if (e.status >= 500) req.log.error({ err }, "request failed");
      return reply.status(e.status).send(e.toJSON());
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      const code =
        status === 429
          ? "RATE_LIMITED"
          : status === 413
            ? "PAYLOAD_TOO_LARGE"
            : status === 404
              ? "NOT_FOUND"
              : "BAD_REQUEST";
      return reply.status(status).send(new LorzError(code, (err as Error).message).toJSON());
    }
    req.log.error({ err, url: req.url }, "unhandled error");
    return reply.status(500).send(new LorzError("INTERNAL", "internal server error").toJSON());
  });

  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode >= 500 || reply.elapsedTime > 1000) {
      req.log.warn(
        {
          method: req.method,
          url: req.url.split("?")[0],
          status: reply.statusCode,
          ms: Math.round(reply.elapsedTime),
        },
        "request",
      );
    } else if (logger.isLevelEnabled("debug")) {
      req.log.debug(
        {
          method: req.method,
          url: req.url.split("?")[0],
          status: reply.statusCode,
          ms: Math.round(reply.elapsedTime),
        },
        "request",
      );
    }
  });

  // --- Health ---------------------------------------------------------------------
  app.get("/health/live", { schema: { hide: true } }, async () => ({ status: "ok" }));
  app.get("/health/ready", { schema: { hide: true } }, async (_req, reply) => {
    try {
      await pools.get("api").query("select 1");
      return { status: "ok", version: VERSION };
    } catch {
      return reply.status(503).send({ status: "unavailable" });
    }
  });
  app.get("/api/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  // --- Modules ------------------------------------------------------------------------
  registerAuthRoutes(app, auth, cfg.PUBLIC_URL);
  registerAccountRoutes(app, { pools });
  const setupToken = cfg.LORZ_SETUP_TOKEN ?? randomToken(24);
  registerSetupRoutes(app, {
    pools,
    auth,
    setupToken,
    passwordCheck: (pw, email) => checkPassword(pw, passwordPolicy, { email }),
  });
  registerAdminRoutes(app, {
    pools,
    auth,
    jobs,
    version: VERSION,
    modules: [...cfg.modules],
    startedAt,
  });
  if (cfg.modules.has("tenants")) {
    registerTenantRoutes(app, {
      apiPool: pools.get("api"),
      mailer,
      catalog,
      publicUrl: cfg.PUBLIC_URL,
      appName: cfg.LORZ_APP_NAME,
    });
  }

  let engine: DataEngine | null = null;
  const dataConfig = mergeConfigs(
    opts.dataApi ?? {},
    cfg.LORZ_DATA_API_CONFIG ? loadDataApiConfig(cfg.LORZ_DATA_API_CONFIG) : {},
  );
  if (cfg.modules.has("data-api")) {
    const cat = await loadCatalog(pools.get("service"), dataConfig);
    engine = new DataEngine(pools.get("api"), cat, (err) => logger.error({ err }, "data api query failed"));
    registerDataRoutes(app, engine, { prefix: "/api/v1", tablePath: "/data", style: "lorz" });
  }
  if (compat) {
    registerCompatRoutes(app, {
      auth,
      tokens: compat.tokens,
      sessions: compat.sessions,
      engine,
      publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
      publicUrl: cfg.PUBLIC_URL,
      logger,
    });
  }

  // --- Admin UI (static SPA) -------------------------------------------------------------
  const adminDir = cfg.LORZ_ADMIN_DIR ?? join(process.cwd(), "apps/admin/dist");
  if (cfg.modules.has("admin") && existsSync(join(adminDir, "index.html"))) {
    await app.register(import("@fastify/static"), {
      root: adminDir,
      prefix: "/admin/",
      wildcard: false,
      maxAge: "1h",
      immutable: false,
    });
    const index = async (
      _req: unknown,
      reply: { sendFile: (f: string) => unknown; header: (k: string, v: string) => unknown },
    ) => {
      reply.header("cache-control", "no-cache");
      return reply.sendFile("index.html");
    };
    app.get("/admin", { schema: { hide: true } }, index as never);
    app.get("/admin/*", { schema: { hide: true } }, async (req, reply) => {
      const path = (req.params as { "*": string })["*"];
      if (path.startsWith("assets/")) return reply.sendFile(path);
      return index(req, reply as never);
    });
    app.get("/", { schema: { hide: true } }, async (_req, reply) => reply.redirect("/admin"));
  }

  return {
    app,
    pools,
    auth,
    mailer,
    jobs,
    events,
    catalog,
    setupToken,
    async start() {
      if (jobs) await jobs.start();
    },
    async close() {
      await app.close();
      if (jobs) await jobs.stop();
      await pools.close();
    },
  };
}
