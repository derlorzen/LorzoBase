// Bundles the server into dist/ (single ESM files, no TypeScript at runtime) and copies SQL migrations.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const out = join(here, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { main: join(here, "src/main.ts"), cli: join(here, "src/cli.ts") },
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  splitting: true,
  minify: true,
  sourcemap: "linked",
  legalComments: "linked",
  // pg-native is optional and never used; keep it out of the bundle.
  external: ["pg-native"],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  logLevel: "warning",
});

const modules = {
  core: "database",
  audit: "audit",
  mail: "mail",
  auth: "auth",
  tenants: "tenants",
  "supabase-compat": "supabase-compat",
  secrets: "secrets",
  storage: "storage",
  functions: "functions",
  realtime: "realtime",
};
for (const [name, pkg] of Object.entries(modules)) {
  cpSync(join(root, "packages", pkg, "migrations"), join(out, "migrations", name), { recursive: true });
}
console.log("server bundle written to", out);
