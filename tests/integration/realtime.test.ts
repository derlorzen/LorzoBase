import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let base: string;
let alice: Awaited<ReturnType<typeof signUpVerified>>;
let bob: Awaited<ReturnType<typeof signUpVerified>>;
let tenantId: string;

interface SseEvent {
  id?: string;
  event?: string;
  data?: unknown;
}

/** Minimal SSE client over fetch (supports Authorization headers, unlike EventSource). */
async function subscribe(url: string, token: string, headers: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, ...headers },
    signal: ctrl.signal,
  });
  const events: SseEvent[] = [];
  const done = (async () => {
    if (!res.body) return;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) return;
        buf += value;
        let i = buf.indexOf("\n\n");
        while (i !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const e: SseEvent = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) e.id = line.slice(4);
            else if (line.startsWith("event: ")) e.event = line.slice(7);
            else if (line.startsWith("data: ")) e.data = JSON.parse(line.slice(6));
          }
          if (e.event) events.push(e);
          i = buf.indexOf("\n\n");
        }
      }
    } catch {
      // aborted
    }
  })();
  return { status: res.status, events, close: () => ctrl.abort(), done };
}

const waitFor = async (pred: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout waiting for realtime event");
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  t = await createTestApp({ start: true });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  const addr = t.lorz.app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  alice = await signUpVerified(t, "alice@example.com");
  bob = await signUpVerified(t, "bob@example.com");
  tenantId = (
    await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/tenants",
      headers: { cookie: alice.cookie, ...ORIGIN },
      payload: { name: "RT", slug: "rt-home" },
    })
  ).json().id;
});
afterAll(async () => {
  await t?.close();
});

describe("realtime", () => {
  it("delivers published tenant events to members via SSE", async () => {
    const ch = `tenant:${tenantId}:inventory`;
    const sub = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(ch)}`,
      alice.token,
    );
    expect(sub.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const pub = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/realtime/publish",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { channel: ch, event: "batch.updated", payload: { id: 42 } },
    });
    expect(pub.statusCode).toBe(201);
    await waitFor(() => sub.events.some((e) => e.event === "batch.updated"));
    expect(sub.events.find((e) => e.event === "batch.updated")?.data).toMatchObject({
      channel: ch,
      payload: { id: 42 },
    });
    sub.close();
  });

  it("forbids subscribing or publishing to foreign tenants and other users", async () => {
    const ch = `tenant:${tenantId}:inventory`;
    const sub = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(ch)}`,
      bob.token,
    );
    expect(sub.status).toBe(403);
    const other = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(`user:${alice.userId}:notifications`)}`,
      bob.token,
    );
    expect(other.status).toBe(403);
    const pub = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/realtime/publish",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { channel: ch, event: "spoof" },
    });
    expect(pub.statusCode).toBe(403);
  });

  it("replays missed events with Last-Event-ID", async () => {
    const ch = `user:${alice.userId}:notifications`;
    const ids: string[] = [];
    for (const n of [1, 2, 3])
      ids.push(
        await (t.lorz.realtime as NonNullable<TestContext["lorz"]["realtime"]>).publish(ch, "notify", { n }),
      );
    const sub = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(ch)}`,
      alice.token,
      { "last-event-id": ids[0] as string },
    );
    await waitFor(() => sub.events.filter((e) => e.event === "notify").length >= 2);
    expect(
      sub.events
        .filter((e) => e.event === "notify")
        .map((e) => (e.data as { payload: { n: number } }).payload.n),
    ).toEqual([2, 3]);
    sub.close();
  });

  it("publishes record changes (ids only) through the row-change trigger", async () => {
    await t.admin.query(`set role ${t.prefix}_owner;
      create table public.notes (id serial primary key, tenant_id uuid not null, body text);
      create trigger notes_rt after insert or update or delete on public.notes for each row execute function lorz.realtime_row_change('tenant_id', 'id');
      reset role;`);
    const ch = `tenant:${tenantId}:table.notes`;
    const sub = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(ch)}`,
      alice.token,
    );
    await new Promise((r) => setTimeout(r, 100));
    await t.admin.query("insert into public.notes (tenant_id, body) values ($1, 'secret body')", [tenantId]);
    await waitFor(() => sub.events.some((e) => e.event === "insert"));
    const e = sub.events.find((x) => x.event === "insert");
    expect(e?.data).toMatchObject({ payload: { table: "notes", id: 1 } });
    expect(JSON.stringify(e)).not.toContain("secret body");
    sub.close();
  });

  it("closes streams when access is revoked", async () => {
    const ch = `tenant:${tenantId}:inventory`;
    const sub = await subscribe(
      `${base}/api/v1/realtime/stream?channel=${encodeURIComponent(ch)}`,
      alice.token,
    );
    await new Promise((r) => setTimeout(r, 100));
    await t.admin.query("update lorz.tenants set status = 'suspended' where id = $1", [tenantId]);
    await (t.lorz.realtime as unknown as { reauthorizeAll(): Promise<void> }).reauthorizeAll();
    await waitFor(() => sub.events.some((e) => e.event === "close"));
    sub.close();
  });
});
