import { Check, Copy as CopyIcon, Mail as MailIcon, PlugZap, Search, Send, ShieldCheck } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Input,
  PageHeader,
  Spinner,
  Stat,
} from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

const COPY = {
  de: {
    title: "E-Mail",
    description:
      "Versand prüfen und einrichten: Zustellprotokoll, Testmail, SMTP-Verbindung und DNS-Einträge der Absenderdomain. Empfängeradressen werden nicht gespeichert.",
    transport: "Versand",
    transportLog: "nur Log (kein Versand)",
    logHint:
      "MAIL_TRANSPORT=log: Mails werden nur ins Server-Log geschrieben. Für echten Versand unten SMTP einrichten.",
    sender: "Absender",
    server: "SMTP-Server",
    sent24: "Zugestellt 24 h",
    failed24: "Fehlgeschlagen 24 h",
    suppressed24: "Unterdrückt 24 h",
    week: "7 Tage",
    failingDomains: "Häufigste Fehler-Domains (7 Tage)",
    test: "Testmail senden",
    testTo: "Empfänger",
    send: "Senden",
    sentOk: "Testmail verschickt.",
    sentLog: "Testmail ins Server-Log geschrieben (MAIL_TRANSPORT=log).",
    verify: "Verbindung testen",
    verifyOk: "Verbindung und Anmeldung erfolgreich",
    verifyFail: "Verbindung fehlgeschlagen",
    log: "Zustellprotokoll",
    all: "Alle",
    sent: "zugestellt",
    failed: "fehlgeschlagen",
    suppressed: "unterdrückt",
    searchEmail: "Nach Adresse suchen",
    unsuppress: "Sperre aufheben",
    unsuppressHint:
      "Nach 5 Fehlern in 24 h wird an eine Adresse nichts mehr geschickt (schützt den Ruf des Absenders). Hier lässt sich das aufheben.",
    unsuppressed: "Sperre aufgehoben",
    empty: "Keine Einträge.",
    more: "Ältere laden",
    setup: "SMTP einrichten",
    setupHint:
      "Erzeugt die Umgebungsvariablen. Das Passwort bleibt im Browser; der Test schickt es einmalig an den Server, gespeichert wird nichts.",
    provider: "Anbieter",
    custom: "Eigener Server",
    host: "Host",
    port: "Port",
    security: "Verschlüsselung",
    starttls: "STARTTLS (587)",
    tls: "TLS (465)",
    plain: "keine (nur lokal)",
    user: "Benutzer",
    password: "Passwort / API-Schlüssel",
    from: "Absender (MAIL_FROM)",
    env: "In die Umgebungsvariablen übernehmen und neu starten:",
    testThese: "Mit diesen Daten testen",
    copy: "Kopieren",
    copied: "Kopiert",
    dns: "DNS der Absenderdomain",
    dnsHint:
      "SPF, DKIM und DMARC entscheiden, ob Mails im Posteingang oder im Spam landen. Den DKIM-Selektor nennt dein Anbieter (z. B. brevo1, mailjet, s1).",
    domain: "Domain",
    selectors: "DKIM-Selektoren (Komma)",
    check: "Prüfen",
    record: "Eintrag",
    hints: {
      mx_ok: "Mailserver für Antworten und Bounces vorhanden.",
      mx_missing:
        "Kein MX-Eintrag: Antworten und Bounces an diese Domain gehen verloren, manche Empfänger lehnen ab.",
      spf_ok: "SPF vorhanden und streng (-all/~all).",
      spf_missing: "Kein SPF-Eintrag. Lege einen TXT-Eintrag an, z. B. v=spf1 include:<anbieter> -all.",
      spf_multiple: "Mehrere SPF-Einträge – das ist ungültig. Zu einem Eintrag zusammenführen.",
      spf_plus_all: "+all erlaubt jedem Server, in deinem Namen zu senden. Durch -all oder ~all ersetzen.",
      spf_no_all: "SPF endet nicht mit -all oder ~all.",
      spf_too_many_lookups: "Mehr als 10 DNS-Abfragen im SPF: Empfänger werten ihn als Fehler.",
      dkim_ok: "DKIM-Schlüssel gefunden.",
      dkim_missing:
        "Kein DKIM-Schlüssel unter diesem Selektor. Den Eintrag aus dem Anbieter-Dashboard übernehmen.",
      dkim_revoked: "DKIM-Schlüssel ist leer (widerrufen).",
      dkim_no_selector: "Für die DKIM-Prüfung den Selektor deines Anbieters eintragen.",
      dmarc_ok: "DMARC mit Richtlinie vorhanden.",
      dmarc_none:
        "DMARC mit p=none beobachtet nur. Nach erfolgreichem Test auf quarantine oder reject stellen.",
      dmarc_missing:
        "Kein DMARC. Gmail und Yahoo verlangen ihn für Massenversand: v=DMARC1; p=none; rua=mailto:…",
      lookup_failed: "DNS-Abfrage fehlgeschlagen – später erneut versuchen.",
    } as Record<string, string>,
  },
  en: {
    title: "Email",
    description:
      "Check and set up delivery: delivery log, test mail, SMTP connection and DNS records of the sender domain. Recipient addresses are not stored.",
    transport: "Delivery",
    transportLog: "log only (not sent)",
    logHint:
      "MAIL_TRANSPORT=log: mails are only written to the server log. Set up SMTP below to really send.",
    sender: "Sender",
    server: "SMTP server",
    sent24: "Delivered 24h",
    failed24: "Failed 24h",
    suppressed24: "Suppressed 24h",
    week: "7 days",
    failingDomains: "Most failing domains (7 days)",
    test: "Send test mail",
    testTo: "Recipient",
    send: "Send",
    sentOk: "Test mail sent.",
    sentLog: "Test mail written to the server log (MAIL_TRANSPORT=log).",
    verify: "Test connection",
    verifyOk: "Connection and sign-in successful",
    verifyFail: "Connection failed",
    log: "Delivery log",
    all: "All",
    sent: "delivered",
    failed: "failed",
    suppressed: "suppressed",
    searchEmail: "Search by address",
    unsuppress: "Lift suppression",
    unsuppressHint:
      "After 5 failures within 24h nothing more is sent to an address (protects the sender reputation). Lift that here.",
    unsuppressed: "Suppression lifted",
    empty: "No entries.",
    more: "Load older",
    setup: "Set up SMTP",
    setupHint:
      "Builds the environment variables. The password stays in the browser; the test sends it to the server once, nothing is stored.",
    provider: "Provider",
    custom: "Own server",
    host: "Host",
    port: "Port",
    security: "Encryption",
    starttls: "STARTTLS (587)",
    tls: "TLS (465)",
    plain: "none (local only)",
    user: "User",
    password: "Password / API key",
    from: "Sender (MAIL_FROM)",
    env: "Add to the environment variables and restart:",
    testThese: "Test these settings",
    copy: "Copy",
    copied: "Copied",
    dns: "DNS of the sender domain",
    dnsHint:
      "SPF, DKIM and DMARC decide whether mails reach the inbox or spam. Your provider names the DKIM selector (e.g. brevo1, mailjet, s1).",
    domain: "Domain",
    selectors: "DKIM selectors (comma)",
    check: "Check",
    record: "Record",
    hints: {
      mx_ok: "Mail server for replies and bounces exists.",
      mx_missing: "No MX record: replies and bounces to this domain get lost, some receivers reject.",
      spf_ok: "SPF present and strict (-all/~all).",
      spf_missing: "No SPF record. Add a TXT record such as v=spf1 include:<provider> -all.",
      spf_multiple: "Several SPF records – that is invalid. Merge them into one.",
      spf_plus_all: "+all lets any server send as you. Replace with -all or ~all.",
      spf_no_all: "SPF does not end with -all or ~all.",
      spf_too_many_lookups: "More than 10 DNS lookups in SPF: receivers treat it as an error.",
      dkim_ok: "DKIM key found.",
      dkim_missing: "No DKIM key under this selector. Copy the record from your provider's dashboard.",
      dkim_revoked: "DKIM key is empty (revoked).",
      dkim_no_selector: "Enter your provider's selector to check DKIM.",
      dmarc_ok: "DMARC with a policy present.",
      dmarc_none: "DMARC with p=none only monitors. Move to quarantine or reject once tests pass.",
      dmarc_missing: "No DMARC. Gmail and Yahoo require it for bulk senders: v=DMARC1; p=none; rua=mailto:…",
      lookup_failed: "DNS lookup failed – try again later.",
    } as Record<string, string>,
  },
};
type Copy = (typeof COPY)["de"];

