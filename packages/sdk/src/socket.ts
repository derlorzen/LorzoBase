import type { Http } from "./http.js";

/**
 * WebSocket client for /api/v1/realtime/ws: channels with stored events (resumed after
 * reconnects), broadcast and presence over one shared connection.
 */
export type PresenceState = Record<string, Record<string, unknown>[]>;

interface Wire {
  type: string;
  channel?: string;
  [k: string]: unknown;
}

export interface ChannelOptions {
  /** Also receive your own broadcasts. */
  self?: boolean;
  /** Presence key (default: one key per connection). */
  presenceKey?: string;
}

export interface Channel {
  readonly name: string;
  /** Stored events (tenant:/user:/public: channels) and broadcasts; "*" for all. */
  on(event: string, cb: (payload: unknown, meta: { event: string; id?: string }) => void): Channel;
  /** Called with the full presence state on every change. */
  onPresence(cb: (state: PresenceState) => void): Channel;
  onError(cb: (message: string) => void): Channel;
  subscribe(): Promise<void>;
  send(event: string, payload?: unknown): void;
  track(state: Record<string, unknown>): void;
  untrack(): void;
  unsubscribe(): void;
  presenceState(): PresenceState;
}

export class RealtimeSocket {
  private ws: WebSocket | null = null;
  private readonly channels = new Map<string, ChannelImpl>();
  private attempt = 0;
  private closed = false;
  private connecting: Promise<void> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private ref = 0;
  private readonly pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

  constructor(
    private readonly http: Http,
    private readonly WS: typeof WebSocket = globalThis.WebSocket,
  ) {}

  channel(name: string, opts: ChannelOptions = {}): Channel {
    const existing = this.channels.get(name);
    if (existing) return existing;
    const ch = new ChannelImpl(this, name, opts);
    this.channels.set(name, ch);
    return ch;
  }

  /** @internal */
  forget(name: string): void {
    this.channels.delete(name);
    if (!this.channels.size) this.disconnect();
  }

  disconnect(): void {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.ws?.close(1000);
    this.ws = null;
    this.connecting = null;
  }

  /** @internal Sends a message; with `ack`, resolves on the server's ok/error for it. */
  async send(m: Wire, ack = false): Promise<void> {
    await this.connect();
    if (!ack) {
      this.ws?.send(JSON.stringify(m));
      return;
    }
    const ref = ++this.ref;
    const done = new Promise<void>((resolve, reject) => this.pending.set(ref, { resolve, reject }));
    this.ws?.send(JSON.stringify({ ...m, ref }));
    return done;
  }

  private connect(): Promise<void> {
    if (this.ws?.readyState === 1) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.closed = false;
    this.connecting = new Promise<void>((resolve, reject) => {
      const url = new URL("/api/v1/realtime/ws", this.http.o.url);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const ws = new this.WS(url.toString());
      this.ws = ws;
      ws.onopen = () => {
        this.attempt = 0;
        const token =
          this.http.o.apiKey ?? (this.http.o.authMode === "token" ? this.http.o.tokens.get() : null);
        if (token) ws.send(JSON.stringify({ type: "auth", token }));
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => ws.readyState === 1 && ws.send('{"type":"ping"}'), 25_000);
        resolve();
      };
      ws.onerror = () => reject(new Error("realtime connection failed"));
      ws.onmessage = (e) => this.receive(JSON.parse(String(e.data)) as Wire);
      ws.onclose = (e) => {
        clearInterval(this.pingTimer);
        this.connecting = null;
        this.ws = null;
        for (const p of this.pending.values()) p.reject(new Error("connection closed"));
        this.pending.clear();
        if (this.closed || e.code === 4001 || e.code === 1008) {
          for (const ch of this.channels.values()) ch.fail(e.reason || "connection closed");
          return;
        }
        const delay = Math.min(30_000, 500 * 2 ** this.attempt++) * (0.5 + Math.random() / 2);
        setTimeout(() => void this.reconnect(), delay);
      };
    });
    return this.connecting;
  }

  private async reconnect(): Promise<void> {
    if (this.closed || !this.channels.size) return;
    try {
      await this.connect();
      for (const ch of this.channels.values()) await ch.rejoin();
    } catch {
      /* onclose schedules the next attempt */
    }
  }

  private receive(m: Wire): void {
    if ((m.type === "ok" || m.type === "error") && typeof m.ref === "number") {
      const p = this.pending.get(m.ref);
      this.pending.delete(m.ref);
      if (m.type === "ok") p?.resolve();
      else p?.reject(new Error(String(m.message)));
      if (p) return;
    }
    const ch = m.channel ? this.channels.get(m.channel) : undefined;
    ch?.receive(m);
  }
}

