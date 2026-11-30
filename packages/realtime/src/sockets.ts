import type { WebSocket } from "@fastify/websocket";
import { ANONYMOUS, type Logger, type Principal } from "@lorzobase/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { isValidChannel, type RealtimeEvent, type RealtimeHub, type Subscriber } from "./hub";
import type { PresenceMap, RoomMember, Rooms } from "./rooms";

/**
 * WebSocket transport for realtime, in two dialects on one engine:
 *
 *  - native  `/api/v1/realtime/ws` – small JSON protocol for @lorzobase/sdk: stored events
 *    (outbox, resumable via lastEventId), broadcast and presence.
 *  - Supabase `/realtime/v1/websocket` – Phoenix protocol (vsn 2.0.0 and 1.0.0) as spoken by
 *    supabase-js `channel()`: broadcast, presence, access_token refresh, heartbeat. Stored
 *    events of `tenant:` / `user:` / `public:` channels arrive as broadcast messages.
 *    `postgres_changes` with the opt-in module supabase-db (rows re-read per subscriber with RLS).
 *
 * Channels: names in the LorzoBase scheme (`tenant:<id>:…`, `user:<id>:…`, `public:…`) are
 * authorized like SSE (receive: realtime.subscribe / own user; send: data.write / own user /
 * signed in). Any other name is an open room for broadcast and presence – like a public
 * Supabase channel – unless REALTIME_OPEN_CHANNELS=false. `private: true` (Supabase) only
 * accepts scheme names.
 *
 * Security: cookie-authenticated upgrades must come from a trusted Origin (no cross-site
 * WebSocket hijacking); tokens travel in messages, not URLs; message size, rate and the
 * number of channels per connection are limited; access is re-checked every minute.
 */
export interface SocketDeps {
  hub: RealtimeHub;
  rooms: Rooms;
  logger: Logger;
  /** Resolves a bearer credential (session token, JWT, API key, publishable key). */
  resolveToken: (token: string) => Promise<Principal | null>;
  publishableKey: string | undefined;
  trustedOrigins: string[];
  /** Whether the request was authenticated by a session cookie (needs a trusted Origin). */
  isCookieAuth: (req: FastifyRequest) => boolean;
  openChannels: boolean;
  maxChannelsPerConnection?: number;
  maxMessagesPerSecond?: number;
  /** Supabase `postgres_changes` (module supabase-db); without it such joins are rejected. */
  postgresChanges?: PostgresChangesProvider | null;
}

/** Narrow interface of the postgres_changes provider (implemented in @lorzobase/supabase-db). */
export interface PostgresChangesProvider {
  subscribe(
    principal: () => Principal,
    bindings: {
      event: "*" | "INSERT" | "UPDATE" | "DELETE";
      schema: string;
      table?: string;
      filter?: string;
    }[],
    deliver: (payload: unknown, ids: number[]) => void,
  ): { ids: number[]; close(): void };
}

const OPEN_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_FRAME = 256 * 1024;

type Kind = "stored" | "open";
function classify(topic: string, openChannels: boolean): Kind | null {
  if (isValidChannel(topic)) return "stored";
  if (openChannels && OPEN_RE.test(topic) && !/^(tenant|user|public):/.test(topic)) return "open";
  return null;
}

/** Shared per-connection state: identity, joined channels, limits. */
class Conn implements RoomMember {
  private static next = 1;
  readonly id = Conn.next++;
  principal: Principal;
  token: string | null = null;
  readonly joined = new Map<string, { kind: Kind; sub: Subscriber | null; joinRef: string | null }>();
  private window = { start: Date.now(), count: 0 };
  onBroadcast: RoomMember["onBroadcast"] = () => undefined;
  onPresenceDiff: RoomMember["onPresenceDiff"] = () => undefined;
  /** Called when access to a joined channel was revoked. */
  onLost: (topic: string) => void = () => undefined;

  constructor(
    readonly ws: WebSocket,
    principal: Principal,
    private readonly deps: SocketDeps,
  ) {
    this.principal = principal;
  }

  send(data: unknown): void {
    if (this.ws.readyState === this.ws.OPEN)
      this.ws.send(typeof data === "string" ? data : JSON.stringify(data));
  }

  private queue: Promise<void> = Promise.resolve();

