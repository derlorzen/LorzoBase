import { describe, expect, it } from "vitest";
import { countsOnly, sampleAnalysis } from "../src/summary";

describe("shareable analysis", () => {
  it("includes only four validated totals", () => {
    const data = sampleAnalysis();
    Object.assign(data.summary, { extra: "private" });
    expect(countsOnly(data)).toStrictEqual({ auto: 1, adapter: 1, manual: 1, unsupported: 1 });
    data.summary.auto = Number.NaN;
    expect(() => countsOnly(data)).toThrow();
  });
  it("keeps the sample consistent", () => {
    const r = sampleAnalysis();
    for (const [category, count] of Object.entries(r.summary))
      expect(r.findings.filter((f) => f.category === category)).toHaveLength(count);
  });
});
