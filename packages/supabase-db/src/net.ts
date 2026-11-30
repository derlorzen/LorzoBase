import type { Logger } from "@lorzobase/core";
import { safeFetch } from "@lorzobase/functions";
import pg from "pg";

export interface NetWorkerOptions {
  /** Pool with access to the net schema (service role). */
  pool: pg.Pool;
  /** Connection string for the dedicated LISTEN connection. */
  listenUrl: string;
  logger: Logger;
  /**
   * Origin of the former Supabase project (e.g. https://abc.supabase.co). Requests to it are
   * sent to `selfUrl` instead – migrated cron jobs keep calling "their" API, now LorzoBase.
   */
  supabaseUrl?: string | undefined;
  /** Where LorzoBase itself answers (loopback in single-process mode). */
  selfUrl: string;
  /** Hosts that may resolve to private addresses (internal services). */
  allowPrivateHosts?: readonly string[];
  /** Parallel requests per instance. */
  concurrency?: number;
  ssl?: pg.ClientConfig["ssl"];
}

interface QueuedRequest {
  id: string;
  method: string;
  url: string;
  headers: Record<string, unknown>;
  body: Buffer | null;
  timeout_milliseconds: number;
}

const BATCH = 50;
const SAFETY_POLL_MS = 30_000;
const RESPONSE_TTL = "6 hours";
const MAX_CONTENT = 1024 * 1024;

/**
 * Sends the requests queued by net.http_* (module supabase-db). Woken by NOTIFY after the
 * enqueuing transaction commits; a slow safety poll catches notifications lost during a
 * reconnect. Claims with FOR UPDATE SKIP LOCKED, so several instances never send a request twice.
 */
export class NetWorker {
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  private stopped = false;
  private lastCleanup = 0;
  private readonly selfHost: string;

  constructor(private readonly opts: NetWorkerOptions) {
    this.selfHost = new URL(opts.selfUrl).hostname;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
    this.timer = setInterval(() => this.kick(), SAFETY_POLL_MS);
    this.timer.unref();
    this.kick();
  }

  private async connect(): Promise<void> {
    const c = new pg.Client({
      connectionString: this.opts.listenUrl,
      application_name: "lorzobase:net",
      ssl: this.opts.ssl,
    });
    c.on("notification", () => this.kick());
    c.on("error", (err) => {
      this.opts.logger.warn({ err: err.message }, "net: listen connection lost, reconnecting");
      this.listener = null;
      if (!this.stopped) setTimeout(() => void this.connect().catch(() => undefined), 2_000).unref();
    });
    await c.connect();
    await c.query("listen lorz_net");
    this.listener = c;
    this.kick(); // requests queued while disconnected
  }

  /** Processes the queue now (coalesces concurrent wake-ups). */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    void this.drain()
      .catch((err: Error) => this.opts.logger.error({ err: err.message }, "net: processing failed"))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Sends everything that is queued; resolves when the queue is empty. */
  async drain(): Promise<number> {
    let total = 0;
    for (;;) {
      const { rows } = await this.opts.pool.query<QueuedRequest>(
        `delete from net.http_request_queue where id in (
           select id from net.http_request_queue order by id for update skip locked limit ${BATCH})
         returning id::text, method, url, headers, body, timeout_milliseconds`,
      );
      if (!rows.length) break;
      total += rows.length;
      const limit = Math.max(1, this.opts.concurrency ?? 8);
      for (let i = 0; i < rows.length; i += limit)
        await Promise.all(rows.slice(i, i + limit).map((r) => this.send(r)));
    }
    if (Date.now() - this.lastCleanup > 600_000) {
      this.lastCleanup = Date.now();
      await this.opts.pool.query(
        `delete from net._http_response where created < now() - interval '${RESPONSE_TTL}'`,
      );
    }
    return total;
  }

  /** Rewrites calls to the former Supabase project to LorzoBase itself. */
  target(url: string): { url: string; internal: boolean } {
    const base = this.opts.supabaseUrl?.replace(/\/+$/, "");
    if (base && (url === base || url.startsWith(`${base}/`)))
      return { url: this.opts.selfUrl.replace(/\/+$/, "") + url.slice(base.length), internal: true };
    return { url, internal: false };
  }

  private async send(r: QueuedRequest): Promise<void> {
    const { url, internal } = this.target(r.url);
    const headers = new Headers();
    for (const [k, v] of Object.entries(r.headers ?? {})) if (v !== null) headers.set(k, String(v));
    let status: number | null = null;
    let contentType: string | null = null;
    let resHeaders: Record<string, string> | null = null;
    let content: string | null = null;
    let timedOut = false;
    let error: string | null = null;
    try {
      const res = await safeFetch(
        url,
        { method: r.method, headers, ...(r.body ? { body: new Uint8Array(r.body) } : {}) },
        {
          timeoutMs: Math.min(Math.max(r.timeout_milliseconds, 100), 120_000),
          allowHosts: internal
            ? [this.selfHost, ...(this.opts.allowPrivateHosts ?? [])]
            : this.opts.allowPrivateHosts,
        },
      );
      status = res.status;
      contentType = res.headers.get("content-type");
      resHeaders = Object.fromEntries(res.headers);
      const text = await res.text();
      content = text.length > MAX_CONTENT ? text.slice(0, MAX_CONTENT) : text;
    } catch (err) {
      const e = err as Error;
      timedOut = e.name === "TimeoutError" || e.name === "AbortError";
      error = timedOut ? `Timeout of ${r.timeout_milliseconds} ms reached` : e.message.slice(0, 500);
    }
    await this.opts.pool.query(
      `insert into net._http_response (id, status_code, content_type, headers, content, timed_out, error_msg)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [r.id, status, contentType, resHeaders ? JSON.stringify(resHeaders) : null, content, timedOut, error],
    );
    if (error) this.opts.logger.warn({ request: r.id, host: safeHost(url), error }, "net: request failed");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const c = this.listener;
    this.listener = null;
    await c?.end().catch(() => undefined);
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}
