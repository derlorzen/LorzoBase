import { CheckCircle2, TriangleAlert } from "lucide-react";
import { Card, ErrorBanner, PageHeader, Spinner } from "../components/ui";
import { formatBytes } from "../lib/api";
import { useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";

export interface Overview {
  version: string;
  modules: string[];
  uptimeSeconds: number;
  process: {
    rssBytes: number;
    heapUsedBytes: number;
    cpuPercent: number;
    node: string;
    arch: string;
    loadAvg: number[];
  };
  database: {
    sizeBytes: number;
    connections: number;
    version: string;
    pools: Record<string, { total: number; idle: number; waiting: number }>;
  };
  counts: {
    users: number;
    usersLast30Days: number;
    bannedUsers: number;
    activeSessions: number;
    tenants: number;
    mailFailures24h: number;
    auditEvents24h: number;
  };
  jobs: {
    failed: number;
    deadLetter: number;
    queues: { name: string; queued: number; active: number; failed: number; total: number }[];
  };
}

export function uptime(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

interface Metric {
  label: string;
  value: string;
  hint?: string;
  tone?: "warn" | "danger";
}

/** One bordered strip with dividers instead of a grid of separate cards. */
function MetricStrip({ title, items }: { title: string; items: Metric[] }) {
  return (
    <section aria-label={title} className="min-w-0">
      <h2 className="mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">{title}</h2>
      <dl className="grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-surface shadow-xs sm:grid-cols-4">
        {items.map((m, i) => (
          <div
            key={m.label}
            className={`min-w-0 p-4 ${i % 2 ? "border-l" : ""} ${i >= 2 ? "border-t sm:border-t-0" : ""} ${i === 2 ? "sm:border-l" : ""} border-border`}
          >
            <dt className="truncate text-xs text-fg-muted">{m.label}</dt>
            <dd
              className={`mt-1 text-2xl font-semibold tracking-tight tabular-nums ${m.tone === "danger" ? "text-danger" : m.tone === "warn" ? "text-warn" : ""}`}
            >
              {m.value}
            </dd>
            {m.hint && <dd className="mt-0.5 truncate text-xs text-fg-muted">{m.hint}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}

export function Dashboard() {
  const { t, fmtNumber } = useI18n();
  const { data, error, loading, reload } = useQuery<Overview>("/api/v1/admin/overview");
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorBanner error={error} onRetry={reload} />;
  if (!data) return null;
  const problems = [
    data.jobs.failed ? `${fmtNumber(data.jobs.failed)} ${t("dash.failedJobs")}` : null,
    data.jobs.deadLetter ? `${fmtNumber(data.jobs.deadLetter)} DLQ` : null,
    data.counts.mailFailures24h
      ? `${fmtNumber(data.counts.mailFailures24h)} ${t("dash.mailFailures")}`
      : null,
    Object.values(data.database.pools).some((p) => p.waiting > 0) ? t("dash.poolWaiting") : null,
  ].filter(Boolean) as string[];
  return (
    <>
      <PageHeader
        title={t("dash.title")}
        description={`LorzoBase ${data.version} · ${t("dash.uptime")} ${uptime(data.uptimeSeconds)} · PostgreSQL ${data.database.version.split(" ")[0]}`}
      />
      <div
        className={`mb-6 flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${problems.length ? "border-warn/40 bg-warn/8" : "border-ok/30 bg-ok/8"}`}
        role="status"
      >
        {problems.length ? (
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
        ) : (
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
        )}
        <div>
          <div className={`font-medium ${problems.length ? "text-warn" : "text-ok"}`}>
            {problems.length ? t("dash.attention") : t("dash.allGood")}
          </div>
          {problems.length > 0 && <div className="text-fg-muted">{problems.join(" · ")}</div>}
        </div>
      </div>
      <div className="grid gap-6">
        <MetricStrip
          title={t("dash.usage")}
          items={[
            {
              label: t("dash.users"),
              value: fmtNumber(data.counts.users),
              hint: `+${fmtNumber(data.counts.usersLast30Days)} ${t("dash.new30")}`,
            },
            { label: t("dash.tenants"), value: fmtNumber(data.counts.tenants) },
            { label: t("dash.sessions"), value: fmtNumber(data.counts.activeSessions) },
            { label: "Audit (24 h)", value: fmtNumber(data.counts.auditEvents24h) },
          ]}
        />
        <MetricStrip
          title={t("dash.resources")}
          items={[
            { label: t("dash.db"), value: formatBytes(data.database.sizeBytes) },
            {
              label: t("dash.memory"),
              value: formatBytes(data.process.rssBytes),
              hint: `Heap ${formatBytes(data.process.heapUsedBytes)}`,
            },
            {
              label: t("dash.cpu"),
              value: `${data.process.cpuPercent} %`,
              hint: `Load ${data.process.loadAvg.map((l) => l.toFixed(2)).join(" / ")}`,
            },
            { label: t("dash.connections"), value: fmtNumber(data.database.connections) },
          ]}
        />
        <div className="grid gap-4 md:grid-cols-2">
          <Card title={t("dash.health")}>
            <dl className="grid grid-cols-[1fr_auto] gap-y-2 text-sm">
              <dt className="text-fg-muted">{t("dash.failedJobs")}</dt>
              <dd className={`tabular-nums ${data.jobs.failed ? "text-warn" : ""}`}>
                {fmtNumber(data.jobs.failed)}
              </dd>
              <dt className="text-fg-muted">Dead letter</dt>
              <dd className={`tabular-nums ${data.jobs.deadLetter ? "text-warn" : ""}`}>
                {fmtNumber(data.jobs.deadLetter)}
              </dd>
              <dt className="text-fg-muted">{t("dash.mailFailures")}</dt>
              <dd className={`tabular-nums ${data.counts.mailFailures24h ? "text-warn" : ""}`}>
                {fmtNumber(data.counts.mailFailures24h)}
              </dd>
              <dt className="text-fg-muted">{t("dash.banned")}</dt>
              <dd className="tabular-nums">{fmtNumber(data.counts.bannedUsers)}</dd>
            </dl>
          </Card>
          <Card title={t("system.pools")}>
            <ul className="grid gap-3 text-sm">
              {Object.entries(data.database.pools).map(([k, p]) => {
                const busy = p.total - p.idle;
                return (
                  <li key={k} className="grid gap-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="font-mono text-xs">{k}</span>
                      <span className="text-xs text-fg-muted tabular-nums">
                        {busy}/{p.total} {t("dash.busy")}
                        {p.waiting ? ` · ${p.waiting} ${t("dash.waiting")}` : ""}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                      <div
                        className={`h-full rounded-full ${p.waiting ? "bg-warn" : "bg-fg/60"}`}
                        style={{ width: `${p.total ? Math.max(4, (busy / p.total) * 100) : 0}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
