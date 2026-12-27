import { randomUUID } from "node:crypto";
import type { LorzAuth } from "@lorzobase/auth";
import type {} from "@lorzobase/http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SessionStore, UserRow } from "./sessions";

/**
 * GoTrue's admin user API (supabase-js `auth.admin.*`) for trusted server code holding the
 * service key: list, get, create, update (password, email, metadata, bans) and delete users.
 * Users are written through Better Auth's adapter, so its hooks, hashing and cascades apply.
 */
/** Records a change made with the service key (names of changed fields only, never values). */
export type AdminAudit = (action: string, userId: string, metadata: Record<string, unknown>) => Promise<void>;

export interface AdminDeps {
  auth: LorzAuth;
  sessions: SessionStore;
  userJson: (u: UserRow) => Record<string, unknown>;
  gotrueError: (reply: FastifyReply, status: number, code: string, msg: string) => FastifyReply;
  /** Password policy; throws an error with code weak_password. */
  passwordCheck?: ((password: string, email: string) => void) | undefined;
  anonymousEnabled: boolean;
  audit?: AdminAudit | undefined;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Go duration ("24h", "1h30m", "876000h", "none") in milliseconds; null = unban, undefined = invalid. */
export function parseBanDuration(v: string): number | null | undefined {
  if (v === "none") return null;
  const units: Record<string, number> = {
    h: 3_600_000,
    m: 60_000,
    s: 1000,
    ms: 1,
    us: 0.001,
    µs: 0.001,
    ns: 1e-6,
  };
  const re = /(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/gy;
  let total = 0;
  let pos = 0;
  for (let m = re.exec(v); m; m = re.exec(v)) {
    total += Number(m[1]) * (units[m[2] as string] as number);
    pos = re.lastIndex;
  }
  return pos === v.length && v.length > 0 && total > 0 ? Math.round(total) : undefined;
}

interface UserAttributes {
  email?: unknown;
  password?: unknown;
  email_confirm?: unknown;
  user_metadata?: unknown;
  app_metadata?: unknown;
  ban_duration?: unknown;
  phone?: unknown;
  role?: unknown;
}

export function registerAdminRoutes(scope: FastifyInstance, deps: AdminDeps): void {
  const { auth, sessions, gotrueError } = deps;

  const requireService = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.principal?.type !== "service") return gotrueError(reply, 403, "not_admin", "User not allowed");
  };

  /** Validates the request body; returns an error message or null. */
  const invalid = (b: UserAttributes, creating: boolean): string | null => {
    if (b.phone !== undefined && b.phone !== null && b.phone !== "") return "phone users are not supported";
    if (b.role !== undefined && b.role !== null && b.role !== "authenticated")
      return "custom roles are not supported (use app_metadata)";
    if (creating ? typeof b.email !== "string" : b.email !== undefined && typeof b.email !== "string")
      return "email is required";
    if (typeof b.email === "string" && !EMAIL.test(b.email.trim())) return "invalid email address";
    if (b.password !== undefined && typeof b.password !== "string") return "password must be a string";
    for (const k of ["user_metadata", "app_metadata"] as const) {
      const v = b[k];
      if (v !== undefined && (typeof v !== "object" || v === null || Array.isArray(v)))
        return `${k} must be an object`;
      if (v !== undefined && JSON.stringify(v).length > 16_384) return `${k} is too large (max 16 KB)`;
    }
    if (
      b.ban_duration !== undefined &&
      (typeof b.ban_duration !== "string" || parseBanDuration(b.ban_duration) === undefined)
    )
      return 'ban_duration must be "none" or a duration like "24h"';
    return null;
  };

