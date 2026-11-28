import { CheckCircle2, TriangleAlert } from "lucide-react";
import { Card, ErrorBanner, PageHeader, Spinner, Stat } from "../components/ui";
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

export function Dashboard() {
  const { t, fmtNumber } = useI18n();
  const { data, error, loading, reload } = useQuery<Overview>("/api/v1/admin/overview");
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorBanner error={error} onRetry={reload} />;
  if (!data) return null;
  const issues = data.jobs.failed + data.jobs.deadLetter + data.counts.mailFailures24h;
  return (
    <>
      <PageHeader title={t("dash.title")} />
      <div
        className={`mb-5 flex items-center gap-2 rounded-xl border px-4 py-3 text-sm ${issues ? "border-warn/30 bg-warn/8 text-warn" : "border-ok/30 bg-ok/8 text-ok"}`}
        role="status"
      >
        {issues ? (
          <TriangleAlert className="size-4" aria-hidden />
        ) : (
          <CheckCircle2 className="size-4" aria-hidden />
        )}
        {issues ? t("dash.attention") : t("dash.allGood")}
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={t("dash.users")}
          value={fmtNumber(data.counts.users)}
          hint={`+${fmtNumber(data.counts.usersLast30Days)} ${t("dash.new30")}`}
        />
        <Stat label={t("dash.tenants")} value={fmtNumber(data.counts.tenants)} />
        <Stat label={t("dash.sessions")} value={fmtNumber(data.counts.activeSessions)} />
        <Stat
          label={t("dash.db")}
          value={formatBytes(data.database.sizeBytes)}
          hint={`PostgreSQL ${data.database.version}`}
        />
        <Stat
          label={t("dash.memory")}
          value={formatBytes(data.process.rssBytes)}
          hint={`Heap ${formatBytes(data.process.heapUsedBytes)}`}
        />
        <Stat
          label={t("dash.cpu")}
          value={`${data.process.cpuPercent} %`}
          hint={`Load ${data.process.loadAvg.map((l) => l.toFixed(2)).join(" / ")}`}
        />
        <Stat
          label={t("dash.failedJobs")}
          value={fmtNumber(data.jobs.failed)}
          hint={`DLQ ${fmtNumber(data.jobs.deadLetter)}`}
          tone={data.jobs.failed ? "warn" : undefined}
        />
        <Stat
          label={t("dash.mailFailures")}
          value={fmtNumber(data.counts.mailFailures24h)}
          tone={data.counts.mailFailures24h ? "warn" : undefined}
        />
      </div>
      <div className="mt-5 grid gap-3 md:grid-cols-2">
        <Card title={t("dash.health")}>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-fg-muted">{t("dash.uptime")}</dt>
            <dd className="tabular-nums">{uptime(data.uptimeSeconds)}</dd>
            <dt className="text-fg-muted">{t("dash.connections")}</dt>
            <dd className="tabular-nums">{data.database.connections}</dd>
            <dt className="text-fg-muted">Audit (24 h)</dt>
            <dd className="tabular-nums">{fmtNumber(data.counts.auditEvents24h)}</dd>
            <dt className="text-fg-muted">{t("system.version")}</dt>
            <dd>{data.version}</dd>
          </dl>
        </Card>
        <Card title={t("system.pools")}>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            {Object.entries(data.database.pools).map(([k, p]) => (
              <div key={k} className="contents">
                <dt className="text-fg-muted">{k}</dt>
                <dd className="tabular-nums">
                  {p.total} total · {p.idle} idle · {p.waiting} waiting
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>
    </>
  );
}
