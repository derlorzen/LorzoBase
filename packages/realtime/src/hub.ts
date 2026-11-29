import type { Logger, Principal } from "@lorzobase/core";
import { withContext } from "@lorzobase/database";
import type pg from "pg";

export interface RealtimeEvent {
  id: string;
  channel: string;
  event: string;
  payload: unknown;
  createdAt: string;
}

export interface Subscriber {
  id: number;
  principal: Principal;
  channels: Set<string>;
  /** Highest event id delivered; guarantees in-order, exactly-once delivery per stream. */
  cursor: bigint;
  /** While replaying, live events are buffered to keep ordering. */
  buffer: RealtimeEvent[] | null;
  send(e: RealtimeEvent): void;
  close(reason: string): void;
}

export interface HubSettings {
  maxConnections: number;
  maxPerPrincipal: number;
  /** Re-check channel authorization this often (membership changes, revoked sessions). */
  reauthorizeMs: number;
  /** Safety poll in case a NOTIFY was missed (e.g. during reconnect). */
  pollMs: number;
}

const CHANNEL_RE = /^(tenant:[0-9a-f-]{36}|user:[0-9a-f-]{36}|public):[a-z0-9_.:-]{1,120}$/;

export function isValidChannel(c: string): boolean {
  return CHANNEL_RE.test(c);
}

/**
 * Fan-out hub. One dedicated LISTEN connection per process (never through a transaction
 * pooler), events are read from the outbox in id order and pushed to matching subscribers.
 */
export class RealtimeHub {
  private readonly subs = new Map<number, Subscriber>();
  private nextId = 1;
  private lastId = 0n;
  private listener: pg.Client | null = null;
  private timers: NodeJS.Timeout[] = [];
  private draining = false;
  private stopped = false;
  /** Receives broadcasts of other instances (channel lorz_broadcast). */
  onBroadcast: ((payload: string) => void) | null = null;

  constructor(
    private readonly listenUrl: () => pg.Client,
    private readonly service: pg.Pool,
    private readonly api: pg.Pool,
    private readonly s: HubSettings,
    private readonly logger: Logger,
  ) {}

  get apiPool(): pg.Pool {
    return this.api;
  }

  get connections(): number {
    return this.subs.size;
  }

  async start(): Promise<void> {
    const { rows } = await this.service.query<{ id: string | null }>(
      "select max(id) as id from lorz.realtime_events",
    );
    this.lastId = BigInt(rows[0]?.id ?? 0);
    await this.connectListener();
    this.timers.push(setInterval(() => void this.drain(), this.s.pollMs).unref());
    this.timers.push(setInterval(() => void this.reauthorizeAll(), this.s.reauthorizeMs).unref());
  }

  private reconnectAttempts = 0;

