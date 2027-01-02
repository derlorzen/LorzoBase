import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { clubOptions } from "../helpers/clubs";
import { createTestApp } from "../helpers/harness";

type Routes = Record<string, Record<string, unknown>>;

it("preserves v1 methods and request and response schemas", async () => {
  const expected: Routes = JSON.parse(readFileSync(new URL("../fixtures/v1.json", import.meta.url), "utf8"));
  expect(Object.keys(expected).length).toBeGreaterThan(20);
  const app = await createTestApp(clubOptions);
  try {
    const res = await app.lorz.app.inject("/api/openapi.json");
    expect(res.statusCode).toBe(200);
    const live = res.json<{ paths: Routes }>().paths;
    for (const [path, methods] of Object.entries(expected)) {
      for (const [method, schema] of Object.entries(methods)) {
        expect(live[path]?.[method], method + " " + path).toEqual(schema);
      }
    }
  } finally {
    await app.close();
  }
});
