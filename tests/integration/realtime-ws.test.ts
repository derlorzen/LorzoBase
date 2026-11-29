import { createClient as createLorzClient } from "@lorzobase/sdk";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

const KEY = "sb_publishable_test_key_123456";
let t: TestContext;
let base: string;
let ws: string;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let bob: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;
const open: WebSocket[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Native-protocol test client: collects messages, waits for a matching one. */
async function client(headers: Record<string, string> = {}) {
  const sock = new WebSocket(`${ws}/api/v1/realtime/ws`, { headers });
  open.push(sock);
  const inbox: Record<string, unknown>[] = [];
  sock.on("message", (d) => inbox.push(JSON.parse(d.toString())));
  await new Promise<void>((res, rej) => {
    sock.once("open", () => res());
    sock.once("error", rej);
    sock.once("unexpected-response", (_r, resp) => rej(new Error(`HTTP ${resp.statusCode}`)));
  });
  const send = (m: Record<string, unknown>) => sock.send(JSON.stringify(m));
  const waitFor = async (pred: (m: Record<string, unknown>) => boolean, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0] as Record<string, unknown>;
      await sleep(10);
    }
    throw new Error(`timeout; inbox: ${JSON.stringify(inbox)}`);
  };
  return { sock, inbox, send, waitFor };
}

const publish = (who: { token: string }, channel: string, event: string, payload: unknown) =>
  t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/realtime/publish",
    headers: { ...ORIGIN, authorization: `Bearer ${who.token}` },
    payload: { channel, event, payload },
  });

beforeAll(async () => {
  t = await createTestApp({ start: true });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (t.lorz.app.server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
  ws = `ws://127.0.0.1:${port}`;
  alice = await signUpVerified(t, "alice-ws@example.com");
  bob = await signUpVerified(t, "bob-ws@example.com");
  tenantId = (
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { ...ORIGIN, authorization: `Bearer ${alice.token}` },
      payload: { name: "WS", slug: "ws-tenant" },
    })
  ).json().id;
});
afterAll(async () => {
  for (const s of open) s.terminate();
  await t?.close();
});

