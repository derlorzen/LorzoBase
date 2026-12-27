import { auditAs } from "@lorzobase/audit";
import type { BackupService } from "@lorzobase/backups";
import type { LorzConfig } from "@lorzobase/config";
import { deriveKey, isLorzError, LorzError, sha256Hex } from "@lorzobase/core";
import { DataEngine, rpcExposureSchema, tableExposureSchema } from "@lorzobase/data-api";
import { escapeLike, isInternalSchema, type Pools, withServiceTransaction } from "@lorzobase/database";
import type { FunctionRuntime } from "@lorzobase/functions";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import {
  Confirmations,
  handleMcpRequest,
  isWritePermission,
  MCP_PERMISSIONS,
  type McpPermission,
  type McpScope,
  type McpServer,
  McpTokens,
} from "@lorzobase/mcp";
import { SECRET_NAME_RE, type SecretStore } from "@lorzobase/secrets";
import { objectJson, type StorageService } from "@lorzobase/storage";
import type { EdgeFunctions } from "@lorzobase/supabase-db";
import { sortGeneratorMetadata } from "@supabase/postgrest-typegen";
import { generateTypescript } from "@supabase/postgrest-typegen/generation";
import { introspect } from "@supabase/postgrest-typegen/introspection";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiRegistry, RegistryChange } from "./api-registry";
import { type SchemaOp, schemaOp, type TableEditor } from "./db-editor";
import type { DatabaseInspector } from "./db-inspector";
import { McpConfigService, managedModules, managedPatch } from "./mcp-config";
import { type ManagedFunctions, managedFunctionName, managedFunctionSpec } from "./mcp-functions";
import { McpOAuth } from "./mcp-oauth";
import { McpReleaseService } from "./mcp-release";
import type { RequestLog } from "./request-log";
import { SqlMigrationService } from "./sql-migration";

/**
 * MCP server for AI assistants (module "mcp", opt-in) at POST /mcp – Streamable HTTP,
 * stateless, JSON responses.
 *
 * Access: `Authorization: Bearer lorz_mcp_…` tokens created by a platform admin. The token
 * acts with the rights of that admin (checked again on every request: still admin, not
 * banned). Read tokens get inspection tools only; write tokens additionally get actions,
 * which run only after the admin approved the exact call in the browser (second factor required)
 * and a second call with the confirmation code returned by the first.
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
  registry: ApiRegistry | null;
  editor: TableEditor | null;
  secrets: SecretStore | null;
  authSecret: string;
  ownerRole: string;
  sqlMigrationUrl?: string | undefined;
  oauthEnabled?: boolean;
  publicUrl: string;
  allowInsecureOAuth?: boolean;
  config?: LorzConfig;
  managedFunctions?: ManagedFunctions | null;
  edge?: EdgeFunctions | null;
  diff: () => Promise<{ sql: string }>;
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
const SENSITIVE = /pass(word|wort)?|secret|token|api_?key|credential|private_?key|otp|pin$/i;
const PREVIEW_CHARS = 4000;

/**
 * Values for the approval screen: the admin decides on what will be written, not on field names.
 * Fields that look like credentials and very long content are described instead of shown.
 */
export function previewValues(values: Record<string, unknown>): string {
  const show = (v: unknown, key = ""): unknown => {
    if (SENSITIVE.test(key) && v !== null && v !== undefined)
      return `(hidden, ${String(typeof v === "string" ? v : JSON.stringify(v)).length} characters)`;
    if (typeof v === "string" && v.length > 500)
      return `${v.slice(0, 500)}… (${v.length} characters, SHA-256 ${sha256Hex(v)})`;
    if (Array.isArray(v)) return v.map((x) => show(x));
    if (v !== null && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x, k)]));
    return v;
  };
  const text = JSON.stringify(show(values), null, 2);
  return text.length > PREVIEW_CHARS
    ? `${text.slice(0, PREVIEW_CHARS)}… (cut, ${text.length} characters, SHA-256 ${sha256Hex(JSON.stringify(values))})`
    : text;
}

const IDENT = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_$]*$/)
  .max(63);

const tableSchema = tableExposureSchema.strict();
const rpcSchema = rpcExposureSchema.strict();
const changeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("table"),
    operation: z.enum(["register", "update"]),
    exposure: tableSchema,
  }),
  z.object({ kind: z.literal("rpc"), operation: z.enum(["register", "update"]), exposure: rpcSchema }),
  z.object({ kind: z.literal("remove_table"), name: IDENT }),
  z.object({ kind: z.literal("remove_rpc"), name: IDENT }),
]);
const normalize = (c: z.infer<typeof changeSchema>): RegistryChange => {
  if (c.kind === "remove_table" || c.kind === "remove_rpc") {
    return { kind: c.kind === "remove_table" ? "table" : "rpc", operation: "unregister", name: c.name };
  }
  // The Zod optional fields may be explicit undefined; JSON normalizes them away.
  return JSON.parse(JSON.stringify(c)) as RegistryChange;
};

