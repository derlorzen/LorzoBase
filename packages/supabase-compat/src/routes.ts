import { CLIENT_IP_HEADER, headersFrom, type LorzAuth } from "@lorzobase/auth";
import { type Logger, safeEqual } from "@lorzobase/core";
import { type DataEngine, registerDataRoutes } from "@lorzobase/data-api";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AccessTokens } from "./jwt";
import type { SessionRow, SessionStore } from "./sessions";

export interface CompatDeps {
  auth: LorzAuth;
  tokens: AccessTokens;
  sessions: SessionStore;
  engine: DataEngine | null;
  publishableKey?: string | undefined;
  /** Supabase service keys (module supabase-db), accepted as `apikey` as well. */
  serviceRoleKeys?: readonly string[];
  publicUrl: string;
  logger: Logger;
  /** Enabled passwordless / guest features (mirrors the auth configuration). */
  features?: { emailOtp?: boolean; anonymous?: boolean };
}

/** GoTrue-style error body: FridgeOS and supabase-js read error_code + msg. */
function gotrueError(reply: FastifyReply, status: number, code: string, msg: string) {
  return reply.status(status).send({ code: status, error_code: code, msg });
}

const BA_TO_GOTRUE: Record<string, [number, string]> = {
  INVALID_EMAIL_OR_PASSWORD: [400, "invalid_credentials"],
  EMAIL_NOT_VERIFIED: [400, "email_not_confirmed"],
  USER_ALREADY_EXISTS: [422, "user_already_exists"],
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: [422, "user_already_exists"],
  PASSWORD_TOO_SHORT: [422, "weak_password"],
  PASSWORD_TOO_LONG: [422, "weak_password"],
  weak_password: [422, "weak_password"],
  INVALID_EMAIL: [400, "validation_failed"],
  INVALID_OTP: [403, "otp_expired"],
  OTP_EXPIRED: [403, "otp_expired"],
  TOO_MANY_ATTEMPTS: [429, "over_request_rate_limit"],
  account_locked: [429, "over_request_rate_limit"],
  BANNED_USER: [403, "user_banned"],
  EMAIL_PASSWORD_SIGN_UP_DISABLED: [422, "signup_disabled"],
};

function mapAuthError(reply: FastifyReply, err: unknown, logger: Logger) {
  const e = err as { statusCode?: number; body?: { code?: string; message?: string }; status?: string };
  const code = e?.body?.code;
  if (code && BA_TO_GOTRUE[code]) {
    const [status, gt] = BA_TO_GOTRUE[code];
    return gotrueError(reply, status, gt, e.body?.message ?? gt);
  }
  if (e?.statusCode === 429) return gotrueError(reply, 429, "over_request_rate_limit", "too many requests");
  if (e?.statusCode && e.statusCode < 500)
    return gotrueError(reply, e.statusCode, "validation_failed", e.body?.message ?? "invalid request");
  logger.error({ err }, "compat auth failure");
  return gotrueError(reply, 500, "unexpected_failure", "unexpected failure");
}

function userJson(
  s: Pick<
    SessionRow,
    | "user_id"
    | "email"
    | "email_verified"
    | "created_at"
    | "updated_at"
    | "is_anonymous"
    | "user_metadata"
    | "app_metadata"
  >,
) {
  const anonymous = Boolean(s.is_anonymous);
  return {
    id: s.user_id,
    aud: "authenticated",
    role: "authenticated",
    email: anonymous ? "" : s.email,
    email_confirmed_at: s.email_verified ? s.updated_at : null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    app_metadata: s.app_metadata ?? (anonymous ? {} : { provider: "email", providers: ["email"] }),
    user_metadata: s.user_metadata ?? {},
    identities: [],
    is_anonymous: anonymous,
  };
}

function forwardHeaders(req: FastifyRequest): Headers {
  const h = headersFrom(req.headers);
  h.delete("authorization");
  h.delete("cookie");
  h.set(CLIENT_IP_HEADER, req.ip);
  return h;
}

