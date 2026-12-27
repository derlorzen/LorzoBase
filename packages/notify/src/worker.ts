import type { Logger } from "@lorzobase/core";
import { safeFetch } from "@lorzobase/functions";
import pg from "pg";
import { allowedEndpoint, encryptPayload, type VapidKeys, vapidAuthorization } from "./webpush";

/** Delivery of app mails (implemented by @lorzobase/mail's Mailer.sendMessage). */
export interface MailSender {
  sendMessage(
    m: { to: string; subject: string; text: string; html?: string; replyTo?: string; tag: string },
    final: boolean,
  ): Promise<{ status: "sent" | "suppressed" | "failed"; error?: string }>;
}

export interface NotifyWorkerOptions {
  /** Service pool (outbox, subscriptions, user addresses). */
  pool: pg.Pool;
  /** Connection string for the dedicated LISTEN connection. */
  listenUrl: string;
  logger: Logger;
  mailer: MailSender;
  /** Null: push is not configured (push messages fail with a clear error). */
  vapid: (VapidKeys & { subject: string }) | null;
  pushHosts: readonly string[];
  concurrency?: number;
  maxAttempts?: number;
  retentionDays?: number;
  /** Lease of claimed messages in seconds (default 300); renewed while a delivery is running. */
  leaseSeconds?: number;
  ssl?: pg.ClientConfig["ssl"];
  /** HTTP client for push services (tests); default: safeFetch, which refuses private addresses. */
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

interface OutboxRow {
  id: string;
  channel: "push" | "mail";
  user_id: string | null;
  recipient: string | null;
  payload: Record<string, unknown>;
  options: { ttl?: number; urgency?: string };
  attempts: number;
}

interface Outcome {
  status: "sent" | "failed" | "skipped" | "retry";
  error?: string;
  result?: Record<string, unknown>;
}

const LEASE_SECONDS = 300;
const MAX_SLEEP_MS = 5 * 60_000;

/** 1 min, 4 min, 16 min, ~1 h, ~4 h, then 6 h. */
export const backoffSeconds = (attempt: number) => Math.min(6 * 3600, 60 * 4 ** Math.max(0, attempt - 1));

/**
 * Sends the messages of lorz.notify_outbox. Woken by NOTIFY after a commit; otherwise sleeps
 * until the next scheduled or retried message (at most 5 minutes, which also covers
 * notifications lost during a reconnect).
 *
 * Rows are leased with SKIP LOCKED: only as many as are delivered right away, and the lease is
 * renewed while a delivery is running, so a slow mail server never causes a second delivery.
 * If a process dies after the mail server accepted a message but before that was recorded, the
 * message is sent again (at-least-once).
 */
export class NotifyWorker {
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  private stopped = false;
  private lastCleanup = 0;

  constructor(private readonly opts: NotifyWorkerOptions) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
    this.kick();
  }