/** Common providers (host, port, security, user hint). */
const PROVIDERS: {
  id: string;
  name: string;
  host: string;
  port: number;
  sec: "starttls" | "tls" | "plain";
  user?: string;
}[] = [
  { id: "brevo", name: "Brevo", host: "smtp-relay.brevo.com", port: 587, sec: "starttls" },
  { id: "mailgun", name: "Mailgun (EU)", host: "smtp.eu.mailgun.org", port: 587, sec: "starttls" },
  {
    id: "ses",
    name: "Amazon SES (eu-central-1)",
    host: "email-smtp.eu-central-1.amazonaws.com",
    port: 587,
    sec: "starttls",
  },
  { id: "postmark", name: "Postmark", host: "smtp.postmarkapp.com", port: 587, sec: "starttls" },
  { id: "mailjet", name: "Mailjet", host: "in-v3.mailjet.com", port: 587, sec: "starttls" },
  { id: "allinkl", name: "ALL-INKL", host: "", port: 587, sec: "starttls" },
  { id: "m365", name: "Microsoft 365", host: "smtp.office365.com", port: 587, sec: "starttls" },
  { id: "gmail", name: "Google Workspace", host: "smtp.gmail.com", port: 465, sec: "tls" },
  { id: "mailpit", name: "Mailpit (lokal)", host: "mailpit", port: 1025, sec: "plain" },
];

