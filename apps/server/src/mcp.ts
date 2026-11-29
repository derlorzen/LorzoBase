import { auditAs } from "@lorzobase/audit";
import type { BackupService } from "@lorzobase/backups";
import { deriveKey, isLorzError, LorzError } from "@lorzobase/core";
import { escapeLike, type Pools, withServiceTransaction } from "@lorzobase/database";
import type { FunctionRuntime } from "@lorzobase/functions";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import { Confirmations, handleMcpRequest, type McpScope, type McpServer, McpTokens } from "@lorzobase/mcp";
import { objectJson, type StorageService } from "@lorzobase/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DatabaseInspector } from "./db-inspector";
import type { RequestLog } from "./request-log";

/**
 * MCP server for AI assistants (module "mcp", opt-in) at POST /mcp – Streamable HTTP,
 * stateless, JSON responses.
 *
 * Access: `Authorization: Bearer lorz_mcp_…` tokens created by a platform admin. The token
 * acts with the rights of that admin (checked again on every request: still admin, not
 * banned). Read tokens get inspection tools only; write tokens additionally get actions,
 * which run only after a second call with the confirmation code returned by the first.
 * Every SQL query, row view and action is in the audit log (via "mcp"). Secrets, password
 * hashes, sessions and API key material are never returned.
 */
export interface McpDeps {
  pools: Pools;
  inspector: DatabaseInspector;
  storage: StorageService | null;
  functions: FunctionRuntime | null;
  backups: BackupService | null;
  requestLog: RequestLog;
  version: string;
  modules: string[];
  authSecret: string;
}

const text = (v: unknown) => ({
  content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }],
});
const fail = (err: unknown) => ({
  isError: true,
  content: [
    {
      type: "text" as const,
      text: isLorzError(err)
        ? JSON.stringify({
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          })
        : "internal error",
    },
  ],
});
const IDENT = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_$]*$/)
  .max(63);

export function registerMcp(appRaw: FastifyInstance, deps: McpDeps): McpTokens {
  const app = typed(appRaw);
  const tokens = new McpTokens(deps.pools);
  const confirmations = new Confirmations(deriveKey(deps.authSecret, "mcp-confirm"));
  const service = () => deps.pools.get("service");

  /* ------------------------------------------------------------ admin: tokens */
  app.get("/api/v1/admin/mcp/tokens", { schema: { tags: ["platform-admin"] } }, async (req) => {
    requirePlatformAdmin(req);
    return { items: await tokens.list() };
  });
  app.post(
    "/api/v1/admin/mcp/tokens",
    {
      schema: {
        tags: ["platform-admin"],
        body: z.object({
          name: z.string().min(1).max(100),
          scope: z.enum(["read", "write"]).default("read"),
          expiresInDays: z.number().int().min(1).max(365).nullable().default(90),
        }),
      },
    },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      const created = await tokens.create({ ...req.body, createdBy: admin.userId });
      await withServiceTransaction(service(), (db) =>
        auditAs(db, {
          actorType: "platform_admin",
          actorId: admin.userId,
          action: "mcp.token_created",
          targetType: "mcp_token",
          targetId: created.id,
          metadata: { name: req.body.name, scope: req.body.scope },
        }),
      );
      return reply.status(201).send(created);
    },
  );
  app.delete(
    "/api/v1/admin/mcp/tokens/:id",
    { schema: { tags: ["platform-admin"], params: z.object({ id: z.uuid() }) } },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      if (!(await tokens.revoke(req.params.id))) throw new LorzError("NOT_FOUND", "token not found");
      await withServiceTransaction(service(), (db) =>
        auditAs(db, {
          actorType: "platform_admin",
          actorId: admin.userId,
          action: "mcp.token_revoked",
          targetType: "mcp_token",
          targetId: req.params.id,
        }),
      );
      return reply.status(204).send();
    },
  );

  /* ------------------------------------------------------------ endpoint */
  const unauthorized = (reply: import("fastify").FastifyReply) =>
    reply
      .status(401)
      .header("www-authenticate", 'Bearer realm="lorzobase-mcp"')
      .send({ error: { code: "UNAUTHENTICATED", message: "MCP token required" } });

  const endpoint = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const h = req.headers.authorization;
    const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    const t = token ? await tokens.verify(token) : null;
    if (!t) return unauthorized(reply);
    // The token acts as its creator, who must still be an active platform admin.
    const owner = (
      await service().query<{ ok: boolean }>(
        "select (role = 'admin' and not coalesce(banned, false)) as ok from auth.users where id = $1",
        [t.createdBy],
      )
    ).rows[0];
    if (!owner?.ok) return unauthorized(reply);
    if (req.method !== "POST")
      return reply
        .status(405)
        .header("allow", "POST")
        .send({ error: { code: "BAD_REQUEST", message: "use POST" } });
    reply.hijack();
    await handleMcpRequest(
      req.raw,
      reply.raw,
      req.body,
      { name: "lorzobase", version: deps.version },
      (server) => registerTools(server, { ...t, deps, confirmations }),
    );
  };
  app.route({
    method: ["POST", "GET", "DELETE"],
    url: "/mcp",
    schema: { hide: true },
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
    handler: endpoint,
  });
  return tokens;
}

