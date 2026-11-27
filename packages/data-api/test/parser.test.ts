import { describe, expect, it } from "vitest";
import {
  parseCondition,
  parseLogic,
  parseOrder,
  parseQuery,
  parseSelect,
  splitTopLevel,
} from "../src/parser";

describe("postgrest parser", () => {
  it("splits at top level only", () => {
    expect(splitTopLevel('a,b(c,d),"e,f"')).toEqual(["a", "b(c,d)", '"e,f"']);
    expect(() => splitTopLevel("a(b")).toThrow();
  });

  it("parses select with aliases and nested embeds", () => {
    expect(
      parseSelect("id,product:products(name,category:product_categories(policy)),items!fk_x(id)"),
    ).toEqual([
      { kind: "column", name: "id", alias: undefined },
      {
        kind: "embed",
        resource: "products",
        alias: "product",
        hint: undefined,
        items: [
          { kind: "column", name: "name", alias: undefined },
          {
            kind: "embed",
            resource: "product_categories",
            alias: "category",
            hint: undefined,
            items: [{ kind: "column", name: "policy", alias: undefined }],
          },
        ],
      },
      {
        kind: "embed",
        resource: "items",
        alias: undefined,
        hint: "fk_x",
        items: [{ kind: "column", name: "id", alias: undefined }],
      },
    ]);
  });

  it("rejects unsafe or unsupported select syntax", () => {
    for (const bad of ["id;drop", "a::text", "data->x", 'a"b', "a(b(c(d(e(f)))))"])
      expect(() => parseSelect(bad)).toThrow();
  });

  it("parses conditions", () => {
    expect(parseCondition("status", "neq.DISMISSED")).toMatchObject({
      op: "neq",
      value: "DISMISSED",
      negate: false,
    });
    expect(parseCondition("x", "not.is.null")).toMatchObject({ op: "is", value: "null", negate: true });
    expect(parseCondition("x", 'in.(1,"a,b",3)')).toMatchObject({ op: "in", value: ["1", "a,b", "3"] });
    expect(parseCondition("x", "eq.a.b.c")).toMatchObject({ value: "a.b.c" });
    expect(() => parseCondition("x", "sql.1")).toThrow();
    expect(() => parseCondition("x", "is.maybe")).toThrow();
    expect(() => parseCondition("x;y", "eq.1")).toThrow();
  });

  it("parses nested logic", () => {
    const l = parseLogic("or", false, "(a.eq.1,and(b.gt.2,c.not.is.null))");
    expect(l.children).toHaveLength(2);
    expect(l.children[1]).toMatchObject({ kind: "logic", op: "and" });
  });

  it("parses order modifiers", () => {
    expect(parseOrder("expiry_date.asc.nullslast,created_at.desc")).toEqual([
      { column: "expiry_date", dir: "asc", nulls: "last" },
      { column: "created_at", dir: "desc" },
    ]);
    expect(() => parseOrder("a.sideways")).toThrow();
  });

  it("parses a full query", () => {
    const q = parseQuery({ select: "id", household_id: "eq.1", limit: "10", order: "id.desc" });
    expect(q.filters).toHaveLength(1);
    expect(q.limit).toBe(10);
    expect(() => parseQuery({ limit: "-1" })).toThrow();
    expect(() => parseQuery({ "rel.col": "eq.1" })).toThrow();
  });
});
