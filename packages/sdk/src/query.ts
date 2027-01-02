import type { Http } from "./http.js";

type Primitive = string | number | boolean | null;
const enc = (v: Primitive) => (v === null ? "null" : String(v));

/**
 * Chainable query builder that targets the LorzoBase data API
 * (PostgREST-compatible syntax). Every resource must be exposed explicitly on the server.
 */
export class QueryBuilder<Row = Record<string, unknown>> implements PromiseLike<Row[]> {
  private params: [string, string][] = [];
  private method: "GET" | "POST" | "PATCH" | "DELETE" = "GET";
  private body: unknown;
  private prefer: string[] = [];

  constructor(
    private readonly http: Http,
    private readonly resource: string,
  ) {}

  select(columns = "*"): this {
    this.params.push(["select", columns]);
    return this;
  }
  private filter(col: string, op: string, v: string): this {
    this.params.push([col, `${op}.${v}`]);
    return this;
  }
  eq(col: string, v: Primitive) {
    return this.filter(col, "eq", enc(v));
  }
  neq(col: string, v: Primitive) {
    return this.filter(col, "neq", enc(v));
  }
  gt(col: string, v: Primitive) {
    return this.filter(col, "gt", enc(v));
  }
  gte(col: string, v: Primitive) {
    return this.filter(col, "gte", enc(v));
  }
  lt(col: string, v: Primitive) {
    return this.filter(col, "lt", enc(v));
  }
  lte(col: string, v: Primitive) {
    return this.filter(col, "lte", enc(v));
  }
  ilike(col: string, pattern: string) {
    return this.filter(col, "ilike", pattern);
  }
  is(col: string, v: null | boolean) {
    return this.filter(col, "is", enc(v));
  }
  in(col: string, values: Primitive[]) {
    return this.filter(col, "in", `(${values.map((v) => `"${enc(v).replace(/"/g, '\\"')}"`).join(",")})`);
  }
  or(expr: string): this {
    this.params.push(["or", `(${expr})`]);
    return this;
  }
  order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    const v = `${col}.${opts.ascending === false ? "desc" : "asc"}${opts.nullsFirst === undefined ? "" : opts.nullsFirst ? ".nullsfirst" : ".nullslast"}`;
    const existing = this.params.find(([k]) => k === "order");
    if (existing) existing[1] = `${existing[1]},${v}`;
    else this.params.push(["order", v]);
    return this;
  }
  limit(n: number): this {
    this.params.push(["limit", String(n)]);
    return this;
  }
  insert(values: Partial<Row> | Partial<Row>[], opts: { returning?: boolean } = {}): this {
    this.method = "POST";
    this.body = values;
    if (opts.returning !== false) this.prefer.push("return=representation");
    return this;
  }
  upsert(values: Partial<Row> | Partial<Row>[], opts: { onConflict?: string } = {}): this {
    this.insert(values);
    this.prefer.push("resolution=merge-duplicates");
    if (opts.onConflict) this.params.push(["on_conflict", opts.onConflict]);
    return this;
  }
  update(values: Partial<Row>): this {
    this.method = "PATCH";
    this.body = values;
    this.prefer.push("return=representation");
    return this;
  }
  delete(): this {
    this.method = "DELETE";
    this.prefer.push("return=representation");
    return this;
  }

  /** Keyset pagination: returns rows plus the cursor for the next page. */
  async page(cursor = ""): Promise<{ rows: Row[]; nextCursor: string | null }> {
    const { data, headers } = await this.exec([...this.params, ["cursor", cursor]]);
    return { rows: data, nextCursor: headers.get("x-next-cursor") };
  }

  private async exec(params: [string, string][]) {
    const qs = new URLSearchParams(params).toString();
    return this.http.request<Row[]>(
      this.method,
      `/api/v1/data/${encodeURIComponent(this.resource)}${qs ? `?${qs}` : ""}`,
      {
        body: this.body,
        headers: this.prefer.length ? { prefer: this.prefer.join(",") } : {},
      },
    );
  }

  // biome-ignore lint/suspicious/noThenProperty: intentional thenable query builder
  then<A = Row[], B = never>(
    onfulfilled?: ((v: Row[]) => A | PromiseLike<A>) | null,
    onrejected?: ((e: unknown) => B | PromiseLike<B>) | null,
  ) {
    return this.exec(this.params)
      .then((r) => (r.status === 204 || r.data === undefined ? ([] as Row[]) : r.data))
      .then(onfulfilled, onrejected);
  }
}