interface ToolCtx {
  id: string;
  scope: McpScope;
  createdBy: string;
  deps: McpDeps;
  confirmations: Confirmations;
}

function registerTools(server: McpServer, ctx: ToolCtx): void {
  const { deps } = ctx;
  const service = () => deps.pools.get("service");
  const ro = { readOnlyHint: true, openWorldHint: false };
  const safe =
    <A>(fn: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      try {
        return text(await fn(args));
      } catch (err) {
        return fail(err);
      }
    };

  server.registerTool(
    "overview",
    {
      title: "Instance overview",
      description:
        "Version, active modules, counts (users, tenants, files), database size and request statistics.",
      annotations: ro,
    },
    safe(async () => {
      const { rows } = await service().query(`select
        (select count(*)::int from auth.users) as users,
        (select count(*)::int from lorz.tenants) as tenants,
        (select coalesce(sum(size), 0)::bigint from lorz.storage_objects) as storage_bytes,
        (select count(*)::int from lorz.storage_objects) as storage_objects,
        pg_database_size(current_database()) as database_bytes,
        current_setting('server_version') as postgres`);
      return { version: deps.version, modules: deps.modules, ...rows[0], requests: deps.requestLog.stats() };
    }),
  );

  /* --------------------------------------------------------------- database */
  server.registerTool(
    "list_schemas",
    {
      title: "List schemas",
      description: "Database schemas with table counts; internal ones are marked.",
      annotations: ro,
    },
    safe(() => deps.inspector.schemas()),
  );
  server.registerTool(
    "list_tables",
    {
      title: "List tables",
      description: "Tables and views of a schema with row estimate, size, RLS status and policy count.",
      inputSchema: { schema: IDENT.default("public") },
      annotations: ro,
    },
    safe(({ schema }: { schema: string }) => deps.inspector.tables(schema)),
  );
  server.registerTool(
    "describe_table",
    {
      title: "Describe table",
      description: "Columns, indexes, constraints, triggers, RLS policies and grants of a table.",
      inputSchema: { schema: IDENT.default("public"), table: IDENT },
      annotations: ro,
    },
    safe(({ schema, table }: { schema: string; table: string }) => deps.inspector.table(schema, table)),
  );
  server.registerTool(
    "query",
    {
      title: "Read-only SQL",
      description:
        "Runs one read-only SELECT/WITH/VALUES query (max 500 rows, 10 s) on application schemas. Internal schemas (lorz, auth, lorz_meta, pgboss) are not readable. Audited.",
      inputSchema: { sql: z.string().min(1).max(20_000) },
      annotations: ro,
    },
    safe(({ sql }: { sql: string }) => deps.inspector.query(ctx.createdBy, sql, `mcp:${ctx.id}`)),
  );

  /* --------------------------------------------------------------- identity */
  server.registerTool(
    "list_users",
    {
      title: "List users",
      description: "Users (newest first), optionally filtered by email or name. No credentials.",
      inputSchema: { q: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).default(25) },
      annotations: ro,
    },
    safe(async ({ q, limit }: { q?: string; limit: number }) => {
      const { rows } = await service().query(
        `select u.id, u.email, u.name, u."emailVerified" as email_verified, coalesce(u.role, 'user') as role,
                coalesce(u.banned, false) as banned, u."createdAt" as created_at,
                coalesce(u."twoFactorEnabled", false) as two_factor,
                (select count(*)::int from lorz.memberships m where m.user_id = u.id) as tenants
         from auth.users u where ($1::text is null or u.email ilike $1 or u.name ilike $1)
         order by u."createdAt" desc limit $2`,
        [q ? `%${escapeLike(q)}%` : null, limit],
      );
      return rows;
    }),
  );
  server.registerTool(
    "list_tenants",
    {
      title: "List tenants",
      description: "Tenants with owner and member count, optionally filtered by name or slug.",
      inputSchema: { q: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).default(25) },
      annotations: ro,
    },
    safe(async ({ q, limit }: { q?: string; limit: number }) => {
      const { rows } = await service().query(
        `select t.id, t.slug, t.name, t.kind, t.created_at, u.email as owner,
                (select count(*)::int from lorz.memberships m where m.tenant_id = t.id) as members
         from lorz.tenants t left join auth.users u on u.id = t.owner_user_id
         where ($1::text is null or t.name ilike $1 or t.slug ilike $1)
         order by t.created_at desc limit $2`,
        [q ? `%${escapeLike(q)}%` : null, limit],
      );
      return rows;
    }),
  );

  /* --------------------------------------------------------------- storage */
  if (deps.storage) {
    const storage = deps.storage;
    server.registerTool(
      "list_buckets",
      {
        title: "List buckets",
        description: "Storage buckets with settings, object count and size.",
        annotations: ro,
      },
      safe(async () =>
        (await storage.listBuckets()).map((b) => ({
          name: b.name,
          driver: b.driver,
          public: b.public,
          tenantScoped: b.tenant_scoped,
          encrypted: b.encrypted,
          maxFileSize: Number(b.max_file_size),
          allowedMimeTypes: b.allowed_mime_types,
          objects: Number(b.objects),
          bytes: Number(b.bytes),
        })),
      ),
    );
    server.registerTool(
      "list_objects",
      {
        title: "List files",
        description: "Files of a bucket (all tenants) under a path prefix – metadata only, no content.",
        inputSchema: {
          bucket: z.string().max(63),
          prefix: z.string().max(1024).default(""),
          limit: z.number().int().min(1).max(200).default(50),
        },
        annotations: ro,
      },
      safe(async ({ bucket, prefix, limit }: { bucket: string; prefix: string; limit: number }) =>
        (await storage.adminObjects(bucket, prefix, null, limit)).slice(0, limit).map((o) => ({
          ...objectJson(o),
          tenantName: o.tenant_name,
          ownerEmail: o.owner_email,
        })),
      ),
    );
  }

  /* --------------------------------------------------------------- functions */
  if (deps.functions) {
    const fns = deps.functions;
    server.registerTool(
      "list_functions",
      {
        title: "List functions",
        description: "Functions with triggers and 24 h call/error statistics.",
        annotations: ro,
      },
      safe(async () => {
        const stats = await fns.stats(24);
        return fns.list().map((d) => {
          const s = stats.get(d.name);
          return {
            name: d.name,
            description: d.description ?? null,
            auth: d.auth,
            cron: d.cron ?? null,
            events: d.events ?? [],
            calls24h: Number(s?.calls ?? 0),
            errors24h: Number(s?.errors ?? 0),
          };
        });
      }),
    );
    server.registerTool(
      "function_invocations",
      {
        title: "Function invocations",
        description:
          "Recent invocations of a function with status, duration, error message and ctx.log lines.",
        inputSchema: {
          name: z.string().max(63),
          status: z.enum(["ok", "error", "timeout", "rejected"]).optional(),
          limit: z.number().int().min(1).max(100).default(20),
        },
        annotations: ro,
      },
      safe(async ({ name, status, limit }: { name: string; status?: string; limit: number }) => {
        if (!fns.get(name)) throw new LorzError("NOT_FOUND", `function "${name}" not found`);
        return fns.invocations(name, { limit, ...(status ? { status } : {}) });
      }),
    );
  }

  /* --------------------------------------------------------------- operations */
  server.registerTool(
    "recent_errors",
    {
      title: "Recent failed or slow requests",
      description:
        "Failed (4xx/5xx) and slow requests kept in memory since the last restart (no personal data).",
      inputSchema: {
        minStatus: z.number().int().min(400).max(599).default(500),
        limit: z.number().int().max(200).default(50),
      },
      annotations: ro,
    },
    safe(async ({ minStatus, limit }: { minStatus: number; limit: number }) =>
      deps.requestLog.entries({ minStatus }).slice(0, limit),
    ),
  );
  server.registerTool(
    "audit_log",
    {
      title: "Audit log",
      description: "Recent audit entries, optionally filtered by action prefix (e.g. 'auth.', 'storage.').",
      inputSchema: {
        action: z.string().max(100).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: ro,
    },
    safe(async ({ action, limit }: { action?: string; limit: number }) => {
      const { rows } = await service().query(
        `select occurred_at, actor_type, actor_id, action, target_type, target_id, tenant_id, metadata
         from lorz.audit_log where ($1::text is null or action like $1) order by occurred_at desc limit $2`,
        [action ? `${escapeLike(action)}%` : null, limit],
      );
      return rows;
    }),
  );
  if (deps.backups) {
    const backups = deps.backups;
    server.registerTool(
      "list_backups",
      {
        title: "List backups",
        description: "Database backups with status, size, verification and errors.",
        annotations: ro,
      },
      safe(async () =>
        (await backups.list(30)).map((b) => ({
          id: b.id,
          status: b.status,
          trigger: b.trigger,
          size: b.size === null ? null : Number(b.size),
          encrypted: b.encryption !== null,
          startedAt: b.started_at,
          finishedAt: b.finished_at,
          verifiedAt: b.verified_at,
          error: b.error,
        })),
      ),
    );
  }

  /* --------------------------------------------------------------- actions (write tokens) */
  if (ctx.scope !== "write") return;

  const action =
    <A extends { confirmation?: string | undefined }>(
      tool: string,
      describe: (args: Omit<A, "confirmation">) => string,
      run: (args: Omit<A, "confirmation">) => Promise<unknown>,
    ) =>
    async (args: A) => {
      const { confirmation, ...rest } = args;
      try {
        if (!ctx.confirmations.check(ctx.id, tool, rest, confirmation)) {
          return text(
            `Not executed. ${describe(rest)}\nAsk the user to confirm, then call ${tool} again with the same arguments and confirmation: "${ctx.confirmations.issue(ctx.id, tool, rest)}" (valid for 5 minutes).`,
          );
        }
        const result = await run(rest);
        await withServiceTransaction(service(), (db) =>
          auditAs(db, {
            actorType: "platform_admin",
            actorId: ctx.createdBy,
            action: "mcp.action_executed",
            targetType: "mcp_tool",
            targetId: tool,
            metadata: { token: ctx.id, args: Object.keys(rest) },
          }),
        );
        return text(result ?? { ok: true });
      } catch (err) {
        return fail(err);
      }
    };
  const destructive = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  if (deps.functions) {
    const fns = deps.functions;
    server.registerTool(
      "invoke_function",
      {
        title: "Run a function",
        description:
          "Runs a function as the token's admin (trigger 'manual'). Two steps: the first call returns a confirmation code, the second call with that code executes.",
        inputSchema: {
          name: z.string().max(63),
          input: z.record(z.string(), z.unknown()).default({}),
          tenantId: z.uuid().optional(),
          confirmation: z.string().max(40).optional(),
        },
        annotations: destructive,
      },
      action<{ name: string; input: Record<string, unknown>; tenantId?: string; confirmation?: string }>(
        "invoke_function",
        (a) =>
          `This runs function "${a.name}"${a.tenantId ? ` for tenant ${a.tenantId}` : ""} with input ${JSON.stringify(a.input)}.`,
        async (a) => {
          const d = fns.get(a.name);
          if (!d) throw new LorzError("NOT_FOUND", `function "${a.name}" not found`);
          const owner = (
            await service().query<{ email: string }>("select email from auth.users where id = $1", [
              ctx.createdBy,
            ])
          ).rows[0];
          const output = await fns.run(d, {
            trigger: "manual",
            input: a.input,
            principal: {
              type: "user",
              userId: ctx.createdBy,
              sessionId: `mcp:${ctx.id}`,
              email: owner?.email ?? "",
              emailVerified: true,
              platformRole: "admin",
            },
            tenantId: a.tenantId ?? null,
          });
          return { output: output ?? null };
        },
      ),
    );
  }
  if (deps.backups) {
    const backups = deps.backups;
    server.registerTool(
      "create_backup",
      {
        title: "Create a backup",
        description: "Starts a database backup now. Two steps: confirm with the returned code.",
        inputSchema: { confirmation: z.string().max(40).optional() },
        annotations: destructive,
      },
      action<{ confirmation?: string }>(
        "create_backup",
        () => "This starts a full database backup (pg_dump) now.",
        async () => {
          void backups.create("manual", ctx.createdBy).catch(() => undefined);
          return { status: "started" };
        },
      ),
    );
  }
}