interface Overview {
  transport: string;
  from: string;
  senderDomain: string | null;
  smtp: { host: string; port: number; secure: boolean; user: boolean } | null;
  stats: Record<string, number>;
  failingDomains: { domain: string; failed: number }[];
}
interface LogItem {
  id: string;
  template: string;
  locale: string;
  recipientDomain: string;
  status: "sent" | "failed" | "suppressed";
  attempts: number;
  error: string | null;
  createdAt: string;
}
interface DnsCheck {
  name: string;
  status: "ok" | "warn" | "missing" | "error";
  record: string;
  values: string[];
  hint: string;
}

const TONE = { ok: "ok", warn: "warn", missing: "danger", error: "danger" } as const;

function CopyLine({ value, c }: { value: string; c: Copy }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all">
        {value}
      </pre>
      <Button
        size="sm"
        onClick={() =>
          void navigator.clipboard.writeText(value).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          })
        }
      >
        {done ? <Check className="size-4" aria-hidden /> : <CopyIcon className="size-4" aria-hidden />}
        <span className="sr-only sm:not-sr-only">{done ? c.copied : c.copy}</span>
      </Button>
    </div>
  );
}

function VerifyResult({ r, c }: { r: { ok: boolean; error?: string; ms?: number } | null; c: Copy }) {
  if (!r) return null;
  return (
    <p role="status" className={`text-sm ${r.ok ? "text-ok" : "text-danger"}`}>
      {r.ok
        ? `${c.verifyOk}${r.ms !== undefined ? ` (${r.ms} ms)` : ""}`
        : `${c.verifyFail}: ${r.error ?? ""}`}
    </p>
  );
}

export function Mail() {
  const { lang } = useI18n();
  const c = COPY[lang];
  const [ov, setOv] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [version, setVersion] = useState(0);
  const load = useCallback(() => {
    api<Overview>("/api/v1/admin/mail/overview").then(setOv).catch(setError);
  }, []);
  const changed = () => {
    load();
    setVersion((v) => v + 1);
  };
  useEffect(load, [load]);

  return (
    <>
      <PageHeader title={c.title} description={c.description} />
      <ErrorBanner error={error} onRetry={load} />
      {!ov ? (
        !error && <Spinner />
      ) : (
        <div className="grid gap-4">
          <Status ov={ov} c={c} onChanged={changed} />
          <LogView key={version} c={c} />
          <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
            <Setup ov={ov} c={c} />
            <Dns ov={ov} c={c} />
          </div>
        </div>
      )}
    </>
  );
}

