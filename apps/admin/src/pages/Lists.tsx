import { ListChecks, RefreshCw, Search } from "lucide-react";
import { useState } from "react";
import {
  Badge,
  Button,
  Card,
  type Column,
  ConfirmDialog,
  DataTable,
  EmptyState,
  ErrorBanner,
  Input,
  PageHeader,
  Spinner,
} from "../components/ui";
import { api } from "../lib/api";
import { usePagedList, useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";

function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="relative w-full sm:w-72">
      <Search
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fg-muted"
        aria-hidden
      />
      <Input
        type="search"
        aria-label={placeholder ?? t("app.search")}
        placeholder={placeholder ?? t("app.search")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="pl-9"
      />
    </div>
  );
}

function Footer({ hasMore, loading, onMore }: { hasMore: boolean; loading: boolean; onMore: () => void }) {
  const { t } = useI18n();
  if (!hasMore) return null;
  return (
    <div className="flex justify-center border-t border-border p-3">
      <Button onClick={onMore} loading={loading}>
        {t("app.loadMore")}
      </Button>
    </div>
  );
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  email_verified: boolean;
  role: string;
  banned: boolean;
  created_at: string;
  last_active: string | null;
  two_factor: boolean;
  tenants: number;
}

type Pending = { kind: "ban" | "unban" | "revoke"; user: UserRow } | null;

export function Users({ selfId }: { selfId: string }) {
  const { t, fmtDate } = useI18n();
  const [q, setQ] = useState("");
  const list = usePagedList<UserRow>("/api/v1/admin/users", q);
  const [pending, setPending] = useState<Pending>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function run() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const path = `/api/v1/admin/users/${pending.user.id}/${pending.kind === "revoke" ? "revoke-sessions" : pending.kind}`;
      await api(path, { method: "POST", json: pending.kind === "ban" ? { reason } : {} });
      setPending(null);
      setReason("");
      await list.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<UserRow>[] = [
    {
      key: "email",
      header: t("users.email"),
      cell: (u) => (
        <div className="min-w-0">
          <div className="truncate font-medium">{u.email}</div>
          <div className="truncate text-xs text-fg-muted">
            {u.name || "–"} {u.role === "admin" && <Badge>admin</Badge>}{" "}
            {u.two_factor && <Badge tone="ok">2FA</Badge>}
          </div>
        </div>
      ),
    },
    {
      key: "status",
      header: t("users.status"),
      cell: (u) =>
        u.banned ? (
          <Badge tone="danger">{t("users.banned")}</Badge>
        ) : u.email_verified ? (
          <Badge tone="ok">{t("users.verified")}</Badge>
        ) : (
          <Badge tone="warn">{t("users.unverified")}</Badge>
        ),
    },
    {
      key: "tenants",
      header: t("nav.tenants"),
      cell: (u) => u.tenants,
      wide: true,
      className: "tabular-nums",
    },
    { key: "created", header: t("users.created"), cell: (u) => fmtDate(u.created_at), wide: true },
    { key: "active", header: t("users.lastActive"), cell: (u) => fmtDate(u.last_active), wide: true },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "text-right whitespace-nowrap",
      cell: (u) =>
        u.id === selfId ? null : (
          <div className="flex justify-end gap-1">
            <Button size="sm" variant="ghost" onClick={() => setPending({ kind: "revoke", user: u })}>
              {t("users.revoke")}
            </Button>
            {u.banned ? (
              <Button size="sm" onClick={() => setPending({ kind: "unban", user: u })}>
                {t("users.unban")}
              </Button>
            ) : (
              <Button size="sm" variant="dangerSubtle" onClick={() => setPending({ kind: "ban", user: u })}>
                {t("users.ban")}
              </Button>
            )}
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader title={t("users.title")} actions={<SearchBox value={q} onChange={setQ} />} />
      <Card flush>
        <div className="p-3 empty:hidden">
          <ErrorBanner error={list.error ?? error} onRetry={list.reload} />
        </div>
        {list.loading && !list.items.length ? (
          <Spinner />
        ) : (
          <DataTable rows={list.items} columns={columns} rowKey={(u) => u.id} />
        )}
        <Footer hasMore={list.hasMore} loading={list.loading} onMore={() => void list.loadMore()} />
      </Card>
      <ConfirmDialog
        open={pending !== null}
        title={pending ? `${pending.user.email}` : ""}
        danger={pending?.kind === "ban"}
        busy={busy}
        confirmLabel={
          pending
            ? t(
                pending.kind === "ban"
                  ? "users.ban"
                  : pending.kind === "unban"
                    ? "users.unban"
                    : "users.revoke",
              )
            : undefined
        }
        onConfirm={() => void run()}
        onClose={() => setPending(null)}
      >
        {pending?.kind === "ban" && (
          <div className="grid gap-3">
            <p>{t("users.banConfirm")}</p>
            <Input
              label={t("users.reason")}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
            />
          </div>
        )}
        {pending?.kind === "revoke" && <p>{t("users.revokeConfirm")}</p>}
      </ConfirmDialog>
    </>
  );
}

interface TenantRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  status: string;
  owner_email: string;
  members: number;
  created_at: string;
}