  /** Rate-limited, strictly sequential message handling for this connection. */
  onMessage(socket: WebSocket, handle: (raw: Buffer, isBinary: boolean) => Promise<unknown>): void {
    socket.on("message", (raw, isBinary) => {
      if (!this.allow()) return socket.close(1008, "rate limit");
      const data = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]);
      this.queue = this.queue
        .then(() => handle(data, isBinary))
        .then(
          () => undefined,
          (err) => this.deps.logger.warn({ err }, "realtime message failed"),
        );
    });
  }

  /** Simple per-second message budget; abusive clients are disconnected. */
  allow(): boolean {
    const now = Date.now();
    if (now - this.window.start >= 1000) this.window = { start: now, count: 0 };
    return ++this.window.count <= (this.deps.maxMessagesPerSecond ?? 50);
  }

  async authenticate(token: string): Promise<boolean> {
    const p = await this.deps.resolveToken(token);
    if (!p) return false;
    this.principal = p;
    this.token = token;
    return true;
  }

  async canReceive(topic: string, kind: Kind): Promise<boolean> {
    if (kind === "open") return true;
    if (!topic.startsWith("public:") && this.principal.type === "anonymous") return false;
    return (await this.deps.hub.authorize(this.principal, [topic])).length === 0;
  }

  async canSend(topic: string, kind: Kind): Promise<boolean> {
    if (kind === "open") return true;
    return this.deps.hub.canPublish(this.principal, topic);
  }

  /** Joins a channel: room membership plus, for stored channels, the outbox subscription. */
  async join(
    topic: string,
    kind: Kind,
    opts: { self: boolean; lastEventId: bigint | null; joinRef: string | null },
    deliver: (e: RealtimeEvent) => void,
  ): Promise<void> {
    this.leave(topic);
    if (this.joined.size >= (this.deps.maxChannelsPerConnection ?? 100)) throw new Error("too many channels");
    let sub: Subscriber | null = null;
    if (kind === "stored") {
      sub = this.deps.hub.add(this.principal, [topic], deliver, () => this.leave(topic), opts.lastEventId);
      if (opts.lastEventId !== null) await this.deps.hub.replay(sub);
    }
    this.joined.set(topic, { kind, sub, joinRef: opts.joinRef });
    this.deps.rooms.join(topic, this, { self: opts.self });
  }

  leave(topic: string): void {
    const j = this.joined.get(topic);
    if (!j) return;
    this.joined.delete(topic);
    if (j.sub) this.deps.hub.remove(j.sub);
    this.deps.rooms.leave(topic, this);
  }

  close(): void {
    for (const topic of [...this.joined.keys()]) this.leave(topic);
  }

  /** Re-checks identity and channel access (revoked sessions, removed memberships). */
  async recheck(onLost: (topic: string) => void): Promise<boolean> {
    if (this.token && !(await this.deps.resolveToken(this.token))) return false;
    for (const [topic, j] of [...this.joined]) {
      if (!(await this.canReceive(topic, j.kind))) {
        this.leave(topic);
        onLost(topic);
      }
    }
    return true;
  }
}

function originAllowed(req: FastifyRequest, trusted: string[]): boolean {
  const origin = req.headers.origin;
  return typeof origin === "string" && trusted.includes(origin);
}

