import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { chromium } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, type TestContext } from "../helpers/harness";

/**
 * The OAuth consent page in a real browser: Origin header and Content-Security-Policy only take
 * effect there. Needs a Chromium: CHROMIUM_PATH, or a usual location. CI sets the variable, so a
 * missing browser fails there instead of skipping the test.
 */
const browserPath =
  process.env.CHROMIUM_PATH ??
  ["/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
const verifier = "a".repeat(43);

describe.skipIf(!browserPath)("MCP OAuth consent in a browser", () => {
  let t: TestContext;
  let cookie: string;
  let callback: Server;
  let base: string;
  let redirectUri: string;
  let received: URL | null = null;

  beforeAll(async () => {
    // The page checks its own origin, so PUBLIC_URL must be the address the browser uses.
    const probe = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => probe.once("listening", r));
    const port = (probe.address() as { port: number }).port;
    await new Promise((r) => probe.close(r));
    base = `http://localhost:${port}`;
    callback = createServer((req, res) => {
      if (req.url?.startsWith("/callback")) received = new URL(req.url, "http://client.test");
      res.end("client");
    }).listen(0, "127.0.0.1");
    await new Promise((r) => callback.once("listening", r));
    redirectUri = `http://localhost:${(callback.address() as { port: number }).port}/callback`;
    t = await createTestApp({
      env: {
        LORZ_MODULES: "auth,tenants,data-api,mail,mcp",
        MCP_OAUTH_ENABLED: "true",
        PUBLIC_URL: base,
        CORS_ORIGINS: ORIGIN.origin,
      },
    });
    await t.lorz.app.listen({ port, host: "127.0.0.1" });
    cookie = await createAdmin(t);
    await t.admin.query(`update auth.users set "twoFactorEnabled" = true where email = 'root@example.com'`);
  });
  afterAll(async () => {
    callback?.close();
    await t?.close();
  });

  it.each(["allow", "deny"])(
    "%s returns to the registered client",
    async (decision) => {
      received = null;
      const reg = await t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/admin/mcp/oauth/clients",
        headers: { cookie, ...ORIGIN },
        payload: { name: "Assistant", redirectUri, permissions: ["api:read"], confidential: false },
      });
      expect(reg.statusCode, reg.body).toBe(201);
      const clientId = reg.json().clientId as string;
      const browser = await chromium.launch({
        executablePath: browserPath as string,
        args: ["--no-sandbox"],
      });
      try {
        const context = await browser.newContext();
        await context.addCookies(
          cookie.split("; ").map((c) => {
            const i = c.indexOf("=");
            return { name: c.slice(0, i), value: c.slice(i + 1), domain: "localhost", path: "/" };
          }),
        );
        const page = await context.newPage();
        const query = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          resource: `${base}/mcp`,
          state: "st-1",
          scope: "api:read",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
        });
        await page.goto(`${base}/oauth/mcp/authorize?${query}`);
        expect(await page.textContent("h1")).toContain("Assistant");
        await page.click(`button[value=${decision}]`);
        await page.waitForURL(`${redirectUri}**`, { timeout: 10_000 });
      } finally {
        await browser.close();
      }
      const params = (received as URL | null)?.searchParams;
      expect(params?.get("state")).toBe("st-1");
      if (decision === "deny") {
        expect(params?.get("error")).toBe("access_denied");
        return;
      }
      const token = await fetch(`${base}/oauth/mcp/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code: params?.get("code") as string,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: `${base}/mcp`,
        }),
      });
      expect(token.status).toBe(200);
      expect(((await token.json()) as { scope: string }).scope).toBe("api:read");
    },
    60_000,
  );
});
