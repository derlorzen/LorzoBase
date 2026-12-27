import { randomUUID } from "node:crypto";
import {
  CLIENT_IP_HEADER,
  headersFrom,
  type LorzAuth,
  SIGNUP_USER_ID_HEADER,
  TWO_FACTOR_REDIRECT_PARAM,
} from "@lorzobase/auth";
import { type Logger, safeEqual } from "@lorzobase/core";
import { type DataEngine, registerDataRoutes } from "@lorzobase/data-api";
import type {} from "@lorzobase/http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type AdminAudit, registerAdminRoutes } from "./admin";
import { codeRedirect, errorRedirect, implicitRedirect, LinkFlows, type LinkType, readPkce } from "./flows";
import type { AccessTokens } from "./jwt";
import type { RedirectPolicy } from "./redirects";
import type { SessionRow, SessionStore, UserRow } from "./sessions";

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
  /** Where mail links may send the browser (redirectTo / emailRedirectTo). */
  redirects: RedirectPolicy;
  /** Sends the email-change confirmation and notices about changed credentials. */
  mailer?: {
    sendTemplate(
      template: "email-change" | "email-changed" | "password-changed",
      to: string,
      vars: { url?: string },
    ): Promise<unknown>;
  };
  /** Records auth.admin.* changes made with the service key. */
  audit?: AdminAudit;
  /** Password policy; throws an error with details.problems. */
  passwordCheck?: (password: string, email: string) => void;
  /** Per-instance request limit of the auth endpoints (default on; tests turn it off). */
  rateLimit?: boolean;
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

/** GoTrue's user JSON. */
export function userJson(s: UserRow, pending?: { email: string; sentAt: Date } | null) {
  const anonymous = Boolean(s.is_anonymous);
  const confirmed = s.email_verified ? (s.email_confirmed_at ?? s.updated_at) : null;
  const banned = Boolean(s.banned) && (!s.ban_expires || new Date(s.ban_expires) > new Date());
  return {
    id: s.user_id,
    aud: "authenticated",
    role: "authenticated",
    email: anonymous ? "" : s.email,
    email_confirmed_at: confirmed,
    phone: "",
    confirmed_at: confirmed,
    ...(s.last_sign_in_at !== undefined ? { last_sign_in_at: s.last_sign_in_at } : {}),
    ...(pending ? { new_email: pending.email, email_change_sent_at: pending.sentAt.toISOString() } : {}),
    created_at: s.created_at,
    updated_at: s.updated_at,
    app_metadata: s.app_metadata ?? (anonymous ? {} : { provider: "email", providers: ["email"] }),
    user_metadata: s.user_metadata ?? {},
    identities: [],
    is_anonymous: anonymous,
    ...(banned ? { banned_until: s.ban_expires ? new Date(s.ban_expires).toISOString() : "infinity" } : {}),
  };
}

/** GoTrue has no equivalent for TOTP challenges here: the second factor is handled by /api/auth. */
const MFA_REQUIRED = "two-factor verification required; use /api/auth";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

function weakPassword(reply: FastifyReply, err: unknown) {
  const problems = (err as { details?: { problems?: string[] } }).details?.problems;
  return gotrueError(
    reply,
    422,
    "weak_password",
    problems?.length ? `password needs ${problems.join(", ")}` : "password does not meet the policy",
  );
}

function forwardHeaders(req: FastifyRequest): Headers {
  const h = headersFrom(req.headers);
  h.delete("authorization");
  h.delete("cookie");
  h.delete(SIGNUP_USER_ID_HEADER);
  h.set(CLIENT_IP_HEADER, req.ip);
  return h;
}

