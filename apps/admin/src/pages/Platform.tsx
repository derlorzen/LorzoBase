import { HardDrive, KeyRound, Plus, RefreshCw, SquareFunction } from "lucide-react";
import { type FormEvent, useState } from "react";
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
  Modal,
  PageHeader,
  Spinner,
} from "../components/ui";
import { api, formatBytes } from "../lib/api";
import { useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import { FunctionDetail } from "./FunctionDetail";
import { BucketFiles, BucketSettings } from "./StorageFiles";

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
  const [creating, setCreating] = useState(false);
  const [browsing, setBrowsing] = useState<BucketRow | null>(null);
  const [editing, setEditing] = useState<BucketRow | null>(null);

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
      setCreating(false);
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
      cell: (b) => (
        <button
          type="button"
          onClick={() => setBrowsing(b)}
          className="rounded font-mono text-sm underline decoration-border underline-offset-4 hover:decoration-fg"
        >
          {b.name}
        </button>
      ),
    },
    { key: "driver", header: t("storage.driver"), cell: (b) => <Badge>{b.driver}</Badge> },
    {
      key: "flags",
      header: "",
      wide: true,
      cell: (b) =>
        !b.public && !b.tenantScoped && !b.encrypted ? null : (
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
        <div className="flex justify-end gap-1">
          <Button size="sm" variant="ghost" onClick={() => setBrowsing(b)}>
            {t("storage.files")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(b)}>
            {t("storage.settings")}
          </Button>
          <Button
            size="sm"
            variant="dangerSubtle"
            disabled={b.objects > 0}
            title={b.objects > 0 ? t("storage.deleteNotEmpty") : undefined}
            onClick={() => setPending(b)}
          >
            {t("storage.delete")}
          </Button>
        </div>
      ),
    },
  ];

  if (loading && !data) return <Spinner />;
  if (browsing)
    return (
      <BucketFiles
        bucket={browsing}
        onBack={() => {
          setBrowsing(null);
          void reload();
        }}
      />
    );
  return (
    <>
      <BucketSettings
        bucket={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void reload();
        }}
      />
      <PageHeader
        title={t("storage.title")}
        description={t("storage.description")}
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus className="size-4" aria-hidden />
            {t("storage.new")}
          </Button>
        }
      />
      <ErrorBanner error={error ?? (creating ? null : formError)} onRetry={reload} />
      <Card
        flush
        className="mt-3"
        title={t("storage.buckets")}
        description={`${t("storage.drivers")}: ${data?.drivers.join(", ") ?? "–"}`}
      >
        {data && data.items.length === 0 ? (
          <EmptyState
            icon={HardDrive}
            title={t("storage.emptyTitle")}
            action={
              <Button onClick={() => setCreating(true)}>
                <Plus className="size-4" aria-hidden />
                {t("storage.new")}
              </Button>
            }
          >
            {t("storage.emptyText")}
          </EmptyState>
        ) : (
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(b) => b.name} />
        )}
      </Card>
      <Modal open={creating} title={t("storage.new")} onClose={() => setCreating(false)}>
        <form className="grid gap-4" onSubmit={create}>
          <ErrorBanner error={formError} />
          <Input
            label={t("storage.name")}
            name="name"
            required
            pattern="[a-z0-9][a-z0-9_\-]{1,62}"
            placeholder="avatars"
            autoComplete="off"
          />
          <div className="grid gap-4 sm:grid-cols-2">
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
          </div>
          <Input label={t("storage.mimeTypes")} name="mime" placeholder="image/*, application/pdf" />
          <Input label={t("storage.retention")} name="retention" type="number" min={1} />
          <fieldset className="grid gap-2 rounded-lg border border-border p-3">
            <legend className="px-1 text-xs font-medium text-fg-muted">{t("storage.access")}</legend>
            <Check label={t("storage.tenantScoped")} name="tenantScoped" defaultChecked />
            <Check label={t("storage.encrypted")} name="encrypted" />
            <Check label={t("storage.public")} name="public" />
          </fieldset>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setCreating(false)}>{t("app.cancel")}</Button>
            <Button type="submit" variant="primary" loading={busy}>
              {t("storage.create")}
            </Button>
          </div>
        </form>
      </Modal>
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
  /** null = closed; name "" = new secret, otherwise new version of that secret. */
  const [editing, setEditing] = useState<{ name: string } | null>(null);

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
      setEditing(null);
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
        <div className="flex justify-end gap-1">
          <Button size="sm" variant="ghost" onClick={() => setEditing({ name: s.name })}>
            {t("secrets.rotate")}
          </Button>
          <Button size="sm" variant="dangerSubtle" onClick={() => setPending(s)}>
            {t("secrets.delete")}
          </Button>
        </div>
      ),
    },
  ];

  if (loading && !data) return <Spinner />;
  return (
    <>
      <PageHeader
        title={t("secrets.title")}
        description={t("secrets.intro")}
        actions={
          <Button variant="primary" onClick={() => setEditing({ name: "" })}>
            <Plus className="size-4" aria-hidden />
            {t("secrets.new")}
          </Button>
        }
      />
      <ErrorBanner error={error ?? (editing ? null : formError)} onRetry={reload} />
      <Card flush className="mt-3">
        {data && data.items.length === 0 ? (
          <EmptyState icon={KeyRound} title={t("secrets.emptyTitle")}>
            {t("secrets.emptyText")}
          </EmptyState>
        ) : (
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(s) => s.name} />
        )}
      </Card>
      <Modal
        open={editing !== null}
        title={editing?.name ? `${t("secrets.rotate")}: ${editing.name}` : t("secrets.new")}
        description={t("secrets.writeOnly")}
        onClose={() => setEditing(null)}
      >
        <form className="grid gap-4" onSubmit={save} autoComplete="off" key={editing?.name ?? "closed"}>
          <ErrorBanner error={formError} />
          <Input
            label={t("secrets.name")}
            name="name"
            required
            pattern="[A-Z][A-Z0-9_]{1,63}"
            placeholder="OPENAI_API_KEY"
            defaultValue={editing?.name ?? ""}
            readOnly={Boolean(editing?.name)}
            className="font-mono"
          />
          <Input
            label={t("secrets.value")}
            name="value"
            type="password"
            required
            autoComplete="new-password"
          />
          <Input label={t("secrets.description")} name="description" maxLength={500} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEditing(null)}>{t("app.cancel")}</Button>
            <Button type="submit" variant="primary" loading={busy}>
              {t("secrets.save")}
            </Button>
          </div>
        </form>
      </Modal>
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
  const [selected, setSelected] = useState<FnRow | null>(null);
  const columns: Column<FnRow>[] = [
    {
      key: "name",
      header: t("storage.name"),
      cell: (f) => (
        <div>
          <button
            type="button"
            onClick={() => setSelected(f)}
            className="rounded font-mono text-sm underline decoration-border underline-offset-4 hover:decoration-fg"
          >
            {f.name}
          </button>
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
  if (selected)
    return (
      <FunctionDetail
        fn={selected}
        onBack={() => {
          setSelected(null);
          void reload();
        }}
      />
    );
  if (loading && !data) return <Spinner />;
  return (
    <>
      <PageHeader
        title={t("functions.title")}
        description={t("functions.description")}
        actions={
          data && data.items.length > 0 ? (
            <Button onClick={() => void reload()} loading={loading}>
              <RefreshCw className="size-4" aria-hidden />
              {t("app.refresh")}
            </Button>
          ) : undefined
        }
      />
      <ErrorBanner error={error} onRetry={reload} />
      <Card flush>
        {data && data.items.length === 0 ? (
          <EmptyState icon={SquareFunction} title={t("functions.emptyTitle")}>
            {t("functions.none")}
          </EmptyState>
        ) : (
          <DataTable rows={data?.items ?? []} columns={columns} rowKey={(f) => f.name} />
        )}
      </Card>
    </>
  );
}