describe("realtime over WebSocket (native protocol)", () => {
  it("delivers stored tenant events and replays from lastEventId", async () => {
    const ch = `tenant:${tenantId}:orders`;
    const a = await client();
    await a.waitFor((m) => m.type === "welcome");
    a.send({ type: "auth", token: alice.token });
    await a.waitFor((m) => m.type === "ok" && m.principal === "user");
    a.send({ type: "join", channel: ch, ref: 1 });
    await a.waitFor((m) => m.type === "ok" && m.channel === ch);
    expect(await a.waitFor((m) => m.type === "presence_state")).toMatchObject({ state: {} });
    expect((await publish(alice, ch, "created", { id: 7 })).statusCode).toBe(201);
    const ev = await a.waitFor((m) => m.type === "event");
    expect(ev).toMatchObject({ channel: ch, event: "created", payload: { id: 7 } });

    await publish(alice, ch, "created", { id: 8 });
    await publish(alice, ch, "created", { id: 9 });
    const b = await client();
    b.send({ type: "auth", token: alice.token });
    b.send({ type: "join", channel: ch, lastEventId: ev.id });
    const first = await b.waitFor((m) => m.type === "event");
    const second = await b.waitFor((m) => m.type === "event");
    expect([first.payload, second.payload]).toEqual([{ id: 8 }, { id: 9 }]);
  });

  it("refuses foreign tenants, other users and anonymous access to private channels", async () => {
    const c = await client();
    c.send({ type: "auth", token: bob.token });
    await c.waitFor((m) => m.type === "ok");
    c.send({ type: "join", channel: `tenant:${tenantId}:orders`, ref: "x" });
    expect(await c.waitFor((m) => m.type === "error")).toMatchObject({
      message: "not allowed to join",
      ref: "x",
    });
    c.send({ type: "join", channel: `user:${alice.userId}:inbox` });
    expect((await c.waitFor((m) => m.type === "error")).message).toBe("not allowed to join");
    const anon = await client();
    anon.send({ type: "join", channel: `tenant:${tenantId}:orders` });
    expect((await anon.waitFor((m) => m.type === "error")).message).toBe("not allowed to join");
    anon.send({ type: "auth", token: "nope" });
    await new Promise<void>((r) => anon.sock.once("close", (code) => (expect(code).toBe(4001), r())));
  });

  it("broadcasts between clients of an open room and tracks presence", async () => {
    const a = await client();
    const b = await client();
    for (const c of [a, b]) {
      c.send({ type: "join", channel: "lobby" });
      await c.waitFor((m) => m.type === "ok");
    }
    a.send({ type: "broadcast", channel: "lobby", event: "cursor", payload: { x: 1 } });
    expect(await b.waitFor((m) => m.type === "broadcast")).toMatchObject({
      event: "cursor",
      payload: { x: 1 },
    });
    await sleep(50);
    expect(a.inbox.find((m) => m.type === "broadcast")).toBeUndefined(); // no echo without self

    a.send({ type: "track", channel: "lobby", key: "alice", state: { status: "online" } });
    const diff = await b.waitFor((m) => m.type === "presence_diff");
    expect((diff.joins as Record<string, { metas: { status: string }[] }>).alice?.metas[0]?.status).toBe(
      "online",
    );
    const late = await client();
    late.send({ type: "join", channel: "lobby" });
    const state = await late.waitFor((m) => m.type === "presence_state");
    expect(Object.keys(state.state as object)).toEqual(["alice"]);
    a.sock.close();
    const gone = await b.waitFor(
      (m) => m.type === "presence_diff" && Object.keys(m.leaves as object).length > 0,
    );
    expect(Object.keys(gone.leaves as object)).toEqual(["alice"]);
  });

  it("enforces send rights, sizes and rates", async () => {
    const anon = await client();
    anon.send({ type: "join", channel: "public:news" });
    await anon.waitFor((m) => m.type === "ok");
    anon.send({ type: "broadcast", channel: "public:news", event: "x", payload: {} });
    expect((await anon.waitFor((m) => m.type === "error")).message).toBe("not allowed to send");
    anon.send({ type: "join", channel: "chat" });
    await anon.waitFor((m) => m.type === "ok");
    anon.send({ type: "broadcast", channel: "chat", event: "x", payload: "y".repeat(70_000) });
    expect((await anon.waitFor((m) => m.type === "error")).message).toBe("payload too large");
    const closed = new Promise<number>((r) => anon.sock.once("close", (code) => r(code)));
    for (let i = 0; i < 80; i++) anon.send({ type: "ping" });
    expect(await closed).toBe(1008);
  });

  it("rejects cookie-authenticated upgrades from foreign origins", async () => {
    const login = await t.lorz.app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: ORIGIN,
      payload: { email: "alice-ws@example.com", password: alice.password },
    });
    const cookie = ([] as string[])
      .concat(login.headers["set-cookie"] as string[])
      .map((c) => c.split(";")[0])
      .join("; ");
    await expect(client({ cookie, origin: "https://evil.example" })).rejects.toThrow("HTTP 403");
    const ok = await client({ cookie, origin: "http://localhost:3000" });
    expect((await ok.waitFor((m) => m.type === "welcome")).principal).toBe("user");
  });
});

