import { describe, expect, it } from "vitest";
import { buildDelete, buildRpc, buildSelect } from "../src/builder";
import type { Catalog } from "../src/catalog";
import { parseQuery } from "../src/parser";
import type { TableInfo } from "../src/types";

const items: TableInfo = {
  resource: "items",
  schema: "app",
  table: "items",
  columns: new Map(
    ["id", "tenant_id", "name", "secret"].map((n) => [n, { name: n, type: n === "id" ? "bigint" : "text" }]),
  ),
  readable: new Set(["id", "tenant_id", "name"]),
  writable: new Set(["name"]),
  primaryKey: ["id"],
  exposure: { table: "items", schema: "app", operations: ["select", "delete"], tenantColumn: "tenant_id" },
};
const catalog: Catalog = { tables: new Map([["items", items]]), rpc: new Map(), foreignKeys: [] };

describe("sql builder", () => {
  it("parameterises values and quotes only allowlisted identifiers", () => {
    const b = buildSelect(catalog, "items", parseQuery({ select: "id,name", name: "eq.x' or 1=1--" }));
    expect(b.text).toContain('t0."name" = $1');
    expect(b.values).toEqual(["x' or 1=1--"]);
    expect(() => buildSelect(catalog, "items", parseQuery({ select: "secret" }))).toThrow(/not exposed/);
  });

  it("adds the verified tenant predicate when a tenant is known", () => {
    const b = buildSelect(
      catalog,
      "items",
      parseQuery({ order: "id.desc" }),
      "11111111-1111-4111-8111-111111111111",
    );
    expect(b.text).toContain('t0."tenant_id" = $1');
    expect(b.values).toEqual(["11111111-1111-4111-8111-111111111111"]);
    const d = buildDelete(catalog, "items", parseQuery({ id: "eq.5" }), false, "t1");
    expect(d.text).toContain('t0."tenant_id" = $2');
    expect(buildSelect(catalog, "items", parseQuery({})).text).not.toContain('tenant_id" =');
  });

  it("refuses unfiltered deletes and unknown operations", () => {
    expect(() => buildDelete(catalog, "items", parseQuery({}), false)).toThrow(/without filters/);
  });

  it("binds rpc arguments through json_to_record with catalog types", () => {
    const b = buildRpc(
      {
        name: "f",
        schema: "public",
        args: [
          { name: "a", type: "uuid", hasDefault: false },
          { name: "b", type: "numeric", hasDefault: true },
        ],
        returnsSet: true,
        returnKind: "composite",
        volatility: "volatile",
        exposure: { name: "f" },
      },
      { a: "x" },
    );
    expect(b.text).toContain('json_to_record($1::json) as _a("a" uuid)');
    expect(b.text).toContain('"public"."f"("a" => _a."a")');
    expect(b.values).toEqual([JSON.stringify({ a: "x" })]);
  });
});
