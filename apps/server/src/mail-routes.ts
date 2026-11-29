import { auditAs } from "@lorzobase/audit";
import type { LorzConfig } from "@lorzobase/config";
import { clampLimit, decodeCursor, encodeCursor, iso, LorzError, sha256Hex } from "@lorzobase/core";
import { type Pools, withServiceTransaction } from "@lorzobase/database";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import {
  checkMailDomain,
  describeSmtpUrl,
  isDomain,
  type Mailer,
  SmtpTransport,
  safeMailError,
  senderDomain,
} from "@lorzobase/mail";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

/**
 * Admin "E-Mail" area: delivery log (metadata only – recipients are stored as hash and
 * domain), statistics, test mail, SMTP connection test, DNS check (MX/SPF/DKIM/DMARC) and
 * lifting the automatic suppression of a recipient. SMTP credentials are never returned.
 */
const tags = ["platform-admin"];

export function registerMailRoutes(
  appRaw: FastifyInstance,
  deps: { pools: Pools; mailer: Mailer; cfg: LorzConfig },
): void {
  const app = typed(appRaw);
  const service = () => deps.pools.get("service");
  const audit = (adminId: string, action: string, metadata: Record<string, unknown>) =>
    withServiceTransaction(service(), (db) =>
      auditAs(db, { actorType: "platform_admin", actorId: adminId, action, targetType: "mail", metadata }),
    );

  app.get("/api/v1/admin/mail/overview", { schema: { tags } }, async (req) => {
    requirePlatformAdmin(req);
    const { rows } = await service().query<Record<string, string>>(`select
      count(*) filter (where created_at > now() - interval '24 hours' and status = 'sent') as sent_24h,
      count(*) filter (where created_at > now() - interval '24 hours' and status = 'failed') as failed_24h,
      count(*) filter (where created_at > now() - interval '24 hours' and status = 'suppressed') as suppressed_24h,
      count(*) filter (where created_at > now() - interval '7 days' and status = 'sent') as sent_7d,
      count(*) filter (where created_at > now() - interval '7 days' and status = 'failed') as failed_7d
      from lorz.mail_log`);
    const domains = await service().query<{ domain: string; failed: string }>(
      `select recipient_domain as domain, count(*) as failed from lorz.mail_log
       where status = 'failed' and created_at > now() - interval '7 days' group by 1 order by 2 desc limit 5`,
    );
    const s = rows[0] ?? {};
    return {
      transport: deps.mailer.transportName,
      from: deps.cfg.MAIL_FROM,
      senderDomain: senderDomain(deps.cfg.MAIL_FROM),
      smtp: describeSmtpUrl(deps.cfg.SMTP_URL),
      stats: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Number(v)])),
      failingDomains: domains.rows.map((d) => ({ domain: d.domain, failed: Number(d.failed) })),
    };
  });

  app.get(
    "/api/v1/admin/mail/log",
    {
      schema: {
        tags,
        querystring: z.object({
          status: z.enum(["sent", "failed", "suppressed"]).optional(),
          /** Full address: matched via its hash (addresses are not stored). */
          email: z.string().max(320).optional(),
          limit: z.coerce.number().int().optional(),
          cursor: z.string().max(200).optional(),
        }),
      },
    },
    async (req) => {
      requirePlatformAdmin(req);
      const limit = clampLimit(req.query.limit, 50, 200);
      const [after, afterId] = req.query.cursor ? decodeCursor(req.query.cursor, 2) : [null, null];
      const hash = req.query.email ? sha256Hex(req.query.email.trim().toLowerCase()) : null;
      const { rows } = await service().query(
        `select id, template, locale, recipient_domain, status, attempts, error, created_at
         from lorz.mail_log
         where ($1::text is null or status = $1) and ($2::text is null or recipient_hash = $2)
           and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
         order by created_at desc, id desc limit $5`,
        [req.query.status ?? null, hash, after, afterId, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((r) => ({
          id: r.id,
          template: r.template,
          locale: r.locale,
          recipientDomain: r.recipient_domain,
          status: r.status,
          attempts: r.attempts,
          error: r.error,
          createdAt: iso(r.created_at),
        })),
        nextCursor: rows.length > limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
      };
    },
  );

  app.post(
    "/api/v1/admin/mail/test",
    {
      schema: { tags, body: z.object({ to: z.email().max(320), locale: z.enum(["de", "en"]).optional() }) },
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      const status = await deps.mailer.sendTemplate("test", req.body.to, {}, req.body.locale);
      await audit(admin.userId, "mail.test_sent", { domain: req.body.to.split("@")[1], status });
      let error: string | null = null;
      if (status === "failed") {
        const { rows } = await service().query<{ error: string | null }>(
          "select error from lorz.mail_log where template = 'test' order by created_at desc limit 1",
        );
        error = rows[0]?.error ?? null;
      }
      return { status, transport: deps.mailer.transportName, error };
    },
  );

  // Connection test of the active configuration, or of a candidate URL from the setup assistant
  // (not stored). Admin-only, rate limited, ports restricted to mail ports.
  app.post(
    "/api/v1/admin/mail/verify",
    {
      schema: { tags, body: z.object({ smtpUrl: z.string().max(1000).optional() }) },
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      const candidate = req.body.smtpUrl;
      if (!candidate && deps.mailer.transportName !== "smtp") {
        return { ok: false, error: "MAIL_TRANSPORT is not smtp (mails are only written to the log)" };
      }
      const target = candidate ? describeSmtpUrl(candidate) : describeSmtpUrl(deps.cfg.SMTP_URL);
      if (candidate && !target) throw new LorzError("VALIDATION_FAILED", "invalid SMTP URL");
      if (target && ![25, 465, 587, 2525, 1025].includes(target.port))
        throw new LorzError("VALIDATION_FAILED", "use a mail port (25, 465, 587, 2525 or 1025)");
      const started = Date.now();
      let transport: SmtpTransport | null = null;
      try {
        if (candidate) {
          transport = new SmtpTransport(candidate);
          await transport.verify();
        } else await deps.mailer.verify();
        await audit(admin.userId, "mail.smtp_verified", {
          host: target?.host,
          ok: true,
          candidate: Boolean(candidate),
        });
        return { ok: true, ms: Date.now() - started, host: target?.host ?? null };
      } catch (err) {
        await audit(admin.userId, "mail.smtp_verified", {
          host: target?.host,
          ok: false,
          candidate: Boolean(candidate),
        });
        return { ok: false, ms: Date.now() - started, host: target?.host ?? null, error: safeMailError(err) };
      } finally {
        transport?.close();
      }
    },
  );

  app.get(
    "/api/v1/admin/mail/dns",
    {
      schema: {
        tags,
        querystring: z.object({
          domain: z.string().max(253).optional(),
          selectors: z.string().max(200).optional(),
        }),
      },
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req) => {
      requirePlatformAdmin(req);
      const domain = (req.query.domain ?? senderDomain(deps.cfg.MAIL_FROM) ?? "").toLowerCase();
      if (!isDomain(domain)) throw new LorzError("VALIDATION_FAILED", "enter a domain such as example.com");
      const selectors = (req.query.selectors ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return { domain, checks: await checkMailDomain(domain, { dkimSelectors: selectors }) };
    },
  );

  app.post(
    "/api/v1/admin/mail/unsuppress",
    { schema: { tags, body: z.object({ email: z.email().max(320) }) } },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      const hash = sha256Hex(req.body.email.trim().toLowerCase());
      // Suppression = recent failures; removing them lets the next mail go out again.
      const r = await service().query(
        "delete from lorz.mail_log where recipient_hash = $1 and status = 'failed' and created_at > now() - interval '24 hours'",
        [hash],
      );
      await audit(admin.userId, "mail.unsuppressed", {
        domain: req.body.email.split("@")[1],
        removed: r.rowCount,
      });
      return { removed: r.rowCount ?? 0 };
    },
  );
}