  /** Applies password, metadata and ban; shared by create and update. */
  const apply = async (userId: string, email: string, b: UserAttributes, reply: FastifyReply) => {
    const ctx = await auth.$context;
    if (typeof b.password === "string") {
      try {
        deps.passwordCheck?.(b.password, email);
      } catch (err) {
        const problems = (err as { details?: { problems?: string[] } }).details?.problems;
        return gotrueError(
          reply,
          422,
          "weak_password",
          problems?.length ? `password needs ${problems.join(", ")}` : "weak password",
        );
      }
      const hash = await ctx.password.hash(b.password);
      if (await ctx.internalAdapter.findCredentialAccount(userId))
        await ctx.internalAdapter.updatePassword(userId, hash);
      else
        await ctx.internalAdapter.linkAccount({
          userId,
          providerId: "credential",
          accountId: userId,
          password: hash,
        });
    }
    if (b.user_metadata)
      await sessions.mergeMetadata(userId, "user", b.user_metadata as Record<string, unknown>);
    if (b.app_metadata)
      await sessions.mergeMetadata(userId, "app", b.app_metadata as Record<string, unknown>);
    if (typeof b.ban_duration === "string") {
      const ms = parseBanDuration(b.ban_duration);
      await ctx.internalAdapter.updateUser(
        userId,
        ms === null
          ? { banned: false, banExpires: null, banReason: null }
          : {
              banned: true,
              banExpires: new Date(Date.now() + (ms as number)),
              banReason: "banned via admin API",
            },
      );
      if (ms !== null) await ctx.internalAdapter.deleteUserSessions(userId);
    }
    return null;
  };

  /**
   * The service key belongs to the application (cron jobs, edge functions); a platform admin
   * controls the whole instance. The key must not be able to become, lock out or delete one.
   */
  const isPlatformAdmin = (u: UserRow) => (u.role ?? "").split(",").some((r) => r.trim() === "admin");
  const refuseAdmin = (reply: FastifyReply) =>
    gotrueError(
      reply,
      403,
      "user_is_platform_admin",
      "Platform administrators are managed in the LorzoBase admin area, not with the service key",
    );
  const CREDENTIAL_FIELDS = ["email", "password", "email_confirm", "ban_duration"] as const;

  const record = async (action: string, userId: string, metadata: Record<string, unknown> = {}) =>
    deps.audit?.(`auth.admin.${action}`, userId, metadata);

  const respond = async (reply: FastifyReply, id: string) => {
    const u = await sessions.user(id);
    return u ? reply.send(deps.userJson(u)) : gotrueError(reply, 404, "user_not_found", "User not found");
  };