class ChannelImpl implements Channel {
  private readonly handlers: {
    event: string;
    cb: (p: unknown, meta: { event: string; id?: string }) => void;
  }[] = [];
  private readonly presenceHandlers: ((s: PresenceState) => void)[] = [];
  private readonly errorHandlers: ((m: string) => void)[] = [];
  private presence: PresenceState = {};
  private lastEventId: string | null = null;
  private tracked: Record<string, unknown> | null = null;
  private joined = false;

  constructor(
    private readonly socket: RealtimeSocket,
    readonly name: string,
    private readonly opts: ChannelOptions,
  ) {}

  on(event: string, cb: (payload: unknown, meta: { event: string; id?: string }) => void): Channel {
    this.handlers.push({ event, cb });
    return this;
  }
  onPresence(cb: (state: PresenceState) => void): Channel {
    this.presenceHandlers.push(cb);
    return this;
  }
  onError(cb: (message: string) => void): Channel {
    this.errorHandlers.push(cb);
    return this;
  }
  presenceState(): PresenceState {
    return this.presence;
  }

  async subscribe(): Promise<void> {
    await this.socket.send(
      {
        type: "join",
        channel: this.name,
        self: this.opts.self === true,
        ...(this.lastEventId ? { lastEventId: this.lastEventId } : {}),
      },
      true,
    );
    this.joined = true;
    if (this.tracked) this.track(this.tracked);
  }

  /** @internal */
  async rejoin(): Promise<void> {
    if (!this.joined) return;
    this.presence = {};
    await this.subscribe().catch((e: Error) => this.fail(e.message));
  }

  /** @internal */
  fail(message: string): void {
    for (const h of this.errorHandlers) h(message);
  }

  send(event: string, payload?: unknown): void {
    void this.socket.send({ type: "broadcast", channel: this.name, event, payload: payload ?? null });
  }
  track(state: Record<string, unknown>): void {
    this.tracked = state;
    void this.socket.send({
      type: "track",
      channel: this.name,
      state,
      ...(this.opts.presenceKey ? { key: this.opts.presenceKey } : {}),
    });
  }
  untrack(): void {
    this.tracked = null;
    void this.socket.send({ type: "untrack", channel: this.name });
  }
  unsubscribe(): void {
    this.joined = false;
    void this.socket.send({ type: "leave", channel: this.name }).catch(() => undefined);
    this.socket.forget(this.name);
  }

  /** @internal */
  receive(m: Wire): void {
    switch (m.type) {
      case "event":
        this.lastEventId = String(m.id);
        this.emit(String(m.event), m.payload, String(m.id));
        return;
      case "broadcast":
        this.emit(String(m.event), m.payload);
        return;
      case "presence_state":
        this.presence = toState(m.state as Record<string, { metas: Record<string, unknown>[] }>);
        this.emitPresence();
        return;
      case "presence_diff": {
        const leaves = m.leaves as Record<string, { metas: { phx_ref: string }[] }>;
        const joins = m.joins as Record<string, { metas: Record<string, unknown>[] }>;
        for (const [k, v] of Object.entries(leaves)) {
          const refs = new Set(v.metas.map((x) => x.phx_ref));
          const rest = (this.presence[k] ?? []).filter((x) => !refs.has(x.phx_ref as string));
          if (rest.length) this.presence[k] = rest;
          else delete this.presence[k];
        }
        for (const [k, v] of Object.entries(joins))
          this.presence[k] = [...(this.presence[k] ?? []), ...v.metas];
        this.emitPresence();
        return;
      }
      case "left":
      case "error":
        this.fail(String(m.reason ?? m.message));
        return;
    }
  }

  private emit(event: string, payload: unknown, id?: string): void {
    for (const h of this.handlers)
      if (h.event === "*" || h.event === event) h.cb(payload, { event, ...(id ? { id } : {}) });
  }
  private emitPresence(): void {
    for (const h of this.presenceHandlers) h(this.presence);
  }
}

function toState(s: Record<string, { metas: Record<string, unknown>[] }>): PresenceState {
  return Object.fromEntries(Object.entries(s ?? {}).map(([k, v]) => [k, [...v.metas]]));
}
