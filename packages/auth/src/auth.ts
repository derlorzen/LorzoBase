import { passkey } from "@better-auth/passkey";
import { auditAs } from "@lorzobase/audit";
import { deriveKey, type EventBus, type Logger, LorzError } from "@lorzobase/core";
import { withServiceTransaction } from "@lorzobase/database";
import type { Mailer } from "@lorzobase/mail";
import bcrypt from "bcryptjs";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { admin, anonymous, bearer, emailOTP, genericOAuth, magicLink } from "better-auth/plugins";
import type pg from "pg";
import { LoginLockout } from "./lockout";
import { checkPassword, type PasswordPolicy } from "./password-policy";
import { strictTwoFactor } from "./two-factor";

export interface AuthSettings {
  appName: string;
  publicUrl: string;
  trustedOrigins: string[];
  secret: string;
  requireEmailVerification: boolean;
  allowSignup: boolean;
  passwordPolicy: PasswordPolicy;
  sessionTtlSeconds: number;
  cookieCacheSeconds: number;
  lockoutThreshold: number;
  lockoutSeconds: number;
  google?: { clientId: string; clientSecret: string } | undefined;
  magicLink?: boolean;
  emailOtp?: boolean;
  anonymous?: boolean;
  oidcProviders?: {
    id: string;
    name?: string | undefined;
    discoveryUrl?: string | undefined;
    authorizationUrl?: string | undefined;
    tokenUrl?: string | undefined;
    userInfoUrl?: string | undefined;
    clientId: string;
    clientSecret?: string | undefined;
    scopes: string[];
  }[];
  /** Rate limiting is always on outside of tests. */
  rateLimit: boolean;
}

export interface AuthDeps {
  settings: AuthSettings;
  authPool: pg.Pool;
  servicePool: pg.Pool;
  mailer: Mailer;
  events: EventBus;
  logger: Logger;
}

/** Header the server sets from the (proxy-aware) Fastify request IP. Client-supplied values are stripped. */
export const CLIENT_IP_HEADER = "x-lorz-client-ip";

const SIGN_IN_PATHS = new Set(["/sign-in/email"]);
/** Link/code lifetime for passwordless sign-in. */
const PASSWORDLESS_TTL_SECONDS = 600;
/**
 * Internal header: id for the user a server-side sign-up creates (set by /auth/v1/signup so that
 * sign-up metadata can be stored under it). Removed from every external request.
 */
export const SIGNUP_USER_ID_HEADER = "x-lorz-signup-user-id";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PASSWORD_SET_PATHS = new Set(["/sign-up/email", "/reset-password", "/change-password"]);

function toApiError(err: LorzError): APIError {
  const status = err.status === 423 ? "LOCKED" : err.status === 400 ? "BAD_REQUEST" : "FORBIDDEN";
  return new APIError(status, {
    message: err.message,
    code: (err.details?.code as string | undefined) ?? err.code,
    ...(err.details ? { details: err.details } : {}),
  });
}

