import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import MarkdownIt from "markdown-it";

const out = "dist/site";
const repo = "https://github.com/derlorzen/LorzoBase";
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
rmSync(out, { recursive: true, force: true });
cpSync("website", out, { recursive: true });
cpSync("docs/images", out + "/images", { recursive: true });
const md = new MarkdownIt({ html: false });
const esc = md.utils.escapeHtml;
const pages = new Map();
const paths = readdirSync("docs", { recursive: true })
  .map((p) => "docs/" + p)
  .filter((p) => p.endsWith(".md"));
for (const file of [
  ...paths,
  "examples/clubs/README.md",
  "deploy/coolify/README.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "benchmarks/README.md",
  "benchmarks/recovery.md",
]) {
  const text = readFileSync(file, "utf8");
  const name = file.replaceAll("/", "-").replace(/\.md$/, ".html");
  if ([...pages.values()].some((p) => p.name === name)) throw Error(name);
  pages.set(file, { name, text, title: text.match(/^# (.+)$/m)?.[1] ?? file });
}
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  const t = tokens[i],
    url = t.attrGet("href");
  if (url && !url.startsWith("#") && !/^\w+:/.test(url)) {
    const [path, id] = url.split("#");
    const target = normalize(join(dirname(env.file), path));
    t.attrSet("href", (pages.get(target)?.name ?? repo + "/tree/main/" + target) + (id ? "#" + id : ""));
  }
  return self.renderToken(tokens, i, options);
};
md.renderer.rules.heading_open = (tokens, i, options, env, self) => {
  const slug = tokens[i + 1].content
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
  tokens[i].attrSet("id", slug);
  return self.renderToken(tokens, i, options);
};
const page = (
  title,
  body,
  lang = "en",
) => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · LorzoBase</title><link rel="icon" href="mark.svg"><link rel="stylesheet" href="base.css"><script defer src="catalog.js"></script><script defer src="search.js"></script></head><body>
<a class="skip" href="#content">Skip to content</a><header><nav><a class="brand" href="index.html"><img width="34" height="34" src="mark.svg" alt="">LorzoBase</a><a href="docs-README.html">Docs</a><a href="docs-compatibility.html">Compatibility</a><a href="${repo}">GitHub →</a></nav></header>
<main id="content">${body}</main><footer><span>LorzoBase / ${esc(version)}</span><a href="SECURITY.html">Security</a><a href="CHANGELOG.html">Changelog</a><a href="CONTRIBUTING.html">Contribute</a><a href="${repo}/blob/main/LICENSE">AGPL-3.0</a></footer></body></html>`;
const search = `<section class="search"><label for="query">Search the handbook · EN / DE</label><input id="query" type="search" placeholder="Try restore, RLS or Coolify" autocomplete="off"><span id="status" role="status"></span><div id="results"></div></section>`;
const catalog = [];
for (const [file, p] of pages) {
  catalog.push([p.title, p.name, p.text.replace(/\s+/g, " ").toLowerCase()]);
  const en = /quickstart|compatibility|CONTRIBUTING|clubs|coolify|migration-check|stability/.test(file);
  writeFileSync(
    out + "/" + p.name,
    page(
      p.title,
      `<div class="layout"><aside>${search}<a href="docs-quickstart.html">Quickstart</a><a href="examples-clubs-README.html">React demo</a><a href="docs-modules-tenants.html">Mandanten</a><a href="docs-migration-check.html">Migration check</a><a href="docs-api-stability.html">API stability</a><a href="docs-operations-backups.html">Backups</a><a href="deploy-coolify-README.html">Coolify</a><a href="docs-README.html">All guides</a></aside><article>${md.render(p.text, { file })}</article></div>`,
      en ? "en" : "de",
    ),
  );
}
writeFileSync(out + "/catalog.js", "window.handbook=" + JSON.stringify(catalog));
const home = readFileSync("website/home.html", "utf8").replace("<!--search-->", search);
writeFileSync(out + "/index.html", page("Self-hosted PostgreSQL backend", home));
rmSync(out + "/home.html");
console.log("Built " + catalog.length + " guides and homepage");