export function registerCompatRoutes(app: FastifyInstance, deps: CompatDeps): void {
  const { auth, tokens, sessions, logger, redirects } = deps;
  const flows = new LinkFlows(auth, deps.publicUrl);

  /**
   * The verify URL a mail link leads to; with PKCE (body code_challenge) the challenge is
   * remembered under a flow id, and the browser later receives ?code= instead of tokens.
   */
  const linkTarget = async (req: FastifyRequest, type: LinkType) => {
    const redirectTo = redirects.resolve((req.query as { redirect_to?: unknown }).redirect_to);
    const pkce = readPkce(req.body);
    if (pkce === "invalid") return null;
    const extra: Record<string, string> = pkce ? { flow_id: await flows.startFlow(type, pkce) } : {};
    const email = (req.body as { email?: unknown } | undefined)?.email;
    if (type === "signup" && typeof email === "string")
      extra.ticket = await flows.startSignup(email.trim().toLowerCase());
    return flows.verifyUrl(type, redirectTo, extra);
  };

  /** Security notice to the account owner; never blocks or fails the change itself. */
  const notify = (template: "email-changed" | "password-changed", user: UserRow) => {
    if (!deps.mailer || user.is_anonymous) return;
    void deps.mailer
      .sendTemplate(template, user.email, {})
      .catch((err) => logger.error({ err, template }, "security notice failed"));
  };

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

  // Per-instance limiter for the compat auth surface (server-side API calls bypass Better Auth's
  // limiter); the database-backed account lockout still applies across instances. Server code
  // with the service key (auth.admin.*) is not limited, like in GoTrue.
  const limit = async (scope: FastifyInstance) => {
    if (deps.rateLimit === false) return;
    await scope.register(import("@fastify/rate-limit"), {
      max: 30,
      timeWindow: "1 minute",
      allowList: (req) => req.principal?.type === "service",
    });
  };

  app.register(async (scope) => {
    await limit(scope);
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
      const callbackURL = await linkTarget(req, "signup");
      if (!callbackURL) return gotrueError(reply, 400, "validation_failed", "invalid code_challenge");
      try {
        // Before the insert: the auth.users trigger moves it into raw_user_meta_data, so
        // application triggers (e.g. "on_auth_user_created") see it like in Supabase.
        const headers = forwardHeaders(req);
        if (data && Object.keys(data).length) {
          const id = randomUUID();
          await sessions.stashSignupMetadata(id, data);
          headers.set(SIGNUP_USER_ID_HEADER, id);
        }
        const res = await auth.api.signUpEmail({
          body: {
            email: body.email.trim().toLowerCase(),
            password: body.password,
            name: String(data?.name ?? data?.full_name ?? data?.display_name ?? "").slice(0, 200),
            // The confirmation link ends at /auth/v1/verify, which forwards to emailRedirectTo.
            callbackURL,
          },
          headers,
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
            return gotrueError(reply, 403, "mfa_verification_required", MFA_REQUIRED);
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
      if (grant === "pkce") {
        // supabase-js exchangeCodeForSession(): the code from the mail link's redirect.
        const b = (req.body ?? {}) as { auth_code?: unknown; code_verifier?: unknown };
        if (typeof b.auth_code !== "string" || typeof b.code_verifier !== "string")
          return gotrueError(reply, 400, "validation_failed", "auth_code and code_verifier are required");
        const redeemed = await flows.redeemCode(b.auth_code, b.code_verifier);
        const s = redeemed ? await sessions.byToken(redeemed.sessionToken) : null;
        if (!s)
          return gotrueError(
            reply,
            404,
            "flow_state_not_found",
            "invalid flow state, no valid flow state found",
          );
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
      return reply.send(userJson(s, await flows.pendingEmailChange(s.user_id)));
    });

    // supabase-js updateUser({ password, data, email }).
    scope.put("/auth/v1/user", { schema: { hide: true } }, async (req, reply) => {
      const s = await bearerSession(req);
      if (!s) return gotrueError(reply, 401, "bad_jwt", "invalid JWT");
      const body = (req.body ?? {}) as {
        email?: unknown;
        password?: unknown;
        data?: unknown;
        phone?: unknown;
      };
      if (body.phone !== undefined && body.phone !== null && body.phone !== "")
        return gotrueError(reply, 422, "phone_provider_disabled", "phone sign-ins are not supported");
      const { data } = body;
      if (data !== undefined && (typeof data !== "object" || data === null || Array.isArray(data)))
        return gotrueError(reply, 400, "validation_failed", "data must be an object");
      if (data && JSON.stringify(data).length > 16_384)
        return gotrueError(reply, 400, "validation_failed", "data is too large (max 16 KB)");
      if (body.password !== undefined && typeof body.password !== "string")
        return gotrueError(reply, 400, "validation_failed", "password must be a string");
      const newEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : undefined;
      if (body.email !== undefined && (newEmail === undefined || !EMAIL.test(newEmail)))
        return gotrueError(reply, 400, "validation_failed", "invalid email address");
      const ctx = await auth.$context;

      if (typeof body.password === "string") {
        try {
          deps.passwordCheck?.(body.password, s.email);
        } catch (err) {
          return weakPassword(reply, err);
        }
        const account = await ctx.internalAdapter.findCredentialAccount(s.user_id);
        if (
          account?.password &&
          (await ctx.password.verify({ hash: account.password, password: body.password }))
        )
          return gotrueError(
            reply,
            422,
            "same_password",
            "New password should be different from the old password.",
          );
        const hash = await ctx.password.hash(body.password);
        if (account) await ctx.internalAdapter.updatePassword(s.user_id, hash);
        else
          await ctx.internalAdapter.linkAccount({
            userId: s.user_id,
            providerId: "credential",
            accountId: s.user_id,
            password: hash,
          });
        // Other devices sign in again with the new password; this session stays.
        await sessions.revokeOthers(s.user_id, s.session_id);
        notify("password-changed", s);
      }

      if (data) {
        const d = data as Record<string, unknown>;
        await sessions.mergeMetadata(s.user_id, "user", d);
        const name = d.name ?? d.full_name;
        if (typeof name === "string")
          await ctx.internalAdapter.updateUser(s.user_id, { name: name.slice(0, 200) });
      }

      if (newEmail && newEmail !== s.email.toLowerCase()) {
        if (!deps.mailer)
          return gotrueError(reply, 422, "email_provider_disabled", "email changes need the mail module");
        const other = await sessions.userByEmail(newEmail);
        if (other && other.user_id !== s.user_id)
          return gotrueError(
            reply,
            422,
            "email_exists",
            "A user with this email address has already been registered",
          );
        const redirectTo = redirects.resolve((req.query as { redirect_to?: unknown }).redirect_to);
        const pkce = readPkce(req.body);
        if (pkce === "invalid") return gotrueError(reply, 400, "validation_failed", "invalid code_challenge");
        const token = await flows.startEmailChange(s.user_id, newEmail);
        const extra: Record<string, string> = { token };
        if (pkce) extra.flow_id = await flows.startFlow("email_change", pkce);
        await deps.mailer.sendTemplate("email-change", newEmail, {
          url: flows.verifyUrl("email_change", redirectTo, extra),
        });
      }

      const fresh = await sessions.user(s.user_id);
      if (!fresh) return gotrueError(reply, 401, "bad_jwt", "invalid JWT");
      return reply.send(userJson(fresh, await flows.pendingEmailChange(s.user_id)));
    });

    // supabase-js resend({ type: "signup" | "email_change", email }).
    scope.post("/auth/v1/resend", { schema: { hide: true } }, async (req, reply) => {
      const body = (req.body ?? {}) as { type?: unknown; email?: unknown };
      if (typeof body.email !== "string" || !EMAIL.test(body.email.trim()))
        return gotrueError(reply, 400, "validation_failed", "email is required (phone is not supported)");
      const email = body.email.trim().toLowerCase();
      const redirectTo = redirects.resolve((req.query as { redirect_to?: unknown }).redirect_to);
      try {
        if (body.type === "signup") {
          await auth.api.sendVerificationEmail({
            body: {
              email,
              callbackURL: flows.verifyUrl("signup", redirectTo, { ticket: await flows.startSignup(email) }),
            },
            headers: forwardHeaders(req),
          });
        } else if (body.type === "email_change") {
          const user = await sessions.userByEmail(email);
          const pending = user ? await flows.pendingEmailChange(user.user_id) : null;
          if (user && pending && deps.mailer) {
            const token = await flows.startEmailChange(user.user_id, pending.email);
            await deps.mailer.sendTemplate("email-change", pending.email, {
              url: flows.verifyUrl("email_change", redirectTo, { token }),
            });
          }
        } else {
          return gotrueError(reply, 400, "validation_failed", 'type must be "signup" or "email_change"');
        }
      } catch (err) {
        if ((err as { statusCode?: number })?.statusCode === 429) return mapAuthError(reply, err, logger);
        logger.warn({ err }, "resend failed");
      }
      return reply.send({}); // identical response: no account enumeration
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
        })) as { token?: string; twoFactorRedirect?: boolean };
        if (res?.twoFactorRedirect) return gotrueError(reply, 403, "mfa_verification_required", MFA_REQUIRED);
        const s = res?.token ? await sessions.byToken(res.token) : null;
        if (!s) return gotrueError(reply, 403, "otp_expired", "token has expired or is invalid");
        return reply.send(await sessionPayload(s));
      } catch (err) {
        return mapAuthError(reply, err, logger);
      }
    });

    scope.post("/auth/v1/recover", { schema: { hide: true } }, async (req, reply) => {
      const body = (req.body ?? {}) as { email?: string };
      if (typeof body.email !== "string")
        return gotrueError(reply, 400, "validation_failed", "email is required");
      // The link ends at /auth/v1/verify, which signs the user in and forwards to redirectTo
      // (supabase-js then emits PASSWORD_RECOVERY).
      const redirect = await linkTarget(req, "recovery");
      if (!redirect) return gotrueError(reply, 400, "validation_failed", "invalid code_challenge");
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

    registerAdminRoutes(scope, {
      auth,
      sessions,
      userJson: (u) => userJson(u),
      gotrueError,
      passwordCheck: deps.passwordCheck,
      anonymousEnabled: Boolean(deps.features?.anonymous),
      audit: deps.audit,
    });
  });

  // Mail links end here (opened in the browser, so no apikey header): GoTrue's GET /verify.
  app.register(async (scope) => {
    await limit(scope);
    scope.get("/auth/v1/verify", { schema: { hide: true } }, async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const type = q.type as LinkType | undefined;
      const redirectTo = redirects.resolve(q.redirect_to);
      const flow = q.flow_id ? await flows.takeFlow(q.flow_id) : null;
      const fail = (code: string, description: string) =>
        reply.redirect(errorRedirect(redirectTo, Boolean(q.flow_id), code, description), 303);
      if (type !== "signup" && type !== "recovery" && type !== "email_change")
        return fail("validation_failed", "Verify requires a verification type");
      if (q.error || (q.flow_id && flow?.type !== type))
        return fail("otp_expired", "Email link is invalid or has expired");
      // The mailbox alone must never replace the second factor.
      if (q[TWO_FACTOR_REDIRECT_PARAM]) return fail("mfa_verification_required", MFA_REQUIRED);
      const ctx = await auth.$context;
      let sessionToken: string | null = null;
      try {
        if (type === "recovery") {
          // Better Auth checked the link and appended its reset token; it is used up here.
          const row = q.token
            ? await ctx.internalAdapter.consumeVerificationValue(`reset-password:${q.token}`)
            : null;
          if (row) {
            if ((await sessions.user(row.value))?.mfa) return fail("mfa_verification_required", MFA_REQUIRED);
            await ctx.internalAdapter.updateUser(row.value, { emailVerified: true });
            sessionToken = (await ctx.internalAdapter.createSession(row.value))?.token ?? null;
          }
        } else if (type === "signup") {
          // Better Auth verified the address and signed the browser in (cookie): take over
          // that fresh session and drop the cookie. The ticket proves that the browser comes
          // from the mail to this very address – without it, any link to this page would hand
          // the session of whoever signed in moments ago to the redirect target.
          const email = q.ticket ? await flows.takeSignup(q.ticket) : null;
          if (!email) return fail("otp_expired", "Email link is invalid or has expired");
          const res = await auth.api.getSession({ headers: headersFrom(req.headers) });
          const fresh = res && Date.now() - new Date(res.session.createdAt).getTime() < 120_000;
          if (!res || !fresh || !res.user.emailVerified || res.user.email.toLowerCase() !== email)
            return fail("otp_expired", "Email link is invalid or has expired");
          sessionToken = res.session.token;
          for (const c of [
            ctx.authCookies.sessionToken,
            ctx.authCookies.sessionData,
            ctx.authCookies.dontRememberToken,
          ])
            reply.header(
              "set-cookie",
              `${c.name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${c.attributes.secure ? "; Secure" : ""}`,
            );
        } else {
          const change = q.token ? await flows.takeEmailChange(q.token) : null;
          if (change) {
            const other = await sessions.userByEmail(change.email);
            if (other && other.user_id !== change.userId)
              return fail("email_exists", "A user with this email address has already been registered");
            const before = await sessions.user(change.userId);
            await ctx.internalAdapter.updateUser(change.userId, {
              email: change.email,
              emailVerified: true,
              ...(deps.features?.anonymous ? { isAnonymous: false } : {}),
            });
            if (before) notify("email-changed", before);
            // The new address is confirmed, but signing in still needs the second factor.
            if ((await sessions.user(change.userId))?.mfa)
              return fail("mfa_verification_required", `email address changed; ${MFA_REQUIRED}`);
            sessionToken = (await ctx.internalAdapter.createSession(change.userId))?.token ?? null;
          }
        }
      } catch (err) {
        logger.error({ err }, "mail link verification failed");
        return fail("unexpected_failure", "Verification failed");
      }
      const s = sessionToken ? await sessions.byToken(sessionToken) : null;
      if (!s) return fail("otp_expired", "Email link is invalid or has expired");
      if (flow) return reply.redirect(codeRedirect(redirectTo, await flows.issueCode(s.token, flow)), 303);
      return reply.redirect(implicitRedirect(redirectTo, await sessionPayload(s), type), 303);
    });
  });
}
