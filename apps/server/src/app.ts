import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { auditAs } from "@lorzobase/audit";
import { checkPassword, createAuth, type LorzAuth, registerAuthRoutes } from "@lorzobase/auth";
import { BackupService } from "@lorzobase/backups";
import { type LorzConfig, loadedPresence } from "@lorzobase/config";
import {
  createLogger,
  deriveKey,
  EventBus,
  isLorzError,
  type Logger,
  LorzError,
  randomToken,
  safeEqual,
} from "@lorzobase/core";
import {
  type DataApiConfig,
  DataEngine,
  loadCatalog,
  loadDataApiConfig,
  mergeConfigs,
  registerDataRoutes,
} from "@lorzobase/data-api";
import { mapPgError, Pools, roleNames, sslOption, withServiceTransaction } from "@lorzobase/database";
import { type FunctionDefinition, FunctionRuntime, registerFunctionRoutes } from "@lorzobase/functions";
import { Jobs } from "@lorzobase/jobs";
import { LogTransport, Mailer, type MailTransport, SmtpTransport } from "@lorzobase/mail";
import {
  DEFAULT_PUSH_HOSTS,
  NotifyWorker,
  registerPushRoutes,
  resolveVapidKeys,
  vapidSubject,
} from "@lorzobase/notify";
import { PermissionCatalog } from "@lorzobase/permissions";
import { RealtimeHub, Rooms, registerRealtimeRoutes, registerRealtimeSockets } from "@lorzobase/realtime";
import { KeyRing, SecretStore } from "@lorzobase/secrets";
import {
  FtpDriver,
  LocalDriver,
  registerStorageRoutes,
  S3Driver,
  SftpDriver,
  type StorageDriver,
  StorageService,
} from "@lorzobase/storage";
import { AccessTokens, RedirectPolicy, registerCompatRoutes, SessionStore } from "@lorzobase/supabase-compat";
import { CronRunner, EdgeFunctions, NetWorker, PostgresChanges } from "@lorzobase/supabase-db";
import { registerTenantRoutes } from "@lorzobase/tenants";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import pg from "pg";
import { registerAccountRoutes, registerSetupRoutes } from "./account-routes";
import { registerAdminRoutes } from "./admin-routes";
import { ApiRegistry } from "./api-registry";
import { registerBackupRoutes } from "./backup-routes";
import { registerDatabaseRoutes } from "./database-routes";
import { dbDiff } from "./db-diff";
import { TableEditor } from "./db-editor";
import { DatabaseInspector } from "./db-inspector";
import { registerMailRoutes } from "./mail-routes";
import { registerMcp } from "./mcp";
import { ManagedFunctions } from "./mcp-functions";
import { registerMetrics } from "./metrics";
import { registerMigrationRoutes } from "./migration-routes";
import { type AuthMethod, principalFromBearer, resolvePrincipal } from "./principal";
import { type AppModule, moduleDataApi, resolveModules } from "./project";
import { RequestLog, registerRequestLogRoutes } from "./request-log";
import { registerSecretRoutes } from "./secret-routes";
import { setupChecks } from "./setup-checks";

export { type AppModule, defineModule, type ModuleContext } from "./project";

export const VERSION = "1.0.0-rc.1";

export interface BuildOptions {
  logger?: Logger;
  /** Replace the mail transport (tests). */
  mailTransport?: MailTransport;
  /** Additional data API exposures registered in code by the application. */
  dataApi?: DataApiConfig;
  /** Disable Better Auth's rate limiter (tests only). */
  disableAuthRateLimit?: boolean;
  /** Server functions registered in code (in addition to LORZ_FUNCTIONS_DIR). */
  functions?: FunctionDefinition[];
  /** Application modules registered in code (in addition to LORZ_PROJECT_DIR). */
  modules?: AppModule[];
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
  secrets: SecretStore | null;
  storage: StorageService | null;
  backups: BackupService | null;
  functions: FunctionRuntime | null;
  realtime: RealtimeHub | null;
  /** pg_net compatibility worker (module supabase-db; only where background work runs). */
  net: NetWorker | null;
  notify: NotifyWorker | null;
  /** pg_cron compatibility (module supabase-db; only where background work runs). */
  cron: CronRunner | null;
  /** postgres_changes for supabase-js (module supabase-db; where WebSockets are served). */
  pgChanges: PostgresChanges | null;
  /** Supabase Edge Functions in Deno (module supabase-db with LORZ_EDGE_FUNCTIONS_DIR). */
  edge: EdgeFunctions | null;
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
  const appModules = await resolveModules(cfg, opts.modules ?? []);
  for (const m of appModules) if (m.permissions?.length) catalog.register(...m.permissions);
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
      magicLink: cfg.AUTH_MAGIC_LINK,
      emailOtp: cfg.AUTH_EMAIL_OTP,
      anonymous: cfg.AUTH_ANONYMOUS,
      oidcProviders: cfg.AUTH_OIDC_PROVIDERS,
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

