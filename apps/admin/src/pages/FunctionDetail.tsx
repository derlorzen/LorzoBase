import { ArrowLeft, ChevronDown, ChevronRight, Play, RefreshCw, SquareFunction } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

const COPY = {
  de: {
    back: "Functions",
    test: "Testaufruf",
    testHint:
      "Läuft mit deinem Admin-Konto als Auslöser „manual“ – auch für interne, Cron- und Webhook-Functions (Berechtigungs- und Signaturprüfung entfallen). Wird im Audit-Log protokolliert.",
    input: "Eingabe (JSON)",
    tenant: "Mandanten-ID (optional)",
    run: "Ausführen",
    invalidJson: "Die Eingabe ist kein gültiges JSON.",
    output: "Ergebnis",
    failed: "Fehlgeschlagen",
    invocations: "Aufrufe",
    all: "Alle",
    errors: "Fehler",
    none: "Noch keine Aufrufe.",
    more: "Ältere laden",
    logs: "Logs",
    noLogs: "Keine Log-Ausgaben.",
    caller: "Aufrufer",
    request: "Request",
    stored:
      "Gespeichert werden nur Metadaten, Fehlermeldung und ctx.log-Zeilen (max. 50) – keine Ein- oder Ausgaben. Aufbewahrung 30 Tage.",
  },
  en: {
    back: "Functions",
    test: "Test run",
    testHint:
      "Runs with your admin account as trigger “manual” – also internal, cron and webhook functions (authorization and signature checks are skipped). Recorded in the audit log.",
    input: "Input (JSON)",
    tenant: "Tenant ID (optional)",
    run: "Run",
    invalidJson: "The input is not valid JSON.",
    output: "Result",
    failed: "Failed",
    invocations: "Invocations",
    all: "All",
    errors: "Errors",
    none: "No invocations yet.",
    more: "Load older",
    logs: "Logs",
    noLogs: "No log output.",
    caller: "Caller",
    request: "Request",
    stored:
      "Only metadata, the error message and ctx.log lines (max 50) are stored – no inputs or outputs. Kept for 30 days.",
  },
};

export interface FnInfo {
  name: string;
  description: string | null;
  auth: string;
  methods: string[];
  cron: string | null;
  events: string[];
  timeoutMs?: number;
}

interface LogLine {
  at: number;
  level: string;
  msg: string;
  data?: string;
}
interface Invocation {
  id: number;
  trigger: string;
  status: "ok" | "error" | "timeout" | "rejected";
  durationMs: number;
  errorCode: string | null;
  errorMessage: string | null;
  tenantId: string | null;
  principalType: string | null;
  principalId: string | null;
  requestId: string | null;
  logs: LogLine[];
  createdAt: string;
}
type RunResult =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: false; error: { code: string; message: string; details?: unknown }; durationMs: number };

const TONE = { ok: "ok", error: "danger", timeout: "danger", rejected: "warn" } as const;
const LEVEL = {
  debug: "text-fg-muted",
  info: "text-fg",
  warn: "text-warn",
  error: "text-danger",
  fatal: "text-danger",
};

