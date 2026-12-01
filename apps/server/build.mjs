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
  // Optional native add-ons (pg-native, ssh2 crypto accelerators) are loaded in try/catch by
  // their packages; the pure-JS fallbacks are used in the bundle.
  // sharp (image transformations) is native and installed next to the bundle in the image;
  // without it the server runs and answers transformation requests with 503.
  external: ["pg-native", "cpu-features", "*.node", "sharp"],
  banner: {
    // CommonJS globals for bundled CJS dependencies (e.g. ssh2 uses __dirname).
    js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);",
  },
  logLevel: "warning",
});

const modules = {
  core: "database",
  audit: "audit",
  mail: "mail",
  auth: "auth",
  backups: "backups",
  tenants: "tenants",
  "supabase-compat": "supabase-compat",
  secrets: "secrets",
  storage: "storage",
  functions: "functions",
  realtime: "realtime",
  mcp: "mcp",
  "supabase-db": "supabase-db",
  notify: "notify",
};
for (const [name, pkg] of Object.entries(modules)) {
  cpSync(join(root, "packages", pkg, "migrations"), join(out, "migrations", name), { recursive: true });
}
console.log("server bundle written to", out);
