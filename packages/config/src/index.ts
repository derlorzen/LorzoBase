import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Central, validated configuration for LorzoBase.
 *
 * All settings come from environment variables (12-factor). Values may also be
 * provided through files (Docker secrets): for any variable FOO, setting
 * FOO_FILE=/run/secrets/foo reads the value from that file.
 */

export const MODULE_IDS = [
  "auth",
  "tenants",
  "data-api",
  "jobs",
  "mail",
  "supabase-compat",
  "admin",
  "secrets",
  "storage",
  "functions",
  "realtime",
  /** Supabase migration wizard in the admin UI (opt-in: lets admins connect to external databases). */
  "migration",
  /** MCP server for AI assistants at /mcp (opt-in). */
  "mcp",
  /**
   * Database-side Supabase compatibility for migrated projects (opt-in): Supabase columns on
   * auth.users, pg_net (net.http_*), pg_cron (cron.schedule) and more. New installations do not
   * need it and pay nothing for it.
   */
  "supabase-db",
  /**
   * Web push and app mails sent from SQL, functions or triggers (opt-in): outbox with retries,
   * scheduling and deduplication. Without it no worker, connection or table exists.
   */
  "notify",
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];
/** Modules that are only active when listed explicitly in LORZ_MODULES. */
export const OPT_IN_MODULES: readonly ModuleId[] = ["migration", "mcp", "supabase-db", "notify"];

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .transform((v) => v === "true" || v === "1" || v === "yes");

const csv = (def: string) =>
  z
    .string()
    .default(def)
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );

const secret = (min: number) => z.string().min(min, `must be at least ${min} characters`);

const oidcProviders = z
  .array(
    z
      .object({
        id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
        name: z.string().max(60).optional(),
        discoveryUrl: z.string().url().optional(),
        authorizationUrl: z.string().url().optional(),
        tokenUrl: z.string().url().optional(),
        userInfoUrl: z.string().url().optional(),
        clientId: z.string().min(1),
        clientSecret: z.string().min(1).optional(),
        scopes: z.array(z.string()).default(["openid", "email", "profile"]),
      })
      .refine(
        (p) => p.discoveryUrl || (p.authorizationUrl && p.tokenUrl),
        "discoveryUrl or authorizationUrl+tokenUrl required",
      ),
  )
  .max(20);
export type OidcProvider = z.output<typeof oidcProviders>[number];

const baseSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  LORZ_APP_NAME: z.string().min(1).max(64).default("LorzoBase"),
  LORZ_MODE: z.enum(["all", "api", "worker"]).default("all"),
  LORZ_MODULES: csv(MODULE_IDS.filter((m) => !OPT_IN_MODULES.includes(m)).join(",")),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_URL: z.url().default("http://localhost:3000"),
  TRUST_PROXY: z.string().default("false"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ORIGINS: csv(""),
  /** Global per-IP request limit; 0 disables it (e.g. behind a rate-limiting proxy or for benchmarks). */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(600),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),

  // --- Database -----------------------------------------------------------
  /** Connection used for bootstrap and migrations (owner / admin). */
  DATABASE_URL: z.string().min(1),
  /** Optional explicit runtime connections. If missing they are derived from DATABASE_URL + LORZ_DB_ROLE_SECRET. */
  DATABASE_API_URL: z.string().optional(),
  DATABASE_AUTH_URL: z.string().optional(),
  DATABASE_SERVICE_URL: z.string().optional(),
  /** Optional read-only connection for the admin database browser (derived from LORZ_DB_ROLE_SECRET if missing). */
  DATABASE_INSPECT_URL: z.string().optional(),
  MCP_SQL_MIGRATION_URL: z.string().optional(),
  MCP_SQL_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(60_000),
  MCP_SQL_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  MCP_OAUTH_ENABLED: bool.default(false),
  MCP_CONFIG_MANAGEMENT_ENABLED: bool.default(false),
  MCP_FUNCTION_DEPLOYMENT_ENABLED: bool.default(false),
  LORZ_DB_ROLE_SECRET: secret(32).optional(),
  LORZ_DB_ROLE_PREFIX: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,30}$/, "lowercase letters, digits and underscore; max 31 chars")
    .optional(),
  LORZ_DB_AUTO_BOOTSTRAP: bool.default(false),
  LORZ_DB_AUTO_MIGRATE: bool.default(true),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(500).default(10),
  DB_AUTH_POOL_MAX: z.coerce.number().int().min(1).max(100).default(3),
  DB_SERVICE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(3),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  DB_SSL: z.enum(["disable", "require", "verify-full"]).default("disable"),

  // --- Auth -----------------------------------------------------------------
  AUTH_SECRET: secret(32),
  AUTH_REQUIRE_EMAIL_VERIFICATION: bool.default(true),
  AUTH_ALLOW_SIGNUP: bool.default(true),
  AUTH_PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).max(128).default(10),
  AUTH_PASSWORD_REQUIRE_CLASSES: z.coerce.number().int().min(0).max(4).default(2),
  AUTH_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .default(60 * 60 * 24 * 14),
  AUTH_SESSION_COOKIE_CACHE_SECONDS: z.coerce.number().int().min(0).max(600).default(0),
  AUTH_LOCKOUT_THRESHOLD: z.coerce.number().int().min(3).max(100).default(8),
  AUTH_LOCKOUT_SECONDS: z.coerce.number().int().min(30).default(900),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  LORZ_SETUP_TOKEN: secret(24).optional(),
  /** Passwordless sign-in by link (mail). */
  AUTH_MAGIC_LINK: bool.default(false),
  /** Sign-in / verification by 6-digit code (mail). */
  AUTH_EMAIL_OTP: bool.default(false),
  /** Anonymous (guest) users that can later be linked to a real account. */
  AUTH_ANONYMOUS: bool.default(false),
  /** Platform admins must have two-factor authentication enabled. Default: on in production. */
  AUTH_ADMIN_REQUIRE_2FA: bool.optional(),
  /**
   * Additional OpenID Connect / OAuth2 providers as JSON array:
   * [{"id":"keycloak","discoveryUrl":"https://…/.well-known/openid-configuration","clientId":"…","clientSecret":"…","scopes":["openid","email","profile"]}]
   */
  AUTH_OIDC_PROVIDERS: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v) return [];
      try {
        return oidcProviders.parse(JSON.parse(v));
      } catch (e) {
        ctx.addIssue({
          code: "custom",
          message: `invalid AUTH_OIDC_PROVIDERS: ${(e as Error).message.slice(0, 200)}`,
        });
        return z.NEVER;
      }
    }),

  // --- Supabase compatibility ----------------------------------------------
  COMPAT_PUBLISHABLE_KEY: z.string().min(16).optional(),
  LORZ_DATA_API_CONFIG: z.string().optional(),
  /** Project directory (migrations/, functions/, data-api.json, lorz.config.mjs). */
  LORZ_PROJECT_DIR: z.string().optional(),
  LORZ_ADMIN_DIR: z.string().optional(),
  LORZ_MIGRATIONS_ROOT: z.string().optional(),
  /**
   * Supabase service keys accepted as service role (module supabase-db), comma-separated:
   * e.g. a new random key plus the former project's key used by migrated cron jobs.
   */
  COMPAT_SERVICE_ROLE_KEYS: csv(""),
  /** `iss` of access tokens and of auth.jwt(); default <PUBLIC_URL>/auth/v1. */
  COMPAT_JWT_ISSUER: z.url().optional(),
  COMPAT_JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  /**
   * GoTrue's Site URL: where mail links (confirmation, recovery, email change) send the browser
   * when the app's redirectTo is not allowed. Default: the first CORS origin, else PUBLIC_URL.
   */
  COMPAT_SITE_URL: z.url().optional(),
  /** Additional allowed redirectTo URLs (GoTrue's Redirect URLs, globs with * and **), comma-separated. */
  COMPAT_REDIRECT_URLS: csv(""),

  // --- Mail -------------------------------------------------------------------
  MAIL_TRANSPORT: z.enum(["smtp", "log"]).default("log"),
  MAIL_FROM: z.string().default("LorzoBase <no-reply@localhost>"),
  SMTP_URL: z.string().optional(),
  MAIL_DEFAULT_LOCALE: z.enum(["de", "en"]).default("de"),

  // --- Jobs -------------------------------------------------------------------
  JOBS_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(2),
  JOBS_POOL_MAX: z.coerce.number().int().min(1).max(50).default(2),
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).default(365),

  // --- Secrets ------------------------------------------------------------------
  /** "<id>:<32-byte key base64|hex>[,<id>:<key>…]" – first is active. Never stored in the database. */
  LORZ_MASTER_KEYS: z.string().min(10).optional(),

  // --- Storage --------------------------------------------------------------------
  STORAGE_LOCAL_ROOT: z.string().default("./data/storage"),
  STORAGE_TMP_DIR: z.string().optional(),
  STORAGE_MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(104_857_600),
  STORAGE_DEFAULT_TENANT_QUOTA_BYTES: z.coerce.number().int().min(0).default(0),
  STORAGE_S3_ENDPOINT: z.url().optional(),
  STORAGE_S3_REGION: z.string().default("auto"),
  STORAGE_S3_BUCKET: z.string().optional(),
  STORAGE_S3_ACCESS_KEY_ID: z.string().optional(),
  STORAGE_S3_SECRET_ACCESS_KEY: z.string().optional(),
  STORAGE_S3_FORCE_PATH_STYLE: bool.default(true),
  STORAGE_S3_PREFIX: z
    .string()
    .regex(/^([a-z0-9_-]+\/)*$/)
    .default(""),
  /** ftp://user:pass@host:21/base or ftps://… (explicit TLS) */
  STORAGE_FTP_URL: z.string().optional(),
  /** sftp://user[:pass]@host:22/base */
  STORAGE_SFTP_URL: z.string().optional(),
  STORAGE_SFTP_PRIVATE_KEY_PATH: z.string().optional(),
  STORAGE_SFTP_HOST_FINGERPRINT: z.string().optional(),
  /** Table editor in the admin UI (schema changes and row edits by platform admins). */
  ADMIN_DATABASE_EDIT: bool.default(true),
  /** On-the-fly image transformations (resize, WebP/AVIF) via sharp. */
  STORAGE_IMAGE_TRANSFORM: bool.default(true),
  STORAGE_TRANSFORM_MAX_SOURCE_BYTES: z.coerce.number().int().positive().default(26_214_400),
  STORAGE_TRANSFORM_MAX_PIXELS: z.coerce.number().int().positive().default(40_000_000),
  STORAGE_TRANSFORM_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  STORAGE_TRANSFORM_CACHE_MB: z.coerce.number().int().min(0).default(64),
  STORAGE_CLAMAV_HOST: z.string().optional(),
  STORAGE_CLAMAV_PORT: z.coerce.number().int().default(3310),

  // --- Functions & Realtime ----------------------------------------------------------
  /** Directory with trusted, pre-built function modules (*.mjs). */
  LORZ_FUNCTIONS_DIR: z.string().optional(),
  FUNCTIONS_FETCH_ALLOW_HOSTS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  // --- Backups ----------------------------------------------------------------
  /** Storage driver for database backups (local, s3, ftp, sftp). */
  BACKUP_DRIVER: z
    .string()
    .regex(/^[a-z0-9]{2,16}$/)
    .default("local"),
  /** UTC cron expression for automatic backups, e.g. "15 3 * * *". Empty = manual only. */
  BACKUP_CRON: z.string().optional(),
  BACKUP_KEEP: z.coerce.number().int().min(1).max(365).default(7),
  /** Encrypt backups with the master key (default: on when LORZ_MASTER_KEYS is set). */
  BACKUP_ENCRYPT: bool.optional(),
  BACKUP_TIMEOUT_SECONDS: z.coerce.number().int().min(60).default(3600),
  /** Also back up storage files (incremental, consistent with the database snapshot). */
  BACKUP_FILES: bool.default(true),
  /** UTC cron for automatic restore tests of the newest backup, e.g. "30 4 * * 0". */
  BACKUP_RESTORE_TEST_CRON: z.string().optional(),
  /** Seconds before blobs of deleted objects are removed (consistency window for file backups). */
  STORAGE_GC_GRACE_SECONDS: z.coerce.number().int().min(0).default(3600),
  PG_DUMP_PATH: z.string().default("pg_dump"),
  PG_RESTORE_PATH: z.string().default("pg_restore"),
  /** Prometheus endpoint GET /metrics. */
  METRICS_ENABLED: bool.default(false),
  /** Bearer token for /metrics; without it only loopback clients may scrape. */
  METRICS_TOKEN: secret(16).optional(),
  REALTIME_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(2000),
  REALTIME_MAX_PER_PRINCIPAL: z.coerce.number().int().min(1).default(10),
  REALTIME_RETENTION_HOURS: z.coerce.number().int().min(1).default(24),
  /** WebSocket rooms with free names (broadcast/presence, like public Supabase channels). */
  REALTIME_OPEN_CHANNELS: bool.default(true),
  // --- Supabase compatibility (module supabase-db) ------------------------------------------
  /** Former Supabase project URL: net.http_* calls to it are sent to LorzoBase itself. */
  SUPABASE_PROJECT_URL: z.url().optional(),
  /** Hosts net.http_* may reach although they resolve to private addresses. */
  NET_ALLOW_PRIVATE_HOSTS: csv(""),
  NET_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  /** Supabase Edge Functions directory (module supabase-db): one folder per function. */
  LORZ_EDGE_FUNCTIONS_DIR: z.string().optional(),
  DENO_PATH: z.string().default("deno"),
  EDGE_FUNCTIONS_CACHE_DIR: z.string().default("./data/deno"),
  EDGE_FUNCTIONS_IDLE_SECONDS: z.coerce.number().int().min(10).default(300),
  EDGE_FUNCTIONS_MAX: z.coerce.number().int().min(1).max(200).default(20),
  /** pg_cron jobs running at the same time per instance. */
  CRON_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),

  // --- Module notify (web push, app mails) ------------------------------------
  /** VAPID key pair (base64url); without it a pair is generated and sealed with LORZ_MASTER_KEYS. */
  PUSH_VAPID_PUBLIC_KEY: z.string().max(200).optional(),
  PUSH_VAPID_PRIVATE_KEY: z.string().max(200).optional(),
  /** Contact for push services (mailto: or https:); default: MAIL_FROM address. */
  PUSH_VAPID_SUBJECT: z
    .string()
    .regex(/^(mailto:|https:\/\/)/, "must start with mailto: or https://")
    .optional(),
  /** Additional push service hosts (besides the browsers' own), e.g. for self-hosted services. */
  PUSH_ALLOWED_HOSTS: csv(""),
  NOTIFY_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  NOTIFY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  NOTIFY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  REALTIME_MAX_BROADCAST_BYTES: z.coerce.number().int().min(256).max(1_048_576).default(65_536),
});