  scope.register(async (admin) => {
    admin.addHook("onRequest", requireService);

    admin.get("/auth/v1/admin/users", { schema: { hide: true } }, async (req, reply) => {
      const q = req.query as { page?: string; per_page?: string };
      const page = Math.max(1, Number.parseInt(q.page ?? "1", 10) || 1);
      const perPage = Math.min(1000, Math.max(1, Number.parseInt(q.per_page ?? "50", 10) || 50));
      const { rows, total } = await sessions.users(page, perPage);
      const last = Math.max(1, Math.ceil(total / perPage));
      const links: string[] = [];
      if (page < last) links.push(`</admin/users?page=${page + 1}&per_page=${perPage}>; rel="next"`);
      links.push(`</admin/users?page=${last}&per_page=${perPage}>; rel="last"`);
      reply.header("x-total-count", String(total));
      reply.header("link", links.join(", "));
      return reply.send({ users: rows.map(deps.userJson), aud: "authenticated" });
    });

    admin.get<{ Params: { id: string } }>(
      "/auth/v1/admin/users/:id",
      { schema: { hide: true } },
      async (req, reply) => {
        if (!UUID.test(req.params.id)) return gotrueError(reply, 404, "user_not_found", "User not found");
        return respond(reply, req.params.id);
      },
    );

    admin.post("/auth/v1/admin/users", { schema: { hide: true } }, async (req, reply) => {
      const b = (req.body ?? {}) as UserAttributes;
      const problem = invalid(b, true);
      if (problem) return gotrueError(reply, 400, "validation_failed", problem);
      const email = (b.email as string).trim().toLowerCase();
      if (await sessions.userByEmail(email))
        return gotrueError(
          reply,
          422,
          "email_exists",
          "A user with this email address has already been registered",
        );
      const ctx = await auth.$context;
      const meta = (b.user_metadata ?? {}) as Record<string, unknown>;
      // Before the insert, like sign-up: application triggers on auth.users see the metadata.
      const id = randomUUID();
      if (Object.keys(meta).length) await sessions.stashSignupMetadata(id, meta);
      const user = await ctx.internalAdapter.createUser(
        {
          id,
          email,
          name: String(meta.name ?? meta.full_name ?? meta.display_name ?? "").slice(0, 200),
          emailVerified: b.email_confirm === true,
        },
        { method: "admin" },
      );
      const failed = await apply(user.id, email, { ...b, user_metadata: undefined }, reply);
      if (failed) {
        await ctx.internalAdapter.deleteUser(user.id);
        return failed;
      }
      await record("user_created", user.id);
      return respond(reply, user.id);
    });

    admin.put<{ Params: { id: string } }>(
      "/auth/v1/admin/users/:id",
      { schema: { hide: true } },
      async (req, reply) => {
        if (!UUID.test(req.params.id)) return gotrueError(reply, 404, "user_not_found", "User not found");
        const current = await sessions.user(req.params.id);
        if (!current) return gotrueError(reply, 404, "user_not_found", "User not found");
        const b = (req.body ?? {}) as UserAttributes;
        const problem = invalid(b, false);
        if (problem) return gotrueError(reply, 400, "validation_failed", problem);
        if (isPlatformAdmin(current) && CREDENTIAL_FIELDS.some((k) => b[k] !== undefined))
          return refuseAdmin(reply);
        const ctx = await auth.$context;
        const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : current.email;
        const changes: Record<string, unknown> = {};
        if (email !== current.email) {
          const other = await sessions.userByEmail(email);
          if (other && other.user_id !== current.user_id)
            return gotrueError(
              reply,
              422,
              "email_exists",
              "A user with this email address has already been registered",
            );
          changes.email = email;
          if (current.is_anonymous && deps.anonymousEnabled) changes.isAnonymous = false;
        }
        if (b.email_confirm === true) changes.emailVerified = true;
        if (b.email_confirm === false) changes.emailVerified = false;
        const meta = b.user_metadata as Record<string, unknown> | undefined;
        const name = meta?.name ?? meta?.full_name;
        if (typeof name === "string") changes.name = name.slice(0, 200);
        if (Object.keys(changes).length) await ctx.internalAdapter.updateUser(current.user_id, changes);
        const failed = await apply(current.user_id, email, b, reply);
        if (failed) return failed;
        const fields = Object.keys(b).filter((k) => b[k as keyof UserAttributes] !== undefined);
        await record("user_updated", current.user_id, { fields });
        return respond(reply, current.user_id);
      },
    );

    admin.delete<{ Params: { id: string } }>(
      "/auth/v1/admin/users/:id",
      { schema: { hide: true } },
      async (req, reply) => {
        if (!UUID.test(req.params.id)) return gotrueError(reply, 404, "user_not_found", "User not found");
        if ((req.body as { should_soft_delete?: unknown } | undefined)?.should_soft_delete === true)
          return gotrueError(
            reply,
            400,
            "validation_failed",
            "soft delete is not supported; delete the user",
          );
        const target = await sessions.user(req.params.id);
        if (!target) return gotrueError(reply, 404, "user_not_found", "User not found");
        if (isPlatformAdmin(target)) return refuseAdmin(reply);
        try {
          await (await auth.$context).internalAdapter.deleteUser(req.params.id);
        } catch (err) {
          if ((err as { code?: string }).code === "23503")
            return gotrueError(
              reply,
              400,
              "validation_failed",
              "the user still owns data that blocks deletion (e.g. a tenant)",
            );
          throw err;
        }
        await record("user_deleted", req.params.id);
        return reply.send({});
      },
    );
  });
}
