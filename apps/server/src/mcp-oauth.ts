import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { auditAs } from "@lorzobase/audit";
import { LorzError } from "@lorzobase/core";
import { type Pools, withServiceTransaction } from "@lorzobase/database";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import { isWritePermission, MCP_PERMISSIONS, type McpPermission, type McpScope } from "@lorzobase/mcp";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

const digest = (s: string) => createHash("sha256").update(s).digest();
const random = () => randomBytes(32).toString("base64url");
const permission = z.enum(MCP_PERMISSIONS);
const codeShape = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const redirectSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const u = new URL(value);
      return (
        !u.hash &&
        !u.username &&
        !u.password &&
        (u.protocol === "https:" ||
          (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)))
      );
    } catch {
      return false;
    }
  }, "use an exact HTTPS or loopback redirect URI");
const html = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? "",
  );
const noCache = (reply: FastifyReply) =>
  reply
    .header("cache-control", "no-store")
    .header("pragma", "no-cache")
    .header("referrer-policy", "no-referrer");
/**
 * Browsers apply the form-action of the page that holds the form to the redirect that follows as
 * well, so the consent page must name the client's origin. Both values are registered by an admin.
 */
const consentPolicy = (callback: string) =>
  `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${new URL(callback).origin}`;
const invalid = (reply: FastifyReply, error = "invalid_request") =>
  noCache(reply)
    .status(error === "invalid_client" ? 401 : 400)
    .send({ error });
type Client = {
  id: string;
  name: string;
  redirect_uri: string;
  secret_hash: Buffer | null;
  permissions: McpPermission[];
};
type Consent = {
  client_id: string;
  admin_id: string;
  challenge: string;
  redirect_uri: string;
  permissions: McpPermission[];
  state: string;
  resource: string;
};
type TokenIdentity = { id: string; scope: McpScope; createdBy: string; permissions: McpPermission[] };

function fields(input: unknown): Record<string, string> | null {
  if (typeof input !== "string" || input.length > 16_384) return null;
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of new URLSearchParams(input)) {
    if (Object.hasOwn(out, k)) return null;
    out[k] = v;
  }
  return out;
}

export class McpOAuth {
  readonly issuer: string;
  readonly resource: string;
  readonly metadataUrl: string;
  constructor(
    private readonly pools: Pools,
    publicUrl: string,
    allowInsecure: boolean,
  ) {
    const u = new URL(publicUrl);
    if (u.protocol !== "https:" && !allowInsecure) throw new Error("MCP OAuth requires HTTPS PUBLIC_URL");
    this.issuer = u.origin;
    this.resource = new URL("/mcp", this.issuer).toString();
    this.metadataUrl = new URL("/.well-known/oauth-protected-resource/mcp", this.issuer).toString();
  }
  private db() {
    return this.pools.get("service");
  }
  private async client(id: string) {
    if (!z.uuid().safeParse(id).success) return null;
    return (
      (
        await this.db().query<Client>(
          "select id,name,redirect_uri,secret_hash,permissions from lorz.mcp_oauth_clients where id=$1 and revoked_at is null",
          [id],
        )
      ).rows[0] ?? null
    );
  }
  private async authenticateClient(req: FastifyRequest, form: Record<string, string>) {
    let id = form.client_id ?? "";
    let secret = form.client_secret;
    const h = req.headers.authorization;
    if (h) {
      if (!h.startsWith("Basic ") || h.length > 1024 || secret !== undefined || id) return null;
      try {
        const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
        const split = decoded.indexOf(":");
        if (split < 0) return null;
        id = decodeURIComponent(decoded.slice(0, split));
        secret = decodeURIComponent(decoded.slice(split + 1));
      } catch {
        return null;
      }
    }
    const client = await this.client(id);
    if (!client) return null;
    if (client.secret_hash) {
      if (!secret || !timingSafeEqual(client.secret_hash, digest(secret))) return null;
    } else if (secret !== undefined || h) return null;
    return client;
  }