/** Field schemas of all variables (used to generate docs/reference/configuration.md). */
export const CONFIG_SHAPE = baseSchema.shape;

const KNOWN_KEYS = new Set(Object.keys(baseSchema.shape));

const schema = baseSchema.superRefine((cfg, ctx) => {
  if (!cfg.DATABASE_API_URL && !cfg.LORZ_DB_ROLE_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: ["LORZ_DB_ROLE_SECRET"],
      message:
        "Either DATABASE_API_URL/DATABASE_AUTH_URL/DATABASE_SERVICE_URL or LORZ_DB_ROLE_SECRET must be set",
    });
  }
  if (cfg.MAIL_TRANSPORT === "smtp" && !cfg.SMTP_URL) {
    ctx.addIssue({ code: "custom", path: ["SMTP_URL"], message: "required when MAIL_TRANSPORT=smtp" });
  }
  if (cfg.NODE_ENV === "production" && cfg.MAIL_TRANSPORT === "log" && cfg.AUTH_REQUIRE_EMAIL_VERIFICATION) {
    ctx.addIssue({
      code: "custom",
      path: ["MAIL_TRANSPORT"],
      message: "production with email verification needs MAIL_TRANSPORT=smtp",
    });
  }
  if (Boolean(cfg.GOOGLE_CLIENT_ID) !== Boolean(cfg.GOOGLE_CLIENT_SECRET)) {
    ctx.addIssue({
      code: "custom",
      path: ["GOOGLE_CLIENT_ID"],
      message: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET go together",
    });
  }
  for (const m of cfg.LORZ_MODULES) {
    if (!(MODULE_IDS as readonly string[]).includes(m)) {
      ctx.addIssue({ code: "custom", path: ["LORZ_MODULES"], message: `unknown module "${m}"` });
    }
  }
});