function Json({ value }: { value: unknown }) {
  return (
    <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-words">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function FunctionDetail({ fn, onBack }: { fn: FnInfo; onBack: () => void }) {
  const { lang, fmtDate } = useI18n();
  const c = COPY[lang];
  const [filter, setFilter] = useState<"all" | "error">("all");
  const [items, setItems] = useState<Invocation[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (before: number | null) => {
      setLoading(true);
      setError(null);
      try {
        const q = new URLSearchParams({ limit: "50" });
        if (before) q.set("before", String(before));
        if (filter === "error") q.set("status", "error");
        const r = await api<{ items: Invocation[]; nextBefore: number | null }>(
          `/api/v1/admin/functions/${fn.name}/invocations?${q}`,
        );
        setItems((prev) => (before && prev ? [...prev, ...r.items] : r.items));
        setNext(r.nextBefore);
      } catch (e) {
        setError(e);
      } finally {
        setLoading(false);
      }
    },
    [fn.name, filter],
  );
  useEffect(() => {
    void load(null);
  }, [load]);

  return (
    <>
      <div className="mb-6 grid gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden />
            {c.back}
          </Button>
          <h1 className="flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight">
            <SquareFunction className="size-5 text-fg-muted" aria-hidden />
            <code className="truncate font-mono">{fn.name}</code>
          </h1>
          <div className="flex flex-wrap gap-1">
            <Badge tone={fn.auth === "public" ? "warn" : "neutral"}>{fn.auth}</Badge>
            {fn.cron && <Badge>cron {fn.cron}</Badge>}
            {fn.events.map((e) => (
              <Badge key={e}>{e}</Badge>
            ))}
          </div>
        </div>
        {fn.description && <p className="text-sm text-fg-muted">{fn.description}</p>}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:items-start">
        <TestRun fn={fn} c={c} onDone={() => void load(null)} />
        <Card
          flush
          title={c.invocations}
          description={c.stored}
          actions={
            <>
              <div role="tablist" className="inline-flex rounded-lg border border-border p-0.5">
                {(["all", "error"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={filter === k}
                    onClick={() => setFilter(k)}
                    className={`rounded-md px-2.5 py-1 text-xs ${filter === k ? "bg-muted font-medium" : "text-fg-muted hover:text-fg"}`}
                  >
                    {k === "all" ? c.all : c.errors}
                  </button>
                ))}
              </div>
              <Button size="sm" variant="ghost" onClick={() => void load(null)} aria-label="refresh">
                <RefreshCw className="size-4" aria-hidden />
              </Button>
            </>
          }
        >
          <ErrorBanner error={error} onRetry={() => void load(null)} />
          {!items ? (
            <Spinner />
          ) : !items.length ? (
            <EmptyState title={c.none} />
          ) : (
            <ul className="divide-y divide-border text-sm">
              {items.map((i) => {
                const expanded = open === i.id;
                return (
                  <li key={i.id}>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : i.id)}
                      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-muted/50"
                    >
                      {expanded ? (
                        <ChevronDown className="size-4 shrink-0 text-fg-muted" aria-hidden />
                      ) : (
                        <ChevronRight className="size-4 shrink-0 text-fg-muted" aria-hidden />
                      )}
                      <Badge tone={TONE[i.status]}>{i.status}</Badge>
                      <span className="text-xs text-fg-muted">{i.trigger}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-danger">
                        {i.errorMessage ?? ""}
                      </span>
                      <span className="text-xs text-fg-muted tabular-nums">{i.durationMs} ms</span>
                      <span className="text-xs text-fg-muted">{fmtDate(i.createdAt)}</span>
                    </button>
                    {expanded && (
                      <div className="grid gap-3 bg-muted/30 px-4 pt-1 pb-4 pl-11 text-xs">
                        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                          <dt className="text-fg-muted">{c.caller}</dt>
                          <dd className="min-w-0 truncate font-mono">
                            {i.principalType}
                            {i.principalId ? ` · ${i.principalId}` : ""}
                            {i.tenantId ? ` · tenant ${i.tenantId}` : ""}
                          </dd>
                          {i.requestId && (
                            <>
                              <dt className="text-fg-muted">{c.request}</dt>
                              <dd className="font-mono">{i.requestId}</dd>
                            </>
                          )}
                          {i.errorCode && (
                            <>
                              <dt className="text-fg-muted">Error</dt>
                              <dd className="text-danger">
                                <span className="font-mono">{i.errorCode}</span>
                                {i.errorMessage ? ` – ${i.errorMessage}` : ""}
                              </dd>
                            </>
                          )}
                        </dl>
                        <div>
                          <div className="mb-1 font-medium text-fg-muted">{c.logs}</div>
                          {!i.logs.length ? (
                            <p className="text-fg-muted">{c.noLogs}</p>
                          ) : (
                            <ol className="grid gap-0.5 overflow-x-auto rounded-md bg-surface p-2 font-mono">
                              {i.logs.map((l, n) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: log lines are ordered and immutable
                                <li key={n} className="grid grid-cols-[3.5rem_3rem_1fr] gap-2">
                                  <span className="text-fg-muted tabular-nums">+{l.at} ms</span>
                                  <span className={LEVEL[l.level as keyof typeof LEVEL] ?? ""}>
                                    {l.level}
                                  </span>
                                  <span className="min-w-0 break-words">
                                    {l.msg}
                                    {l.data && <span className="ml-2 text-fg-muted">{l.data}</span>}
                                  </span>
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {next && (
            <div className="flex justify-center border-t border-border p-3">
              <Button size="sm" onClick={() => void load(next)} loading={loading}>
                {c.more}
              </Button>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

function TestRun({ fn, c, onDone }: { fn: FnInfo; c: (typeof COPY)["de"]; onDone: () => void }) {
  const [input, setInput] = useState("{}");
  const [tenant, setTenant] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function run() {
    setError(null);
    let parsed: unknown;
    try {
      parsed = input.trim() ? JSON.parse(input) : {};
    } catch {
      setError(new Error(c.invalidJson));
      return;
    }
    setBusy(true);
    try {
      const r = await api<RunResult>(`/api/v1/admin/functions/${fn.name}/invoke`, {
        method: "POST",
        json: { input: parsed, tenantId: tenant.trim() || null },
      });
      setResult(r);
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={c.test} description={c.testHint}>
      <div className="grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          {c.input}
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void run();
              }
            }}
            rows={5}
            spellCheck={false}
            className="w-full resize-y rounded-lg border border-border bg-surface p-3 font-mono text-xs"
          />
        </label>
        <Input
          label={c.tenant}
          name="tenant"
          value={tenant}
          onChange={(e) => setTenant(e.target.value)}
          placeholder="00000000-0000-0000-0000-000000000000"
          className="font-mono text-xs"
        />
        <ErrorBanner error={error} />
        <div>
          <Button variant="primary" onClick={() => void run()} loading={busy}>
            {!busy && <Play className="size-4" aria-hidden />}
            {c.run}
          </Button>
        </div>
        {result && (
          <div className="grid gap-1.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              {result.ok ? c.output : <span className="text-danger">{c.failed}</span>}
              <span className="text-xs font-normal text-fg-muted tabular-nums">{result.durationMs} ms</span>
            </div>
            <Json value={result.ok ? result.output : result.error} />
          </div>
        )}
      </div>
    </Card>
  );
}
