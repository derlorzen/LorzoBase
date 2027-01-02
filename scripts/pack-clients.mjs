import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const dest = resolve("dist/clients");
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const name of ["sdk", "react"]) {
  const dir = resolve("packages", name);
  const out = resolve(dest, name);
  const manifest = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));
  if (manifest.version !== version) throw Error("Client version mismatch");
  // Emit into staging only. Workspace consumers always use the source exports.
  execFileSync(
    "tsc",
    [
      "--ignoreConfig",
      "--target",
      "es2023",
      "--lib",
      "es2023,dom,dom.iterable",
      "--types",
      name === "react" ? "react" : "node",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--strict",
      "--skipLibCheck",
      "--declaration",
      "--rootDir",
      "src",
      "--outDir",
      out,
      "src/index.ts",
    ],
    { cwd: dir, stdio: "inherit" },
  );
  delete manifest.devDependencies;
  if (name === "react") manifest.dependencies = { "@lorzobase/sdk": version };
  Object.assign(manifest, {
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    types: "./index.d.ts",
    main: "./index.js",
    publishConfig: { access: "public" },
    repository: {
      type: "git",
      url: "git+https://github.com/derlorzen/LorzoBase.git",
      directory: "packages/" + name,
    },
  });
  writeFileSync(resolve(out, "package.json"), JSON.stringify(manifest, null, 2));
  copyFileSync("LICENSE", resolve(out, "LICENSE"));
  copyFileSync(resolve(dir, "README.md"), resolve(out, "README.md"));
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", dest], {
    cwd: out,
    stdio: "inherit",
  });
}