export type RawConfig = z.output<typeof schema>;

export interface LorzConfig extends Omit<RawConfig, "LORZ_MODULES" | "TRUST_PROXY" | "LORZ_DB_ROLE_PREFIX"> {
  modules: ReadonlySet<ModuleId>;
  trustProxy: boolean | number | string;
  dbRolePrefix: string;
  isProduction: boolean;
}

/** Names of all keys that hold secret values. Used for log redaction and diagnostics. */
export const SECRET_KEYS = [
  "DATABASE_URL",
  "DATABASE_API_URL",
  "DATABASE_AUTH_URL",
  "DATABASE_SERVICE_URL",
  "DATABASE_INSPECT_URL",
  "MCP_SQL_MIGRATION_URL",
  "LORZ_DB_ROLE_SECRET",
  "AUTH_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "AUTH_OIDC_PROVIDERS",
  "LORZ_SETUP_TOKEN",
  "METRICS_TOKEN",
  "COMPAT_SERVICE_ROLE_KEYS",
  "SMTP_URL",
  "LORZ_MASTER_KEYS",
  "PUSH_VAPID_PRIVATE_KEY",
  "STORAGE_S3_SECRET_ACCESS_KEY",
  "STORAGE_FTP_URL",
  "STORAGE_SFTP_URL",
] as const;