  private async connect(): Promise<void> {
    const c = new pg.Client({
      connectionString: this.opts.listenUrl,
      application_name: "lorzobase:notify",
      ssl: this.opts.ssl,
    });
    c.on("notification", () => this.kick());
    c.on("error", (err) => {
      this.opts.logger.warn({ err: err.message }, "notify: listen connection lost, reconnecting");
      this.listener = null;
      if (!this.stopped) setTimeout(() => void this.connect().catch(() => undefined), 2_000).unref();
    });
    await c.connect();
    await c.query("listen lorz_notify");
    this.listener = c;
    this.kick();
  }

  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    void this.drain()
      .catch((err: Error) => this.opts.logger.error({ err: err.message }, "notify: processing failed"))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        } else void this.schedule();
      });
  }

  /** Sleeps until the next due message. */
  private async schedule(): Promise<void> {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    let wait = MAX_SLEEP_MS;
    try {
      const { rows } = await this.opts.pool.query<{ ms: number | null }>(
        `select extract(epoch from (least(
           (select min(next_attempt_at) from lorz.notify_outbox where status = 'pending'),
           (select min(locked_until) from lorz.notify_outbox where status = 'sending')) - now())) * 1000 as ms`,
      );
      const ms = rows[0]?.ms;
      if (ms !== null && ms !== undefined)
        wait = Math.min(MAX_SLEEP_MS, Math.max(50, Math.ceil(Number(ms)) + 20));
    } catch (err) {
      this.opts.logger.warn({ err: (err as Error).message }, "notify: could not compute next run");
    }
    this.timer = setTimeout(() => this.kick(), wait);
    this.timer.unref();
  }

  /** Sends everything that is due; resolves when nothing due is left. */
  async drain(): Promise<number> {
    let total = 0;
    const limit = Math.max(1, this.opts.concurrency ?? 8);
    const lease = this.opts.leaseSeconds ?? LEASE_SECONDS;
    for (;;) {
      const { rows } = await this.opts.pool.query<OutboxRow>(
        `update lorz.notify_outbox o set status = 'sending', attempts = o.attempts + 1,
                locked_until = now() + make_interval(secs => $1)
         where o.id in (
           select id from lorz.notify_outbox
           where (status = 'pending' and next_attempt_at <= now()) or (status = 'sending' and locked_until < now())
           order by next_attempt_at, id
           for update skip locked limit $2)
         returning o.id::text, o.channel, o.user_id, o.recipient, o.payload, o.options, o.attempts`,
        [lease, limit],
      );
      if (!rows.length) break;
      total += rows.length;
      const open = new Map(rows.map((r) => [r.id, r.attempts]));
      const renew = setInterval(() => void this.renew(open, lease), (lease * 1000) / 3);
      try {
        await Promise.all(rows.map((r) => this.process(r).finally(() => open.delete(r.id))));
      } finally {
        clearInterval(renew);
      }
    }
    if (Date.now() - this.lastCleanup > 600_000) {
      this.lastCleanup = Date.now();
      await this.opts.pool.query(
        `delete from lorz.notify_outbox where finished_at < now() - make_interval(days => $1)`,
        [this.opts.retentionDays ?? 14],
      );
    }
    return total;
  }

  private async renew(open: Map<string, number>, lease: number): Promise<void> {
    if (!open.size) return;
    try {
      await this.opts.pool.query(
        `update lorz.notify_outbox o set locked_until = now() + make_interval(secs => $3)
         from unnest($1::bigint[], $2::int[]) as mine(id, attempts)
         where o.id = mine.id and o.attempts = mine.attempts and o.status = 'sending'`,
        [[...open.keys()], [...open.values()], lease],
      );
    } catch (err) {
      this.opts.logger.warn({ err: (err as Error).message }, "notify: could not renew the lease");
    }
  }

  private async process(r: OutboxRow): Promise<void> {
    let out: Outcome;
    try {
      out = r.channel === "push" ? await this.push(r) : await this.mail(r);
    } catch (err) {
      out = { status: "retry", error: (err as Error).message.slice(0, 500) };
    }
    const max = this.opts.maxAttempts ?? 6;
    if (out.status === "retry" && r.attempts >= max) out = { ...out, status: "failed" };
    if (out.status === "retry") {
      await this.opts.pool.query(
        `update lorz.notify_outbox set status = 'pending', locked_until = null, last_error = $2, result = $3,
                next_attempt_at = now() + make_interval(secs => $4)
         where id = $1 and status = 'sending' and attempts = $5`,
        [
          r.id,
          out.error ?? null,
          out.result ? JSON.stringify(out.result) : null,
          backoffSeconds(r.attempts),
          r.attempts,
        ],
      );
    } else {
      await this.opts.pool.query(
        `update lorz.notify_outbox set status = $2, locked_until = null, last_error = $3, result = $4, finished_at = now(),
                payload = payload - 'text' - 'html' - 'body' - 'data' - 'reply_to'
         where id = $1 and status = 'sending' and attempts = $5`,
        [r.id, out.status, out.error ?? null, out.result ? JSON.stringify(out.result) : null, r.attempts],
      );
    }
    if (out.status === "failed")
      this.opts.logger.warn(
        { message: r.id, channel: r.channel, error: out.error },
        "notify: message failed",
      );
  }

  private async mail(r: OutboxRow): Promise<Outcome> {
    let to = r.recipient;
    if (!to && r.user_id) {
      const { rows } = await this.opts.pool.query<{ email: string | null; anonymous: boolean | null }>(
        `select email, "isAnonymous" as anonymous from auth.users where id = $1`,
        [r.user_id],
      );
      const u = rows[0];
      if (!u?.email || u.anonymous) return { status: "skipped", error: "user has no email address" };
      to = u.email;
    }
    const p = r.payload as { subject: string; text: string; html?: string; reply_to?: string; tag?: string };
    const final = r.attempts >= (this.opts.maxAttempts ?? 6);
    const res = await this.opts.mailer.sendMessage(
      {
        to: to as string,
        subject: p.subject,
        text: p.text,
        ...(p.html ? { html: p.html } : {}),
        ...(p.reply_to ? { replyTo: p.reply_to } : {}),
        tag: p.tag ?? "app",
      },
      final,
    );
    if (res.status === "sent") return { status: "sent" };
    if (res.status === "suppressed") return { status: "skipped", ...(res.error ? { error: res.error } : {}) };
    return { status: "retry", ...(res.error ? { error: res.error } : {}) };
  }

  private async push(r: OutboxRow): Promise<Outcome> {
    const vapid = this.opts.vapid;
    if (!vapid) return { status: "failed", error: "push is not configured (VAPID keys missing)" };
    const { rows: subs } = await this.opts.pool.query<{
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>("select id, endpoint, p256dh, auth from lorz.push_subscriptions where user_id = $1", [r.user_id]);
    if (!subs.length) return { status: "skipped", result: { devices: 0 } };
    const body = Buffer.from(JSON.stringify(r.payload));
    let delivered = 0;
    let gone = 0;
    let rejected = 0;
    const errors: string[] = [];
    await Promise.all(
      subs.map(async (s) => {
        if (!allowedEndpoint(s.endpoint, this.opts.pushHosts)) {
          rejected++;
          errors.push("endpoint host not allowed");
          return;
        }
        try {
          const send =
            this.opts.fetchImpl ??
            ((url: string, init: RequestInit) => safeFetch(url, init, { timeoutMs: 15_000 }));
          const res = await send(s.endpoint, {
            method: "POST",
            headers: {
              TTL: String(r.options.ttl ?? 86400),
              Urgency: r.options.urgency ?? "normal",
              "Content-Encoding": "aes128gcm",
              "Content-Type": "application/octet-stream",
              Authorization: await vapidAuthorization(s.endpoint, vapid, vapid.subject),
            },
            body: new Uint8Array(encryptPayload(s, body)),
          });
          await res.body?.cancel().catch(() => undefined);
          if (res.status >= 200 && res.status < 300) {
            delivered++;
            await this.opts.pool.query(
              "update lorz.push_subscriptions set last_success_at = now() where id = $1",
              [s.id],
            );
          } else if (res.status === 404 || res.status === 410) {
            // The browser unsubscribed or the subscription expired: forget it, like the apps did.
            gone++;
            await this.opts.pool.query("delete from lorz.push_subscriptions where id = $1", [s.id]);
          } else if (res.status === 400 || res.status === 403 || res.status === 413) {
            rejected++;
            errors.push(`push service answered ${res.status}`);
          } else errors.push(`push service answered ${res.status}`);
        } catch (err) {
          errors.push((err as Error).message.slice(0, 200));
        }
      }),
    );
    const result = { devices: subs.length, delivered, gone, rejected };
    const error = errors.length ? [...new Set(errors)].join("; ").slice(0, 500) : undefined;
    if (delivered > 0) return { status: "sent", result, ...(error ? { error } : {}) };
    const retryable = subs.length - gone - rejected;
    if (retryable > 0) return { status: "retry", result, ...(error ? { error } : {}) };
    return { status: rejected ? "failed" : "skipped", result, ...(error ? { error } : {}) };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const c = this.listener;
    this.listener = null;
    await c?.end().catch(() => undefined);
  }
}
