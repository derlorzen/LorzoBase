import { type Logger, sha256Hex } from "@lorzobase/core";
import { withServiceTransaction } from "@lorzobase/database";
import nodemailer from "nodemailer";
import type pg from "pg";
import { type Locale, renderTemplate, type TemplateId, type TemplateVars } from "./templates";

export * from "./dns";
export * from "./templates";
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailTransport {
  readonly name: string;
  send(mail: OutgoingMail & { from: string }): Promise<{ messageId?: string }>;
  /** Connects and authenticates without sending (SMTP only). */
  verify?(): Promise<void>;
}

export class SmtpTransport implements MailTransport {
  readonly name = "smtp";
  private transporter: ReturnType<typeof nodemailer.createTransport>;
  constructor(url: string) {
    this.transporter = nodemailer.createTransport(url);
  }
  async send(mail: OutgoingMail & { from: string }) {
    const info = await this.transporter.sendMail(mail);
    return { messageId: info.messageId };
  }
  async verify(): Promise<void> {
    await this.transporter.verify();
  }
  close(): void {
    this.transporter.close();
  }
}

/** Host, port and security of an SMTP URL – never the credentials. */
export function describeSmtpUrl(
  url: string | undefined,
): { host: string; port: number; secure: boolean; user: boolean } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const secure = u.protocol === "smtps:";
    return {
      host: u.hostname,
      port: Number(u.port || (secure ? 465 : 587)),
      secure,
      user: Boolean(u.username),
    };
  } catch {
    return null;
  }
}

/** Removes anything that looks like credentials from transport error messages. */
export function safeMailError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/smtps?:\/\/[^\s@]*@/gi, "smtp://***@").slice(0, 300);
}

/**
 * Development transport: writes mails to the log. In production the body is never
 * logged because it can contain one-time links.
 */
export class LogTransport implements MailTransport {
  readonly name = "log";
  readonly outbox: (OutgoingMail & { from: string })[] = [];
  constructor(
    private readonly logger: Logger,
    private readonly includeBody: boolean,
    private readonly keep = 50,
  ) {}
  async send(mail: OutgoingMail & { from: string }) {
    this.outbox.push(mail);
    if (this.outbox.length > this.keep) this.outbox.shift();
    this.logger.info(
      { mail: { to: mail.to, subject: mail.subject, ...(this.includeBody ? { text: mail.text } : {}) } },
      "mail (log transport)",
    );
    return {};
  }
}

export interface MailerOptions {
  transport: MailTransport;
  from: string;
  appName: string;
  defaultLocale: Locale;
  logger: Logger;
  /** Service pool for the metadata log; if absent, nothing is persisted. */
  servicePool?: pg.Pool;
  maxAttempts?: number;
  /** Suppress sending after this many failures to one recipient within 24h (protects reputation). */
  suppressAfterFailures?: number;
}

export class Mailer {
  constructor(private readonly opts: MailerOptions) {}

  get transportName(): string {
    return this.opts.transport.name;
  }

  get from(): string {
    return this.opts.from;
  }

  /** Checks the configured transport (SMTP: connect + authenticate). */
  async verify(): Promise<void> {
    await this.opts.transport.verify?.();
  }

  async sendTemplate(
    template: TemplateId,
    to: string,
    vars: Omit<TemplateVars, "appName">,
    locale?: Locale,
  ): Promise<"sent" | "failed" | "suppressed"> {
    const loc = locale ?? this.opts.defaultLocale;
    const recipient = to.trim().toLowerCase();
    const recipientHash = sha256Hex(recipient);
    const domain = recipient.split("@")[1] ?? "";
    if (await this.isSuppressed(recipientHash)) {
      await this.log(
        template,
        loc,
        recipientHash,
        domain,
        "suppressed",
        0,
        "recipient suppressed after repeated failures",
      );
      return "suppressed";
    }
    const rendered = renderTemplate(template, loc, { ...vars, appName: this.opts.appName });
    const max = this.opts.maxAttempts ?? 3;
    let lastError = "";
    for (let attempt = 1; attempt <= max; attempt++) {
      try {
        const res = await this.opts.transport.send({ ...rendered, to: recipient, from: this.opts.from });
        await this.log(template, loc, recipientHash, domain, "sent", attempt, null, res.messageId ?? null);
        return "sent";
      } catch (err) {
        lastError = (err as Error).message.slice(0, 500);
        this.opts.logger.warn({ template, attempt, err: lastError }, "mail delivery failed");
        if (attempt < max) await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
      }
    }
    await this.log(template, loc, recipientHash, domain, "failed", max, lastError);
    return "failed";
  }

  private async isSuppressed(recipientHash: string): Promise<boolean> {
    const pool = this.opts.servicePool;
    if (!pool) return false;
    const limit = this.opts.suppressAfterFailures ?? 5;
    try {
      const { rows } = await pool.query<{ n: string }>(
        "select count(*) as n from lorz.mail_log where recipient_hash = $1 and status = 'failed' and created_at > now() - interval '24 hours'",
        [recipientHash],
      );
      return Number(rows[0]?.n ?? 0) >= limit;
    } catch (err) {
      this.opts.logger.error({ err }, "mail suppression check failed");
      return false;
    }
  }

  private async log(
    template: string,
    locale: string,
    recipientHash: string,
    domain: string,
    status: string,
    attempts: number,
    error: string | null,
    messageId: string | null = null,
  ) {
    const pool = this.opts.servicePool;
    if (!pool) return;
    try {
      await withServiceTransaction(pool, (db) =>
        db.query(
          "insert into lorz.mail_log (template, locale, recipient_hash, recipient_domain, status, attempts, error, provider_message_id) values ($1,$2,$3,$4,$5,$6,$7,$8)",
          [template, locale, recipientHash, domain, status, attempts, error, messageId],
        ),
      );
    } catch (err) {
      this.opts.logger.error({ err }, "failed to write mail log");
    }
  }
}
