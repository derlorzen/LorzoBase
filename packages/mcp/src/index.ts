import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { iso } from "@lorzobase/core";
import type { Pools } from "@lorzobase/database";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export { McpServer };
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export type McpScope = "read" | "write";
export const MCP_PERMISSIONS = [
  "database:read",
  "database:write",
  "database:migrate",
  "database:inspect",
  "api:read",
  "api:manage",
  "functions:read",
  "functions:manage",
  "functions:invoke",
  "storage:read",
  "storage:manage",
  "auth:read",
  "auth:manage",
  "secrets:write",
  "config:read",
  "config:manage",
  "backup:read",
  "backup:create",
  "backup:restore",
  "monitoring:read",
] as const;
export type McpPermission = (typeof MCP_PERMISSIONS)[number];
export function isWritePermission(permission: McpPermission): boolean {
  return !permission.endsWith(":read") && permission !== "database:inspect";
}

export interface McpTokenRow {
  id: string;
  name: string;
  scope: McpScope;
  permissions: McpPermission[] | null;
  tenantId: string | null;
  projectScope: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

const PREFIX = "lorz_mcp_";
const hash = (token: string) => createHash("sha256").update(token).digest();

/** MCP access tokens: shown once at creation, stored as SHA-256 hash, revocable, optional expiry. */
export class McpTokens {
  private readonly lastTouch = new Map<string, number>();

  constructor(private readonly pools: Pools) {}

  private db() {
    return this.pools.get("service");
  }

  async create(input: {
    name: string;
    scope: McpScope;
    createdBy: string;
    expiresInDays?: number | null;
    permissions?: McpPermission[] | null | undefined;
    tenantId?: string | undefined;
    projectScope?: string | undefined;
  }): Promise<{ id: string; token: string }> {
    const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
    const { rows } = await this.db().query<{ id: string }>(
      `insert into lorz.mcp_tokens (name, token_hash, scope, created_by, expires_at, permissions, tenant_id, project_scope)
       values ($1, $2, $3, $4, case when $5::int is null then null else now() + make_interval(days => $5::int) end, $6, $7, $8)
       returning id`,
      [
        input.name,
        hash(token),
        input.scope,
        input.createdBy,
        input.expiresInDays ?? null,
        input.permissions ?? null,
        input.tenantId ?? null,
        input.projectScope ?? null,
      ],
    );
    return { id: (rows[0] as { id: string }).id, token };
  }

