import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONFIG_DOC, DESCRIPTIONS, renderConfigDocs } from "../../../scripts/gen-config-docs";
import { CONFIG_SHAPE } from "../src/index";

describe("configuration reference", () => {
  it("describes every variable", () => {
    const missing = Object.keys(CONFIG_SHAPE).filter((k) => !DESCRIPTIONS[k]);
    expect(missing).toEqual([]);
    const stale = Object.keys(DESCRIPTIONS).filter((k) => !(k in CONFIG_SHAPE));
    expect(stale).toEqual([]);
  });

  it("docs/reference/configuration.md is up to date (pnpm exec tsx scripts/gen-config-docs.ts)", () => {
    expect(readFileSync(CONFIG_DOC, "utf8")).toBe(renderConfigDocs());
  });
});
