// @vitest-environment happy-dom
import { createClient, type LorzClient } from "@lorzobase/sdk";
import { act, createElement, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  LorzProvider,
  useLiveQuery,
  useLorz,
  useMutation,
  useQuery,
  useRealtime,
  useSession,
  useTenant,
} from "../src/index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function setup(handler: Handler) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  const client = createClient({ url: "https://api.example.com", authMode: "token", fetch: f });
  return { client, calls };
}

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: Root | null = null;
function render(client: LorzClient, node: ReactNode) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  act(() => root?.render(createElement(LorzProvider, { client }, node)));
  return el;
}
/** Lets pending fetches resolve and React commit the result. */
const flush = async (ms = 20) => {
  await act(async () => {
    await sleep(ms);
  });
};
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("@lorzobase/react", () => {
  it("useLorz needs a provider", () => {
    function Bad() {
      useLorz();
      return null;
    }
    const el = document.createElement("div");
    const r = createRoot(el);
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      errors.push(e.error);
      e.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      act(() => r.render(createElement(Bad)));
    } catch (e) {
      errors.push(e);
    }
    window.removeEventListener("error", onError);
    expect(String(errors[0])).toContain("LorzProvider");
  });

  it("useQuery loads, re-runs on deps and drops stale responses", async () => {
    const { client } = setup(async (url) => {
      const q = url.searchParams.get("name");
      if (q === "eq.slow") await sleep(80); // first request answers last
      return json([{ name: q }]);
    });
    const seen: string[] = [];
    let setName: (n: string) => void = () => undefined;
    function List() {
      const [name, set] = useState("slow");
      setName = set;
      const { data, loading } = useQuery((c) => c.from<{ name: string }>("items").eq("name", name), [name]);
      seen.push(loading ? "loading" : JSON.stringify(data));
      return null;
    }
    render(client, createElement(List));
    act(() => setName("fast"));
    await flush(150);
    expect(seen.at(-1)).toBe('[{"name":"eq.fast"}]');
    expect(seen).not.toContain('[{"name":"eq.slow"}]');
  });

  it("re-runs queries when the tenant changes and sends the tenant header", async () => {
    const { client, calls } = setup(() => json([]));
    const box: { ctl?: ReturnType<typeof useTenant> } = {};
    function C() {
      box.ctl = useTenant();
      useQuery((c) => c.from("items"), []);
      return null;
    }
    render(client, createElement(C));
    await flush();
    expect(calls).toHaveLength(1);
    act(() => box.ctl?.switchTenant("11111111-1111-4111-8111-111111111111"));
    await flush();
    expect(box.ctl?.tenantId).toBe("11111111-1111-4111-8111-111111111111");
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[1]?.init.headers).get("x-lorz-tenant")).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
  });

  it("useSession follows signIn and signOut", async () => {
    let signedIn = false;
    const { client } = setup((url) => {
      if (url.pathname === "/api/auth/get-session")
        return json(signedIn ? { user: { id: "u1", email: "a@b.c" }, session: { id: "s1" } } : null);
      if (url.pathname === "/api/auth/sign-in/email") {
        signedIn = true;
        return json({ token: "tok", user: { id: "u1" } });
      }
      if (url.pathname === "/api/auth/sign-out") {
        signedIn = false;
        return json({ success: true });
      }
      return json({}, 404);
    });
    const states: (string | null)[] = [];
    function S() {
      const s = useSession();
      if (!s.loading) states.push(s.user?.email ?? null);
      return null;
    }
    render(client, createElement(S));
    await flush();
    await act(async () => {
      await client.auth.signIn({ email: "a@b.c", password: "x" });
    });
    await flush();
    await act(async () => {
      await client.auth.signOut();
    });
    await flush();
    expect(states[0]).toBeNull();
    expect(states).toContain("a@b.c");
    expect(states.at(-1)).toBeNull();
  });

  it("useRealtime delivers messages and useLiveQuery refetches", async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const push = (s: string) => {
      for (const c of streams) c.enqueue(new TextEncoder().encode(s));
    };
    let queries = 0;
    const { client } = setup((url) => {
      if (url.pathname === "/api/v1/realtime/stream") {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            streams.push(c);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      queries++;
      return json([{ n: queries }]);
    });
    const got: string[] = [];
    let live: unknown;
    function R() {
      useRealtime(["tenant:t1:items"], (m) => got.push(`${m.event}:${JSON.stringify(m.payload)}`));
      live = useLiveQuery((c) => c.from("items"), ["tenant:t1:items"], [], { debounceMs: 10 }).data;
      return null;
    }
    render(client, createElement(R));
    await flush(30);
    expect(live).toEqual([{ n: 1 }]);
    const msg = (id: number) =>
      `id: ${id}\nevent: changed\ndata: ${JSON.stringify({ channel: "tenant:t1:items", payload: { id }, createdAt: "x" })}\n\n`;
    await act(async () => {
      push(msg(1) + msg(2));
      await sleep(60);
    });
    expect(got).toEqual(['changed:{"id":1}', 'changed:{"id":2}']);
    expect(live).toEqual([{ n: 2 }]); // two messages, one debounced refetch
  });

  it("useMutation tracks pending and errors", async () => {
    const { client } = setup((url) =>
      url.pathname.endsWith("/fail")
        ? json({ error: { code: "FORBIDDEN", message: "nope" } }, 403)
        : json({ ok: 1 }),
    );
    const box: { m?: ReturnType<typeof useMutation<[string], unknown>> } = {};
    function M() {
      box.m = useMutation((c, name: string) => c.functions.invoke(name));
      return null;
    }
    render(client, createElement(M));
    await act(async () => {
      await box.m?.mutate("ok");
    });
    expect(box.m?.data).toEqual({ ok: 1 });
    await act(async () => {
      await box.m?.mutate("fail").catch(() => undefined);
    });
    expect(box.m?.error?.message).toBe("nope");
    expect(box.m?.pending).toBe(false);
  });
});