  /** Reconnects with backoff (1 s … 10 s) until the database is back – never gives up. */
  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(10_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 4));
    this.reconnectAttempts++;
    setTimeout(() => void this.connectListener(), delay).unref();
  }

  private async connectListener(): Promise<void> {
    if (this.stopped) return;
    const client = this.listenUrl();
    let lost = false;
    const onLost = (err: Error) => {
      if (lost) return;
      lost = true;
      if (this.stopped) return; // regular shutdown
      this.logger.warn({ err: err.message }, "realtime listener lost, reconnecting");
      if (this.listener === client) this.listener = null;
      client.end().catch(() => undefined);
      this.scheduleReconnect();
    };
    client.on("notification", (n) => {
      if (n.channel === "lorz_broadcast") {
        if (n.payload) this.onBroadcast?.(n.payload);
      } else void this.drain();
    });
    client.on("error", onLost);
    client.on("end", () => onLost(new Error("connection ended")));
    try {
      await client.connect();
      await client.query("listen lorz_realtime");
      await client.query("listen lorz_broadcast");
    } catch (err) {
      onLost(err as Error);
      return;
    }
    if (this.stopped) {
      lost = true;
      await client.end().catch(() => undefined);
      return;
    }
    this.listener = client;
    if (this.reconnectAttempts) this.logger.info("realtime listener reconnected");
    this.reconnectAttempts = 0;
    void this.drain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    for (const s of this.subs.values()) s.close("server shutdown");
    this.subs.clear();
    await this.listener?.end().catch(() => undefined);
  }

  /** Checks whether `principal` may receive events on `channel`. */
  async authorize(principal: Principal, channels: string[]): Promise<string[]> {
    const denied: string[] = [];
    const tenants = new Set<string>();
    for (const c of channels) {
      if (!isValidChannel(c)) {
        denied.push(c);
        continue;
      }
      if (c.startsWith("public:")) continue;
      if (c.startsWith("user:")) {
        if (principal.type !== "user" || c.slice(5, 41) !== principal.userId) denied.push(c);
        continue;
      }
      tenants.add(c.slice(7, 43));
    }
    if (tenants.size) {
      if (principal.type === "anonymous") {
        for (const c of channels) if (c.startsWith("tenant:")) denied.push(c);
      } else {
        const allowed = await withContext(this.api, { principal }, async (db) => {
          const { rows } = await db.query<{ t: string; ok: boolean }>(
            "select t::text, lorz.has_permission(t, 'realtime.subscribe') as ok from unnest($1::uuid[]) t",
            [[...tenants]],
          );
          return new Set(rows.filter((r) => r.ok).map((r) => r.t));
        });
        for (const c of channels) if (c.startsWith("tenant:") && !allowed.has(c.slice(7, 43))) denied.push(c);
      }
    }
    return denied;
  }

  add(
    principal: Principal,
    channels: string[],
    send: Subscriber["send"],
    close: Subscriber["close"],
    afterId: bigint | null = null,
  ): Subscriber {
    if (this.subs.size >= this.s.maxConnections) throw new Error("too many realtime connections");
    const key = principalKey(principal);
    let mine = 0;
    for (const s of this.subs.values()) if (principalKey(s.principal) === key) mine++;
    if (key !== "anonymous" && mine >= this.s.maxPerPrincipal)
      throw new Error("too many realtime connections for this identity");
    const sub: Subscriber = {
      id: this.nextId++,
      principal,
      channels: new Set(channels),
      cursor: afterId ?? this.lastId,
      buffer: afterId === null ? null : [],
      send,
      close,
    };
    this.subs.set(sub.id, sub);
    return sub;
  }

  remove(sub: Subscriber): void {
    this.subs.delete(sub.id);
  }

  private deliver(sub: Subscriber, e: RealtimeEvent): void {
    const id = BigInt(e.id);
    if (id <= sub.cursor) return;
    if (sub.buffer) {
      sub.buffer.push(e);
      return;
    }
    sub.cursor = id;
    sub.send(e);
  }

  /** Replays stored events after the subscriber cursor (Last-Event-ID), then flushes buffered live events. */
  async replay(sub: Subscriber, limit = 1000): Promise<void> {
    try {
      const { rows } = await this.service.query<{
        id: string;
        channel: string;
        event: string;
        payload: unknown;
        created_at: Date;
      }>(
        "select id, channel, event, payload, created_at from lorz.realtime_events where id > $1 and channel = any($2) order by id limit $3",
        [sub.cursor.toString(), [...sub.channels], limit],
      );
      const buffered = sub.buffer ?? [];
      sub.buffer = null;
      for (const r of rows)
        this.deliver(sub, {
          id: r.id,
          channel: r.channel,
          event: r.event,
          payload: r.payload,
          createdAt: r.created_at.toISOString(),
        });
      for (const e of buffered) this.deliver(sub, e);
    } finally {
      sub.buffer = null;
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const { rows } = await this.service.query<{
          id: string;
          channel: string;
          event: string;
          payload: unknown;
          created_at: Date;
        }>(
          "select id, channel, event, payload, created_at from lorz.realtime_events where id > $1 order by id limit 500",
          [this.lastId.toString()],
        );
        for (const r of rows) {
          this.lastId = BigInt(r.id);
          const e = {
            id: r.id,
            channel: r.channel,
            event: r.event,
            payload: r.payload,
            createdAt: r.created_at.toISOString(),
          };
          for (const s of this.subs.values()) if (s.channels.has(r.channel)) this.deliver(s, e);
        }
        if (rows.length < 500) break;
      }
    } catch (err) {
      this.logger.error({ err }, "realtime drain failed");
    } finally {
      this.draining = false;
    }
  }

  private async reauthorizeAll(): Promise<void> {
    for (const s of [...this.subs.values()]) {
      try {
        const denied = await this.authorize(s.principal, [...s.channels]);
        if (denied.length) s.close("access revoked");
      } catch (err) {
        this.logger.warn({ err }, "realtime reauthorization failed");
      }
    }
  }

  async publish(channel: string, event: string, payload: unknown): Promise<string> {
    if (!isValidChannel(channel)) throw new Error(`invalid channel "${channel}"`);
    const { rows } = await this.service.query<{ id: string }>(
      "select lorz.realtime_publish($1, $2, $3::jsonb) as id",
      [channel, event, JSON.stringify(payload ?? {})],
    );
    return rows[0]?.id as string;
  }

  /** Sends an ephemeral broadcast to the other instances (not stored). */
  async notifyBroadcast(message: string): Promise<void> {
    await this.service.query("select pg_notify('lorz_broadcast', $1)", [message]);
  }

  /** Whether the principal may send to a stored-event channel (tenant: data.write, user: self, public: signed in). */
  async canPublish(principal: Principal, channel: string): Promise<boolean> {
    if (!isValidChannel(channel)) return false;
    if (principal.type === "anonymous") return false;
    if (channel.startsWith("public:")) return true;
    if (channel.startsWith("user:"))
      return principal.type === "user" && channel.slice(5, 41) === principal.userId;
    const tenant = channel.slice(7, 43);
    return withContext(this.api, { principal }, async (db) => {
      const { rows } = await db.query<{ ok: boolean }>(
        "select lorz.has_permission($1::uuid, 'data.write') as ok",
        [tenant],
      );
      return Boolean(rows[0]?.ok);
    });
  }

  async prune(retentionHours: number): Promise<number> {
    const r = await this.service.query(
      "delete from lorz.realtime_events where created_at < now() - make_interval(hours => $1)",
      [retentionHours],
    );
    return r.rowCount ?? 0;
  }
}

function principalKey(p: Principal): string {
  return p.type === "user" ? `u:${p.userId}` : p.type === "api_key" ? `k:${p.keyId}` : "anonymous";
}