export function buildAuthOptions(deps: AuthDeps) {
  const { settings, mailer, logger, events } = deps;
  const lockout = new LoginLockout(deps.authPool, settings.lockoutThreshold, settings.lockoutSeconds);
  const secure = settings.publicUrl.startsWith("https://");
  const rpID = new URL(settings.publicUrl).hostname;

  const systemAudit = (action: string, actorId: string | null, metadata: Record<string, unknown> = {}) =>
    withServiceTransaction(deps.servicePool, (db) =>
      auditAs(db, {
        actorType: actorId ? "user" : "anonymous",
        actorId,
        action,
        targetType: "user",
        targetId: actorId,
        metadata,
      }),
    ).catch((err) => logger.error({ err, action }, "audit write failed"));

  /** Tells the owner of an account about a changed password; never blocks or fails the change. */
  const passwordChanged = (email: string) =>
    void mailer
      .sendTemplate("password-changed", email, {})
      .catch((err) => logger.error({ err }, "password change notice failed"));

  const options = {
    appName: settings.appName,
    baseURL: settings.publicUrl,
    basePath: "/api/auth",
    secret: deriveKey(settings.secret, "better-auth").toString("hex"),
    database: deps.authPool,
    trustedOrigins: [settings.publicUrl, ...settings.trustedOrigins],
    telemetry: { enabled: false },
    user: { modelName: "users" },
    session: {
      modelName: "sessions",
      expiresIn: settings.sessionTtlSeconds,
      updateAge: Math.min(86_400, Math.floor(settings.sessionTtlSeconds / 4)),
      ...(settings.cookieCacheSeconds > 0
        ? { cookieCache: { enabled: true, maxAge: settings.cookieCacheSeconds } }
        : {}),
    },
    account: { modelName: "accounts", accountLinking: { enabled: true, trustedProviders: ["google"] } },
    verification: { modelName: "verifications" },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !settings.allowSignup,
      requireEmailVerification: settings.requireEmailVerification,
      minPasswordLength: settings.passwordPolicy.minLength,
      maxPasswordLength: settings.passwordPolicy.maxLength,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 3600,
      password: {
        hash: hashPassword,
        // Accept bcrypt hashes imported from Supabase / GoTrue so migrated users keep their password.
        verify: async ({ hash, password }) =>
          /^\$2[aby]\$/.test(hash) ? bcrypt.compare(password, hash) : verifyPassword({ hash, password }),
      },
      sendResetPassword: async ({ user, url }) => {
        await mailer.sendTemplate("reset-password", user.email, { url, minutes: 60 });
      },
      onPasswordReset: async ({ user }: { user: { email: string } }) => passwordChanged(user.email),
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      expiresIn: 60 * 60 * 24,
      sendVerificationEmail: async ({ user, url }) => {
        await mailer.sendTemplate("verify-email", user.email, { url });
      },
    },
    ...(settings.google
      ? {
          socialProviders: {
            google: { clientId: settings.google.clientId, clientSecret: settings.google.clientSecret },
          },
        }
      : {}),
    rateLimit: {
      enabled: settings.rateLimit,
      storage: "database",
      modelName: "rate_limits",
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/*": { window: 60, max: 10 },
        "/sign-up/*": { window: 3600, max: 20 },
        "/request-password-reset": { window: 3600, max: 5 },
        "/send-verification-email": { window: 3600, max: 5 },
        "/two-factor/*": { window: 60, max: 10 },
        "/sign-in/magic-link": { window: 3600, max: 5 },
        "/email-otp/send-verification-otp": { window: 3600, max: 5 },
        "/sign-in/email-otp": { window: 60, max: 10 },
        "/sign-in/anonymous": { window: 3600, max: 20 },
      },
    },
    advanced: {
      database: { generateId: "uuid" },
      cookiePrefix: "lorz",
      useSecureCookies: secure,
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure },
    },
    plugins: [
      strictTwoFactor({ issuer: settings.appName }),
      passkey({ rpID, rpName: settings.appName, schema: { passkey: { modelName: "passkeys" } } }),
      admin({ defaultRole: "user", adminRoles: ["admin"], impersonationSessionDuration: 60 * 30 }),
      bearer(),
      ...(settings.magicLink
        ? [
            magicLink({
              expiresIn: PASSWORDLESS_TTL_SECONDS,
              disableSignUp: !settings.allowSignup,
              storeToken: "hashed",
              sendMagicLink: async ({ email, url }) => {
                await mailer.sendTemplate("magic-link", email, {
                  url,
                  minutes: PASSWORDLESS_TTL_SECONDS / 60,
                });
              },
            }),
          ]
        : []),
      ...(settings.emailOtp
        ? [
            emailOTP({
              otpLength: 6,
              expiresIn: PASSWORDLESS_TTL_SECONDS,
              allowedAttempts: 5,
              disableSignUp: !settings.allowSignup,
              storeOTP: "hashed",
              sendVerificationOTP: async ({ email, otp }) => {
                await mailer.sendTemplate("sign-in-code", email, {
                  code: otp,
                  minutes: PASSWORDLESS_TTL_SECONDS / 60,
                });
              },
            }),
          ]
        : []),
      ...(settings.anonymous
        ? [anonymous({ emailDomainName: `anonymous.${rpID === "localhost" ? "invalid" : rpID}` })]
        : []),
      ...(settings.oidcProviders?.length
        ? [
            genericOAuth({
              config: settings.oidcProviders.map((p) => ({
                providerId: p.id,
                ...(p.name ? { name: p.name } : {}),
                ...(p.discoveryUrl ? { discoveryUrl: p.discoveryUrl } : {}),
                ...(p.authorizationUrl ? { authorizationUrl: p.authorizationUrl } : {}),
                ...(p.tokenUrl ? { tokenUrl: p.tokenUrl } : {}),
                ...(p.userInfoUrl ? { userInfoUrl: p.userInfoUrl } : {}),
                clientId: p.clientId,
                ...(p.clientSecret ? { clientSecret: p.clientSecret } : {}),
                scopes: p.scopes,
                pkce: true,
                disableImplicitSignUp: !settings.allowSignup,
              })),
            }),
          ]
        : []),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            const id = ctx?.headers?.get(SIGNUP_USER_ID_HEADER);
            return id && UUID.test(id) ? { data: { ...user, id } } : undefined;
          },
          after: async (user) => {
            await events.emit("user.created", { userId: user.id, email: user.email });
            await systemAudit("auth.user.created", user.id);
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body = (ctx.body ?? {}) as { email?: unknown; password?: unknown; newPassword?: unknown };
        if (SIGN_IN_PATHS.has(ctx.path) && typeof body.email === "string") {
          const until = await lockout.lockedUntil(body.email);
          if (until) {
            throw toApiError(
              new LorzError("ACCOUNT_LOCKED", "too many failed sign-in attempts, try again later", {
                code: "account_locked",
                retryAfterSeconds: Math.ceil((until.getTime() - Date.now()) / 1000),
              }),
            );
          }
        }
        if (PASSWORD_SET_PATHS.has(ctx.path)) {
          const pw = ctx.path === "/sign-up/email" ? body.password : body.newPassword;
          if (typeof pw === "string") {
            try {
              checkPassword(pw, settings.passwordPolicy, {
                email: typeof body.email === "string" ? body.email : undefined,
              });
            } catch (err) {
              throw toApiError(err as LorzError);
            }
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/change-password" && !isAPIError(ctx.context.returned)) {
          const changed = ctx.context.session?.user.email;
          if (changed) passwordChanged(changed);
        }
        if (!SIGN_IN_PATHS.has(ctx.path)) return;
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof email !== "string") return;
        const returned = ctx.context.returned;
        const failed = isAPIError(returned) && (returned.statusCode === 401 || returned.statusCode === 400);
        if (failed) {
          const nowLocked = await lockout.recordFailure(email);
          await systemAudit("auth.sign_in.failed", null, { locked: nowLocked });
          if (nowLocked) {
            await mailer.sendTemplate("account-locked", email, {
              minutes: Math.round(settings.lockoutSeconds / 60),
            });
          }
        } else if (ctx.context.newSession) {
          await lockout.reset(email);
          await systemAudit("auth.sign_in.succeeded", ctx.context.newSession.user.id);
        }
      }),
    },
  } satisfies BetterAuthOptions;
  return { options, lockout };
}

export function createAuth(deps: AuthDeps) {
  const { options, lockout } = buildAuthOptions(deps);
  const auth = betterAuth(options);
  return { auth, lockout, options };
}

export type LorzAuth = ReturnType<typeof createAuth>["auth"];
