import { type FormEvent, useState } from "react";
import {
  Badge,
  Button,
  Card,
  type Column,
  ConfirmDialog,
  DataTable,
  ErrorBanner,
  Input,
  PageHeader,
  Spinner,
} from "../components/ui";
import { api, formatBytes } from "../lib/api";
import { useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";

interface BucketRow {
  name: string;
  driver: string;
  public: boolean;
  tenantScoped: boolean;
  encrypted: boolean;
  maxFileSize: number;
  allowedMimeTypes: string[];
  retentionDays: number | null;
  objects: number;
  bytes: number;
}

function Check({ label, name, defaultChecked }: { label: string; name: string; defaultChecked?: boolean }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} className="size-4 accent-current" />
      {label}
    </label>
  );
}

export function Storage() {
  const { t, fmtNumber } = useI18n();
  const { data, error, loading, reload } = useQuery<{ drivers: string[]; items: BucketRow[] }>(
    "/api/v1/admin/storage/buckets",
  );
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [pending, setPending] = useState<BucketRow | null>(null);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setBusy(true);
    setFormError(null);
    try {
      await api("/api/v1/admin/storage/buckets", {
        method: "POST",
        json: {
          name: String(f.get("name")),
          driver: String(f.get("driver")),
          public: f.get("public") === "on",
          tenantScoped: f.get("tenantScoped") === "on",
          encrypted: f.get("encrypted") === "on",
          maxFileSize: Math.round(Number(f.get("maxSize") || 50) * 1024 * 1024),
          allowedMimeTypes: String(f.get("mime") || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          retentionDays: f.get("retention") ? Number(f.get("retention")) : null,
        },
      });
      form.reset();
      await reload();
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove(b: BucketRow) {
    setBusy(true);
    setFormError(null);
    try {
      await api(`/api/v1/admin/storage/buckets/${b.name}`, { method: "DELETE" });
      setPending(null);
      await reload();
    } catch (err) {
      setFormError(err);
      setPending(null);
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<BucketRow>[] = [
    {
      key: "name",
      header: t("storage.name"),
      cell: (b) => <code className="font-mono text-sm">{b.name}</code>,
    },
    { key: "driver", header: t("storage.driver"), cell: (b) => <Badge>{b.driver}</Badge> },
    {
      key: "flags",
      header: "",
      wide: true,
      cell: (b) => (
        <div className="flex flex-wrap gap-1">
          {b.public && <Badge tone="warn">{t("storage.public")}</Badge>}
          {b.tenantScoped && <Badge>{t("storage.tenantScoped")}</Badge>}
          {b.encrypted && <Badge tone="ok">{t("storage.encrypted")}</Badge>}
        </div>
      ),
    },
    {
      key: "objects",
      header: t("storage.objects"),
      cell: (b) => fmtNumber(b.objects),
      className: "tabular-nums",
    },
    { key: "bytes", header: t("storage.size"), cell: (b) => formatBytes(b.bytes), className: "tabular-nums" },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "text-right whitespace-nowrap",
      cell: (b) => (
        <Button size="sm" variant="ghost" disabled={b.objects > 0} onClick={() => setPending(b)}>
          {t("storage.delete")}
        </Button>
      ),
    },
  ];

  if (loading && !data) return <Spinner />;
  return (
    <>
      <PageHeader title={t("storage.title")} />
      <ErrorBanner error={error ?? formError} onRetry={reload} />
      <div className="mt-3 grid gap-4 lg:grid-cols-[1fr_340px]">
        <Card
          title={t("storage.title")}
          actions={
            <span className="text-xs text-fg-muted">
              {t("storage.drivers")}: {data?.drivers.join(", ")}
            </span>
          }
        >
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(b) => b.name} />
        </Card>
        <Card title={t("storage.new")}>
          <form className="grid gap-3" onSubmit={create}>
            <Input label={t("storage.name")} name="name" required pattern="[a-z0-9][a-z0-9_\-]{1,62}" />
            <label className="grid gap-1.5 text-sm font-medium">
              {t("storage.driver")}
              <select name="driver" className="h-10 rounded-lg border border-border bg-surface px-3 text-sm">
                {data?.drivers.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <Input label={t("storage.maxSize")} name="maxSize" type="number" min={1} defaultValue={50} />
            <Input label={t("storage.mimeTypes")} name="mime" placeholder="image/*, application/pdf" />
            <Input label={t("storage.retention")} name="retention" type="number" min={1} />
            <Check label={t("storage.tenantScoped")} name="tenantScoped" defaultChecked />
            <Check label={t("storage.encrypted")} name="encrypted" />
            <Check label={t("storage.public")} name="public" />
            <Button type="submit" variant="primary" loading={busy}>
              {t("storage.new")}
            </Button>
          </form>
        </Card>
      </div>
      <ConfirmDialog
        open={pending !== null}
        title={pending?.name ?? ""}
        danger
        busy={busy}
        confirmLabel={t("storage.delete")}
        onConfirm={() => pending && void remove(pending)}
        onClose={() => setPending(null)}
      >
        {t("storage.deleteConfirm")}
      </ConfirmDialog>
    </>
  );
}

interface SecretRow {
  name: string;
  description: string | null;
  currentVersion: number;
  updatedAt: string;
}

export function Secrets() {
  const { t, fmtDate } = useI18n();
  const { data, error, loading, reload } = useQuery<{ items: SecretRow[] }>("/api/v1/admin/secrets");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [pending, setPending] = useState<SecretRow | null>(null);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setBusy(true);
    setFormError(null);
    try {
      await api(`/api/v1/admin/secrets/${encodeURIComponent(String(f.get("name")))}`, {
        method: "PUT",
        json: {
          value: String(f.get("value")),
          ...(f.get("description") ? { description: String(f.get("description")) } : {}),
        },
      });
      form.reset();
      await reload();
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<SecretRow>[] = [
    {
      key: "name",
      header: t("storage.name"),
      cell: (s) => (
        <div>
          <code className="font-mono text-sm">{s.name}</code>
          {s.description && <div className="text-xs text-fg-muted">{s.description}</div>}
        </div>
      ),
    },
    { key: "version", header: t("secrets.version"), cell: (s) => <Badge>v{s.currentVersion}</Badge> },
    { key: "updated", header: t("secrets.updated"), cell: (s) => fmtDate(s.updatedAt), wide: true },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      className: "text-right whitespace-nowrap",
      cell: (s) => (
        <Button size="sm" variant="ghost" onClick={() => setPending(s)}>
          {t("secrets.delete")}
        </Button>
      ),
    },
  ];

  if (loading && !data) return <Spinner />;
  return (
    <>
      <PageHeader title={t("secrets.title")} />
      <p className="mb-3 text-sm text-fg-muted">{t("secrets.intro")}</p>
      <ErrorBanner error={error ?? formError} onRetry={reload} />
      <div className="mt-3 grid gap-4 lg:grid-cols-[1fr_340px]">
        <Card>
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(s) => s.name} />
        </Card>
        <Card title={t("secrets.save")}>
          <form className="grid gap-3" onSubmit={save} autoComplete="off">
            <Input label={t("secrets.name")} name="name" required pattern="[A-Z][A-Z0-9_]{1,63}" />
            <Input
              label={t("secrets.value")}
              name="value"
              type="password"
              required
              autoComplete="new-password"
            />
            <Input label={t("secrets.description")} name="description" maxLength={500} />
            <Button type="submit" variant="primary" loading={busy}>
              {t("secrets.save")}
            </Button>
          </form>
        </Card>
      </div>
      <ConfirmDialog
        open={pending !== null}
        title={pending?.name ?? ""}
        danger
        busy={busy}
        confirmLabel={t("secrets.delete")}
        onConfirm={async () => {
          if (!pending) return;
          setBusy(true);
          try {
            await api(`/api/v1/admin/secrets/${pending.name}`, { method: "DELETE" });
            setPending(null);
            await reload();
          } catch (err) {
            setFormError(err);
          } finally {
            setBusy(false);
          }
        }}
        onClose={() => setPending(null)}
      >
        {t("secrets.deleteConfirm")}
      </ConfirmDialog>
    </>
  );
}

interface FnRow {
  name: string;
  description: string | null;
  auth: string;
  methods: string[];
  cron: string | null;
  events: string[];
  calls24h: number;
  errors24h: number;
  p50Ms: number | null;
  p95Ms: number | null;
  lastRun: string | null;
}

export function Functions() {
  const { t, fmtDate, fmtNumber } = useI18n();
  const { data, error, loading, reload } = useQuery<{ items: FnRow[] }>("/api/v1/admin/functions");
  const columns: Column<FnRow>[] = [
    {
      key: "name",
      header: t("storage.name"),
      cell: (f) => (
        <div>
          <code className="font-mono text-sm">{f.name}</code>
          {f.description && <div className="text-xs text-fg-muted">{f.description}</div>}
        </div>
      ),
    },
    {
      key: "auth",
      header: t("functions.auth"),
      cell: (f) => <Badge tone={f.auth === "public" ? "warn" : "neutral"}>{f.auth}</Badge>,
    },
    {
      key: "trigger",
      header: t("functions.trigger"),
      wide: true,
      cell: (f) => (
        <span className="text-xs text-fg-muted">
          {[f.auth !== "internal" ? f.methods.join("/") : null, f.cron ? `cron ${f.cron}` : null, ...f.events]
            .filter(Boolean)
            .join(" · ")}
        </span>
      ),
    },
    {
      key: "calls",
      header: t("functions.calls"),
      cell: (f) => fmtNumber(f.calls24h),
      className: "tabular-nums",
    },
    {
      key: "errors",
      header: t("functions.errors"),
      cell: (f) => (f.errors24h ? <Badge tone="danger">{f.errors24h}</Badge> : 0),
    },
    {
      key: "lat",
      header: t("functions.latency"),
      wide: true,
      cell: (f) => (f.p50Ms === null ? "–" : `${f.p50Ms} / ${f.p95Ms} ms`),
      className: "tabular-nums",
    },
    { key: "last", header: t("functions.lastRun"), wide: true, cell: (f) => fmtDate(f.lastRun) },
  ];
  if (loading && !data) return <Spinner />;
  return (
    <>
      <PageHeader
        title={t("functions.title")}
        actions={<Button onClick={() => void reload()}>{t("app.retry")}</Button>}
      />
      <ErrorBanner error={error} onRetry={reload} />
      <Card>
        {data && data.items.length === 0 ? (
          <p className="text-sm text-fg-muted">{t("functions.none")}</p>
        ) : (
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(f) => f.name} />
        )}
      </Card>
    </>
  );
}