export interface ConfigIssue {
  /** Environment variable the issue belongs to ("(root)" if none). */
  key: string;
  message: string;
}

export class ConfigError extends Error {
  readonly details: ConfigIssue[];
  constructor(
    readonly issues: string[],
    details?: ConfigIssue[],
  ) {
    super(`Invalid configuration:\n  - ${issues.join("\n  - ")}`);
    this.name = "ConfigError";
    this.details = details ?? issues.map((i) => ({ key: i.split(":")[0] ?? "(root)", message: i }));
  }
}

/** Variables the setup assistant reports on (presence only – never values). */
export const SETUP_KEYS = [
  "DATABASE_URL",
  "LORZ_DB_ROLE_SECRET",
  "AUTH_SECRET",
  "PUBLIC_URL",
  "LORZ_MASTER_KEYS",
  "LORZ_SETUP_TOKEN",
  "MAIL_TRANSPORT",
  "SMTP_URL",
  "MAIL_FROM",
  "AUTH_REQUIRE_EMAIL_VERIFICATION",
  "TRUST_PROXY",
  "CORS_ORIGINS",
  "LORZ_MODULES",
  "COMPAT_PUBLISHABLE_KEY",
  "BACKUP_DRIVER",
  "STORAGE_S3_ENDPOINT",
  "GOOGLE_CLIENT_ID",
] as const;

/** Which setup-relevant variables are set (directly or via *_FILE). Values are never returned. */
export function configPresence(env: NodeJS.ProcessEnv = process.env): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const k of SETUP_KEYS) out[k] = Boolean(env[k] || env[`${k}_FILE`]);
  return out;
}

/**
 * Which setup-relevant settings have an effective value in a loaded configuration. `false` counts as a
 * value (`AUTH_REQUIRE_EMAIL_VERIFICATION=false`), an empty list does not. Values are never returned.
 */
