import { readFileSync } from "node:fs";
import { MODULE_IDS } from "@lorzobase/config";
import { describe, expect, it } from "vitest";
import { migrationSources } from "../../apps/server/src/migrations";

describe("bundle", () => {
  it("copies the migrations of every platform module into the Docker image", () => {
    const build = readFileSync(new URL("../../apps/server/build.mjs", import.meta.url), "utf8");
    const block = build.slice(
      build.indexOf("const modules = {"),
      build.indexOf("};", build.indexOf("const modules = {")),
    );
    const bundled = [...block.matchAll(/^\s+"?([a-z-]+)"?:/gm)].map((m) => m[1]);
    const all = migrationSources({ modules: new Set(MODULE_IDS), LORZ_MIGRATIONS_ROOT: undefined }).map(
      (s) => s.module,
    );
    expect(bundled.sort()).toEqual([...all].sort());
  });
});