function Status({ ov, c, onChanged }: { ov: Overview; c: Copy; onChanged: () => void }) {
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState<"test" | "verify" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; error?: string; ms?: number } | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function sendTest(e: FormEvent) {
    e.preventDefault();
    setBusy("test");
    setError(null);
    setMsg(null);
    try {
      const r = await api<{ status: string; transport: string; error: string | null }>(
        "/api/v1/admin/mail/test",
        {
          method: "POST",
          json: { to },
        },
      );
      setMsg(
        r.status === "sent"
          ? { ok: true, text: r.transport === "log" ? c.sentLog : c.sentOk }
          : { ok: false, text: `${r.status}${r.error ? `: ${r.error}` : ""}` },
      );
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }
  async function runVerify() {
    setBusy("verify");
    try {
      setVerify(await api("/api/v1/admin/mail/verify", { method: "POST", json: {} }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const s = ov.stats;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={c.transport}
          value={<span className="text-lg">{ov.transport === "smtp" ? "SMTP" : c.transportLog}</span>}
          hint={ov.smtp ? `${ov.smtp.host}:${ov.smtp.port}${ov.smtp.secure ? " · TLS" : ""}` : undefined}
          tone={ov.transport === "smtp" ? undefined : "warn"}
        />
        <Stat label={c.sent24} value={s.sent_24h ?? 0} hint={`${c.week}: ${s.sent_7d ?? 0}`} />
        <Stat
          label={c.failed24}
          value={s.failed_24h ?? 0}
          hint={`${c.week}: ${s.failed_7d ?? 0}`}
          tone={(s.failed_24h ?? 0) > 0 ? "danger" : undefined}
        />
        <Stat
          label={c.suppressed24}
          value={s.suppressed_24h ?? 0}
          tone={(s.suppressed_24h ?? 0) > 0 ? "warn" : undefined}
        />
      </div>
      {ov.transport !== "smtp" && (
        <div role="status" className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
          {c.logHint}
        </div>
      )}
      <Card
        title={c.test}
        description={`${c.sender}: ${ov.from}`}
        actions={
          <Button size="sm" onClick={() => void runVerify()} loading={busy === "verify"}>
            {busy !== "verify" && <PlugZap className="size-4" aria-hidden />}
            {c.verify}
          </Button>
        }
      >
        <div className="grid gap-3">
          <ErrorBanner error={error} />
          <form className="flex flex-wrap items-end gap-2" onSubmit={sendTest}>
            <div className="min-w-0 flex-1 basis-64">
              <Input
                label={c.testTo}
                name="to"
                type="email"
                required
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </div>
            <Button type="submit" variant="primary" loading={busy === "test"}>
              {busy !== "test" && <Send className="size-4" aria-hidden />}
              {c.send}
            </Button>
          </form>
          {msg && (
            <p role="status" className={`text-sm ${msg.ok ? "text-ok" : "text-danger"}`}>
              {msg.text}
            </p>
          )}
          <VerifyResult r={verify} c={c} />
          {ov.failingDomains.length > 0 && (
            <div className="text-sm">
              <div className="mb-1 text-xs font-medium text-fg-muted">{c.failingDomains}</div>
              <div className="flex flex-wrap gap-1.5">
                {ov.failingDomains.map((d) => (
                  <Badge key={d.domain} tone="danger">
                    {d.domain} · {d.failed}
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </div>
      </Card>
    </>
  );
}

function LogView({ c }: { c: Copy }) {
  const { fmtDate } = useI18n();
  const [status, setStatus] = useState<"" | "sent" | "failed" | "suppressed">("");
  const [email, setEmail] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<LogItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(
    async (after: string | null) => {
      setError(null);
      try {
        const q = new URLSearchParams({ limit: "50" });
        if (status) q.set("status", status);
        if (query) q.set("email", query);
        if (after) q.set("cursor", after);
        const r = await api<{ items: LogItem[]; nextCursor: string | null }>(`/api/v1/admin/mail/log?${q}`);
        setItems((prev) => (after && prev ? [...prev, ...r.items] : r.items));
        setCursor(r.nextCursor);
      } catch (err) {
        setError(err);
      }
    },
    [status, query],
  );
  useEffect(() => {
    void load(null);
  }, [load]);

  async function unsuppress() {
    try {
      await api("/api/v1/admin/mail/unsuppress", { method: "POST", json: { email: query } });
      setNote(c.unsuppressed);
      void load(null);
    } catch (err) {
      setError(err);
    }
  }

  const tone = { sent: "ok", failed: "danger", suppressed: "warn" } as const;
  return (
    <Card
      flush
      title={c.log}
      actions={
        <div role="tablist" className="inline-flex rounded-lg border border-border p-0.5">
          {(["", "sent", "failed", "suppressed"] as const).map((k) => (
            <button
              key={k || "all"}
              type="button"
              role="tab"
              aria-selected={status === k}
              onClick={() => setStatus(k)}
              className={`rounded-md px-2.5 py-1 text-xs ${status === k ? "bg-muted font-medium" : "text-fg-muted hover:text-fg"}`}
            >
              {k ? c[k] : c.all}
            </button>
          ))}
        </div>
      }
    >
      <form
        className="flex flex-wrap items-center gap-2 border-b border-border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          setNote(null);
          setQuery(email.trim().toLowerCase());
        }}
      >
        <div className="relative min-w-0 flex-1 basis-56">
          <Search
            className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-fg-muted"
            aria-hidden
          />
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={c.searchEmail}
            aria-label={c.searchEmail}
            className="h-9 w-full rounded-lg border border-border bg-surface pr-2 pl-8 text-sm"
          />
        </div>
        <Button size="sm" type="submit">
          {c.check}
        </Button>
        {query && items?.some((i) => i.status !== "sent") && (
          <Button size="sm" variant="ghost" onClick={() => void unsuppress()} title={c.unsuppressHint}>
            {c.unsuppress}
          </Button>
        )}
        {note && <span className="text-xs text-ok">{note}</span>}
      </form>
      <ErrorBanner error={error} />
      {!items ? (
        !error && <Spinner />
      ) : !items.length ? (
        <EmptyState icon={MailIcon} title={c.empty} />
      ) : (
        <ul className="divide-y divide-border text-sm">
          {items.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
              <Badge tone={tone[i.status]}>{c[i.status]}</Badge>
              <span className="font-mono text-xs">{i.template}</span>
              <span className="text-xs text-fg-muted">
                @{i.recipientDomain} · {i.locale}
                {i.attempts > 1 ? ` · ${i.attempts}×` : ""}
              </span>
              {i.error && (
                <span className="min-w-0 flex-1 truncate text-xs text-danger" title={i.error}>
                  {i.error}
                </span>
              )}
              <span className="ml-auto text-xs text-fg-muted">{fmtDate(i.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <div className="flex justify-center border-t border-border p-3">
          <Button size="sm" onClick={() => void load(cursor)}>
            {c.more}
          </Button>
        </div>
      )}
    </Card>
  );
}

function Setup({ ov, c }: { ov: Overview; c: Copy }) {
  const [provider, setProvider] = useState("brevo");
  const preset = PROVIDERS.find((p) => p.id === provider);
  const [host, setHost] = useState(preset?.host ?? "");
  const [port, setPort] = useState(String(preset?.port ?? 587));
  const [sec, setSec] = useState<"starttls" | "tls" | "plain">(preset?.sec ?? "starttls");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [from, setFrom] = useState(ov.from);
  const [verify, setVerify] = useState<{ ok: boolean; error?: string; ms?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const pick = (id: string) => {
    setProvider(id);
    const p = PROVIDERS.find((x) => x.id === id);
    if (p) {
      setHost(p.host);
      setPort(String(p.port));
      setSec(p.sec);
    }
  };
  const url = useMemo(() => {
    if (!host) return "";
    const auth = user
      ? `${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ""}@`
      : "";
    const scheme = sec === "tls" ? "smtps" : "smtp";
    const q = sec === "plain" ? "?ignoreTLS=true" : "";
    return `${scheme}://${auth}${host}:${port}${q}`;
  }, [host, port, sec, user, password]);
  const env = `MAIL_TRANSPORT=smtp\nSMTP_URL=${url || "smtp://…"}\nMAIL_FROM=${from}`;

  async function test() {
    setBusy(true);
    setError(null);
    setVerify(null);
    try {
      setVerify(await api("/api/v1/admin/mail/verify", { method: "POST", json: { smtpUrl: url } }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  const sel = "h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm";
  return (
    <Card title={c.setup} description={c.setupHint}>
      <div className="grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          {c.provider}
          <select className={sel} value={provider} onChange={(e) => pick(e.target.value)}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="custom">{c.custom}</option>
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
          <Input
            label={c.host}
            name="host"
            value={host}
            onChange={(e) => setHost(e.target.value.trim())}
            placeholder="smtp.example.com"
          />
          <Input
            label={c.port}
            name="port"
            value={port}
            onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))}
            inputMode="numeric"
          />
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          {c.security}
          <select className={sel} value={sec} onChange={(e) => setSec(e.target.value as typeof sec)}>
            <option value="starttls">{c.starttls}</option>
            <option value="tls">{c.tls}</option>
            <option value="plain">{c.plain}</option>
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label={c.user}
            name="user"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            autoComplete="off"
          />
          <Input
            label={c.password}
            name="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
          />
        </div>
        <Input label={c.from} name="from" value={from} onChange={(e) => setFrom(e.target.value)} />
        <div className="grid gap-1.5">
          <span className="text-xs text-fg-muted">{c.env}</span>
          <CopyLine value={env} c={c} />
        </div>
        <ErrorBanner error={error} />
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void test()} loading={busy} disabled={!host}>
            {!busy && <PlugZap className="size-4" aria-hidden />}
            {c.testThese}
          </Button>
          <VerifyResult r={verify} c={c} />
        </div>
      </div>
    </Card>
  );
}

function Dns({ ov, c }: { ov: Overview; c: Copy }) {
  const [domain, setDomain] = useState(ov.senderDomain ?? "");
  const [selectors, setSelectors] = useState("");
  const [result, setResult] = useState<{ domain: string; checks: DnsCheck[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function check(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const q = new URLSearchParams({ domain, ...(selectors.trim() ? { selectors } : {}) });
      setResult(await api(`/api/v1/admin/mail/dns?${q}`));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card title={c.dns} description={c.dnsHint}>
      <div className="grid gap-3">
        <form className="grid gap-3" onSubmit={check}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label={c.domain}
              name="domain"
              required
              value={domain}
              onChange={(e) => setDomain(e.target.value.trim())}
              placeholder="example.com"
            />
            <Input
              label={c.selectors}
              name="selectors"
              value={selectors}
              onChange={(e) => setSelectors(e.target.value)}
              placeholder="brevo1, s1"
            />
          </div>
          <div>
            <Button type="submit" variant="primary" loading={busy}>
              {!busy && <ShieldCheck className="size-4" aria-hidden />}
              {c.check}
            </Button>
          </div>
        </form>
        <ErrorBanner error={error} />
        {result && (
          <ul className="grid gap-2">
            {result.checks.map((x) => (
              <li
                key={`${x.name}:${x.record}`}
                className="grid gap-1 rounded-lg border border-border p-3 text-sm"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium uppercase">{x.name}</span>
                  <Badge tone={TONE[x.status]}>{x.status}</Badge>
                  <span className="min-w-0 truncate font-mono text-xs text-fg-muted">{x.record}</span>
                </div>
                <p className="text-xs text-fg-muted">{c.hints[x.hint] ?? x.hint}</p>
                {x.values.map((v) => (
                  <code
                    key={v}
                    className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-xs break-all"
                  >
                    {v}
                  </code>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