export function registerMcp(appRaw: FastifyInstance, deps: McpDeps): McpTokens {
  const app = typed(appRaw);
  const tokens = new McpTokens(deps.pools);
  const confirmations = new Confirmations(deps.pools, deriveKey(deps.authSecret, "mcp-confirm"));
  const oauth = deps.oauthEnabled
    ? new McpOAuth(deps.pools, deps.publicUrl, Boolean(deps.allowInsecureOAuth))
    : null;
  oauth?.register(appRaw);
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
          permissions: z.array(z.enum(MCP_PERMISSIONS)).min(1).max(MCP_PERMISSIONS.length).optional(),
          expiresInDays: z.number().int().min(1).max(365).nullable().default(90),
          tenantId: z.uuid().optional(),
          projectScope: z.string().max(2048).optional(),
        }),
      },
    },
    async (req, reply) => {
      const admin = requirePlatformAdmin(req);
      const permissions = req.body.permissions;
      if (req.body.scope === "write" || permissions?.some(isWritePermission)) {
        if (req.body.scope !== "write" || !admin.mfa || req.body.expiresInDays === null) {
          throw new LorzError(
            "FORBIDDEN",
            "tokens with actions require write scope, an MFA-enabled admin and an expiry",
          );
        }
      }
      const projectScope = new URL("/mcp", deps.publicUrl).toString();
      if (req.body.projectScope && req.body.projectScope !== projectScope)
        throw new LorzError("FORBIDDEN", "project scope must match this instance");
      if (req.body.tenantId) {
        if (
          !deps.modules.includes("tenants") ||
          req.body.scope !== "read" ||
          !permissions?.length ||
          permissions.some((p) => !["auth:read", "api:read", "database:read"].includes(p))
        )
          throw new LorzError("FORBIDDEN", "tenant tokens support only scoped auth, API and database reads");
        const member = (
          await service().query(
            "select 1 from lorz.memberships m join lorz.tenants t on t.id=m.tenant_id where m.user_id=$1 and m.tenant_id=$2 and m.status='active' and t.status='active'",
            [admin.userId, req.body.tenantId],
          )
        ).rowCount;
        if (!member) throw new LorzError("FORBIDDEN", "active membership in the requested tenant required");
      }
      const created = await tokens.create({ ...req.body, projectScope, createdBy: admin.userId });
      await withServiceTransaction(service(), (db) =>
        auditAs(db, {
          actorType: "platform_admin",
          actorId: admin.userId,
          action: "mcp.token_created",
          targetType: "mcp_token",
          targetId: created.id,
          metadata: {
            name: req.body.name,
            scope: req.body.scope,
            permissions: permissions ?? null,
            tenantId: req.body.tenantId ?? null,
            projectScope,
          },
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

  app.get("/api/v1/admin/mcp/permissions", { schema: { tags: ["platform-admin"] } }, async (req) => {
    requirePlatformAdmin(req);
    return { items: MCP_PERMISSIONS };
  });
  app.get("/api/v1/admin/mcp/approvals", { schema: { tags: ["platform-admin"] } }, async (req) => {
    const admin = requirePlatformAdmin(req);
    return { items: await confirmations.pending(admin.userId) };
  });
  app.post(
    "/api/v1/admin/mcp/approvals/:id",
    { schema: { tags: ["platform-admin"], params: z.object({ id: z.uuid() }) } },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      // A bearer MCP token can never approve its own request.
      if (!admin.mfa || req.authMethod !== "cookie") {
        throw new LorzError("FORBIDDEN", "approve from an MFA-enabled admin browser session");
      }
      if (!(await confirmations.approve(req.params.id, admin.userId))) {
        throw new LorzError("NOT_FOUND", "pending approval not found");
      }
      await withServiceTransaction(service(), (db) =>
        auditAs(db, {
          actorType: "platform_admin",
          actorId: admin.userId,
          action: "mcp.approval_granted",
          targetType: "mcp_approval",
          targetId: req.params.id,
        }),
      );
      return { approved: true };
    },
  );

  app.get("/api/v1/admin/mcp/administration", { schema: { tags: ["platform-admin"] } }, async (req) => {
    const admin = requirePlatformAdmin(req);
    const tools: { name: string; description: string; readOnly: boolean }[] = [];
    // Capture registrations, never invoke handlers or fabricate a credential.
    const collector = {
      registerTool(name: string, opts: { description?: string; annotations?: { readOnlyHint?: boolean } }) {
        tools.push({
          name,
          description: opts.description ?? "",
          readOnly: opts.annotations?.readOnlyHint === true,
        });
      },
    } as unknown as McpServer;
    registerTools(collector, {
      id: "",
      scope: "write",
      permissions: [...MCP_PERMISSIONS],
      createdBy: admin.userId,
      deps,
      confirmations,
    });
    return {
      endpoint: new URL("/mcp", deps.publicUrl).toString(),
      version: deps.version,
      modules: deps.modules,
      tools,
      registry: deps.registry ? await deps.registry.read() : null,
      migrations: (await service().query("select * from lorz.mcp_migration_history() limit 200")).rows,
      audit: (
        await service().query(
          "select id::text,occurred_at,action,target_type,target_id,actor_id from lorz.audit_log where action like 'mcp.%' order by occurred_at desc limit 100",
        )
      ).rows,
    };
  });

  app.get("/api/v1/admin/mcp/schema-diff", { schema: { tags: ["platform-admin"] } }, async (req) => {
    requirePlatformAdmin(req);
    return deps.diff();
  });

  const registryBatch = z.object({
    expectedRevision: z.number().int().min(0),
    changes: z.array(changeSchema).min(1).max(50),
  });
  app.post(
    "/api/v1/admin/mcp/registry/preview",
    { schema: { tags: ["platform-admin"], body: registryBatch } },
    async (req) => {
      requirePlatformAdmin(req);
      if (!deps.registry) throw new LorzError("MODULE_DISABLED", "registry unavailable");
      return deps.registry.previewBatch(req.body.changes.map(normalize), req.body.expectedRevision);
    },
  );
  app.post(
    "/api/v1/admin/mcp/registry/apply",
    {
      schema: {
        tags: ["platform-admin"],
        body: registryBatch.extend({ checksum: z.string().regex(/^[a-f0-9]{64}$/), tokenId: z.uuid() }),
      },
    },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      if (!admin.mfa || req.authMethod !== "cookie")
        throw new LorzError("FORBIDDEN", "MFA-enabled admin browser session required");
      if (!deps.registry) throw new LorzError("MODULE_DISABLED", "registry unavailable");
      const { tokenId, expectedRevision, checksum, changes } = req.body;
      const valid = (
        await service().query(
          "select 1 from lorz.mcp_tokens where id=$1 and created_by=$2 and scope='write' and 'api:manage'=any(permissions) and tenant_id is null and revoked_at is null and expires_at>now() and project_scope=$3",
          [tokenId, admin.userId, new URL("/mcp", deps.publicUrl).toString()],
        )
      ).rowCount;
      if (!valid) throw new LorzError("FORBIDDEN", "active instance-bound API management token required");
      const result = await deps.registry.applyBatch(
        changes.map(normalize),
        expectedRevision,
        checksum,
        admin.userId,
        tokenId,
      );
      await withServiceTransaction(service(), (db) =>
        auditAs(db, {
          actorType: "platform_admin",
          actorId: admin.userId,
          action: "mcp.registry_admin_applied",
          targetType: "api_registry",
          targetId: String(result.revision),
          metadata: { token: tokenId, checksum },
        }),
      );
      return result;
    },
  );

  /* ------------------------------------------------------------ endpoint */
  const unauthorized = (reply: import("fastify").FastifyReply) =>
    reply
      .status(401)
      .header(
        "www-authenticate",
        oauth
          ? 'Bearer realm="lorzobase-mcp", resource_metadata="' + oauth.metadataUrl + '"'
          : 'Bearer realm="lorzobase-mcp"',
      )
      .send({ error: { code: "UNAUTHENTICATED", message: "MCP token required" } });

  const endpoint = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const h = req.headers.authorization;
    const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    const t = token ? ((await tokens.verify(token)) ?? (await oauth?.verify(token)) ?? null) : null;
    if (!t) return unauthorized(reply);
    const tenantId = "tenantId" in t ? t.tenantId : null;
    const projectScope = "projectScope" in t ? t.projectScope : null;
    if (projectScope && projectScope !== new URL("/mcp", deps.publicUrl).toString())
      return unauthorized(reply);
    if (
      tenantId &&
      (!deps.modules.includes("tenants") ||
        !(
          await service().query(
            "select 1 from lorz.memberships m join lorz.tenants t on t.id=m.tenant_id where m.user_id=$1 and m.tenant_id=$2 and m.status='active' and t.status='active'",
            [t.createdBy, tenantId],
          )
        ).rowCount)
    )
      return unauthorized(reply);
    // The token acts as its creator, who must still be an active platform admin.
    const owner = (
      await service().query<{ ok: boolean; mfa: boolean }>(
        "select (role = 'admin' and not coalesce(banned, false)) as ok, coalesce(\"twoFactorEnabled\", false) as mfa from auth.users where id = $1",
        [t.createdBy],
      )
    ).rows[0];
    if (!owner?.ok || (t.permissions?.some(isWritePermission) && !owner.mfa)) return unauthorized(reply);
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
      (server) => registerTools(server, { ...t, tenantId, deps, confirmations }),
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
  permissions: McpPermission[] | null;
  createdBy: string;
  tenantId?: string | null;
  deps: McpDeps;
  confirmations: Confirmations;
}

function registerTools(server: McpServer, ctx: ToolCtx): void {
  const { deps } = ctx;
  const service = () => deps.pools.get("service");
  const ro = { readOnlyHint: true, openWorldHint: false };
  const allowed = (permission: McpPermission, legacy = false) =>
    ctx.permissions === null ? legacy : ctx.permissions.includes(permission);
  const safe =
    <A>(fn: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      try {
        return text(await fn(args));
      } catch (err) {
        return fail(err);
      }
    };

  // Tenant tokens take a separate fail-closed path. Never expose global tools.
  if (ctx.tenantId) {
    const tenantId = ctx.tenantId;
    if (allowed("auth:read"))
      server.registerTool(
        "get_tenant",
        {
          description: "Metadata for this token's tenant only.",
          annotations: ro,
        },
        safe(async () => {
          const row = (
            await service().query(
              "select t.id,t.name,t.slug,t.status from lorz.tenants t join lorz.memberships m on m.tenant_id=t.id join lorz.roles r on r.id=m.role_id where t.id=$1 and m.user_id=$2 and t.status='active' and m.status='active' and lorz.permission_matches(r.permissions,'tenant.read')",
              [tenantId, ctx.createdBy],
            )
          ).rows[0];
          if (!row) throw new LorzError("FORBIDDEN", "tenant access denied");
          return row;
        }),
      );
    if (deps.registry && (allowed("api:read") || allowed("database:read"))) {
      const registry = deps.registry;
      const permittedTables = async () => {
        const catalog = await registry.catalog();
        const tables = [];
        for (const t of catalog.tables.values()) {
          if (
            !t.exposure.tenantColumn ||
            !t.exposure.operations.includes("select") ||
            isInternalSchema(t.schema)
          )
            continue;
          const row = (
            await service().query<{ ok: boolean }>(
              "select relrowsecurity and relkind in ('r','p') as ok from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and c.relname=$2",
              [t.schema, t.table],
            )
          ).rows[0];
          if (row?.ok) tables.push(t);
        }
        return tables;
      };
      server.registerTool(
        "list_api_tables",
        { description: "Tenant-filtered RLS-enabled table exposures.", annotations: ro },
        safe(async () =>
          (await permittedTables()).map((t) => ({ name: t.resource, columns: [...t.readable] })),
        ),
      );
      if (allowed("database:read"))
        server.registerTool(
          "select_tenant_rows",
          {
            description: "Read only from a tenant-filtered RLS table; no embeds, RPC or arbitrary SQL.",
            inputSchema: {
              table: IDENT,
              columns: z.array(IDENT).min(1).max(50),
              limit: z.number().int().min(1).max(100).default(25),
            },
            annotations: ro,
          },
          safe(async (a: { table: string; columns: string[]; limit: number }) => {
            const t = (await permittedTables()).find((x) => x.resource === a.table);
            if (!t || !a.columns.every((c) => t.readable.has(c)))
              throw new LorzError("FORBIDDEN", "table or column not available");
            const member = (
              await service().query<{ email: string }>(
                "select u.email from auth.users u join lorz.memberships m on m.user_id=u.id join lorz.roles r on r.id=m.role_id where u.id=$1 and m.tenant_id=$2 and m.status='active' and lorz.permission_matches(r.permissions,'data.read')",
                [ctx.createdBy, tenantId],
              )
            ).rows[0];
            if (!member) throw new LorzError("FORBIDDEN", "data.read required");
            const catalog = { tables: new Map([[t.resource, t]]), rpc: new Map(), foreignKeys: [] };
            const engine = new DataEngine(deps.pools.get("api"), catalog);
            const result = await engine.select(t.resource, {
              principal: {
                type: "user",
                userId: ctx.createdBy,
                sessionId: "mcp:" + ctx.id,
                email: member.email,
                emailVerified: true,
                platformRole: "user",
              },
              tenantId,
              query: { select: a.columns.join(","), limit: String(a.limit) },
              prefer: { returnRepresentation: false, count: false },
            });
            await withServiceTransaction(service(), (db) =>
              auditAs(db, {
                actorType: "platform_admin",
                actorId: ctx.createdBy,
                action: "mcp.tenant_read",
                targetType: "table",
                targetId: t.resource,
                tenantId,
                metadata: { token: ctx.id },
              }),
            );
            return JSON.parse(result.body ?? "[]");
          }),
        );
    }
    return;
  }

  if (allowed("monitoring:read", true))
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
        return {
          version: deps.version,
          modules: deps.modules,
          ...rows[0],
          requests: deps.requestLog.stats(),
        };
      }),
    );

  /* --------------------------------------------------------------- database */
  if (allowed("database:inspect", true))
    server.registerTool(
      "list_schemas",
      {
        title: "List schemas",
        description: "Database schemas with table counts; internal ones are marked.",
        annotations: ro,
      },
      safe(() => deps.inspector.schemas()),
    );
  if (allowed("database:inspect", true))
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
  if (allowed("database:inspect", true))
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
  if (allowed("database:read", true))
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
  if (allowed("auth:read", true))
    server.registerTool(
      "list_users",
      {
        title: "List users",
        description: "Users (newest first), optionally filtered by email or name. No credentials.",
        inputSchema: {
          q: z.string().max(100).optional(),
          limit: z.number().int().min(1).max(100).default(25),
        },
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
  if (allowed("auth:read", true))
    server.registerTool(
      "list_tenants",
      {
        title: "List tenants",
        description: "Tenants with owner and member count, optionally filtered by name or slug.",
        inputSchema: {
          q: z.string().max(100).optional(),
          limit: z.number().int().min(1).max(100).default(25),
        },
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
    if (allowed("storage:read", true))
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
    if (allowed("storage:read", true))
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
    if (allowed("functions:read", true))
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
    if (allowed("functions:read", true))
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

  if (allowed("functions:read")) {
    server.registerTool(
      "list_edge_functions",
      { description: "Trusted file-based Supabase Edge Functions.", annotations: ro },
      safe(async () =>
        [...(deps.edge?.names ?? [])].map((name) => ({
          name,
          kind: "edge",
          verifyJwt: deps.edge?.requiresJwt(name),
          managed: false,
        })),
      ),
    );
    if (deps.managedFunctions) {
      const managed = deps.managedFunctions;
      server.registerTool(
        "list_function_versions",
        {
          description: "Version history and metadata of managed native and edge functions.",
          annotations: ro,
        },
        safe(() => managed.list()),
      );
      server.registerTool(
        "get_function_source",
        {
          description:
            "Exact reviewed source of a managed function version; trusted disk files and secrets are not read.",
          inputSchema: { name: managedFunctionName, version: z.number().int().positive() },
          annotations: ro,
        },
        safe((a: { name: string; version: number }) => managed.get(a.name, a.version)),
      );
      server.registerTool(
        "get_function_logs",
        {
          description:
            "Managed function execution status and duration, without request data or arbitrary output.",
          inputSchema: { name: managedFunctionName },
          annotations: ro,
        },
        safe((a: { name: string }) => managed.logs(a.name)),
      );
    }
  }

  /* --------------------------------------------------------------- operations */
  if (allowed("monitoring:read", true))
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
  if (allowed("monitoring:read", true))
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
    if (allowed("backup:read", true))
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

  /* Scoped administrative inspection. No new tools are granted to legacy tokens. */
  if (allowed("database:inspect")) {
    server.registerTool(
      "list_database_functions",
      {
        title: "List SQL functions",
        description: "SQL function signatures (not server functions).",
        inputSchema: { schema: IDENT.default("public") },
        annotations: ro,
      },
      safe(async ({ schema }: { schema: string }) => {
        if (
          ["lorz", "auth", "lorz_meta", "pgboss", "private", "vault"].includes(schema) ||
          schema.startsWith("pg_")
        ) {
          throw new LorzError("FORBIDDEN", "protected schema");
        }
        return (
          await service().query(
            `select p.proname as name, pg_get_function_identity_arguments(p.oid) as signature,
          pg_get_function_result(p.oid) as result, p.prosecdef as security_definer,
          p.provolatile as volatility
          from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname=$1 and p.prokind='f' order by 1,2 limit 500`,
            [schema],
          )
        ).rows;
      }),
    );
    server.registerTool(
      "list_policies",
      {
        description: "RLS policies for an application table.",
        inputSchema: { schema: IDENT.default("public"), table: IDENT },
        annotations: ro,
      },
      safe(
        async ({ schema, table }: { schema: string; table: string }) =>
          (await deps.inspector.table(schema, table)).policies,
      ),
    );
    server.registerTool(
      "list_grants",
      {
        description: "Explicit and default table grants.",
        inputSchema: { schema: IDENT.default("public"), table: IDENT },
        annotations: ro,
      },
      safe(
        async ({ schema, table }: { schema: string; table: string }) =>
          (await deps.inspector.table(schema, table)).grants,
      ),
    );
    server.registerTool(
      "list_migrations",
      {
        description: "Applied migration names, checksums and durations. No SQL or credentials.",
        annotations: ro,
      },
      safe(async () => (await service().query("select * from lorz.mcp_migration_history() limit 1000")).rows),
    );
    server.registerTool(
      "verify_migration",
      {
        description: "Compare an expected SHA-256 with the immutable applied migration history.",
        inputSchema: {
          module: z.string().max(100),
          name: z.string().max(160),
          checksum: z.string().regex(/^[a-f0-9]{64}$/),
        },
        annotations: ro,
      },
      safe(async ({ module, name, checksum }: { module: string; name: string; checksum: string }) => {
        const { rows } = await service().query<{ checksum: string }>(
          "select checksum from lorz.mcp_migration_history() where module=$1 and name=$2",
          [module, name],
        );
        return { applied: rows.length === 1, matches: rows[0]?.checksum === checksum };
      }),
    );
    server.registerTool(
      "get_migration",
      {
        description:
          "Applied migration metadata and recorded MCP origin. Repository and commit are caller-supplied labels.",
        inputSchema: { module: z.string().max(100), name: z.string().max(160) },
        annotations: ro,
      },
      safe(async ({ module, name }: { module: string; name: string }) => {
        const { rows } = await service().query(
          "select * from lorz.mcp_migration_history() where module=$1 and name=$2",
          [module, name],
        );
        if (!rows[0]) return null;
        const provenance =
          module === "studio"
            ? (await service().query("select lorz.mcp_studio_provenance($1) as value", [name])).rows[0]?.value
            : null;
        return { ...rows[0], provenance };
      }),
    );
  }
  if (allowed("database:read")) {
    server.registerTool(
      "execute_sql",
      {
        description: "One read-only application SQL query. DML and DDL are not supported by this tool.",
        inputSchema: { sql: z.string().min(1).max(20_000) },
        annotations: ro,
      },
      safe(({ sql }: { sql: string }) => deps.inspector.query(ctx.createdBy, sql, `mcp:${ctx.id}`)),
    );
  }
  if (allowed("monitoring:read")) {
    server.registerTool(
      "get_database_stats",
      {
        description: "Database size and aggregate connection/transaction statistics. No query text.",
        annotations: ro,
      },
      safe(
        async () =>
          (
            await service().query(
              `select pg_database_size(current_database()) as bytes, numbackends, xact_commit, xact_rollback,
        blks_hit, blks_read, deadlocks from pg_stat_database where datname=current_database()`,
            )
          ).rows[0],
      ),
    );
    server.registerTool(
      "get_health",
      {
        description: "Instance version, enabled modules and database connectivity.",
        annotations: ro,
      },
      safe(async () => {
        await service().query("select 1");
        return { database: "reachable", version: deps.version, modules: deps.modules };
      }),
    );
  }
  if (deps.registry && allowed("api:read")) {
    const registry = deps.registry;
    server.registerTool(
      "export_api_registry",
      {
        description: "Current persistent registry snapshot and revision.",
        annotations: ro,
      },
      safe(() => registry.read()),
    );
    server.registerTool(
      "list_api_tables",
      {
        description: "Registered table exposures.",
        annotations: ro,
      },
      safe(async () => {
        const { revision, config } = await registry.read();
        return { revision, tables: config.tables ?? [] };
      }),
    );
    server.registerTool(
      "get_api_table",
      {
        description: "Registered table exposure.",
        inputSchema: { name: IDENT },
        annotations: ro,
      },
      safe(async ({ name }: { name: string }) => {
        const { revision, config } = await registry.read();
        return { revision, table: config.tables?.find((x) => (x.name ?? x.table) === name) ?? null };
      }),
    );
    server.registerTool(
      "list_rpc",
      {
        description: "Registered SQL RPC exposures.",
        annotations: ro,
      },
      safe(async () => {
        const { revision, config } = await registry.read();
        return { revision, rpc: config.rpc ?? [] };
      }),
    );
    server.registerTool(
      "describe_rpc",
      {
        description: "Registered SQL RPC exposure and resolved arguments.",
        inputSchema: { name: IDENT },
        annotations: ro,
      },
      safe(async ({ name }: { name: string }) => (await registry.catalog()).rpc.get(name) ?? null),
    );
    server.registerTool(
      "validate_api_registry",
      {
        description: "Validate the current registry against the database.",
        annotations: ro,
      },
      safe(() => registry.reload()),
    );
  }

  if (allowed("database:inspect")) {
    server.registerTool(
      "get_schema_diff",
      {
        description:
          "Compare migration files and live application schema using the existing shadow database workflow.",
        annotations: ro,
      },
      safe(() => deps.diff()),
    );
    if (deps.editor) {
      const editor = deps.editor;
      server.registerTool(
        "export_migrations",
        {
          description: "Export up to 100 persisted studio migrations; not the source repository.",
          annotations: ro,
        },
        safe(() => editor.history(100)),
      );
    }
    server.registerTool(
      "get_security_advisors",
      { description: "Application-table RLS and public EXECUTE findings; advisory only.", annotations: ro },
      safe(
        async () =>
          (
            await service().query(
              `select n.nspname as schema, c.relname as name, 'rls_disabled' as finding
         from pg_class c join pg_namespace n on n.oid=c.relnamespace
         where c.relkind in ('r','p') and not c.relrowsecurity and n.nspname='public'
         union all
         select n.nspname, p.proname, 'security_definer_executable_by_public'
         from pg_proc p join pg_namespace n on n.oid=p.pronamespace
         where n.nspname='public' and p.prosecdef
           and exists(select 1 from aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
             where a.grantee=0 and a.privilege_type='EXECUTE')
         limit 500`,
            )
          ).rows,
      ),
    );
    server.registerTool(
      "get_performance_advisors",
      {
        description:
          "Public-table scan statistics and estimated dead tuples; not definitive index recommendations.",
        annotations: ro,
      },
      safe(
        async () =>
          (
            await service().query(
              `select schemaname, relname, seq_scan, idx_scan, n_live_tup, n_dead_tup
         from pg_stat_user_tables where schemaname='public' order by seq_scan desc limit 100`,
            )
          ).rows,
      ),
    );
  }
  if (allowed("config:read")) {
    server.registerTool(
      "list_modules",
      { description: "Enabled module names.", annotations: ro },
      safe(async () => ({ modules: deps.modules })),
    );
    server.registerTool(
      "list_config",
      { description: "Non-secret runtime summary only.", annotations: ro },
      safe(async () => ({
        version: deps.version,
        modules: deps.modules,
        registryEnabled: Boolean(deps.registry),
        ...(deps.config?.MCP_CONFIG_MANAGEMENT_ENABLED
          ? await new McpConfigService(deps.pools, deps.config).read()
          : {}),
      })),
    );
  }
  if (allowed("monitoring:read")) {
    server.registerTool(
      "get_database_connections",
      { description: "Pool counts and state totals; no connection strings or query text.", annotations: ro },
      safe(async () => deps.pools.stats()),
    );
    server.registerTool(
      "get_logs",
      { description: "Bounded, redacted request log.", annotations: ro },
      safe(async () => deps.requestLog.entries().slice(0, 100)),
    );
    server.registerTool(
      "get_metrics",
      { description: "Request and pool statistics for this process.", annotations: ro },
      safe(async () => ({ requests: deps.requestLog.stats(), pools: deps.pools.stats() })),
    );
    server.registerTool(
      "get_slow_queries",
      { description: "Slow HTTP request routes, not raw SQL query text.", annotations: ro },
      safe(async () => deps.requestLog.entries({ slowOnly: true }).slice(0, 100)),
    );
  }
  if (deps.storage && allowed("storage:read")) {
    const storage = deps.storage;
    server.registerTool(
      "get_storage_stats",
      { description: "Bucket aggregate sizes and counts.", annotations: ro },
      safe(async () =>
        (await storage.listBuckets()).map((b) => ({
          name: b.name,
          objects: Number(b.objects),
          bytes: Number(b.bytes),
        })),
      ),
    );
  }
  if (deps.backups && allowed("backup:read")) {
    const backups = deps.backups;
    server.registerTool(
      "get_backup_status",
      {
        description: "Backup completion and verification status; no key material.",
        inputSchema: { id: z.uuid() },
        annotations: ro,
      },
      safe(async ({ id }: { id: string }) => {
        const b = await backups.get(id);
        return {
          id: b.id,
          status: b.status,
          finishedAt: b.finished_at,
          verifiedAt: b.verified_at,
          restoreTestedAt: b.restore_tested_at,
        };
      }),
    );
  }

  if (allowed("database:read")) {
    server.registerTool(
      "explain_query",
      {
        description: "Estimate a read-only query plan without executing ANALYZE. Uses the inspection role.",
        inputSchema: { sql: z.string().min(1).max(20_000) },
        annotations: ro,
      },
      safe(({ sql }: { sql: string }) => deps.inspector.explain(ctx.createdBy, sql, `mcp:${ctx.id}`)),
    );
  }
  if (allowed("database:inspect")) {
    server.registerTool(
      "generate_typescript_types",
      {
        description: "Generate Supabase-compatible TypeScript types from selected application schemas.",
        inputSchema: { schemas: z.array(IDENT).min(1).max(10).default(["public"]) },
        annotations: ro,
      },
      safe(async ({ schemas }: { schemas: string[] }) => {
        if (
          schemas.some(
            (schema) =>
              isInternalSchema(schema) ||
              ["private", "vault", "storage", "net", "cron", "realtime"].includes(schema),
          )
        ) {
          throw new LorzError("FORBIDDEN", "protected schema");
        }
        const client = await deps.pools.get("inspect").connect();
        try {
          const metadata = await introspect(client, { includedSchemas: schemas });
          return {
            typescript: await generateTypescript(sortGeneratorMetadata(metadata), {
              postgrestVersion: "12",
              format: async (code) => code,
            }),
          };
        } finally {
          client.release();
        }
      }),
    );
  }
  if (deps.secrets && allowed("secrets:write")) {
    const store = deps.secrets;
    server.registerTool(
      "list_secrets",
      {
        description:
          "Global secret names and version metadata only. Values and descriptions are never returned.",
        annotations: ro,
      },
      safe(async () =>
        (await store.list(null)).map(({ name, currentVersion, updatedAt }) => ({
          name,
          currentVersion,
          updatedAt,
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
        if (!(await ctx.confirmations.check(ctx.id, tool, rest, confirmation))) {
          if (confirmation)
            return text("Not executed. Confirmation is invalid, expired, used, or awaiting admin approval.");
          const preview = describe(rest);
          const issued = await ctx.confirmations.issue(ctx.id, tool, rest, { preview });
          return text(
            `Not executed. ${preview}\nApprove in Admin → AI access (MCP), request ${issued.approvalId}. Then call ${tool} again with the same arguments and confirmation: "${issued.code}" (valid for 5 minutes).`,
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
  const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  if (deps.managedFunctions && allowed("functions:manage")) {
    const managed = deps.managedFunctions;
    const confirmation = z.string().max(40).optional();
    const version = z.number().int().positive();
    const expectedActiveVersion = z.number().int().min(0);
    const checksum = z.string().regex(/^[0-9a-f]{64}$/);
    server.registerTool(
      "stage_function",
      {
        description:
          "Validate and persist a self-contained JavaScript function; does not execute or activate source. Never include secrets.",
        inputSchema: { spec: managedFunctionSpec, confirmation },
        annotations: destructive,
      },
      action<{ spec: z.infer<typeof managedFunctionSpec>; confirmation?: string }>(
        "stage_function",
        (a) => `Review source and configuration: ${JSON.stringify(a.spec)}. No execution.`,
        (a) => managed.stage(a.spec, ctx.createdBy, ctx.id),
      ),
    );
    for (const tool of ["deploy_function", "disable_function", "rollback_function"] as const) {
      server.registerTool(
        tool,
        {
          description:
            "Activate or deactivate one immutable reviewed version. Native triggers require a process restart. No unrestricted host permissions.",
          inputSchema: { name: managedFunctionName, version, checksum, expectedActiveVersion, confirmation },
          annotations: destructive,
        },
        action<{
          name: string;
          version: number;
          checksum: string;
          expectedActiveVersion: number;
          confirmation?: string;
        }>(
          tool,
          (a) =>
            `${tool} ${a.name} version ${a.version}, SHA-256 ${a.checksum}, expected active ${a.expectedActiveVersion}. Review get_function_source first.`,
          (a) =>
            managed.activate(
              a.name,
              a.version,
              a.checksum,
              a.expectedActiveVersion,
              tool !== "disable_function",
            ),
        ),
      );
    }
  }
  if (deps.config?.MCP_CONFIG_MANAGEMENT_ENABLED && allowed("config:manage")) {
    const config = new McpConfigService(deps.pools, deps.config);
    const revision = z.number().int().min(0);
    const confirmation = z.string().max(40).optional();
    server.registerTool(
      "update_config",
      {
        description:
          "Stage allowlisted non-secret settings for next restart. Operator-owned security settings cannot be changed.",
        inputSchema: { expectedRevision: revision, patch: managedPatch, confirmation },
        annotations: destructive,
      },
      action<{ expectedRevision: number; patch: z.infer<typeof managedPatch>; confirmation?: string }>(
        "update_config",
        (a) =>
          `Stage configuration revision ${a.expectedRevision}: ${JSON.stringify(a.patch)}. Restart required.`,
        (a) => config.change(a.expectedRevision, a.patch, null, ctx.createdBy, ctx.id),
      ),
    );
    for (const tool of ["enable_module", "disable_module"] as const) {
      server.registerTool(
        tool,
        {
          description: "Stage an optional module for next restart; core/security modules cannot be changed.",
          inputSchema: { expectedRevision: revision, module: z.enum(managedModules), confirmation },
          annotations: destructive,
        },
        action<{ expectedRevision: number; module: (typeof managedModules)[number]; confirmation?: string }>(
          tool,
          (a) => `${tool} ${a.module}, configuration revision ${a.expectedRevision}. Restart required.`,
          (a) =>
            config.change(
              a.expectedRevision,
              {},
              { name: a.module, enabled: tool === "enable_module" },
              ctx.createdBy,
              ctx.id,
            ),
        ),
      );
    }
  }
  if (deps.secrets && allowed("secrets:write")) {
    const store = deps.secrets;
    const name = z.string().regex(SECRET_NAME_RE);
    const value = z.string().min(1).max(65_536);
    const confirmation = z.string().max(40).optional();
    const actor = { type: "platform_admin" as const, id: ctx.createdBy };
    for (const tool of ["set_secret", "rotate_secret"] as const) {
      server.registerTool(
        tool,
        {
          description:
            "Create a new encrypted global secret version. Value is never returned, stored in the approval preview or added to audit metadata. Browser approval required.",
          inputSchema: { name, value, confirmation },
          annotations: destructive,
        },
        action<{ name: string; value: string; confirmation?: string }>(
          tool,
          (a) =>
            `Write a new encrypted version of global secret ${a.name}. Value omitted; verify it in the requesting client.`,
          async (a) => {
            if (tool === "rotate_secret" && !(await store.list(null)).some((item) => item.name === a.name)) {
              throw new LorzError("NOT_FOUND", "secret not found");
            }
            const version = await store.set({ name: a.name, tenantId: null }, a.value, actor);
            return { name: a.name, version };
          },
        ),
      );
    }
    server.registerTool(
      "delete_secret",
      {
        description: "Delete a global secret and its versions; requires browser approval.",
        inputSchema: { name, confirmation },
        annotations: destructive,
      },
      action<{ name: string; confirmation?: string }>(
        "delete_secret",
        (a) => `Delete global secret ${a.name} and its versions.`,
        async (a) => {
          if (!(await store.delete({ name: a.name, tenantId: null }, actor))) {
            throw new LorzError("NOT_FOUND", "secret not found");
          }
          return { name: a.name, deleted: true };
        },
      ),
    );
  }

  if (deps.sqlMigrationUrl && allowed("database:migrate")) {
    const migrations = new SqlMigrationService(
      deps.pools,
      deps.sqlMigrationUrl,
      deps.config?.MCP_SQL_STATEMENT_TIMEOUT_MS,
      deps.config?.MCP_SQL_LOCK_TIMEOUT_MS,
    );
    const name = z
      .string()
      .regex(/^\d{14}_[A-Za-z0-9_-]+\.sql$/)
      .max(160);
    const sql = z.string().min(1).max(100_000);
    server.registerTool(
      "preview_sql_migration",
      {
        description: "Check migration file syntax boundaries and compute exact checksum; never executes SQL.",
        inputSchema: { name, sql },
        annotations: ro,
      },
      safe(async (a: { name: string; sql: string }) => migrations.preview(a.name, a.sql)),
    );
    if (deps.backups) {
      const backups = deps.backups;
      server.registerTool(
        "validate_sql_migration",
        {
          description:
            "Restore a verified backup into a disposable database and validate SQL using the restricted application login. Requires browser approval.",
          inputSchema: { name, sql, backupId: z.uuid(), confirmation: z.string().max(40).optional() },
          annotations: destructive,
        },
        action<{ name: string; sql: string; backupId: string; confirmation?: string }>(
          "validate_sql_migration",
          (a) => `Validate migration ${a.name} against backup ${a.backupId}. SQL:\n${a.sql}`,
          async (a) => {
            await backups.verify(a.backupId);
            const checksum = migrations.preview(a.name, a.sql).checksum;
            return backups.withValidationDatabase(a.backupId, (target) =>
              migrations.validateRestoredDatabase(target, [{ name: a.name, sql: a.sql, checksum }]),
            );
          },
        ),
      );
    }
    server.registerTool(
      "apply_sql_migration",
      {
        description:
          "Apply versioned SQL using a separate application-only database login, not the platform owner. Requires recent verified backup and browser approval. Never put secrets in migration SQL.",
        inputSchema: {
          name,
          sql,
          expectedChecksum: z.string().regex(/^[a-f0-9]{64}$/),
          backupId: z.uuid(),
          confirmation: z.string().max(40).optional(),
        },
        annotations: destructive,
      },
      action<{
        name: string;
        sql: string;
        expectedChecksum: string;
        backupId: string;
        confirmation?: string;
      }>(
        "apply_sql_migration",
        (a) =>
          `Migration ${a.name}, SHA-256 ${a.expectedChecksum}, backup ${a.backupId}. Review SQL:\n${a.sql}`,
        async (a) => {
          if (!deps.backups) throw new LorzError("CONFLICT", "configure backups first");
          const backup = await deps.backups.get(a.backupId);
          if (
            backup.status !== "ok" ||
            !backup.finished_at ||
            Date.now() - backup.finished_at.getTime() > 3600_000
          ) {
            throw new LorzError("CONFLICT", "a successful backup less than one hour old is required");
          }
          await deps.backups.verify(a.backupId);
          return migrations.apply(a.name, a.sql, a.expectedChecksum, ctx.createdBy, {
            tokenId: ctx.id,
            backupId: a.backupId,
          });
        },
      ),
    );
  }
  if (deps.editor && allowed("database:write")) {
    const editor = deps.editor;
    const values = z.record(IDENT, z.unknown());
    const confirmation = z.string().max(40).optional();
    const rowSchema = z.object({
      schema: IDENT,
      table: IDENT,
      key: values.default({}),
      values: values.default({}),
      backupId: z.uuid(),
      confirmation,
    });
    for (const tool of ["insert_row", "update_row", "delete_row"] as const) {
      server.registerTool(
        tool,
        {
          description:
            "Parameterized application row edit by complete primary key, with a recent verified backup and browser approval. No free SQL or bulk update.",
          inputSchema: rowSchema.shape,
          annotations: destructive,
        },
        action<z.infer<typeof rowSchema>>(
          tool,
          (a) =>
            `${tool} on ${a.schema}.${a.table}\nkey: ${previewValues(a.key)}\nvalues: ${previewValues(a.values)}\nbackup ${a.backupId}`,
          async (a) => {
            if (
              isInternalSchema(a.schema) ||
              ["vault", "storage", "net", "cron", "realtime", "private"].includes(a.schema)
            )
              throw new LorzError("FORBIDDEN", "protected schema");
            if (!deps.backups) throw new LorzError("CONFLICT", "configure backups first");
            const backup = await deps.backups.get(a.backupId);
            if (
              backup.status !== "ok" ||
              !backup.finished_at ||
              Date.now() - backup.finished_at.getTime() > 3600_000
            )
              throw new LorzError("CONFLICT", "a successful backup less than one hour old is required");
            await deps.backups.verify(a.backupId);
            if (tool === "insert_row") return editor.insertRow(ctx.createdBy, a.schema, a.table, a.values);
            if (!Object.keys(a.key).length)
              throw new LorzError("VALIDATION_FAILED", "complete primary key required");
            if (tool === "update_row")
              await editor.updateRow(ctx.createdBy, a.schema, a.table, a.key, a.values);
            else await editor.deleteRow(ctx.createdBy, a.schema, a.table, a.key);
            return { ok: true };
          },
        ),
      );
    }
  }
  if (deps.editor && allowed("database:migrate")) {
    const editor = deps.editor;
    const filename = z
      .string()
      .regex(/^\d{14}_[A-Za-z0-9_-]+\.sql$/)
      .max(160);
    const checksum = z.string().regex(/^[a-f0-9]{64}$/);
    server.registerTool(
      "preview_migration",
      {
        description:
          "Generate SQL for a supported structured studio operation; no execution and no arbitrary SQL.",
        inputSchema: { name: filename, operation: schemaOp },
        annotations: ro,
      },
      safe(async ({ name, operation }: { name: string; operation: SchemaOp }) => {
        const preview = await editor.preview(operation);
        return { name, ...preview, checksum: sha256Hex(preview.sql), validatedOnShadow: false };
      }),
    );
    if (deps.backups) {
      const backups = deps.backups;
      server.registerTool(
        "validate_migration",
        {
          description:
            "Validate a structured migration in a disposable restore of an existing backup, not the live database. Requires a separate admin approval because a temporary database is created.",
          inputSchema: {
            name: filename,
            operation: schemaOp,
            backupId: z.uuid(),
            confirmation: z.string().max(40).optional(),
          },
          annotations: destructive,
        },
        action<{
          name: string;
          operation: SchemaOp;
          backupId: string;
          confirmation?: string;
        }>(
          "validate_migration",
          (a) =>
            `Validate ${a.name} against temporary restore of backup ${a.backupId}; operation ${JSON.stringify(a.operation)}.`,
          async (a) => {
            const preview = await editor.preview(a.operation);
            await backups.verify(a.backupId);
            await backups.validateSchemaChange(a.backupId, preview.sql, deps.ownerRole);
            return {
              name: a.name,
              checksum: sha256Hex(preview.sql),
              backupId: a.backupId,
              validatedOnShadow: true,
            };
          },
        ),
      );
    }
    server.registerTool(
      "apply_migration",
      {
        description:
          "Apply a structured studio migration with matching preview checksum, verified recent backup and separate browser approval.",
        inputSchema: {
          name: filename,
          operation: schemaOp,
          expectedChecksum: checksum,
          backupId: z.uuid(),
          source: z
            .object({
              repository: z
                .string()
                .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
                .max(200),
              commit: z.string().regex(/^[a-f0-9]{40}$/),
            })
            .optional(),
          confirmation: z.string().max(40).optional(),
        },
        annotations: destructive,
      },
      action<{
        name: string;
        operation: SchemaOp;
        expectedChecksum: string;
        backupId: string;
        source?: { repository: string; commit: string };
        confirmation?: string;
      }>(
        "apply_migration",
        (a) =>
          `Migration ${a.name}, operation ${JSON.stringify(a.operation)}, SHA-256 ${a.expectedChecksum}, backup ${a.backupId}, source ${JSON.stringify(a.source ?? null)}.`,
        async (a) => {
          if (!deps.backups)
            throw new LorzError("CONFLICT", "configure verified backups before MCP migrations");
          const backup = await deps.backups.get(a.backupId);
          if (
            backup.status !== "ok" ||
            !backup.finished_at ||
            Date.now() - backup.finished_at.getTime() > 3600_000
          ) {
            throw new LorzError("CONFLICT", "a successful backup less than one hour old is required");
          }
          await deps.backups.verify(a.backupId);
          return editor.applyNamed(ctx.createdBy, a.name, a.operation, a.expectedChecksum, {
            tokenId: ctx.id,
            backupId: a.backupId,
            ...a.source,
          });
        },
      ),
    );
  }
  if (deps.backups && allowed("backup:restore")) {
    const backups = deps.backups;
    server.registerTool(
      "restore_backup",
      {
        description:
          "Restore a verified backup to a new disconnected recovery database on this instance; never overwrite live data. Storage files are not restored.",
        inputSchema: {
          id: z.uuid(),
          target: z.string().max(2048),
          confirmation: z.string().max(40).optional(),
        },
        annotations: destructive,
      },
      action<{ id: string; target: string; confirmation?: string }>(
        "restore_backup",
        (a) =>
          `Restore ${a.id} on ${a.target} into a NEW isolated database. Does not overwrite or switch production.`,
        async (a) => {
          if (a.target !== new URL("/mcp", deps.publicUrl).toString())
            throw new LorzError("FORBIDDEN", "recovery target must match this instance");
          await backups.verify(a.id);
          return backups.restoreRecovery(a.id, ctx.createdBy);
        },
      ),
    );
    server.registerTool(
      "test_restore_backup",
      {
        description:
          "Restore into a temporary database and verify the snapshot. Never restores over the live database.",
        inputSchema: { id: z.uuid(), confirmation: z.string().max(40).optional() },
        annotations: destructive,
      },
      action<{ id: string; confirmation?: string }>(
        "test_restore_backup",
        (a) => `Test restore of backup ${a.id} in a temporary database on this instance.`,
        async (a) => {
          const result = await backups.testRestore(a.id, ctx.createdBy);
          return {
            ok: result.ok,
            durationMs: result.durationMs,
            tables: result.tables,
            rows: result.rows,
            mismatches: result.mismatches.length,
            failedFiles: result.files.failed.length,
          };
        },
      ),
    );
  }
  if (deps.backups && allowed("backup:create")) {
    const backups = deps.backups;
    server.registerTool(
      "verify_backup",
      {
        description: "Verify backup integrity and record verification timestamp; requires browser approval.",
        inputSchema: { id: z.uuid(), confirmation: z.string().max(40).optional() },
        annotations: destructive,
      },
      action<{ id: string; confirmation?: string }>(
        "verify_backup",
        (a) => `Verify backup ${a.id} on this instance.`,
        (a) => backups.verify(a.id),
      ),
    );
  }

  if (deps.registry && allowed("api:manage")) {
    const registry = deps.registry;
    const revision = z.number().int().min(0);
    const confirmation = z.string().max(40).optional();
    server.registerTool(
      "preview_api_registry",
      {
        description: "Validate one proposed registry change without activating it.",
        inputSchema: { expectedRevision: revision, change: changeSchema },
        annotations: ro,
      },
      safe(
        ({ expectedRevision, change }: { expectedRevision: number; change: z.infer<typeof changeSchema> }) =>
          registry.preview(normalize(change), expectedRevision),
      ),
    );
    server.registerTool(
      "apply_api_registry",
      {
        description:
          "Apply one validated registry change with optimistic revision check and one-use confirmation.",
        inputSchema: { expectedRevision: revision, change: changeSchema, confirmation },
        annotations: destructive,
      },
      action<{ expectedRevision: number; change: z.infer<typeof changeSchema>; confirmation?: string }>(
        "apply_api_registry",
        (a) =>
          `Registry revision ${a.expectedRevision}: ${JSON.stringify(a.change)}. Validate with preview_api_registry first.`,
        (a) => registry.apply(normalize(a.change), a.expectedRevision, ctx.createdBy, ctx.id),
      ),
    );
    const changesSchema = z.array(changeSchema).min(1).max(50);
    const expectedChecksum = z.string().regex(/^[a-f0-9]{64}$/);
    if (deps.sqlMigrationUrl && deps.backups && allowed("database:migrate")) {
      const releases = new McpReleaseService(
        deps.pools,
        registry,
        new SqlMigrationService(
          deps.pools,
          deps.sqlMigrationUrl,
          deps.config?.MCP_SQL_STATEMENT_TIMEOUT_MS,
          deps.config?.MCP_SQL_LOCK_TIMEOUT_MS,
        ),
        deps.backups,
        new URL("/mcp", deps.publicUrl).toString(),
      );
      const plan = z.object({
        target: z.string().max(2048),
        version: z.string().min(1).max(100),
        expectedRevision: revision,
        migrations: z
          .array(
            z.object({
              name: z.string().max(160),
              sql: z.string().min(1).max(100_000),
              checksum: expectedChecksum,
            }),
          )
          .max(10),
        changes: z.array(changeSchema).max(50),
      });
      const normalizePlan = (p: z.infer<typeof plan>) => ({ ...p, changes: p.changes.map(normalize) });
      server.registerTool(
        "prepare_release",
        {
          description:
            "Preview an exact target-bound migration and API registry release; does not execute SQL.",
          inputSchema: { plan },
          annotations: ro,
        },
        safe(async (a: { plan: z.infer<typeof plan> }) => releases.prepare(normalizePlan(a.plan))),
      );
      server.registerTool(
        "apply_release",
        {
          description:
            "Apply or resume an exact release. Each migration commits independently; registry activation is atomic. Requires a recent verified backup and browser approval. No automatic rollback of previous committed steps.",
          inputSchema: { plan, id: expectedChecksum, backupId: z.uuid(), confirmation },
          annotations: destructive,
        },
        action<{ plan: z.infer<typeof plan>; id: string; backupId: string; confirmation?: string }>(
          "apply_release",
          (a) => `Review release ${a.id}, backup ${a.backupId}: ${JSON.stringify(a.plan)}`,
          (a) => releases.apply(normalizePlan(a.plan), a.id, a.backupId, ctx.createdBy, ctx.id),
        ),
      );
      server.registerTool(
        "verify_release",
        {
          description:
            "Check release journal, migration checksums and active registry revision. Does not invoke application functions.",
          inputSchema: { id: expectedChecksum },
          annotations: ro,
        },
        safe((a: { id: string }) => releases.verify(a.id, ctx.id)),
      );
    }
    server.registerTool(
      "preview_api_registry_batch",
      {
        description: "Validate a batch of up to 50 registry changes without activating any of them.",
        inputSchema: { expectedRevision: revision, changes: changesSchema },
        annotations: ro,
      },
      safe(
        ({
          expectedRevision,
          changes,
        }: {
          expectedRevision: number;
          changes: z.infer<typeof changesSchema>;
        }) => registry.previewBatch(changes.map(normalize), expectedRevision),
      ),
    );
    server.registerTool(
      "apply_api_registry_batch",
      {
        description:
          "Atomically activate a previewed registry batch; all or none, one revision. Separate browser approval required.",
        inputSchema: { expectedRevision: revision, changes: changesSchema, expectedChecksum, confirmation },
        annotations: destructive,
      },
      action<{
        expectedRevision: number;
        changes: z.infer<typeof changesSchema>;
        expectedChecksum: string;
        confirmation?: string;
      }>(
        "apply_api_registry_batch",
        (a) =>
          `Registry revision ${a.expectedRevision}, SHA-256 ${a.expectedChecksum}: ${JSON.stringify(a.changes)}.`,
        (a) =>
          registry.applyBatch(
            a.changes.map(normalize),
            a.expectedRevision,
            a.expectedChecksum,
            ctx.createdBy,
            ctx.id,
          ),
      ),
    );
    for (const operation of ["register", "update"] as const) {
      const tableTool = `${operation}_api_table`;
      server.registerTool(
        tableTool,
        {
          description: "Register or update one table exposure. Does not change PostgreSQL grants or RLS.",
          inputSchema: { expectedRevision: revision, exposure: tableSchema, confirmation },
          annotations: destructive,
        },
        action<{
          expectedRevision: number;
          exposure: z.infer<typeof tableSchema>;
          confirmation?: string;
        }>(
          tableTool,
          (a) => `${tableTool}, registry revision ${a.expectedRevision}: ${JSON.stringify(a.exposure)}.`,
          (a) =>
            registry.apply(
              normalize({ kind: "table", operation, exposure: a.exposure }),
              a.expectedRevision,
              ctx.createdBy,
              ctx.id,
            ),
        ),
      );
      const rpcTool = `${operation}_rpc`;
      server.registerTool(
        rpcTool,
        {
          description: "Register or update one exact RPC exposure. Does not change PostgreSQL grants.",
          inputSchema: { expectedRevision: revision, exposure: rpcSchema, confirmation },
          annotations: destructive,
        },
        action<{
          expectedRevision: number;
          exposure: z.infer<typeof rpcSchema>;
          confirmation?: string;
        }>(
          rpcTool,
          (a) => `${rpcTool}, registry revision ${a.expectedRevision}: ${JSON.stringify(a.exposure)}.`,
          (a) =>
            registry.apply(
              normalize({ kind: "rpc", operation, exposure: a.exposure }),
              a.expectedRevision,
              ctx.createdBy,
              ctx.id,
            ),
        ),
      );
    }
    for (const kind of ["table", "rpc"] as const) {
      const tool = kind === "table" ? "unregister_api_table" : "unregister_rpc";
      server.registerTool(
        tool,
        {
          description: "Remove an API exposure without dropping the database object.",
          inputSchema: { expectedRevision: revision, name: IDENT, confirmation },
          annotations: destructive,
        },
        action<{ expectedRevision: number; name: string; confirmation?: string }>(
          tool,
          (a) => `${tool} ${a.name}, registry revision ${a.expectedRevision}.`,
          (a) =>
            registry.apply(
              { kind, operation: "unregister", name: a.name },
              a.expectedRevision,
              ctx.createdBy,
              ctx.id,
            ),
        ),
      );
    }
    server.registerTool(
      "reload_api_registry",
      {
        description:
          "Revalidate and rebuild this process's catalog; other processes observe revisions automatically.",
        annotations: ro,
      },
      safe(() => registry.reload()),
    );
  }

  if (deps.functions) {
    const fns = deps.functions;
    if (allowed("functions:invoke", true))
      server.registerTool(
        "invoke_function",
        {
          title: "Run a function",
          description:
            "Runs a function as the token's admin (trigger 'manual'). Two steps: the first call returns a confirmation code, the second call with that code executes once an admin approved the request in the browser.",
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
            `This runs function "${a.name}"${a.tenantId ? ` for tenant ${a.tenantId}` : ""} with input:\n${previewValues(a.input)}`,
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
    if (allowed("backup:create", true))
      server.registerTool(
        "create_backup",
        {
          title: "Create a backup",
          description:
            "Starts a database backup now. Two steps: browser approval, then confirm with the returned code.",
          inputSchema: { confirmation: z.string().max(40).optional() },
          annotations: destructive,
        },
        action<{ confirmation?: string }>(
          "create_backup",
          () => "This starts a full database backup (pg_dump) now.",
          async () => {
            const backup = await backups.create("manual", ctx.createdBy);
            await backups.verify(backup.id);
            const verified = await backups.get(backup.id);
            return { id: verified.id, status: verified.status, verifiedAt: verified.verified_at };
          },
        ),
      );
  }
}
