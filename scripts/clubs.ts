import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { clubOptions, seedClub } from "../tests/helpers/clubs";
import { ADMIN_URL, createTestApp } from "../tests/helpers/harness";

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
  north.client.tenants.switch(null);
  assert.equal((await north.client.from("duties").select()).length, 2);
  await assert.rejects(
    async () => await north.client.from("duties").insert({ tenant_id: south.team.id, title: "Wrong club" }),
  );
  if (check) {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 910 } });
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => console.error(error.message));
      await page.goto(url);
      await page.getByText("Sign in to north").click();
      await page.getByText(/scoreboard/).waitFor();
      await page.getByLabel("New duty").fill("North only");
      await page.getByText("Add duty").click();
      await page.getByText("North only").waitFor();
      await page.screenshot({ path: "dist/clubs.png", fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "South", exact: true }).click();
      await page.getByText("Sign in to south").click();
      await page.getByText(/south gate/).waitFor();
      assert.equal(await page.getByText("North only").count(), 0);
      assert(await page.evaluate("document.documentElement.scrollWidth<=window.innerWidth"));
      await page.screenshot({ path: "dist/mobile.png", fullPage: true });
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
