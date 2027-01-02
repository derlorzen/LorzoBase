import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const root = resolve("dist/site");
for (const name of readdirSync(root).filter((n) => n.endsWith(".html"))) {
  const html = readFileSync(resolve(root, name), "utf8");
  for (const [, link] of html.matchAll(/(?:href|src)="([^"#?]+)/g)) {
    if (!/^\w+:/.test(link)) assert(existsSync(resolve(root, link)), name + " -> " + link);
  }
}
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(pathToFileURL(resolve(root, "index.html")).href);
    await page.screenshot({ path: "dist/site-" + width + ".png", fullPage: true });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const field = page.getByRole("searchbox");
    await field.fill("zzzzz_impossible");
    await page.getByText("No results.", { exact: false }).waitFor();
    await field.fill("Coolify deployment");
    await page.locator("#results a").first().click();
    await page.getByRole("heading", { name: "Coolify deployment", exact: true }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
} finally {
  await browser.close();
}
