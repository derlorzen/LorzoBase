import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createClient, memoryStore } from "@lorzobase/sdk";
import { chromium } from "@playwright/test";
import { clubOptions, seedClub } from "../tests/helpers/clubs";
import { ADMIN_URL, createTestApp, signUpVerified } from "../tests/helpers/harness";

const url = "http://127.0.0.1:4319";
if (!["127.0.0.1", "localhost"].includes(new URL(ADMIN_URL).hostname))
  throw Error("Demo requires disposable local PostgreSQL");
const check = process.argv.includes("--check");
const password = randomBytes(24).toString("base64url") + "!Aa7";
const t = await createTestApp({
  ...clubOptions,
  env: { CORS_ORIGINS: url },
  configure(app) {
    app.addHook("onRequest", async (req, reply) => {
      if (
        req.raw.socket.localPort &&
        (req.headers.host !== new URL(url).host ||
          (req.headers.origin &&
            req.headers.origin !== url &&
            req.headers.origin !== "http://localhost:3000"))
      )
        return reply.code(403).send();
    });
    app.get("/", async (_, reply) => reply.type("text/html").send(readFileSync("dist/clubs/index.html")));
    for (const file of readdirSync("dist/clubs/assets")) {
      app.get("/assets/" + file, async (_, reply) =>
        reply
          .type(file.endsWith(".css") ? "text/css" : "application/javascript")
          .send(readFileSync("dist/clubs/assets/" + file)),
      );
    }
    app.get("/demo-login", async (_, reply) => reply.header("Cache-Control", "no-store").send({ password }));
  },
});
try {
  const app = t.lorz.app;
  await app.listen({ host: "127.0.0.1", port: 4319 });
  const north = await seedClub(t, url, "north", password);
  const south = await seedClub(t, url, "south", password);
  const email = "shared@example.com";
  const user = await signUpVerified(t, email, password);
  const tokens = memoryStore();
  tokens.set(user.token);
  const shared = createClient({ url, authMode: "token", tokenStore: tokens });
  for (const [club, role] of [
    [north, "member"],
    [south, "guest"],
  ] as const) {
    const inv = await club.client.tenants.invite(club.team.id, { email, role });
    const token = new URL(inv.inviteUrl).searchParams.get("token");
    assert(token);
    await shared.tenants.acceptInvitation(token);
  }
  shared.tenants.switch(south.team.id);
  assert.equal((await shared.from("duties").select()).length, 1);
  await assert.rejects(
    async () => await shared.from("duties").insert({ tenant_id: south.team.id, title: "Guest write" }),
  );
  north.client.tenants.switch(null);
  assert.equal((await north.client.from("duties").select()).length, 2);
  await assert.rejects(
    async () => await north.client.from("duties").insert({ tenant_id: south.team.id, title: "Wrong club" }),
  );
  if (check) {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    try {
      const record = process.argv.includes("--record");
      const size = { width: 1100, height: 950 };
      const page = await browser.newPage({
        viewport: size,
        ...(record ? { recordVideo: { dir: "dist/recording", size } } : {}),
      });
      const pause = async (ms = 2200) => {
        if (record) await page.waitForTimeout(ms);
      };
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => console.error(error.message));
      await page.goto(url);
      await pause();
      await page.getByText("Sign in to north").click();
      await page.getByText(/scoreboard/).waitFor();
      await pause();
      await page.getByLabel("New duty").pressSequentially("North only", { delay: record ? 130 : 0 });
      await pause(900);
      await page.getByText("Add duty").click();
      await page.getByText("North only").waitFor();
      await page.screenshot({ path: "dist/clubs.png", fullPage: true });
      await pause();
      await page.getByRole("button", { name: "South", exact: true }).click();
      await pause(1200);
      await page.getByText("Sign in to south").click();
      await page.getByText(/south gate/).waitFor();
      assert.equal(await page.getByText("North only").count(), 0);
      await pause();
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await page.evaluate("document.documentElement.scrollWidth<=window.innerWidth"));
      await page.screenshot({ path: "dist/mobile.png", fullPage: true });
      await page.setViewportSize(size);
      await page.getByText("Shared account").click();
      await pause(1300);
      await page.getByText("Sign in to both").click();
      await page.getByText("North only").waitFor();
      await pause();
      await page.getByText("Club south · guest").click();
      await page.getByText(/south gate/).waitFor();
      assert.equal(await page.getByText("North only").count(), 0);
      assert.equal(await page.getByLabel("New duty").count(), 0);
      await page.getByText("Read-only access").waitFor();
      await pause(3400);
      await page.close();
      console.log("Packaged React clients: login, two isolated tenants, read and write passed");
    } finally {
      await browser.close();
    }
  } else {
    console.log("Open " + url + " • Ctrl+C removes this demo database.");
    await new Promise<void>((done) => {
      process.once("SIGINT", () => done());
      process.once("SIGTERM", () => done());
    });
  }
} finally {
  await t.close();
}