  async verify(token: string): Promise<TokenIdentity | null> {
    if (!/^lorz_oauth_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = (
      await this.db().query<TokenIdentity>(
        `select t.id,t.scope,t.created_by as "createdBy",t.permissions
      from lorz.mcp_oauth_grants g join lorz.mcp_tokens t on t.id=g.token_id
      join lorz.mcp_oauth_clients c on c.id=g.client_id
      join auth.users u on u.id::text=t.created_by
      where g.access_hash=$1 and g.resource=$2 and g.access_expires_at>now() and g.refresh_expires_at>now()
        and t.expires_at>now() and t.revoked_at is null and c.revoked_at is null
        and u.role='admin' and not coalesce(u.banned,false) and coalesce(u."twoFactorEnabled",false)`,
        [digest(token), this.resource],
      )
    ).rows[0];
    if (!row) return null;
    await this.db().query(
      "update lorz.mcp_tokens set last_used_at=now() where id=$1 and (last_used_at is null or last_used_at < now() - interval '1 minute')",
      [row.id],
    );
    return row;
  }

  register(appRaw: FastifyInstance) {
    const app = typed(appRaw);
    const db = this.db();
    const meta = () => ({
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [...MCP_PERMISSIONS],
      bearer_methods_supported: ["header"],
    });
    app.get("/.well-known/oauth-protected-resource", { schema: { hide: true } }, meta);
    app.get("/.well-known/oauth-protected-resource/mcp", { schema: { hide: true } }, meta);
    app.get("/.well-known/oauth-authorization-server", { schema: { hide: true } }, async () => ({
      issuer: this.issuer,
      authorization_endpoint: this.issuer + "/oauth/mcp/authorize",
      token_endpoint: this.issuer + "/oauth/mcp/token",
      revocation_endpoint: this.issuer + "/oauth/mcp/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      scopes_supported: [...MCP_PERMISSIONS],
      authorization_response_iss_parameter_supported: true,
    }));

    app.get("/api/v1/admin/mcp/oauth/clients", { schema: { tags: ["platform-admin"] } }, async (req) => {
      requirePlatformAdmin(req);
      return {
        items: (
          await db.query(
            'select id,name,redirect_uri as "redirectUri",permissions,created_at as "createdAt",revoked_at as "revokedAt",secret_hash is not null as confidential from lorz.mcp_oauth_clients order by created_at desc limit 200',
          )
        ).rows,
      };
    });
    app.post(
      "/api/v1/admin/mcp/oauth/clients",
      {
        schema: {
          tags: ["platform-admin"],
          body: z.object({
            name: z.string().min(1).max(100),
            redirectUri: redirectSchema,
            permissions: z.array(permission).min(1).max(MCP_PERMISSIONS.length),
            confidential: z.boolean().default(true),
          }),
        },
      },
      async (req, reply) => {
        const admin = requirePlatformAdmin(req);
        if (!admin.mfa || req.authMethod !== "cookie")
          throw new LorzError("FORBIDDEN", "MFA-enabled admin browser session required");
        const secret = req.body.confidential ? random() : null;
        const row = await withServiceTransaction(db, async (c) => {
          const id = (
            await c.query<{ id: string }>(
              "insert into lorz.mcp_oauth_clients(name,redirect_uri,secret_hash,permissions,created_by) values ($1,$2,$3,$4,$5) returning id",
              [
                req.body.name,
                req.body.redirectUri,
                secret ? digest(secret) : null,
                [...new Set(req.body.permissions)],
                admin.userId,
              ],
            )
          ).rows[0]?.id;
          await auditAs(c, {
            actorType: "platform_admin",
            actorId: admin.userId,
            action: "mcp.oauth_client_created",
            targetType: "mcp_oauth_client",
            targetId: id ?? "",
          });
          return id;
        });
        return noCache(reply).status(201).send({ clientId: row, clientSecret: secret });
      },
    );
    app.delete(
      "/api/v1/admin/mcp/oauth/clients/:id",
      { schema: { tags: ["platform-admin"], params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        const admin = requirePlatformAdmin(req);
        if (!admin.mfa || req.authMethod !== "cookie")
          throw new LorzError("FORBIDDEN", "MFA-enabled admin browser session required");
        await withServiceTransaction(db, async (c) => {
          await c.query(
            "update lorz.mcp_oauth_clients set revoked_at=now() where id=$1 and revoked_at is null",
            [req.params.id],
          );
          await c.query(
            "update lorz.mcp_tokens set revoked_at=now() where id in (select token_id from lorz.mcp_oauth_grants where client_id=$1) and revoked_at is null",
            [req.params.id],
          );
          await auditAs(c, {
            actorType: "platform_admin",
            actorId: admin.userId,
            action: "mcp.oauth_client_revoked",
            targetType: "mcp_oauth_client",
            targetId: req.params.id,
          });
        });
        return reply.status(204).send();
      },
    );

    const authorizeSchema = z.object({
      response_type: z.literal("code"),
      client_id: z.uuid(),
      redirect_uri: redirectSchema,
      code_challenge: codeShape,
      code_challenge_method: z.literal("S256"),
      resource: z.string().max(2048),
      state: z.string().min(1).max(2048),
      scope: z.string().max(1000).optional(),
    });
    app.get(
      "/oauth/mcp/authorize",
      {
        schema: { hide: true, querystring: authorizeSchema },
        config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      },
      async (req, reply) => {
        const q = req.query;
        const client = await this.client(q.client_id);
        if (!client || q.redirect_uri !== client.redirect_uri || q.resource !== this.resource)
          return invalid(reply);
        const scopes = q.scope ? [...new Set(q.scope.split(/\s+/).filter(Boolean))] : client.permissions;
        if (!scopes.length || !scopes.every((p) => client.permissions.includes(p as McpPermission)))
          return invalid(reply, "invalid_scope");
        if (req.principal.type === "anonymous")
          return noCache(reply).redirect("/admin/mcp?oauth_return=" + encodeURIComponent(req.url));
        const admin = requirePlatformAdmin(req);
        if (!admin.mfa || req.authMethod !== "cookie")
          throw new LorzError("FORBIDDEN", "MFA-enabled admin browser session required");
        const consent = random();
        await db.query("delete from lorz.mcp_oauth_consents where expires_at<=now()");
        await db.query(
          "insert into lorz.mcp_oauth_consents(digest,client_id,admin_id,challenge,redirect_uri,permissions,state,resource,expires_at) values ($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '5 minutes')",
          [
            digest(consent),
            client.id,
            admin.userId,
            q.code_challenge,
            q.redirect_uri,
            scopes,
            q.state,
            this.resource,
          ],
        );
        return (
          noCache(reply)
            .header("content-security-policy", consentPolicy(client.redirect_uri))
            // With "no-referrer" browsers send "Origin: null" with the form, which the same-origin
            // check of /oauth/mcp/consent has to refuse.
            .header("referrer-policy", "same-origin")
            .type("text/html; charset=utf-8")
            .send(
              "<!doctype html><html lang='en'><meta charset='utf-8'><title>LorzoBase OAuth consent</title><main><h1>Authorize " +
                html(client.name) +
                "</h1><p>Instance: " +
                html(this.resource) +
                "</p><p>Callback: " +
                html(client.redirect_uri) +
                "</p><p>This client requests the following platform admin permissions:</p><ul>" +
                scopes.map((p) => "<li>" + html(p) + "</li>").join("") +
                "</ul><p>Critical write operations require additional browser approval.</p><form method='post' action='/oauth/mcp/consent'><input type='hidden' name='consent' value='" +
                consent +
                "'><button name='decision' value='allow'>Authorize</button> <button name='decision' value='deny'>Deny</button></form></main></html>",
            )
        );
      },
    );
    app.post(
      "/oauth/mcp/consent",
      { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const admin = requirePlatformAdmin(req);
        if (!admin.mfa || req.authMethod !== "cookie" || req.headers.origin !== this.issuer)
          throw new LorzError("FORBIDDEN", "same-origin MFA admin browser required");
        const form = fields(req.body);
        if (
          !form ||
          !codeShape.safeParse(form.consent).success ||
          !["allow", "deny"].includes(form.decision ?? "")
        )
          return invalid(reply);
        const code = random();
        const consent = await withServiceTransaction(db, async (c) => {
          const row = (
            await c.query<Consent>(
              "delete from lorz.mcp_oauth_consents where digest=$1 and admin_id=$2 and expires_at>now() returning client_id,admin_id,challenge,redirect_uri,permissions,state,resource",
              [digest(form.consent ?? ""), admin.userId],
            )
          ).rows[0];
          if (!row) return null;
          const client = (
            await c.query("select id from lorz.mcp_oauth_clients where id=$1 and revoked_at is null", [
              row.client_id,
            ])
          ).rows[0];
          if (!client) return null;
          if (form.decision === "allow") {
            await c.query("delete from lorz.mcp_oauth_codes where expires_at<=now()");
            await c.query(
              "insert into lorz.mcp_oauth_codes(digest,client_id,admin_id,challenge,redirect_uri,permissions,resource,expires_at) values ($1,$2,$3,$4,$5,$6,$7,now()+interval '2 minutes')",
              [
                digest(code),
                row.client_id,
                row.admin_id,
                row.challenge,
                row.redirect_uri,
                row.permissions,
                row.resource,
              ],
            );
            await auditAs(c, {
              actorType: "platform_admin",
              actorId: admin.userId,
              action: "mcp.oauth_consent",
              targetType: "mcp_oauth_client",
              targetId: row.client_id,
              metadata: { permissions: row.permissions },
            });
          }
          return row;
        });
        if (!consent) return invalid(reply);
        const callback = new URL(consent.redirect_uri);
        callback.searchParams.set("state", consent.state);
        callback.searchParams.set("iss", this.issuer);
        if (form.decision === "allow") callback.searchParams.set("code", code);
        else callback.searchParams.set("error", "access_denied");
        return noCache(reply)
          .header("content-security-policy", consentPolicy(consent.redirect_uri))
          .redirect(callback.toString(), 303);
      },
    );

    app.post(
      "/oauth/mcp/token",
      { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const form = fields(req.body);
        if (!form) return invalid(reply);
        const client = await this.authenticateClient(req, form);
        if (!client)
          return invalid(reply.header("www-authenticate", 'Basic realm="lorzobase-oauth"'), "invalid_client");
        if (form.resource !== this.resource) return invalid(reply, "invalid_target");
        const access = "lorz_oauth_" + random();
        const refresh = "lorz_refresh_" + random();
        let scopes: McpPermission[] | null = null;
        if (form.grant_type === "authorization_code") {
          if (
            !codeShape.safeParse(form.code).success ||
            !/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier ?? "") ||
            form.redirect_uri !== client.redirect_uri
          )
            return invalid(reply, "invalid_grant");
          const challenge = digest(form.code_verifier ?? "").toString("base64url");
          scopes = await withServiceTransaction(db, async (c) => {
            const row = (
              await c.query<Consent>(
                `delete from lorz.mcp_oauth_codes k where k.digest=$1 and k.client_id=$2 and k.challenge=$3 and k.redirect_uri=$4 and k.resource=$5 and k.expires_at>now()
             and exists(select 1 from auth.users u where u.id::text=k.admin_id and u.role='admin' and not coalesce(u.banned,false) and coalesce(u."twoFactorEnabled",false))
             returning admin_id,permissions`,
                [digest(form.code ?? ""), client.id, challenge, client.redirect_uri, this.resource],
              )
            ).rows[0];
            if (!row) return null;
            const token = (
              await c.query<{ id: string }>(
                "insert into lorz.mcp_tokens(name,token_hash,scope,created_by,expires_at,permissions) values ($1,$2,$3,$4,now()+interval '30 days',$5) returning id",
                [
                  ("OAuth: " + client.name).slice(0, 100),
                  digest(random()),
                  row.permissions.some(isWritePermission) ? "write" : "read",
                  row.admin_id,
                  row.permissions,
                ],
              )
            ).rows[0]?.id;
            await c.query(
              "insert into lorz.mcp_oauth_grants(token_id,client_id,access_hash,refresh_hash,resource,access_expires_at,refresh_expires_at) values ($1,$2,$3,$4,$5,now()+interval '15 minutes',now()+interval '30 days')",
              [token, client.id, digest(access), digest(refresh), this.resource],
            );
            return row.permissions;
          });
        } else if (form.grant_type === "refresh_token") {
          if (!/^lorz_refresh_[A-Za-z0-9_-]{43}$/.test(form.refresh_token ?? ""))
            return invalid(reply, "invalid_grant");
          const old = digest(form.refresh_token ?? "");
          scopes = await withServiceTransaction(db, async (c) => {
            const row = (
              await c.query<{ token_id: string; permissions: McpPermission[] }>(
                `select g.token_id,t.permissions from lorz.mcp_oauth_grants g join lorz.mcp_tokens t on t.id=g.token_id
             join auth.users u on u.id::text=t.created_by
             where g.refresh_hash=$1 and g.client_id=$2 and g.resource=$3 and g.refresh_expires_at>now() and t.expires_at>now() and t.revoked_at is null
             and u.role='admin' and not coalesce(u.banned,false) and coalesce(u."twoFactorEnabled",false) for update of g`,
                [old, client.id, this.resource],
              )
            ).rows[0];
            if (!row) {
              await c.query(
                "update lorz.mcp_tokens set revoked_at=now() where id in (select u.token_id from lorz.mcp_oauth_used_refresh u join lorz.mcp_oauth_grants g on g.token_id=u.token_id where u.digest=$1 and g.client_id=$2) and revoked_at is null",
                [old, client.id],
              );
              return null;
            }
            if (form.scope && form.scope !== row.permissions.join(" ")) return null;
            await c.query("insert into lorz.mcp_oauth_used_refresh(digest,token_id) values ($1,$2)", [
              old,
              row.token_id,
            ]);
            await c.query(
              "update lorz.mcp_oauth_grants set access_hash=$2,refresh_hash=$3,access_expires_at=least(now()+interval '15 minutes',refresh_expires_at) where token_id=$1",
              [row.token_id, digest(access), digest(refresh)],
            );
            return row.permissions;
          });
        } else return invalid(reply, "unsupported_grant_type");
        if (!scopes) return invalid(reply, "invalid_grant");
        return noCache(reply).send({
          access_token: access,
          refresh_token: refresh,
          token_type: "Bearer",
          expires_in: 900,
          scope: scopes.join(" "),
        });
      },
    );
    app.post(
      "/oauth/mcp/revoke",
      { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const form = fields(req.body);
        if (!form) return invalid(reply);
        const client = await this.authenticateClient(req, form);
        if (!client) return invalid(reply, "invalid_client");
        if (form.token && form.token.length <= 200)
          await db.query(
            "update lorz.mcp_tokens set revoked_at=now() where id in (select token_id from lorz.mcp_oauth_grants where client_id=$1 and (access_hash=$2 or refresh_hash=$2)) and revoked_at is null",
            [client.id, digest(form.token)],
          );
        return noCache(reply).status(200).send({});
      },
    );
  }
}
