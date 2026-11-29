import { ArrowLeft, ChevronRight, Download, File, Folder, FolderOpen } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  Spinner,
} from "../components/ui";
import { api, formatBytes } from "../lib/api";
import { useI18n } from "../lib/i18n";

export interface BucketInfo {
  name: string;
  driver: string;
  public: boolean;
  tenantScoped: boolean;
  encrypted: boolean;
  maxFileSize: number;
  allowedMimeTypes: string[];
  retentionDays: number | null;
}

interface ObjectItem {
  id: string;
  path: string;
  tenantId: string | null;
  tenantName: string | null;
  ownerEmail: string | null;
  size: number;
  mimeType: string;
  encrypted: boolean;
  updatedAt: string;
}

/** Folder-style browser over the flat object paths of one bucket (all tenants). */
export function BucketFiles({ bucket, onBack }: { bucket: BucketInfo; onBack: () => void }) {
  const { t, fmtDate } = useI18n();
  const [prefix, setPrefix] = useState("");
  const [items, setItems] = useState<ObjectItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState<ObjectItem | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const q = new URLSearchParams({ prefix, limit: "200", ...(after ? { cursor: after } : {}) });
        const r = await api<{ items: ObjectItem[]; nextCursor: string | null }>(
          `/api/v1/admin/storage/buckets/${bucket.name}/objects?${q}`,
        );
        setItems((prev) => (after ? [...prev, ...r.items] : r.items));
        setCursor(r.nextCursor);
      } catch (e) {
        setError(e);
      } finally {
        setLoading(false);
      }
    },
    [bucket.name, prefix],
  );
  useEffect(() => {
    void load(null);
  }, [load]);

  // Direct children of the current prefix: sub-folders and files.
  const { folders, files } = useMemo(() => {
    const f = new Map<string, number>();
    const fl: ObjectItem[] = [];
    for (const o of items) {
      const rest = o.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        const name = rest.slice(0, slash);
        f.set(name, (f.get(name) ?? 0) + 1);
      } else fl.push(o);
    }
    return { folders: [...f.entries()].sort(([a], [b]) => a.localeCompare(b)), files: fl };
  }, [items, prefix]);

  const crumbs = prefix ? prefix.replace(/\/$/, "").split("/") : [];

  async function remove(o: ObjectItem) {
    setBusy(true);
    try {
      await api(`/api/v1/admin/storage/objects/${o.id}`, { method: "DELETE" });
      setPending(null);
      setItems((prev) => prev.filter((x) => x.id !== o.id));
    } catch (e) {
      setError(e);
      setPending(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="size-4" aria-hidden />
          {t("storage.buckets")}
        </Button>
        <h1 className="flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight">
          <FolderOpen className="size-5 text-fg-muted" aria-hidden />
          <code className="truncate font-mono">{bucket.name}</code>
        </h1>
        <div className="flex flex-wrap gap-1">
          <Badge>{bucket.driver}</Badge>
          {bucket.public && <Badge tone="warn">{t("storage.public")}</Badge>}
          {bucket.tenantScoped && <Badge>{t("storage.tenantScoped")}</Badge>}
          {bucket.encrypted && <Badge tone="ok">{t("storage.encrypted")}</Badge>}
        </div>
      </div>

      <nav aria-label={t("storage.path")} className="mb-3 flex flex-wrap items-center gap-1 text-sm">
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted" onClick={() => setPrefix("")}>
          {bucket.name}
        </button>
        {crumbs.map((c, i) => (
          <span key={crumbs.slice(0, i + 1).join("/")} className="flex items-center gap-1">
            <ChevronRight className="size-3.5 text-fg-muted" aria-hidden />
            <button
              type="button"
              className="rounded px-1.5 py-0.5 font-mono text-xs hover:bg-muted"
              onClick={() => setPrefix(`${crumbs.slice(0, i + 1).join("/")}/`)}
            >
              {c}
            </button>
          </span>
        ))}
      </nav>

      <ErrorBanner error={error} onRetry={() => void load(null)} />
      <Card flush className="mt-3">
        {loading && !items.length ? (
          <Spinner />
        ) : !folders.length && !files.length ? (
          <EmptyState icon={Folder} title={t("storage.noFiles")} />
        ) : (
          <ul className="divide-y divide-border text-sm">
            {folders.map(([name, count]) => (
              <li key={`d:${name}`}>
                <button
                  type="button"
                  onClick={() => setPrefix(`${prefix}${name}/`)}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-muted/60"
                >
                  <Folder className="size-4 shrink-0 text-fg-muted" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{name}/</span>
                  <span className="text-xs text-fg-muted tabular-nums">
                    {count} {t("storage.filesCount")}
                  </span>
                </button>
              </li>
            ))}
            {files.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                <File className="size-4 shrink-0 text-fg-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs">{o.path.slice(prefix.length)}</div>
                  <div className="truncate text-xs text-fg-muted">
                    {[o.tenantName, o.ownerEmail, o.mimeType].filter(Boolean).join(" · ")}
                    {o.encrypted ? " · 🔒" : ""}
                  </div>
                </div>
                <span className="text-xs text-fg-muted tabular-nums">{formatBytes(o.size)}</span>
                <span className="hidden text-xs text-fg-muted sm:inline">{fmtDate(o.updatedAt)}</span>
                <div className="flex gap-1">
                  <a
                    href={`/api/v1/admin/storage/objects/${o.id}/download`}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm text-fg-muted hover:bg-muted hover:text-fg"
                    aria-label={`${t("storage.download")} ${o.path}`}
                  >
                    <Download className="size-4" aria-hidden />
                    <span className="sr-only sm:not-sr-only">{t("storage.download")}</span>
                  </a>
                  <Button size="sm" variant="dangerSubtle" onClick={() => setPending(o)}>
                    {t("storage.deleteFile")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {cursor && (
          <div className="flex justify-center border-t border-border p-3">
            <Button onClick={() => void load(cursor)} loading={loading}>
              {t("app.loadMore")}
            </Button>
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={pending !== null}
        title={pending?.path ?? ""}
        danger
        busy={busy}
        confirmLabel={t("storage.deleteFile")}
        onConfirm={() => pending && void remove(pending)}
        onClose={() => setPending(null)}
      >
        {t("storage.deleteFileConfirm")}
      </ConfirmDialog>
    </>
  );
}

/** Edit the mutable settings of a bucket (driver, scope and encryption are fixed). */
export function BucketSettings({
  bucket,
  onClose,
  onSaved,
}: {
  bucket: BucketInfo | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!bucket) return;
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api(`/api/v1/admin/storage/buckets/${bucket.name}`, {
        method: "PATCH",
        json: {
          public: f.get("public") === "on",
          maxFileSize: Math.round(Number(f.get("maxSize") || 50) * 1024 * 1024),
          allowedMimeTypes: String(f.get("mime") || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          retentionDays: f.get("retention") ? Number(f.get("retention")) : null,
        },
      });
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={bucket !== null} title={`${t("storage.settings")}: ${bucket?.name ?? ""}`} onClose={onClose}>
      {bucket && (
        <form className="grid gap-4" onSubmit={save} key={bucket.name}>
          <ErrorBanner error={error} />
          <p className="text-xs text-fg-muted">
            {t("storage.fixed")}: {bucket.driver}
            {bucket.tenantScoped ? ` · ${t("storage.tenantScoped")}` : ""}
            {bucket.encrypted ? ` · ${t("storage.encrypted")}` : ""}
          </p>
          <Input
            label={t("storage.maxSize")}
            name="maxSize"
            type="number"
            min={1}
            step="any"
            defaultValue={Math.round((bucket.maxFileSize / 1024 / 1024) * 100) / 100}
          />
          <Input
            label={t("storage.mimeTypes")}
            name="mime"
            placeholder="image/*, application/pdf"
            defaultValue={bucket.allowedMimeTypes.join(", ")}
          />
          <Input
            label={t("storage.retention")}
            name="retention"
            type="number"
            min={1}
            defaultValue={bucket.retentionDays ?? ""}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              name="public"
              defaultChecked={bucket.public}
              disabled={bucket.encrypted}
              className="size-4"
            />
            {t("storage.public")}
          </label>
          <p className="text-xs text-fg-muted">{t("storage.settingsHint")}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>{t("app.cancel")}</Button>
            <Button type="submit" variant="primary" loading={busy}>
              {t("storage.save")}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