  async list(): Promise<McpTokenRow[]> {
    const { rows } = await this.db().query(
      `select id, name, scope, permissions, tenant_id, project_scope, created_by, created_at, expires_at, last_used_at, revoked_at
       from lorz.mcp_tokens order by created_at desc limit 200`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scope: r.scope,
      permissions: r.permissions,
      tenantId: r.tenant_id,
      projectScope: r.project_scope,
      createdBy: r.created_by,
      createdAt: iso(r.created_at),
      expiresAt: r.expires_at ? iso(r.expires_at) : null,
      lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
      revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    }));
  }

  async revoke(id: string): Promise<boolean> {
    const r = await this.db().query(
      "update lorz.mcp_tokens set revoked_at = now() where id = $1 and revoked_at is null",
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Valid, unrevoked and unexpired token → its id, scope and creator. */
  async verify(token: string): Promise<{
    id: string;
    scope: McpScope;
    createdBy: string;
    permissions: McpPermission[] | null;
    tenantId: string | null;
    projectScope: string | null;
  } | null> {
    if (!token.startsWith(PREFIX) || token.length > 200) return null;
    const { rows } = await this.db().query<{
      id: string;
      scope: McpScope;
      created_by: string;
      permissions: McpPermission[] | null;
      tenant_id: string | null;
      project_scope: string | null;
    }>(
      `select id, scope, created_by, permissions, tenant_id, project_scope from lorz.mcp_tokens
       where token_hash = $1 and revoked_at is null and (expires_at is null or expires_at > now())`,
      [hash(token)],
    );
    const r = rows[0];
    if (!r) return null;
    const now = Date.now();
    if ((this.lastTouch.get(r.id) ?? 0) < now - 60_000) {
      this.lastTouch.set(r.id, now);
      await this.db().query("update lorz.mcp_tokens set last_used_at = now() where id = $1", [r.id]);
    }
    return {
      id: r.id,
      scope: r.scope,
      createdBy: r.created_by,
      permissions: r.permissions,
      tenantId: r.tenant_id,
      projectScope: r.project_scope,
    };
  }
}

/** Persist only hashes; consume a valid confirmation atomically before an action.
 * A confirmation is local to this database, bound to token, tool and arguments, and
 * cannot be replayed across processes or after a restart. Every action also needs the approval
 * of the token's admin in a browser session with a second factor: the caller receives the code
 * itself, so the code alone proves nothing. The preview (what the admin approves) is stored
 * until the request is used or expires.
 */
export class Confirmations {
  constructor(
    private readonly pools: Pools,
    private readonly key: Buffer,
  ) {}
  private digest(tool: string, args: unknown): Buffer {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([tool, args]))
      .digest();
  }

  async issue(
    tokenId: string,
    tool: string,
    args: unknown,
    approval: { preview: string },
  ): Promise<{ code: string; approvalId: string }> {
    const code = randomBytes(24).toString("base64url");
    const db = this.pools.get("service");
    await db.query("delete from lorz.mcp_confirmations where expires_at <= now()");
    const { rows } = await db.query<{ approval_id: string }>(
      `insert into lorz.mcp_confirmations
        (code_hash, token_id, arguments_hash, expires_at, tool, preview, approval_required)
       values ($1, $2, $3, now() + interval '5 minutes', $4, $5, $6)
       returning approval_id`,
      [hash(code), tokenId, this.digest(tool, args), tool, approval.preview, true],
    );
    return { code, approvalId: (rows[0] as { approval_id: string }).approval_id };
  }

  async pending(adminId: string) {
    await this.pools.get("service").query("delete from lorz.mcp_confirmations where expires_at <= now()");
    return (
      await this.pools.get("service").query(
        `select c.approval_id as id, c.tool, c.preview, c.expires_at as "expiresAt",
                c.approved_at as "approvedAt", t.name as "tokenName"
         from lorz.mcp_confirmations c join lorz.mcp_tokens t on t.id=c.token_id
         where t.created_by=$1 and c.approval_required and c.expires_at>now()
           and t.revoked_at is null and (t.expires_at is null or t.expires_at>now())
         order by c.expires_at desc limit 100`,
        [adminId],
      )
    ).rows;
  }

  async approve(id: string, adminId: string): Promise<boolean> {
    const r = await this.pools.get("service").query(
      `update lorz.mcp_confirmations c set approved_by=$2, approved_at=now()
       from lorz.mcp_tokens t where c.approval_id=$1 and c.token_id=t.id
         and t.created_by=$2 and c.approval_required and c.approved_at is null
         and c.expires_at>now() and t.revoked_at is null
         and (t.expires_at is null or t.expires_at>now())`,
      [id, adminId],
    );
    return r.rowCount === 1;
  }

  async check(tokenId: string, tool: string, args: unknown, code: string | undefined): Promise<boolean> {
    if (!code || !/^[A-Za-z0-9_-]{32}$/.test(code)) return false;
    const r = await this.pools.get("service").query(
      `delete from lorz.mcp_confirmations
       where code_hash = $1 and token_id = $2 and arguments_hash = $3 and expires_at > now()
         and approved_at is not null
       returning token_id`,
      [hash(code), tokenId, this.digest(tool, args)],
    );
    return r.rowCount === 1;
  }
}

/**
 * Handles one MCP request in stateless Streamable HTTP mode: a fresh server with the tools
 * of this caller, JSON responses, no sessions (works behind load balancers).
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  info: { name: string; version: string },
  register: (server: McpServer) => void,
): Promise<void> {
  const server = new McpServer({ name: info.name, version: info.version }, { capabilities: { tools: {} } });
  register(server);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
