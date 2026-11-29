import { type FormEvent, useState } from "react";
import { Badge, Button, Card, ErrorBanner, Input, PageHeader, Spinner } from "../components/ui";
import { api, formatBytes } from "../lib/api";
import { useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import { passkeysSupported, registerPasskey } from "../lib/passkey";
import type { Overview } from "./Dashboard";
import { uptime } from "./Dashboard";

interface SessionRow {
  id: string;
  token: string;
  createdAt: string;
  updatedAt: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export function Security({
  currentSessionId,
  twoFactorEnabled,
  onChanged,
}: {
  currentSessionId: string;
  twoFactorEnabled: boolean;
  onChanged: () => void;
}) {
  const { t, fmtDate } = useI18n();
  const sessions = useQuery<SessionRow[]>("/api/auth/list-sessions");
  const passkeys = useQuery<{ id: string; name?: string | null; createdAt: string; deviceType?: string }[]>(
    "/api/auth/passkey/list-user-passkeys",
  );
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [totp, setTotp] = useState<{ uri: string; backupCodes: string[] } | null>(null);

  const call = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  async function enable2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = String(new FormData(e.currentTarget).get("password"));
    await call(async () => {
      const res = await api<{ totpURI: string; backupCodes: string[] }>("/api/auth/two-factor/enable", {
        method: "POST",
        json: { password },
      });
      setTotp({ uri: res.totpURI, backupCodes: res.backupCodes });
    });
  }
  async function verify2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get("code"));
    await call(async () => {
      await api("/api/auth/two-factor/verify-totp", { method: "POST", json: { code } });
      setTotp(null);
      onChanged();
    });
  }
  async function disable2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = String(new FormData(e.currentTarget).get("password"));
    await call(async () => {
      await api("/api/auth/two-factor/disable", { method: "POST", json: { password } });
      onChanged();
    });
  }

  const secret = totp ? new URL(totp.uri).searchParams.get("secret") : null;

  return (
    <>
      <PageHeader title={t("security.title")} />
      <ErrorBanner error={error} />
      <div className="mt-3 grid gap-4 lg:grid-cols-2">
        <Card
          title={t("security.2fa")}
          actions={
            <Badge tone={twoFactorEnabled ? "ok" : "warn"}>
              {twoFactorEnabled ? t("security.2faOn") : "off"}
            </Badge>
          }
        >
          {!twoFactorEnabled && !totp && (
            <form className="grid gap-3" onSubmit={enable2fa}>
              <p className="text-sm text-fg-muted">{t("security.2faOff")}</p>
              <Input
                label={t("security.passwordConfirm")}
                type="password"
                name="password"
                required
                autoComplete="current-password"
              />
              <Button type="submit" variant="primary" loading={busy}>
                {t("security.2faEnable")}
              </Button>
            </form>
          )}
          {totp && (
            <form className="grid gap-3" onSubmit={verify2fa}>
              <p className="text-sm text-fg-muted">{t("security.2faScan")}</p>
              <code className="rounded-lg bg-muted p-3 font-mono text-sm break-all select-all">{secret}</code>
              <details className="text-sm">
                <summary className="cursor-pointer">{t("security.backupCodes")}</summary>
                <ul className="mt-2 grid grid-cols-2 gap-1 font-mono text-xs">
                  {totp.backupCodes.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </details>
              <Input
                label={t("login.otp")}
                name="code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                autoComplete="one-time-code"
                required
              />
              <Button type="submit" variant="primary" loading={busy}>
                {t("login.verify")}
              </Button>
            </form>
          )}
          {twoFactorEnabled && (
            <form className="grid gap-3" onSubmit={disable2fa}>
              <Input
                label={t("security.passwordConfirm")}
                type="password"
                name="password"
                required
                autoComplete="current-password"
              />
              <Button type="submit" variant="danger" loading={busy}>
                {t("security.2faDisable")}
              </Button>
            </form>
          )}
        </Card>
        <Card title={t("security.passkeys")}>
          <div className="grid gap-3">
            <ul className="grid gap-2">
              {(passkeys.data ?? []).map((p) => (
                <li
                  key={p.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border p-3 text-sm"
                >
                  <div className="min-w-0">
                    <div className="truncate">{p.name || p.deviceType || "Passkey"}</div>
                    <div className="text-xs text-fg-muted">{fmtDate(p.createdAt)}</div>
                  </div>
                  <Button
                    size="sm"
                    onClick={() =>
                      void call(async () => {
                        await api("/api/auth/passkey/delete-passkey", { method: "POST", json: { id: p.id } });
                        await passkeys.reload();
                      })
                    }
                  >
                    {t("security.revoke")}
                  </Button>
                </li>
              ))}
            </ul>
            {passkeysSupported() ? (
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = String(new FormData(e.currentTarget).get("name") || "Passkey");
                  void call(async () => {
                    await registerPasskey(name);
                    await passkeys.reload();
                  });
                }}
              >
                <div className="min-w-0 flex-1">
                  <Input label={t("security.passkeyName")} name="name" maxLength={60} placeholder="MacBook" />
                </div>
                <Button type="submit" loading={busy}>
                  {t("security.passkeyAdd")}
                </Button>
              </form>
            ) : (
              <p className="text-sm text-fg-muted">{t("security.passkeyUnsupported")}</p>
            )}
          </div>
        </Card>
        <Card
          title={t("security.sessions")}
          actions={
            <Button
              size="sm"
              onClick={() =>
                void call(async () => {
                  await api("/api/auth/revoke-other-sessions", { method: "POST", json: {} });
                  await sessions.reload();
                })
              }
            >
              {t("security.revokeOthers")}
            </Button>
          }
        >
          {sessions.loading && !sessions.data ? (
            <Spinner />
          ) : (
            <ul className="grid gap-2">
              {(sessions.data ?? []).map((s) => (
                <li
                  key={s.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border p-3 text-sm"
                >
                  <div className="min-w-0">
                    <div className="truncate">{s.userAgent ?? "–"}</div>
                    <div className="text-xs text-fg-muted">
                      {s.ipAddress ?? "–"} · {fmtDate(s.updatedAt)}
                    </div>
                  </div>
                  {s.id === currentSessionId ? (
                    <Badge tone="ok">{t("security.current")}</Badge>
                  ) : (
                    <Button
                      size="sm"
                      onClick={() =>
                        void call(async () => {
                          await api("/api/auth/revoke-session", { method: "POST", json: { token: s.token } });
                          await sessions.reload();
                        })
                      }
                    >
                      {t("security.revoke")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

interface BackupItem {
  id: string;
  status: "running" | "ok" | "failed";
  trigger: string;
  driver: string;
  size: number | null;
  encrypted: boolean;
  error: string | null;
  startedAt: string;
  verifiedAt: string | null;
  tables: number | null;
  rows: number | null;
  files: { objects: number; bytes: number; copied: number; reused: number; missing: number } | null;
  restoreTest: {
    ok: boolean;
    durationMs: number;
    mismatches: { table: string }[];
    files: { checked: number; failed: string[] };
    error?: string;
  } | null;
  restoreTestedAt: string | null;
}

function Backups() {
  const { t, fmtDate } = useI18n();
  const list = useQuery<{ items: BackupItem[] }>("/api/v1/admin/backups");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await list.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  if (list.error && (list.error as { status?: number }).status === 404) return null; // backups disabled
  return (
    <Card
      title={t("system.backups")}
      actions={
        <Button
          size="sm"
          loading={busy}
          onClick={() =>
            void run(async () => {
              await api("/api/v1/admin/backups", { method: "POST", json: {} });
              await new Promise((r) => setTimeout(r, 1500));
            })
          }
        >
          {t("system.backupNow")}
        </Button>
      }
    >
      <ErrorBanner error={error} />
      {list.loading && !list.data ? (
        <Spinner />
      ) : (list.data?.items ?? []).length === 0 ? (
        <p className="text-sm text-fg-muted">{t("system.noBackups")}</p>
      ) : (
        <ul className="grid gap-2">
          {(list.data?.items ?? []).slice(0, 10).map((b) => (
            <li
              key={b.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
            >
              <div className="min-w-0">
                <div className="tabular-nums">{fmtDate(b.startedAt)}</div>
                <div className="text-xs text-fg-muted">
                  {b.driver} · {b.size === null ? "–" : formatBytes(b.size)} · {b.trigger}
                  {b.encrypted ? " · 🔒" : ""}
                  {b.error ? ` · ${b.error}` : ""}
                </div>
                {b.status === "ok" && (
                  <div className="text-xs text-fg-muted">
                    {b.tables !== null && `${b.tables} ${t("system.tables")} · ${b.rows} ${t("system.rows")}`}
                    {b.files &&
                      ` · ${b.files.objects} ${t("system.files")} (${formatBytes(b.files.bytes)}, ${b.files.copied} ${t("system.newFiles")})`}
                    {b.files?.missing ? (
                      <span className="text-danger">
                        {" "}
                        · {b.files.missing} {t("system.missingFiles")}
                      </span>
                    ) : null}
                  </div>
                )}
                {b.restoreTest && (
                  <div className={`text-xs ${b.restoreTest.ok ? "text-ok" : "text-danger"}`}>
                    {b.restoreTest.ok ? t("system.restoreOk") : t("system.restoreFailed")} ·{" "}
                    {fmtDate(b.restoreTestedAt)}
                    {!b.restoreTest.ok &&
                      ` · ${b.restoreTest.error ?? `${b.restoreTest.mismatches.length} ${t("system.mismatches")}, ${b.restoreTest.files.failed.length} ${t("system.files")}`}`}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={b.status === "ok" ? "ok" : b.status === "failed" ? "danger" : "warn"}>
                  {b.status}
                </Badge>
                {b.status === "ok" && (
                  <>
                    <Button
                      size="sm"
                      onClick={() =>
                        void run(() =>
                          api(`/api/v1/admin/backups/${b.id}/verify`, { method: "POST", json: {} }),
                        )
                      }
                    >
                      {t("system.verify")}
                    </Button>
                    <Button
                      size="sm"
                      title={t("system.testRestoreHint")}
                      onClick={() =>
                        void run(() =>
                          api(`/api/v1/admin/backups/${b.id}/test-restore`, { method: "POST", json: {} }),
                        )
                      }
                    >
                      {t("system.testRestore")}
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-fg-muted">{t("system.restoreHint")}</p>
    </Card>
  );
}

interface RequestItem {
  at: string;
  requestId: string;
  method: string;
  route: string;
  status: number;
  ms: number;
  error: string | null;
}

function RequestLog() {
  const { t, fmtDate } = useI18n();
  const [onlyErrors, setOnlyErrors] = useState(false);
  const q = useQuery<{ items: RequestItem[]; stats: { total: number; errors: number; slow: number } }>(
    `/api/v1/admin/requests?limit=100${onlyErrors ? "&minStatus=500" : ""}`,
  );
  return (
    <Card
      title={t("system.requests")}
      actions={
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} />
            5xx
          </label>
          <Button size="sm" onClick={() => void q.reload()}>
            {t("system.refresh")}
          </Button>
        </div>
      }
    >
      {q.error ? (
        <ErrorBanner error={q.error} onRetry={q.reload} />
      ) : !q.data ? (
        <Spinner />
      ) : (
        <>
          <p className="mb-2 text-xs text-fg-muted tabular-nums">
            Σ {q.data.stats.total} · 5xx {q.data.stats.errors} · &gt;1 s {q.data.stats.slow}
          </p>
          {q.data.items.length === 0 ? (
            <p className="text-sm text-fg-muted">{t("system.noRequests")}</p>
          ) : (
            <div className="max-h-96 overflow-auto">
              <table className="w-full text-left text-xs">
                <tbody>
                  {q.data.items.map((r) => (
                    <tr key={`${r.requestId}-${r.at}`} className="border-t border-border align-top">
                      <td className="py-1 pr-2 whitespace-nowrap text-fg-muted">{fmtDate(r.at)}</td>
                      <td className="py-1 pr-2">
                        <Badge tone={r.status >= 500 ? "danger" : r.status >= 400 ? "warn" : "neutral"}>
                          {r.status}
                        </Badge>
                      </td>
                      <td className="py-1 pr-2 font-mono break-all">
                        {r.method} {r.route}
                        {r.error ? <span className="break-normal text-fg-muted"> · {r.error}</span> : null}
                      </td>
                      <td className="py-1 text-right whitespace-nowrap tabular-nums">{r.ms} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

export function System() {
  const { t } = useI18n();
  const { data, error, loading, reload } = useQuery<Overview>("/api/v1/admin/overview");
  const rt = useQuery<{ connections: number }>("/api/v1/admin/realtime");
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorBanner error={error} onRetry={reload} />;
  if (!data) return null;
  return (
    <>
      <PageHeader title={t("system.title")} />
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={t("system.title")}>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-fg-muted">{t("system.version")}</dt>
            <dd>{data.version}</dd>
            <dt className="text-fg-muted">{t("system.node")}</dt>
            <dd>
              {data.process.node} ({data.process.arch})
            </dd>
            <dt className="text-fg-muted">{t("system.postgres")}</dt>
            <dd>{data.database.version}</dd>
            <dt className="text-fg-muted">{t("dash.uptime")}</dt>
            <dd>{uptime(data.uptimeSeconds)}</dd>
            <dt className="text-fg-muted">{t("system.realtime")}</dt>
            <dd className="tabular-nums">{rt.data ? rt.data.connections : "–"}</dd>
            <dt className="text-fg-muted">{t("system.openapi")}</dt>
            <dd>
              <a className="underline" href="/api/openapi.json" target="_blank" rel="noreferrer">
                /api/openapi.json
              </a>
            </dd>
          </dl>
        </Card>
        <Backups />
        <div className="md:col-span-2">
          <RequestLog />
        </div>
        <Card title={t("system.modules")}>
          <div className="flex flex-wrap gap-2">
            {data.modules.map((m) => (
              <Badge key={m} tone="ok">
                {m}
              </Badge>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}
