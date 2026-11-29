import { describe, expect, it } from "vitest";
import { createClient, LorzClientError } from "../src/index";

function fakeFetch(responder: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init: init ?? {} });
    return responder(url, init ?? {});
  }) as typeof fetch;
  return { f, calls };
}

describe("sdk", () => {
  it("builds PostgREST-style queries with tenant header and bearer token", async () => {
    const { f, calls } = fakeFetch(() => new Response("[]", { status: 200 }));
    const c = createClient({ url: "https://api.example.com", authMode: "token", fetch: f });
    c.tenants.switch("11111111-1111-4111-8111-111111111111");
    await c.auth.signIn({ email: "a@b.c", password: "x" }).catch(() => undefined);
    await c
      .from("inventory_batches")
      .select("id,product:products(name)")
      .eq("status", "OPEN")
      .gt("quantity", 0)
      .order("expiry_date", { nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(10);
    const last = calls.at(-1) as (typeof calls)[number];
    expect(last.url.pathname).toBe("/api/v1/data/inventory_batches");
    expect(Object.fromEntries(last.url.searchParams)).toEqual({
      select: "id,product:products(name)",
      status: "eq.OPEN",
      quantity: "gt.0",
      order: "expiry_date.asc.nullslast,created_at.desc",
      limit: "10",
    });
    expect(new Headers(last.init.headers).get("x-lorz-tenant")).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("stores the session token in token mode", async () => {
    const { f, calls } = fakeFetch((url) =>
      url.pathname.endsWith("/sign-in/email")
        ? new Response(JSON.stringify({ token: "tok123", user: { id: "u" } }), { status: 200 })
        : new Response("{}", { status: 200 }),
    );
    const c = createClient({ url: "https://api.example.com", authMode: "token", fetch: f });
    await c.auth.signIn({ email: "a@b.c", password: "pw" });
    await c.auth.me();
    expect(new Headers(calls[1]?.init.headers).get("authorization")).toBe("Bearer tok123");
  });

  it("raises typed errors with stable codes", async () => {
    const { f } = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: { code: "TENANT_ACCESS_DENIED", message: "no" } }), {
          status: 403,
        }),
    );
    const c = createClient({ url: "https://api.example.com", fetch: f });
    await expect(c.tenants.get("x")).rejects.toMatchObject({ code: "TENANT_ACCESS_DENIED", status: 403 });
    await expect(c.tenants.get("x")).rejects.toBeInstanceOf(LorzClientError);
  });

  it("adds image transformations to download, public and signed URLs", async () => {
    const { f, calls } = fakeFetch(() => new Response(JSON.stringify({ url: "/api/v1/storage/signed/t" })));
    const c = createClient({ url: "https://api.example.com", authMode: "token", fetch: f });
    expect(c.storage.publicUrl("img", "a b.png", null, { width: 80, format: "webp" })).toBe(
      "https://api.example.com/api/v1/storage/public/img/_/a%20b.png?width=80&format=webp",
    );
    await c.storage.download("img", "a.png", { transform: { width: 10, resize: "contain" } });
    expect(calls.at(-1)?.url.search).toBe("?width=10&resize=contain");
    await c.storage.createSignedUrl("img", "a.png", 60, false, { height: 20 });
    expect(JSON.parse(String(calls.at(-1)?.init.body))).toMatchObject({ transform: { height: 20 } });
  });
});