export function Tenants() {
  const { t, fmtDate } = useI18n();
  const [q, setQ] = useState("");
  const list = usePagedList<TenantRow>("/api/v1/admin/tenants", q);
  const [pending, setPending] = useState<TenantRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function toggle(row: TenantRow) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/v1/admin/tenants/${row.id}/status`, {
        method: "POST",
        json: { status: row.status === "active" ? "suspended" : "active" },
      });
      setPending(null);
      await list.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const columns: Column<TenantRow>[] = [
    {
      key: "name",
      header: t("tenants.name"),
      cell: (r) => (
        <div>
          <div className="font-medium">{r.name}</div>
          <div className="font-mono text-xs text-fg-muted">{r.slug}</div>
        </div>
      ),
    },
    { key: "kind", header: "Typ", cell: (r) => <Badge>{r.kind}</Badge>, wide: true },
    { key: "owner", header: t("tenants.owner"), cell: (r) => r.owner_email, wide: true },
    { key: "members", header: t("tenants.members"), cell: (r) => r.members, className: "tabular-nums" },
    {
      key: "status",
      header: t("users.status"),
      cell: (r) => <Badge tone={r.status === "active" ? "ok" : "danger"}>{r.status}</Badge>,
    },
    { key: "created", header: t("users.created"), cell: (r) => fmtDate(r.created_at), wide: true },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "text-right",
      cell: (r) =>
        r.status === "active" ? (
          <Button size="sm" variant="dangerSubtle" onClick={() => setPending(r)}>
            {t("tenants.suspend")}
          </Button>
        ) : (
          <Button size="sm" onClick={() => void toggle(r)}>
            {t("tenants.activate")}
          </Button>
        ),
    },
  ];
  return (
    <>
      <PageHeader title={t("tenants.title")} actions={<SearchBox value={q} onChange={setQ} />} />
      <Card flush>
        <div className="p-3 empty:hidden">
          <ErrorBanner error={list.error ?? error} onRetry={list.reload} />
        </div>
        {list.loading && !list.items.length ? (
          <Spinner />
        ) : (
          <DataTable rows={list.items} columns={columns} rowKey={(r) => r.id} />
        )}
        <Footer hasMore={list.hasMore} loading={list.loading} onMore={() => void list.loadMore()} />
      </Card>
      <ConfirmDialog
        open={pending !== null}
        title={pending?.name ?? ""}
        danger
        busy={busy}
        confirmLabel={t("tenants.suspend")}
        onConfirm={() => pending && void toggle(pending)}
        onClose={() => setPending(null)}
      >
        {t("tenants.suspendConfirm")}
      </ConfirmDialog>
    </>
  );
}

interface AuditRow {
  id: string;
  occurred_at: string;
  tenant_id: string | null;
  actor_type: string;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
}

export function Audit() {
  const { t, fmtDate } = useI18n();
  const [q, setQ] = useState("");
  const list = usePagedList<AuditRow>("/api/v1/admin/audit", q);
  const columns: Column<AuditRow>[] = [
    {
      key: "time",
      header: t("audit.time"),
      cell: (r) => <span className="whitespace-nowrap">{fmtDate(r.occurred_at)}</span>,
    },
    {
      key: "action",
      header: t("audit.action"),
      cell: (r) => <code className="font-mono text-xs">{r.action}</code>,
    },
    {
      key: "actor",
      header: t("audit.actor"),
      cell: (r) => (
        <span className="text-xs">
          <Badge>{r.actor_type}</Badge>{" "}
          <span className="font-mono text-fg-muted">{r.actor_id?.slice(0, 8) ?? ""}</span>
        </span>
      ),
      wide: true,
    },
    {
      key: "target",
      header: t("audit.target"),
      cell: (r) =>
        r.target_type ? (
          <span className="font-mono text-xs text-fg-muted">{`${r.target_type}:${r.target_id?.slice(0, 8) ?? ""}`}</span>
        ) : (
          "–"
        ),
      wide: true,
    },
  ];
  return (
    <>
      <PageHeader
        title={t("audit.title")}
        actions={<SearchBox value={q} onChange={setQ} placeholder={t("audit.filter")} />}
      />
      <Card flush>
        <div className="p-3 empty:hidden">
          <ErrorBanner error={list.error} onRetry={list.reload} />
        </div>
        {list.loading && !list.items.length ? (
          <Spinner />
        ) : (
          <DataTable rows={list.items} columns={columns} rowKey={(r) => r.id} />
        )}
        <Footer hasMore={list.hasMore} loading={list.loading} onMore={() => void list.loadMore()} />
      </Card>
    </>
  );
}

interface QueueRow {
  name: string;
  queued: number;
  active: number;
  failed: number;
  total: number;
}

export function Jobs() {
  const { t } = useI18n();
  const { data, error, loading, reload } = useQuery<{ items: QueueRow[] }>("/api/v1/admin/jobs");
  const columns: Column<QueueRow>[] = [
    {
      key: "name",
      header: t("jobs.queue"),
      cell: (r) => <code className="font-mono text-xs">{r.name}</code>,
    },
    { key: "queued", header: t("jobs.queued"), cell: (r) => r.queued, className: "tabular-nums" },
    { key: "active", header: t("jobs.active"), cell: (r) => r.active, className: "tabular-nums" },
    {
      key: "failed",
      header: t("jobs.failed"),
      cell: (r) => (r.failed ? <Badge tone="danger">{r.failed}</Badge> : 0),
      className: "tabular-nums",
    },
    { key: "total", header: t("jobs.total"), cell: (r) => r.total, className: "tabular-nums", wide: true },
  ];
  return (
    <>
      <PageHeader
        title={t("jobs.title")}
        actions={
          <Button onClick={() => void reload()} loading={loading}>
            <RefreshCw className="size-4" aria-hidden />
            {t("app.refresh")}
          </Button>
        }
      />
      <Card flush>
        {error && (error as { code?: string }).code === "MODULE_DISABLED" ? (
          <EmptyState icon={ListChecks} title={t("jobs.disabled")} />
        ) : (
          <>
            <div className="p-3 empty:hidden">
              <ErrorBanner error={error} onRetry={reload} />
            </div>
            {loading && !data ? (
              <Spinner />
            ) : (
              <DataTable rows={data?.items ?? []} columns={columns} rowKey={(r) => r.name} />
            )}
          </>
        )}
      </Card>
    </>
  );
}