  const keyring = cfg.LORZ_MASTER_KEYS ? new KeyRing(cfg.LORZ_MASTER_KEYS) : null;
  const secrets =
    cfg.modules.has("secrets") && keyring ? new SecretStore(pools.get("service"), keyring) : null;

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

  // --- Storage ----------------------------------------------------------------------
  // Drivers are shared by storage and backups.
  const drivers = new Map<string, StorageDriver>([["local", new LocalDriver(cfg.STORAGE_LOCAL_ROOT)]]);
  if (
    cfg.STORAGE_S3_ENDPOINT &&
    cfg.STORAGE_S3_BUCKET &&
    cfg.STORAGE_S3_ACCESS_KEY_ID &&
    cfg.STORAGE_S3_SECRET_ACCESS_KEY
  ) {
    drivers.set(
      "s3",
      new S3Driver({
        endpoint: cfg.STORAGE_S3_ENDPOINT,
        region: cfg.STORAGE_S3_REGION,
        bucket: cfg.STORAGE_S3_BUCKET,
        accessKeyId: cfg.STORAGE_S3_ACCESS_KEY_ID,
        secretAccessKey: cfg.STORAGE_S3_SECRET_ACCESS_KEY,
        forcePathStyle: cfg.STORAGE_S3_FORCE_PATH_STYLE,
        prefix: cfg.STORAGE_S3_PREFIX,
      }),
    );
  }
  if (cfg.STORAGE_FTP_URL) drivers.set("ftp", new FtpDriver(new URL(cfg.STORAGE_FTP_URL)));
  if (cfg.STORAGE_SFTP_URL) {
    drivers.set(
      "sftp",
      new SftpDriver({
        url: new URL(cfg.STORAGE_SFTP_URL),
        privateKeyPath: cfg.STORAGE_SFTP_PRIVATE_KEY_PATH,
        hostFingerprint: cfg.STORAGE_SFTP_HOST_FINGERPRINT,
      }),
    );
  }
  let storage: StorageService | null = null;
  if (cfg.modules.has("storage")) {
    storage = new StorageService(
      pools,
      drivers,
      {
        ...(cfg.STORAGE_TMP_DIR ? { tmpDir: cfg.STORAGE_TMP_DIR } : {}),
        defaultTenantQuota: cfg.STORAGE_DEFAULT_TENANT_QUOTA_BYTES,
        signingSecret: deriveKey(cfg.AUTH_SECRET, "storage-links"),
        clamav: cfg.STORAGE_CLAMAV_HOST
          ? { host: cfg.STORAGE_CLAMAV_HOST, port: cfg.STORAGE_CLAMAV_PORT }
          : undefined,
        hardMaxBytes: cfg.STORAGE_MAX_UPLOAD_BYTES,
        gcGraceSeconds: cfg.STORAGE_GC_GRACE_SECONDS,
        transform: cfg.STORAGE_IMAGE_TRANSFORM
          ? {
              maxSourceBytes: cfg.STORAGE_TRANSFORM_MAX_SOURCE_BYTES,
              maxPixels: cfg.STORAGE_TRANSFORM_MAX_PIXELS,
              concurrency: cfg.STORAGE_TRANSFORM_CONCURRENCY,
              cacheBytes: cfg.STORAGE_TRANSFORM_CACHE_MB * 1024 * 1024,
            }
          : undefined,
      },
      logger,
      keyring,
    );
    if (jobs) {
      jobs.define({
        name: "maintenance.storage",
        cron: "*/5 * * * *",
        options: { concurrency: 1, retryLimit: 1 },
        handler: async () => {
          const r = await (storage as StorageService).maintain();
          if (r.expired || r.collected || r.failed) logger.info(r, "storage maintenance");
        },
      });
    }
  }