export function registerRealtimeSockets(app: FastifyInstance, deps: SocketDeps): void {
  const conns = new Set<Conn>();
  const timer = setInterval(() => {
    for (const c of conns) {
      void c
        .recheck((topic) => c.onLost(topic))
        .then((ok) => {
          if (!ok) c.ws.close(4001, "credentials expired");
        })
        .catch(() => undefined);
    }
  }, 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    for (const c of conns) c.ws.close(1001, "server shutdown");
  });

  // Cross-site WebSocket hijacking: browsers send cookies with cross-origin upgrades.
  const guard = async (req: FastifyRequest, reply: import("fastify").FastifyReply) => {
    if (deps.isCookieAuth(req) && !originAllowed(req, deps.trustedOrigins)) {
      return reply.status(403).send({ error: { code: "FORBIDDEN", message: "origin not allowed" } });
    }
  };

  const setup = (socket: WebSocket, req: FastifyRequest) => {
    const conn = new Conn(socket, req.principal ?? ANONYMOUS, deps) as Conn & {
      onLost?: (t: string) => void;
    };
    conns.add(conn);
    socket.on("close", () => {
      conns.delete(conn);
      conn.close();
    });
    socket.on("error", () => socket.terminate());
    return conn;
  };

  app.register(async (scope) => {
    await scope.register(import("@fastify/websocket"), { options: { maxPayload: MAX_FRAME } });

    /* -------------------------------------------------------------- native */
    scope.get(
      "/api/v1/realtime/ws",
      { websocket: true, preValidation: guard, schema: { hide: true } },
      (socket, req) => {
        const conn = setup(socket, req);
        conn.onBroadcast = (channel, event, payload) =>
          conn.send({ type: "broadcast", channel, event, payload });
        conn.onPresenceDiff = (channel, joins, leaves) =>
          conn.send({ type: "presence_diff", channel, joins, leaves });
        conn.onLost = (channel) => conn.send({ type: "left", channel, reason: "access revoked" });
        const err = (message: string, extra: Record<string, unknown> = {}) =>
          conn.send({ type: "error", message, ...extra });

        // Messages of one connection are handled strictly in order (e.g. auth before join).
        conn.onMessage(socket, async (raw, isBinary) => {
          if (isBinary) return err("binary frames are not supported");
          let m: Record<string, unknown>;
          try {
            m = JSON.parse(raw.toString());
          } catch {
            return err("invalid JSON");
          }
          const channel = typeof m.channel === "string" ? m.channel : "";
          const ref = typeof m.ref === "string" || typeof m.ref === "number" ? m.ref : undefined;
          const ok = (extra: Record<string, unknown> = {}) =>
            conn.send({ type: "ok", ...(ref !== undefined ? { ref } : {}), ...extra });
          try {
            switch (m.type) {
              case "ping":
                return conn.send({ type: "pong" });
              case "auth": {
                if (typeof m.token !== "string" || !(await conn.authenticate(m.token))) {
                  err("invalid credentials");
                  return socket.close(4001, "invalid credentials");
                }
                return ok({ principal: conn.principal.type });
              }
              case "join": {
                const kind = classify(channel, deps.openChannels);
                if (!kind) return err("invalid channel", { channel, ref });
                if (!(await conn.canReceive(channel, kind)))
                  return err("not allowed to join", { channel, ref });
                const last =
                  typeof m.lastEventId === "string" && /^\d{1,19}$/.test(m.lastEventId)
                    ? BigInt(m.lastEventId)
                    : null;
                await conn.join(
                  channel,
                  kind,
                  { self: m.self === true, lastEventId: last, joinRef: null },
                  (e) =>
                    conn.send({
                      type: "event",
                      channel: e.channel,
                      id: e.id,
                      event: e.event,
                      payload: e.payload,
                      createdAt: e.createdAt,
                    }),
                );
                ok({ channel });
                return conn.send({ type: "presence_state", channel, state: deps.rooms.state(channel) });
              }
              case "leave":
                conn.leave(channel);
                return ok({ channel });
              case "broadcast":
              case "track": {
                const j = conn.joined.get(channel);
                if (!j) return err("join the channel first", { channel, ref });
                if (!(await conn.canSend(channel, j.kind)))
                  return err("not allowed to send", { channel, ref });
                if (m.type === "broadcast") {
                  if (typeof m.event !== "string" || !/^[A-Za-z0-9_.:-]{1,80}$/.test(m.event))
                    return err("invalid event", { ref });
                  if (!deps.rooms.fits(m.payload)) return err("payload too large", { ref });
                  deps.rooms.broadcast(channel, m.event, m.payload ?? null, conn);
                } else {
                  const state = (m.state && typeof m.state === "object" ? m.state : {}) as Record<
                    string,
                    unknown
                  >;
                  if (!deps.rooms.fits(state, deps.rooms.limits.maxPresenceBytes))
                    return err("presence state too large", { ref });
                  deps.rooms.track(channel, conn, presenceKey(conn, m.key), state);
                }
                return ok();
              }
              case "untrack":
                deps.rooms.untrack(channel, conn);
                return ok();
              default:
                return err("unknown message type", { ref });
            }
          } catch (e) {
            return err((e as Error).message, { ref });
          }
        });
        conn.send({ type: "welcome", principal: conn.principal.type });
      },
    );

    /* -------------------------------------------------------------- Supabase (Phoenix) */
    scope.get(
      "/realtime/v1/websocket",
      { websocket: true, preValidation: guard, schema: { hide: true } },
      async (socket, req) => {
        const q = req.query as { apikey?: string; vsn?: string };
        const conn = setup(socket, req);
        const v1 = q.vsn === "1.0.0";
        // Supabase requires the project key on the socket URL: the publishable key (anon) or a credential.
        if (q.apikey && q.apikey !== deps.publishableKey && !(await conn.authenticate(q.apikey))) {
          return socket.close(4001, "invalid apikey");
        }
        const out = (
          joinRef: string | null,
          ref: string | null,
          topic: string,
          event: string,
          payload: unknown,
        ) =>
          conn.send(
            v1 ? { join_ref: joinRef, ref, topic, event, payload } : [joinRef, ref, topic, event, payload],
          );
        const reply = (
          m: { join_ref: string | null; ref: string | null; topic: string },
          status: "ok" | "error",
          response: unknown = {},
        ) => {
          if (m.ref !== null && m.ref !== undefined)
            out(m.join_ref, m.ref, m.topic, "phx_reply", { status, response });
        };
        const name = (topic: string) => (topic.startsWith("realtime:") ? topic.slice(9) : topic);
        const configs = new Map<string, { presenceKey: string; ack: boolean }>();
        const changes = new Map<string, { close(): void }>();
        const closeChanges = (channel: string) => {
          changes.get(channel)?.close();
          changes.delete(channel);
        };
        socket.on("close", () => {
          for (const c of changes.values()) c.close();
          changes.clear();
        });
        conn.onBroadcast = (channel, event, payload) =>
          out(null, null, `realtime:${channel}`, "broadcast", { type: "broadcast", event, payload });
        conn.onPresenceDiff = (channel, joins, leaves) =>
          out(conn.joined.get(channel)?.joinRef ?? null, null, `realtime:${channel}`, "presence_diff", {
            joins,
            leaves,
          });
        conn.onLost = (channel) =>
          out(null, null, `realtime:${channel}`, "system", {
            status: "error",
            message: "access revoked",
            extension: "system",
          });

        conn.onMessage(socket, async (raw, isBinary) => {
          let m: {
            join_ref: string | null;
            ref: string | null;
            topic: string;
            event: string;
            payload: Record<string, unknown>;
          };
          try {
            m = isBinary ? decodeBinaryPush(raw) : decodeText(raw.toString(), v1);
          } catch {
            return socket.close(1003, "invalid message");
          }
          try {
            if (m.topic === "phoenix" && m.event === "heartbeat") return reply(m, "ok");
            const channel = name(m.topic);
            switch (m.event) {
              case "phx_join": {
                const p = m.payload ?? {};
                const config = (p.config ?? {}) as {
                  broadcast?: { self?: boolean; ack?: boolean };
                  presence?: { key?: string };
                  postgres_changes?: unknown[];
                  private?: boolean;
                };
                if (typeof p.access_token === "string" && p.access_token !== deps.publishableKey) {
                  if (!(await conn.authenticate(p.access_token)))
                    return reply(m, "error", { reason: "Invalid token" });
                }
                const bindings = Array.isArray(config.postgres_changes) ? config.postgres_changes : [];
                if (bindings.length && !deps.postgresChanges) {
                  return reply(m, "error", {
                    reason:
                      "postgres_changes needs the module supabase-db (LORZ_MODULES); alternatively use row change events (lorz.realtime_row_change) on tenant channels",
                  });
                }
                const kind = config.private
                  ? isValidChannel(channel)
                    ? "stored"
                    : null
                  : classify(channel, deps.openChannels);
                if (!kind || !(await conn.canReceive(channel, kind)))
                  return reply(m, "error", { reason: "Unauthorized" });
                closeChanges(channel);
                let changeIds: number[] = [];
                if (bindings.length && deps.postgresChanges) {
                  // Rows are re-read with the subscriber's current identity (RLS), as in Supabase.
                  const sub = deps.postgresChanges.subscribe(
                    () => conn.principal,
                    bindings as Parameters<PostgresChangesProvider["subscribe"]>[1],
                    (data, ids) => out(null, null, m.topic, "postgres_changes", { ids, data }),
                  );
                  changes.set(channel, sub);
                  changeIds = sub.ids;
                }
                await conn.join(
                  channel,
                  kind,
                  { self: config.broadcast?.self === true, lastEventId: null, joinRef: m.join_ref },
                  (e) =>
                    out(null, null, m.topic, "broadcast", {
                      type: "broadcast",
                      event: e.event,
                      payload: e.payload,
                      id: e.id,
                    }),
                );
                configs.set(channel, {
                  presenceKey: config.presence?.key || "",
                  ack: config.broadcast?.ack === true,
                });
                reply(m, "ok", {
                  postgres_changes: (bindings as Record<string, unknown>[]).map((b, i) => ({
                    ...b,
                    id: changeIds[i],
                  })),
                });
                if (changeIds.length)
                  out(m.join_ref, null, m.topic, "system", {
                    status: "ok",
                    message: "Subscribed to PostgreSQL",
                    extension: "postgres_changes",
                    channel,
                  });
                return out(m.join_ref, null, m.topic, "presence_state", deps.rooms.state(channel));
              }
              case "phx_leave":
                conn.leave(channel);
                configs.delete(channel);
                closeChanges(channel);
                return reply(m, "ok");
              case "access_token": {
                const t = m.payload?.access_token;
                if (typeof t === "string" && t !== deps.publishableKey && !(await conn.authenticate(t))) {
                  return socket.close(4001, "invalid token");
                }
                return reply(m, "ok");
              }
              case "broadcast": {
                const j = conn.joined.get(channel);
                const b = m.payload as { event?: unknown; payload?: unknown };
                if (!j || typeof b.event !== "string") return reply(m, "error", { reason: "join first" });
                if (!(await conn.canSend(channel, j.kind)))
                  return reply(m, "error", { reason: "Unauthorized" });
                if (!deps.rooms.fits(b.payload)) return reply(m, "error", { reason: "payload too large" });
                deps.rooms.broadcast(channel, b.event, b.payload ?? null, conn);
                return reply(m, "ok");
              }
              case "presence": {
                const j = conn.joined.get(channel);
                const pr = m.payload as { event?: string; payload?: Record<string, unknown> };
                if (!j) return reply(m, "error", { reason: "join first" });
                if (pr.event === "untrack") {
                  deps.rooms.untrack(channel, conn);
                  return reply(m, "ok");
                }
                if (!(await conn.canSend(channel, j.kind)))
                  return reply(m, "error", { reason: "Unauthorized" });
                const state = pr.payload ?? {};
                if (!deps.rooms.fits(state, deps.rooms.limits.maxPresenceBytes))
                  return reply(m, "error", { reason: "presence state too large" });
                deps.rooms.track(channel, conn, presenceKey(conn, configs.get(channel)?.presenceKey), state);
                return reply(m, "ok");
              }
              default:
                return reply(m, "error", { reason: `unsupported event ${m.event}` });
            }
          } catch (e) {
            return reply(m, "error", { reason: (e as Error).message });
          }
        });
      },
    );
  });
}

