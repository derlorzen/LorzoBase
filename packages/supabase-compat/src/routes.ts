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
  publicUrl: string;
  logger: Logger;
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

function userJson(s: Pick<SessionRow, "user_id" | "email" | "email_verified" | "created_at" | "updated_at">) {
  return {
    id: s.user_id,
    aud: "authenticated",
    role: "authenticated",
    email: s.email,
    email_confirmed_at: s.email_verified ? s.updated_at : null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: {},
    identities: [],
    is_anonymous: false,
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
      if (typeof key !== "string" || !safeEqual(key, deps.publishableKey)) {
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
      const body = (req.body ?? {}) as { email?: string; password?: string; data?: { name?: string } };
      if (typeof body.email !== "string" || typeof body.password !== "string") {
        return gotrueError(reply, 400, "validation_failed", "email and password are required");
      }
      try {
        const res = await auth.api.signUpEmail({
          body: {
            email: body.email.trim().toLowerCase(),
            password: body.password,
            name: body.data?.name ?? "",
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
