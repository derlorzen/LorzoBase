import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

let t: TestContext;
let cookie: string;
const resource = "http://localhost:3000/mcp";
const redirectUri = "https://client.example/callback";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const form = (obj: Record<string, string>) => new URLSearchParams(obj).toString();

beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES: "auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,mcp",
      MCP_OAUTH_ENABLED: "true",
    },
  });
  cookie = await createAdmin(t);
  await t.admin.query("update auth.users set \"twoFactorEnabled\"=true where email='root@example.com'");
});
afterAll(async () => {
  await t?.close();
});

describe("MCP OAuth 2.1", () => {
  it("binds codes and tokens to the exact client, redirect, resource and PKCE challenge; rotates and revokes refresh grants", async () => {
    const app = t.lorz.app;
    const metadata = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" });
    expect(metadata.json().resource).toBe(resource);
    const unauth = await app.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers["www-authenticate"]).toContain("resource_metadata=");
    const registered = await app.inject({
      method: "POST",
      url: "/api/v1/admin/mcp/oauth/clients",
      headers: { cookie, ...ORIGIN },
      payload: { name: "Test public client", redirectUri, permissions: ["api:read"], confidential: false },
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const clientId = registered.json().clientId as string;
    const query = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource,
      state: "fixture-state",
      scope: "api:read",
      code_challenge: challenge,
      code_challenge_method: "S256",
    };
    const authUrl = "/oauth/mcp/authorize?";
    expect(
      (
        await app.inject({
          method: "GET",
          url: authUrl + form({ ...query, redirect_uri: "https://other.example/callback" }),
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: authUrl + form({ ...query, scope: "api:manage" }),
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(400);
    const login = await app.inject({ method: "GET", url: authUrl + form(query) });
    expect(login.statusCode).toBe(302);
    expect(login.headers.location).toContain("/admin/mcp?oauth_return=");
    const auth = await app.inject({ method: "GET", url: authUrl + form(query), headers: { cookie } });
    expect(auth.statusCode, auth.body).toBe(200);
    const consent = /name='consent' value='([^']+)'/.exec(auth.body)?.[1] ?? "";
    expect(consent).toHaveLength(43);
    const sendConsent = () =>
      app.inject({
        method: "POST",
        url: "/oauth/mcp/consent",
        headers: { cookie, ...ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        payload: form({ consent, decision: "allow" }),
      });
    const approved = await sendConsent();
    expect(approved.statusCode, approved.body).toBe(303);
    const callback = new URL(String(approved.headers.location));
    expect(callback.origin).toBe("https://client.example");
    expect(callback.searchParams.get("state")).toBe("fixture-state");
    expect(callback.searchParams.get("iss")).toBe("http://localhost:3000");
    const code = callback.searchParams.get("code") ?? "";
    expect((await sendConsent()).statusCode).toBe(400);
    const token = (body: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/oauth/mcp/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: form(body),
      });
    const exchange = {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource,
    };
    expect((await token({ ...exchange, resource: "https://wrong.example/mcp" })).json().error).toBe(
      "invalid_target",
    );
    expect((await token({ ...exchange, code_verifier: "b".repeat(43) })).json().error).toBe("invalid_grant");
    const issued = await token(exchange);
    expect(issued.statusCode, issued.body).toBe(200);
    const first = issued.json() as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
    };
    expect(first.expires_in).toBe(900);
    expect(first.scope).toBe("api:read");
    expect((await token(exchange)).json().error).toBe("invalid_grant");
    const mcp = (bearer: string) =>
      app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: `Bearer ${bearer}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      });
    const tools = await mcp(first.access_token);
    expect(tools.statusCode, tools.body).toBe(200);
    const names = tools.json().result.tools.map((x: { name: string }) => x.name);
    expect(names).toContain("export_api_registry");
    expect(names).not.toContain("apply_api_registry");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/admin/mcp/tokens",
          headers: { authorization: `Bearer ${first.access_token}` },
        })
      ).statusCode,
    ).toBe(401);
    const refresh = {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
      resource,
    };
    const rotated = await token(refresh);
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect((await mcp(first.access_token)).statusCode).toBe(401);
    expect((await mcp(rotated.json().access_token)).statusCode).toBe(200);
    expect((await token(refresh)).json().error).toBe("invalid_grant");
    expect((await mcp(rotated.json().access_token)).statusCode).toBe(401);
  });
});
