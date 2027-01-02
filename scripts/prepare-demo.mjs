import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const tmp = mkdtempSync(resolve(tmpdir(), "lorzo-consumer-"));
try {
  cpSync("examples/clubs", tmp, { recursive: true });
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: tmp, stdio: "inherit" });
  const packs = ["sdk", "react"].map((n) =>
    resolve("dist/clients", "lorzobase-" + n + "-" + version + ".tgz"),
  );
  writeFileSync(
    resolve(tmp, "package.json"),
    JSON.stringify({ name: "clubs", private: true, type: "module" }),
  );
  run(
    "npm",
    "install",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    ...packs,
    "react@19.3.1",
    "react-dom@19.3.1",
    "@types/react@19.3.3",
    "@types/react-dom@19.3.0",
  );
  run("node", "--input-type=module", "-e", "import '@lorzobase/sdk'; import '@lorzobase/react'");
  run(
    "tsc",
    "--noEmit",
    "--strict",
    "--jsx",
    "react-jsx",
    "--target",
    "es2023",
    "--module",
    "nodenext",
    "main.tsx",
  );
  run("vite", "build");
  rmSync("dist/clubs", { recursive: true, force: true });
  cpSync(resolve(tmp, "dist"), "dist/clubs", { recursive: true });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