/** Presence key: the client's choice (sanitised) or a stable id for the connection. */
function presenceKey(conn: Conn, wanted: unknown): string {
  if (typeof wanted === "string" && /^[A-Za-z0-9_.:@-]{1,100}$/.test(wanted)) return wanted;
  return `c${conn.id}`;
}

function decodeText(raw: string, v1: boolean) {
  const j = JSON.parse(raw) as unknown;
  if (v1) {
    const o = j as {
      join_ref?: string | null;
      ref?: string | null;
      topic: string;
      event: string;
      payload: Record<string, unknown>;
    };
    if (typeof o.topic !== "string" || typeof o.event !== "string") throw new Error("invalid");
    return {
      join_ref: o.join_ref ?? null,
      ref: o.ref ?? null,
      topic: o.topic,
      event: o.event,
      payload: o.payload ?? {},
    };
  }
  if (!Array.isArray(j) || j.length !== 5 || typeof j[2] !== "string" || typeof j[3] !== "string")
    throw new Error("invalid");
  return {
    join_ref: (j[0] as string | null) ?? null,
    ref: (j[1] as string | null) ?? null,
    topic: j[2],
    event: j[3],
    payload: (j[4] ?? {}) as Record<string, unknown>,
  };
}

/**
 * Binary "user broadcast push" of realtime-js (vsn 2.0.0): kind 3, lengths of join_ref, ref,
 * topic, event and metadata, payload encoding (0 binary, 1 JSON), then the fields and payload.
 */
function decodeBinaryPush(buf: Buffer) {
  if (buf.length < 7 || buf[0] !== 3) throw new Error("unsupported binary message");
  const [jl, rl, tl, el, ml, enc] = [buf[1], buf[2], buf[3], buf[4], buf[5], buf[6]] as number[];
  let o = 7;
  const take = (n: number) => {
    const s = buf.subarray(o, o + n).toString("utf8");
    o += n;
    return s;
  };
  const joinRef = take(jl as number);
  const ref = take(rl as number);
  const topic = take(tl as number);
  const event = take(el as number);
  take(ml as number); // metadata (not needed)
  const body = buf.subarray(o);
  if (enc !== 1) throw new Error("binary broadcast payloads are not supported");
  return {
    join_ref: joinRef || null,
    ref: ref || null,
    topic,
    event: "broadcast",
    payload: { type: "broadcast", event, payload: JSON.parse(body.toString("utf8") || "null") } as Record<
      string,
      unknown
    >,
  };
}

export type { PresenceMap };