describe("realtime over WebSocket (supabase-js)", () => {
  const sb = () => createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const subscribed = (ch: ReturnType<ReturnType<typeof sb>["channel"]>) =>
    new Promise<string>((res) => ch.subscribe((status) => status !== "CLOSED" && res(status)));

  it("broadcasts and syncs presence between supabase-js clients", async () => {
    const c1 = sb();
    const c2 = sb();
    const got: unknown[] = [];
    const r1 = c1.channel("room-1", { config: { presence: { key: "u1" } } });
    const r2 = c2
      .channel("room-1", { config: { presence: { key: "u2" } } })
      .on("broadcast", { event: "move" }, (m) => got.push(m.payload));
    expect(await subscribed(r1)).toBe("SUBSCRIBED");
    expect(await subscribed(r2)).toBe("SUBSCRIBED");
    expect(await r1.send({ type: "broadcast", event: "move", payload: { x: 3 } })).toBe("ok");
    await sleep(150);
    expect(got).toEqual([{ x: 3 }]);

    await r1.track({ name: "Ann" });
    await r2.track({ name: "Bo" });
    await sleep(200);
    const state = r2.presenceState() as Record<string, { name: string }[]>;
    expect(Object.keys(state).sort()).toEqual(["u1", "u2"]);
    expect(state.u1?.[0]?.name).toBe("Ann");
    await c1.removeAllChannels();
    await sleep(200);
    expect(Object.keys(r2.presenceState())).toEqual(["u2"]);
    await c2.removeAllChannels();
  });

  it("delivers stored events on private tenant channels to signed-in members", async () => {
    const c = sb();
    const { error } = await c.auth.signInWithPassword({
      email: "alice-ws@example.com",
      password: alice.password,
    });
    expect(error).toBeNull();
    await c.realtime.setAuth();
    const got: { event: string; payload: unknown }[] = [];
    const ch = c
      .channel(`tenant:${tenantId}:orders`, { config: { private: true } })
      .on("broadcast", { event: "shipped" }, (m) => got.push({ event: m.event, payload: m.payload }));
    expect(await subscribed(ch)).toBe("SUBSCRIBED");
    await publish(alice, `tenant:${tenantId}:orders`, "shipped", { id: 42 });
    await sleep(300);
    expect(got).toEqual([{ event: "shipped", payload: { id: 42 } }]);
    await c.removeAllChannels();

    // anonymous clients cannot join private channels; postgres_changes is refused clearly
    const anon = sb();
    expect(await subscribed(anon.channel(`tenant:${tenantId}:orders`, { config: { private: true } }))).toBe(
      "CHANNEL_ERROR",
    );
    const pg = anon
      .channel("db")
      .on("postgres_changes", { event: "*", schema: "public", table: "items" }, () => undefined);
    expect(await subscribed(pg)).toBe("CHANNEL_ERROR");
    await anon.removeAllChannels();
  });
});

describe("realtime over WebSocket (@lorzobase/sdk)", () => {
  const lorz = (token: string | null) =>
    createLorzClient({
      url: base,
      authMode: "token",
      tokenStore: { get: () => token, set: () => undefined },
    });

  it("receives stored events, broadcasts and presence through channels", async () => {
    const a = lorz(alice.token);
    const b = lorz(null);
    const events: unknown[] = [];
    const orders = a.realtime.channel(`tenant:${tenantId}:orders`).on("created", (p) => events.push(p));
    await orders.subscribe();
    await publish(alice, `tenant:${tenantId}:orders`, "created", { id: 100 });

    const got: unknown[] = [];
    let seen: string[] = [];
    const roomA = a.realtime.channel("sdk-room", { presenceKey: "alice" });
    const roomB = b.realtime
      .channel("sdk-room", { presenceKey: "guest" })
      .on("wave", (p) => got.push(p))
      .onPresence((s) => {
        seen = Object.keys(s).sort();
      });
    await roomA.subscribe();
    await roomB.subscribe();
    roomA.track({ name: "Alice" });
    roomB.track({ name: "Guest" });
    roomA.send("wave", { hi: true });
    await sleep(300);
    expect(events).toEqual([{ id: 100 }]);
    expect(got).toEqual([{ hi: true }]);
    expect(seen).toEqual(["alice", "guest"]);

    // anonymous clients cannot join tenant channels
    await expect(b.realtime.channel(`tenant:${tenantId}:orders`).subscribe()).rejects.toThrow(
      "not allowed to join",
    );
    roomA.unsubscribe();
    await sleep(200);
    expect(seen).toEqual(["guest"]);
    a.realtime.disconnect();
    b.realtime.disconnect();
  });
});