  // --- Realtime ----------------------------------------------------------------------
  const realtime =
    cfg.modules.has("realtime") && cfg.LORZ_MODE !== "worker"
      ? new RealtimeHub(
          () =>
            new pg.Client({
              connectionString: pools.urls.service,
              application_name: `${cfg.dbRolePrefix}:realtime`,
              ssl: sslOption(cfg.DB_SSL),
            }),
          pools.get("service"),
          pools.get("api"),
          {
            maxConnections: cfg.REALTIME_MAX_CONNECTIONS,
            maxPerPrincipal: cfg.REALTIME_MAX_PER_PRINCIPAL,
            reauthorizeMs: 60_000,
            pollMs: 5_000,
          },
          logger,
        )
      : null;
  const publish = async (channel: string, event: string, payload: unknown) => {
    await pools
      .get("service")
      .query("select lorz.realtime_publish($1, $2, $3::jsonb)", [
        channel,
        event,
        JSON.stringify(payload ?? {}),
      ]);
  };
  if (jobs && cfg.modules.has("realtime")) {
    jobs.define({
      name: "maintenance.realtime",
      cron: "23 * * * *",
      options: { concurrency: 1, retryLimit: 1 },
      handler: async () => {
        await pools
          .get("service")
          .query("delete from lorz.realtime_events where created_at < now() - make_interval(hours => $1)", [
            cfg.REALTIME_RETENTION_HOURS,
          ]);
      },
    });
  }

  // --- Backups ------------------------------------------------------------------------
  let backups: BackupService | null = null;
  if (drivers.has(cfg.BACKUP_DRIVER)) {
    backups = new BackupService(
      pools.get("service"),
      drivers,
      keyring,
      {
        databaseUrl: cfg.DATABASE_URL,
        driver: cfg.BACKUP_DRIVER,
        keep: cfg.BACKUP_KEEP,
        encrypt: cfg.BACKUP_ENCRYPT ?? keyring !== null,
        pgDump: cfg.PG_DUMP_PATH,
        pgRestore: cfg.PG_RESTORE_PATH,
        tmpDir: cfg.STORAGE_TMP_DIR,
        timeoutMs: cfg.BACKUP_TIMEOUT_SECONDS * 1000,
        files: cfg.BACKUP_FILES,
      },
      logger,
    );
    if (jobs && cfg.BACKUP_CRON) {
      const svc = backups;
      jobs.define({
        name: "maintenance.backup",
        cron: cfg.BACKUP_CRON,
        options: { concurrency: 1, retryLimit: 1 },
        handler: async () => {
          await svc.create("schedule");
        },
      });
    }
    if (jobs && cfg.BACKUP_RESTORE_TEST_CRON) {
      const svc = backups;
      jobs.define({
        name: "maintenance.backup-restore-test",
        cron: cfg.BACKUP_RESTORE_TEST_CRON,
        options: { concurrency: 1, retryLimit: 0 },
        handler: async () => {
          await svc.testLatest();
        },
      });
    }
  } else {
    logger.warn({ driver: cfg.BACKUP_DRIVER }, "backup driver not configured – backups disabled");
  }

  // --- Functions ---------------------------------------------------------------------
  const edge =
    cfg.modules.has("supabase-db") && cfg.LORZ_EDGE_FUNCTIONS_DIR && cfg.LORZ_MODE !== "worker"
      ? new EdgeFunctions({
          dir: cfg.LORZ_EDGE_FUNCTIONS_DIR,
          denoPath: cfg.DENO_PATH,
          cacheDir: cfg.EDGE_FUNCTIONS_CACHE_DIR,
          selfUrl: cfg.LORZ_MODE === "all" ? `http://127.0.0.1:${cfg.PORT}` : cfg.PUBLIC_URL,
          publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
          serviceRoleKey: cfg.COMPAT_SERVICE_ROLE_KEYS[0],
          idleSeconds: cfg.EDGE_FUNCTIONS_IDLE_SECONDS,
          maxProcesses: cfg.EDGE_FUNCTIONS_MAX,
          logger,
        })
      : null;