export function loadedPresence(cfg: LorzConfig): Record<string, boolean> {
  const values = cfg as unknown as Record<string, unknown>;
  const out: Record<string, boolean> = {};
  for (const k of SETUP_KEYS) {
    const v = values[k];
    out[k] = Array.isArray(v) ? v.length > 0 : v !== undefined && v !== "";
  }
  // These two are parsed into differently named fields.
  out.LORZ_MODULES = true;
  out.TRUST_PROXY = cfg.trustProxy !== false;
  return out;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
}

function resolveFileVariables(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    // Only our own keys are considered; unrelated *_FILE variables of the host are ignored.
    if (key.endsWith("_FILE") && KNOWN_KEYS.has(key.slice(0, -5))) {
      const base = key.slice(0, -5);
      if (env[base] === undefined || env[base] === "") out[base] = readFile(value).trim();
      continue;
    }
    if (KNOWN_KEYS.has(key)) out[key] = value;
  }
  return out;
}

function parseTrustProxy(v: string): boolean | number | string {
  if (v === "true") return true;
  if (v === "false" || v === "") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

function defaultRolePrefix(databaseUrl: string): string {
  try {
    const db = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, "")) || "lorzobase";
    const cleaned = db
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^[^a-z]+/, "");
    return (cleaned || "lorzobase").slice(0, 31);
  } catch {
    return "lorzobase";
  }
}

const CONNECTION_KEYS = [
  "DATABASE_URL",
  "DATABASE_API_URL",
  "DATABASE_AUTH_URL",
  "DATABASE_SERVICE_URL",
  "DATABASE_INSPECT_URL",
  "MCP_SQL_MIGRATION_URL",
] as const;

/**
 * Puts DB_SSL into the connection string itself, so that every connection made with it uses TLS:
 * pools, but also migrations, backups, schema diff and CLI commands. An explicit `sslmode` in
 * the URL wins; Unix sockets have no TLS.
 */
export function withSslMode(url: string, mode: "disable" | "require" | "verify-full"): string {
  if (mode === "disable") return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url; // Reported by the connection attempt, which masks the value.
  }
  if (u.searchParams.has("sslmode") || u.searchParams.get("host")?.startsWith("/")) return url;
  // node-postgres: "no-verify" encrypts without checking the certificate (libpq calls it "require").
  u.searchParams.set("sslmode", mode === "require" ? "no-verify" : mode);
  return u.toString();
}

export function loadConfig(options: LoadConfigOptions = {}): LorzConfig {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  let resolved: Record<string, string>;
  try {
    resolved = resolveFileVariables(env, readFile);
  } catch (err) {
    const msg = `a *_FILE variable could not be read: ${(err as Error).message.split("\n")[0]}`;
    throw new ConfigError([msg], [{ key: "(files)", message: msg }]);
  }
  const parsed = schema.safeParse(resolved);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({
      key: String(i.path[0] ?? "(root)"),
      // Messages describe the rule, never the value (zod does not echo input for these schemas).
      message: i.message,
    }));
    throw new ConfigError(
      details.map((d) => `${d.key}: ${d.message}`),
      details,
    );
  }
  const raw = parsed.data;
  for (const key of CONNECTION_KEYS) {
    const url = raw[key];
    if (url) raw[key] = withSslMode(url, raw.DB_SSL);
  }
  const { LORZ_MODULES, TRUST_PROXY, LORZ_DB_ROLE_PREFIX, ...rest } = raw;
  return {
    ...rest,
    modules: new Set(LORZ_MODULES as ModuleId[]),
    trustProxy: parseTrustProxy(TRUST_PROXY),
    dbRolePrefix: LORZ_DB_ROLE_PREFIX ?? defaultRolePrefix(raw.DATABASE_URL),
    isProduction: raw.NODE_ENV === "production",
  };
}

/** Returns a copy of the config that is safe to print (secrets masked). */
export function describeConfig(cfg: LorzConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if ((SECRET_KEYS as readonly string[]).includes(k)) out[k] = v ? "***" : undefined;
    else if (v instanceof Set) out[k] = [...v];
    else out[k] = v;
  }
  return out;
}
