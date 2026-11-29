import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { iso } from "@lorzobase/core";
import type { Pools } from "@lorzobase/database";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export { McpServer };
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export type McpScope = "read" | "write";

export interface McpTokenRow {
  id: string;
  name: string;
  scope: McpScope;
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
  }): Promise<{ id: string; token: string }> {
    const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
    const { rows } = await this.db().query<{ id: string }>(
      `insert into lorz.mcp_tokens (name, token_hash, scope, created_by, expires_at)
       values ($1, $2, $3, $4, case when $5::int is null then null else now() + make_interval(days => $5::int) end)
       returning id`,
      [input.name, hash(token), input.scope, input.createdBy, input.expiresInDays ?? null],
    );
    return { id: (rows[0] as { id: string }).id, token };
  }

  async list(): Promise<McpTokenRow[]> {
    const { rows } = await this.db().query(
      `select id, name, scope, created_by, created_at, expires_at, last_used_at, revoked_at
       from lorz.mcp_tokens order by created_at desc limit 200`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scope: r.scope,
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
  async verify(token: string): Promise<{ id: string; scope: McpScope; createdBy: string } | null> {
    if (!token.startsWith(PREFIX) || token.length > 200) return null;
    const { rows } = await this.db().query<{ id: string; scope: McpScope; created_by: string }>(
      `select id, scope, created_by from lorz.mcp_tokens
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
    return { id: r.id, scope: r.scope, createdBy: r.created_by };
  }
}

/**
 * Two-step confirmation for write tools: the first call returns a code bound to the token,
 * the tool and its exact arguments; only a second call with that code (within 5 minutes)
 * executes. This keeps an assistant from acting without the user seeing what will happen.
 */
export class Confirmations {
  constructor(private readonly secret: Buffer) {}

  private mac(tokenId: string, tool: string, args: unknown, window: number): Buffer {
    return createHmac("sha256", this.secret)
      .update(`${tokenId}\n${tool}\n${JSON.stringify(args)}\n${window}`)
      .digest()
      .subarray(0, 9);
  }

  issue(tokenId: string, tool: string, args: unknown): string {
    return this.mac(tokenId, tool, args, Math.floor(Date.now() / 300_000)).toString("base64url");
  }

  check(tokenId: string, tool: string, args: unknown, code: string | undefined): boolean {
    if (!code) return false;
    const given = Buffer.from(code, "base64url");
    const w = Math.floor(Date.now() / 300_000);
    return [w, w - 1].some((win) => {
      const expected = this.mac(tokenId, tool, args, win);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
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