  const managedFunctions =
    cfg.modules.has("mcp") && cfg.MCP_FUNCTION_DEPLOYMENT_ENABLED
      ? new ManagedFunctions(
          pools,
          cfg.DENO_PATH,
          Boolean(jobs),
          cfg.modules.has("functions"),
          cfg.modules.has("supabase-db"),
        )
      : null;
  if (edge) managedFunctions?.reserve(edge.names);
  let functions: FunctionRuntime | null = null;
  if (cfg.modules.has("functions")) {
    functions = new FunctionRuntime({
      pools,
      secrets,
      jobs,
      events,
      logger,
      fetchAllowHosts: cfg.FUNCTIONS_FETCH_ALLOW_HOSTS,
      ...(cfg.modules.has("realtime")
        ? { publish: (c: string, e: string, p: unknown) => publish(c, e, p) }
        : {}),
    });
    if (opts.functions?.length) functions.register(...opts.functions);
    for (const m of appModules) if (m.functions?.length) functions.register(...m.functions);
    if (cfg.LORZ_FUNCTIONS_DIR) {
      const n = await functions.loadDirectory(cfg.LORZ_FUNCTIONS_DIR);
      logger.info({ count: n, dir: cfg.LORZ_FUNCTIONS_DIR }, "functions loaded");
    }
    if (managedFunctions) {
      managedFunctions.reserve(functions.list().map((d) => d.name));
      functions.register(...(await managedFunctions.nativeDefinitions()));
    }
    functions.wire();
    if (jobs) {
      const rt = functions;
      jobs.define({
        name: "maintenance.functions",
        cron: "41 2 * * *",
        options: { concurrency: 1, retryLimit: 1 },
        handler: async () => {
          await rt.prune(30);
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  const app = Fastify({
    // Per-request info logs are off (resource usage); slow and failed requests are logged in onResponse.
    loggerInstance: logger.child(
      { component: "http" },
      { level: logger.level === "silent" ? "silent" : logger.isLevelEnabled("debug") ? "debug" : "warn" },
    ),
    trustProxy: cfg.trustProxy as boolean | string,
    bodyLimit: cfg.BODY_LIMIT_BYTES,
    requestIdHeader: "x-request-id",
    genReqId: () => randomToken(12),
    routerOptions: { maxParamLength: 200 },
  }) as unknown as FastifyInstance;
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Like PostgREST, accept an empty body with Content-Type: application/json (supabase-js sends it on DELETE).
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = (body as string).trim();
    if (text === "") return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }), undefined);
    }
  });
  if (cfg.modules.has("mcp") && cfg.MCP_OAUTH_ENABLED) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
      done(null, body),
    );
  }
  // Supabase service keys only count with the module supabase-db (role service_role).
  const serviceRoleKeys = cfg.modules.has("supabase-db") ? cfg.COMPAT_SERVICE_ROLE_KEYS : [];
  if (serviceRoleKeys.some((k) => k.length < 32))
    throw new Error("COMPAT_SERVICE_ROLE_KEYS: each key needs at least 32 characters");
  const hasServiceKey = (req: FastifyRequest) => {
    const { authorization, apikey } = req.headers;
    const sent = [authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "", apikey];
    return sent.some(
      (v) => typeof v === "string" && v !== "" && serviceRoleKeys.some((k) => safeEqual(k, v)),
    );
  };

  app.decorate("lorzPolicy", { adminRequire2fa: cfg.AUTH_ADMIN_REQUIRE_2FA ?? cfg.isProduction });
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
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    // No allowedHeaders: the requested ones are confirmed. Only origins from CORS_ORIGINS get an
    // answer at all, and a fixed list breaks browsers whenever supabase-js adds a header
    // (x-supabase-api-version, accept-profile, x-retry-count, x-upsert, …).
    exposedHeaders: ["content-range", "x-next-cursor", "x-request-id", "retry-after"],
    maxAge: 600,
  });
  if (cfg.RATE_LIMIT_PER_MINUTE > 0) {
    // Routes may set stricter limits (config.rateLimit). The general limit is an application
    // hook that runs before everything below: route-level hooks would only run after identity
    // resolution and would never see edge functions, rejected credentials or unknown paths.
    await app.register(import("@fastify/rate-limit"), {
      global: false,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.ip,
    });
    const check = app.createRateLimit({
      max: cfg.RATE_LIMIT_PER_MINUTE,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.ip,
      // Server code with the service key (e.g. pg_net calling edge functions) is not limited.
      allowList: (req) => req.url.startsWith("/health") || hasServiceKey(req),
    });
    app.addHook("onRequest", async (req, reply) => {
      const r = await check(req);
      if (r.isAllowed) return;
      reply
        .header("x-ratelimit-limit", r.max)
        .header("x-ratelimit-remaining", r.remaining)
        .header("x-ratelimit-reset", r.ttlInSeconds);
      if (!r.isExceeded) return;
      req.principal = { type: "anonymous" };
      return reply
        .header("retry-after", r.ttlInSeconds)
        .status(429)
        .send(
          new LorzError("RATE_LIMITED", `Rate limit exceeded, retry in ${r.ttlInSeconds} seconds`).toJSON(),
        );
    });
  }

  await app.register(import("@fastify/swagger"), {
    openapi: {
      info: {
        title: `${cfg.LORZ_APP_NAME} API`,
        version: VERSION,
        description: "LorzoBase REST API. Error codes: see docs/api/error-codes.md",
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

  // Module supabase-db: sends requests queued by net.http_* (only where background work runs).
  const net =
    cfg.modules.has("supabase-db") && runWorkers
      ? new NetWorker({
          pool: pools.get("service"),
          listenUrl: pools.urls.service,
          logger,
          supabaseUrl: cfg.SUPABASE_PROJECT_URL,
          selfUrl: cfg.LORZ_MODE === "all" ? `http://127.0.0.1:${cfg.PORT}` : cfg.PUBLIC_URL,
          allowPrivateHosts: cfg.NET_ALLOW_PRIVATE_HOSTS,
          concurrency: cfg.NET_CONCURRENCY,
          ssl: sslOption(cfg.DB_SSL),
        })
      : null;

  // Module supabase-db: executes pg_cron jobs (cron.job) with the owner role.
  const cron =
    cfg.modules.has("supabase-db") && runWorkers
      ? new CronRunner({
          url: cfg.DATABASE_URL,
          ownerRole: roleNames(cfg.dbRolePrefix).owner,
          logger,
          concurrency: cfg.CRON_CONCURRENCY,
          ssl: sslOption(cfg.DB_SSL),
        })
      : null;

  // Module notify: web push and app mails queued in lorz.notify_outbox.
  const pushHosts = [...DEFAULT_PUSH_HOSTS, ...cfg.PUSH_ALLOWED_HOSTS];
  const vapid = cfg.modules.has("notify")
    ? await resolveVapidKeys({
        pool: pools.get("service"),
        publicKey: cfg.PUSH_VAPID_PUBLIC_KEY,
        privateKey: cfg.PUSH_VAPID_PRIVATE_KEY,
        keyring,
        logger,
      })
    : null;
  const notify =
    cfg.modules.has("notify") && runWorkers
      ? new NotifyWorker({
          pool: pools.get("service"),
          listenUrl: pools.urls.service,
          logger,
          mailer,
          vapid: vapid
            ? { ...vapid, subject: vapidSubject(cfg.PUSH_VAPID_SUBJECT, cfg.MAIL_FROM, cfg.PUBLIC_URL) }
            : null,
          pushHosts,
          concurrency: cfg.NOTIFY_CONCURRENCY,
          maxAttempts: cfg.NOTIFY_MAX_ATTEMPTS,
          retentionDays: cfg.NOTIFY_RETENTION_DAYS,
          ssl: sslOption(cfg.DB_SSL),
        })
      : null;

  // Module supabase-db: postgres_changes for supabase-js channels (where WebSockets are served).
  const pgChanges =
    cfg.modules.has("supabase-db") && cfg.modules.has("realtime") && cfg.LORZ_MODE !== "worker"
      ? new PostgresChanges({
          apiPool: pools.get("api"),
          ownerUrl: cfg.DATABASE_URL,
          ownerRole: roleNames(cfg.dbRolePrefix).owner,
          logger,
          ssl: sslOption(cfg.DB_SSL),
        })
      : null;

  // Module supabase-db: unmodified Supabase Edge Functions in Deno (only with a functions dir).
  const trustedOrigins = new Set([new URL(cfg.PUBLIC_URL).origin, ...cfg.CORS_ORIGINS]);
  const compatEnabled = cfg.modules.has("supabase-compat");
  const compat = compatEnabled
    ? {
        tokens: new AccessTokens(
          cfg.AUTH_SECRET,
          cfg.PUBLIC_URL,
          cfg.COMPAT_JWT_TTL_SECONDS,
          cfg.COMPAT_JWT_ISSUER,
        ),
        sessions: new SessionStore(pools.get("auth"), cfg.modules.has("supabase-db")),
      }
    : null;

  if (cfg.METRICS_ENABLED) {
    registerMetrics(app, {
      pools,
      token: cfg.METRICS_TOKEN,
      version: VERSION,
      ...(realtime ? { realtimeConnections: () => realtime.connections } : {}),
    });
  }

  if (managedFunctions && cfg.modules.has("supabase-db")) {
    app.addHook("onRequest", async (req, reply) => {
      const match = /^\/functions\/v1\/([a-z][a-z0-9-]{1,50})(?:[/?].*)?$/.exec(req.url);
      const name = match?.[1];
      if (!name || edge?.names.has(name)) return;
      const row = await managedFunctions.active(name);
      if (!row || row.spec.kind !== "edge") return;
      if (!row.enabled) return reply.status(404).send({ error: "function disabled" });
      if (row.spec.verifyJwt && req.method !== "OPTIONS") {
        const resolved = await resolvePrincipal(req, {
          auth,
          apiPool: pools.get("api"),
          compat,
          publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
          tenantsEnabled: cfg.modules.has("tenants"),
          serviceRoleKeys,
        });
        if (!resolved || resolved.principal.type === "anonymous")
          return reply.status(401).send({ error: "authentication required" });
        if (resolved.method === "cookie") return reply.status(403).send({ error: "use a bearer credential" });
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      if (!["GET", "HEAD"].includes(req.method)) {
        for await (const chunk of req.raw) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += b.length;
          if (bytes > Math.min(cfg.BODY_LIMIT_BYTES, 131072))
            return reply.status(413).send({ error: "managed function input too large" });
          chunks.push(b);
        }
      }
      const headers = Object.fromEntries(
        ["content-type", "accept", "x-request-id"].flatMap((k) =>
          typeof req.headers[k] === "string" ? [[k, req.headers[k]]] : [],
        ),
      );
      const response = await managedFunctions.edgeResponse(row, {
        url: new URL(req.url, cfg.PUBLIC_URL).toString(),
        method: req.method,
        headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      reply
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "no-store")
        .type(response.contentType)
        .status(response.status);
      return reply.send([204, 205, 304].includes(response.status) ? undefined : response.body);
    });
  }
  // Supabase Edge Functions (module supabase-db): /functions/v1/<name> is proxied to Deno.
  // Runs before identity resolution so verify_jwt = false functions (webhooks) receive any
  // Authorization header unchanged; for the others a valid credential is required, as in Supabase.
  if (edge) {
    const edgeFns = edge;
    app.addHook("onRequest", async (req, reply) => {
      const m = /^\/functions\/v1\/([A-Za-z0-9_-]{1,63})(\/[^?]*)?(\?.*)?$/.exec(req.url);
      const name = m?.[1];
      if (!m || !name || !edgeFns.names.has(name)) return;
      if (edgeFns.requiresJwt(name) && req.method !== "OPTIONS") {
        // supabase-js with sb_publishable_/sb_secret_ keys sends only the apikey header.
        const apikey = typeof req.headers.apikey === "string" ? req.headers.apikey : "";
        const knownKey =
          !req.headers.authorization &&
          apikey !== "" &&
          [cfg.COMPAT_PUBLISHABLE_KEY, ...serviceRoleKeys].some(
            (k) => k !== undefined && safeEqual(k, apikey),
          );
        const who = knownKey
          ? true
          : req.headers.authorization
            ? await resolvePrincipal(req, {
                auth,
                apiPool: pools.get("api"),
                compat,
                publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
                tenantsEnabled: cfg.modules.has("tenants"),
                serviceRoleKeys,
              })
            : null;
        if (!who)
          return reply.status(401).send({ code: 401, msg: "Missing or invalid authorization header" });
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined || ["host", "connection", "keep-alive", "transfer-encoding"].includes(k))
          continue;
        headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      }
      headers.set("x-forwarded-for", req.ip);
      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      try {
        const res = await edgeFns.invoke(name, {
          method: req.method,
          path: (m[2] ?? "") + (m[3] ?? ""),
          headers,
          body: hasBody ? (Readable.toWeb(req.raw) as ReadableStream) : null,
        });
        reply.status(res.status);
        res.headers.forEach((value, key) => {
          if (!["connection", "keep-alive", "transfer-encoding", "content-length"].includes(key))
            reply.header(key, value);
        });
        return reply.send(
          res.body ? Readable.fromWeb(res.body as import("node:stream/web").ReadableStream) : null,
        );
      } catch (err) {
        logger.error({ fn: name, err: (err as Error).message }, "edge function failed");
        return reply.status(503).send({ code: 503, msg: "edge function unavailable" });
      }
    });
  }

  // Identity resolution for everything except Better Auth's own endpoints.
  app.addHook("onRequest", async (req, reply) => {
    if (
      req.url.startsWith("/api/auth/") ||
      req.url.startsWith("/health") ||
      req.url.startsWith("/admin") ||
      req.url === "/metrics" ||
      (cfg.modules.has("mcp") &&
        cfg.MCP_OAUTH_ENABLED &&
        ["/oauth/mcp/token", "/oauth/mcp/revoke"].includes(req.url.split("?")[0] ?? "")) ||
      // The MCP endpoint authenticates its own tokens (lorz_mcp_…); no cookies, so no CSRF.
      (cfg.modules.has("mcp") && (req.url === "/mcp" || req.url.startsWith("/mcp?")))
    ) {
      req.principal = { type: "anonymous" };
      return;
    }
    const resolved = await resolvePrincipal(req, {
      auth,
      apiPool: pools.get("api"),
      compat,
      publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
      tenantsEnabled: cfg.modules.has("tenants"),
      serviceRoleKeys,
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

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });
  const requestLog = new RequestLog();
  requestLog.register(app);
  registerRequestLogRoutes(app, requestLog);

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
    diagnostics: () => ({
      config: {
        ok: true,
        issues: [],
        production: cfg.isProduction,
        present: loadedPresence(cfg),
      },
      database: { ok: true },
      checks: setupChecks(cfg),
      modules: [...cfg.modules],
    }),
  });
  if (backups) registerBackupRoutes(app, backups);
  const inspector = new DatabaseInspector(pools);
  const editor = cfg.ADMIN_DATABASE_EDIT
    ? new TableEditor({ pools, migrateUrl: cfg.DATABASE_URL, ownerRole: roleNames(cfg.dbRolePrefix).owner })
    : null;
  const diff = () => dbDiff(cfg, logger, { appModules });
  registerDatabaseRoutes(app, inspector, editor, diff);
  if (cfg.modules.has("migration")) registerMigrationRoutes(app, { cfg, storage, secrets, logger });
  registerMailRoutes(app, { pools, mailer, cfg });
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
    moduleDataApi(appModules),
    cfg.LORZ_DATA_API_CONFIG ? loadDataApiConfig(cfg.LORZ_DATA_API_CONFIG) : {},
  );
  const persistedRegistry =
    cfg.modules.has("data-api") &&
    (
      await pools
        .get("service")
        .query<{ exists: boolean }>("select to_regclass('lorz.mcp_api_registry') is not null as exists")
    ).rows[0]?.exists;
  const registry = persistedRegistry ? new ApiRegistry(pools, dataConfig) : null;
  if (cfg.modules.has("data-api")) {
    const cat = registry ? await registry.catalog() : await loadCatalog(pools.get("service"), dataConfig);
    engine = new DataEngine(
      pools.get("api"),
      cat,
      (err) => logger.error({ err }, "data api query failed"),
      registry ? () => registry.catalog() : undefined,
    );
    registerDataRoutes(app, engine, { prefix: "/api/v1", tablePath: "/data", style: "lorz" });
  }
  if (cfg.modules.has("mcp")) {
    registerMcp(app, {
      pools,
      inspector,
      storage,
      functions,
      backups,
      requestLog,
      version: VERSION,
      modules: [...cfg.modules],
      registry,
      editor,
      diff,
      secrets,
      authSecret: cfg.AUTH_SECRET,
      ownerRole: roleNames(cfg.dbRolePrefix).owner,
      sqlMigrationUrl: cfg.MCP_SQL_MIGRATION_URL,
      oauthEnabled: cfg.MCP_OAUTH_ENABLED,
      publicUrl: cfg.PUBLIC_URL,
      allowInsecureOAuth: cfg.NODE_ENV === "test",
      config: cfg,
      managedFunctions,
      edge,
    });
  }
  if (compat) {
    registerCompatRoutes(app, {
      auth,
      tokens: compat.tokens,
      sessions: compat.sessions,
      engine,
      publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
      serviceRoleKeys,
      publicUrl: cfg.PUBLIC_URL,
      features: { emailOtp: cfg.AUTH_EMAIL_OTP, anonymous: cfg.AUTH_ANONYMOUS },
      redirects: new RedirectPolicy(
        cfg.COMPAT_SITE_URL ?? cfg.CORS_ORIGINS[0] ?? cfg.PUBLIC_URL,
        cfg.COMPAT_REDIRECT_URLS,
        [cfg.PUBLIC_URL, ...cfg.CORS_ORIGINS],
      ),
      mailer,
      audit: (action, userId, metadata) =>
        withServiceTransaction(pools.get("service"), (db) =>
          auditAs(db, {
            actorType: "system",
            action,
            targetType: "user",
            targetId: userId,
            metadata: { ...metadata, via: "service_key" },
          }),
        ),
      passwordCheck: (pw, email) => checkPassword(pw, passwordPolicy, { email }),
      rateLimit: !opts.disableAuthRateLimit,
      logger,
    });
  }

  if (secrets) registerSecretRoutes(app, secrets, pools.get("api"));
  if (storage)
    registerStorageRoutes(app, storage, cfg.STORAGE_MAX_UPLOAD_BYTES, {
      tmpDir: cfg.STORAGE_TMP_DIR ?? join(tmpdir(), "lorz-uploads"),
      logger,
      corsOrigins: cfg.CORS_ORIGINS,
    });
  if (functions) registerFunctionRoutes(app, functions, { bodyLimit: cfg.BODY_LIMIT_BYTES, pools });
  if (cfg.modules.has("notify"))
    registerPushRoutes(app, {
      pool: pools.get("service"),
      publicKey: () => vapid?.publicKey ?? null,
      pushHosts,
    });
  if (realtime) {
    registerRealtimeRoutes(app, realtime);
    const rooms = new Rooms(
      { maxPayloadBytes: cfg.REALTIME_MAX_BROADCAST_BYTES, maxPresenceBytes: 4096 },
      (message) => realtime.notifyBroadcast(message),
      logger,
    );
    realtime.onBroadcast = (payload) => rooms.receiveRemote(payload);
    const tokenDeps = {
      auth,
      apiPool: pools.get("api"),
      compat,
      publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
      tenantsEnabled: cfg.modules.has("tenants"),
      serviceRoleKeys,
    };
    registerRealtimeSockets(app, {
      hub: realtime,
      rooms,
      logger,
      resolveToken: async (token) => (await principalFromBearer(token, tokenDeps))?.principal ?? null,
      publishableKey: cfg.COMPAT_PUBLISHABLE_KEY,
      trustedOrigins: [...trustedOrigins],
      isCookieAuth: (req) => req.authMethod === "cookie",
      openChannels: cfg.REALTIME_OPEN_CHANNELS,
      postgresChanges: pgChanges,
    });
  }
  const moduleContext = { config: cfg, pools, logger, events, catalog, jobs, secrets, storage, realtime };
  for (const m of appModules) {
    if (!m.routes) continue;
    await app.register(async (scope) => {
      await m.routes?.(scope, { ...moduleContext, logger: logger.child({ module: m.name }) });
    });
  }

  // --- Admin UI (static SPA) -------------------------------------------------------------
  const adminDir = resolve(cfg.LORZ_ADMIN_DIR ?? join(process.cwd(), "apps/admin/dist"));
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
    secrets,
    storage,
    backups,
    functions,
    realtime,
    net,
    notify,
    cron,
    pgChanges,
    edge,
    async start() {
      if (jobs) await jobs.start();
      if (realtime) await realtime.start();
      if (net) await net.start();
      if (notify) await notify.start();
      if (cron) await cron.start();
      if (pgChanges) await pgChanges.start();
      edge?.start();
    },
    async close() {
      await edge?.stop();
      if (pgChanges) await pgChanges.stop();
      if (cron) await cron.stop();
      if (net) await net.stop();
      if (notify) await notify.stop();
      if (realtime) await realtime.stop();
      await app.close();
      if (jobs) await jobs.stop();
      await pools.close();
    },
  };
}