export function registerCompatRoutes(app: FastifyInstance, deps: CompatDeps): void {
  const { auth, tokens, sessions, logger } = deps;

  const sessionPayload = async (s: SessionRow) => {
    const { token, expiresAt } = await tokens.issue({
      userId: s.user_id,
      email: s.email,
      sessionId: s.session_id,
      anonymous: Boolean(s.is_anonymous),
    });
    return {
      access_token: token,
      token_type: "bearer",
      expires_in: tokens.ttlSeconds,
      expires_at: expiresAt,
      refresh_token: s.token,
      user: userJson(s),
    };
  };

  const requireApiKey = async (req: FastifyRequest, reply: FastifyReply) => {
    if (deps.publishableKey) {
      const key = req.headers.apikey;
      const known = (k: string) =>
        safeEqual(k, deps.publishableKey as string) ||
        (deps.serviceRoleKeys ?? []).some((s) => safeEqual(k, s));
      if (typeof key !== "string" || !known(key)) {
        return gotrueError(reply, 401, "no_api_key", "invalid or missing apikey header");
      }
    }
  };

  if (deps.engine) {
    const engine = deps.engine;
    app.register(async (scope) => {
      scope.addHook("onRequest", requireApiKey);
      registerDataRoutes(scope, engine, { prefix: "/rest/v1", tablePath: "", style: "postgrest" });
    });
  }

  app.register(async (scope) => {
    // Per-instance limiter for the compat auth surface (server-side API calls bypass Better Auth's limiter);
    // the database-backed account lockout still applies across instances.
    await scope.register(import("@fastify/rate-limit"), { max: 30, timeWindow: "1 minute" });
    scope.addHook("onRequest", requireApiKey);

    scope.post("/auth/v1/signup", { schema: { hide: true } }, async (req, reply) => {
      const body = (req.body ?? {}) as { email?: string; password?: string; data?: Record<string, unknown> };
      // supabase-js signInAnonymously(): POST /signup without credentials.
      if (
        body.email === undefined &&
        body.password === undefined &&
        (req.body as { phone?: unknown })?.phone === undefined
      ) {
        if (!deps.features?.anonymous)
          return gotrueError(reply, 422, "anonymous_provider_disabled", "anonymous sign-ins are disabled");
        try {
          const res = (await auth.api.signInAnonymous({ headers: forwardHeaders(req) })) as {
            token?: string;
          } | null;
          const s = res?.token ? await sessions.byToken(res.token) : null;
          if (!s) return gotrueError(reply, 500, "unexpected_failure", "anonymous sign-in failed");
          return reply.send(await sessionPayload(s));
        } catch (err) {
          return mapAuthError(reply, err, logger);
        }
      }
      if (typeof body.email !== "string" || typeof body.password !== "string") {
        return gotrueError(reply, 400, "validation_failed", "email and password are required");
      }
      const data = body.data;
      if (data !== undefined && (typeof data !== "object" || data === null || Array.isArray(data)))
        return gotrueError(reply, 400, "validation_failed", "data must be an object");
      if (data && JSON.stringify(data).length > 16_384)
        return gotrueError(reply, 400, "validation_failed", "data is too large (max 16 KB)");
      try {
        // Before the insert: the auth.users trigger moves it into raw_user_meta_data, so
        // application triggers (e.g. "on_auth_user_created") see it like in Supabase.
        if (data && Object.keys(data).length)
          await sessions.stashSignupMetadata(body.email.trim().toLowerCase(), data);
        const res = await auth.api.signUpEmail({
          body: {
            email: body.email.trim().toLowerCase(),
            password: body.password,
            name: String(data?.name ?? data?.full_name ?? data?.display_name ?? "").slice(0, 200),
          },
          headers: forwardHeaders(req),
        });
        if (res.token) {
          const s = await sessions.byToken(res.token);
          if (s) return reply.send(await sessionPayload(s));
        }
        // Confirmation required: GoTrue returns the user without a session.
        return reply.send({
          id: res.user.id,
          email: res.user.email,
          aud: "authenticated",
          role: "authenticated",
          confirmation_sent_at: new Date().toISOString(),
        });
      } catch (err) {
        return mapAuthError(reply, err, logger);
      }
    });

    scope.post("/auth/v1/token", { schema: { hide: true } }, async (req, reply) => {
      const grant = (req.query as { grant_type?: string }).grant_type;
      const body = (req.body ?? {}) as { email?: string; password?: string; refresh_token?: string };
      if (grant === "password") {
        if (typeof body.email !== "string" || typeof body.password !== "string") {
          return gotrueError(reply, 400, "validation_failed", "email and password are required");
        }
        try {
          const res = (await auth.api.signInEmail({
            body: { email: body.email.trim().toLowerCase(), password: body.password },
            headers: forwardHeaders(req),
          })) as { token?: string | null; twoFactorRedirect?: boolean };
          if (res.twoFactorRedirect) {
            return gotrueError(
              reply,
              403,
              "mfa_verification_required",
              "two-factor verification required; use /api/auth",
            );
          }
          const s = res.token ? await sessions.byToken(res.token) : null;
          if (!s) return gotrueError(reply, 400, "invalid_credentials", "invalid login credentials");
          return reply.send(await sessionPayload(s));
        } catch (err) {
          return mapAuthError(reply, err, logger);
        }
      }
      if (grant === "refresh_token") {
        if (typeof body.refresh_token !== "string" || body.refresh_token.length > 256) {
          return gotrueError(reply, 400, "validation_failed", "refresh_token is required");
        }
        const s = await sessions.byToken(body.refresh_token);
        if (!s) return gotrueError(reply, 400, "refresh_token_not_found", "invalid refresh token");
        return reply.send(await sessionPayload(s));
      }
      return gotrueError(reply, 400, "unsupported_grant_type", "unsupported grant_type");
    });

    const bearerSession = async (req: FastifyRequest) => {
      const h = req.headers.authorization;
      if (!h?.startsWith("Bearer ")) return null;
      const claims = await tokens.verify(h.slice(7));
      return claims ? sessions.byId(claims.session_id) : null;
    };

    scope.post("/auth/v1/logout", { schema: { hide: true } }, async (req, reply) => {
      const s = await bearerSession(req);
      if (s) await sessions.revoke(s.session_id);
      return reply.status(204).send();
    });

    scope.get("/auth/v1/user", { schema: { hide: true } }, async (req, reply) => {
      const s = await bearerSession(req);
      if (!s) return gotrueError(reply, 401, "bad_jwt", "invalid JWT");
      return reply.send(userJson(s));
    });

    // supabase-js signInWithOtp({ email }): sends a 6-digit code (no magic link in the compat surface).
    scope.post("/auth/v1/otp", { schema: { hide: true } }, async (req, reply) => {
      if (!deps.features?.emailOtp)
        return gotrueError(reply, 422, "otp_disabled", "email OTP sign-in is disabled");
      const body = (req.body ?? {}) as { email?: string };
      if (typeof body.email !== "string")
        return gotrueError(reply, 400, "validation_failed", "email is required (phone OTP is not supported)");
      try {
        await auth.api.sendVerificationOTP({
          body: { email: body.email.trim().toLowerCase(), type: "sign-in" },
          headers: forwardHeaders(req),
        });
      } catch (err) {
        const e = err as { statusCode?: number };
        if (e?.statusCode === 429) return mapAuthError(reply, err, logger);
        logger.warn({ err }, "otp request failed");
      }
      return reply.send({}); // identical response: no account enumeration
    });

    // supabase-js verifyOtp({ email, token, type: "email" }).
    scope.post("/auth/v1/verify", { schema: { hide: true } }, async (req, reply) => {
      if (!deps.features?.emailOtp)
        return gotrueError(reply, 422, "otp_disabled", "email OTP sign-in is disabled");
      const body = (req.body ?? {}) as { email?: string; token?: string; type?: string };
      if (typeof body.email !== "string" || typeof body.token !== "string" || !/^\d{6}$/.test(body.token))
        return gotrueError(reply, 400, "validation_failed", "email and a 6-digit token are required");
      if (body.type && !["email", "magiclink", "signup"].includes(body.type))
        return gotrueError(reply, 400, "validation_failed", `unsupported verification type "${body.type}"`);
      try {
        const res = (await auth.api.signInEmailOTP({
          body: { email: body.email.trim().toLowerCase(), otp: body.token },
          headers: forwardHeaders(req),
        })) as { token?: string };
        const s = res?.token ? await sessions.byToken(res.token) : null;
        if (!s) return gotrueError(reply, 403, "otp_expired", "token has expired or is invalid");
        return reply.send(await sessionPayload(s));
      } catch (err) {
        return mapAuthError(reply, err, logger);
      }
    });

    scope.post("/auth/v1/recover", { schema: { hide: true } }, async (req, reply) => {
      const body = (req.body ?? {}) as { email?: string; redirect_to?: string };
      if (typeof body.email !== "string")
        return gotrueError(reply, 400, "validation_failed", "email is required");
      const redirect = new URL("/reset-password", deps.publicUrl).toString();
      try {
        await auth.api.requestPasswordReset({
          body: { email: body.email.trim().toLowerCase(), redirectTo: redirect },
          headers: forwardHeaders(req),
        });
      } catch (err) {
        logger.warn({ err }, "password reset request failed");
      }
      // Always identical response: no account enumeration.
      return reply.send({});
    });
  });
}
