import { Bot, Check, Copy as CopyIcon, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  PageHeader,
  Spinner,
} from "../components/ui";
import { api } from "../lib/api";
import { useQuery } from "../lib/hooks";
import { useI18n } from "../lib/i18n";

const COPY = {
  de: {
    title: "KI-Zugang (MCP)",
    description:
      "Gib KI-Assistenten wie Claude Zugriff auf diese Instanz über das Model Context Protocol. Ein Token handelt mit deinen Admin-Rechten.",
    endpoint: "Endpunkt",
    tokens: "Tokens",
    create: "Token anlegen",
    none: "Noch keine Tokens.",
    noneText: "Lege ein Token an und trage es in deinem KI-Assistenten ein.",
    name: "Name",
    namePh: "z. B. Claude Code Laptop",
    scope: "Rechte",
    read: "Lesen",
    readHint: "Übersicht, Schema, lesendes SQL, Benutzer, Mandanten, Dateien, Functions, Logs, Backups",
    write: "Lesen und Aktionen",
    writeHint:
      "zusätzlich Functions ausführen und Backups starten – jeweils erst nach deiner Freigabe hier im Admin (2FA und Ablaufdatum nötig)",
    expires: "Gültig (Tage, leer = unbegrenzt)",
    created: "Angelegt",
    lastUsed: "Zuletzt benutzt",
    expiresAt: "Läuft ab",
    never: "nie",
    revoked: "widerrufen",
    expired: "abgelaufen",
    revoke: "Widerrufen",
    revokeConfirm: "Das Token funktioniert danach sofort nicht mehr. Das lässt sich nicht rückgängig machen.",
    shownOnce: "Token erstellt – es wird nur jetzt angezeigt",
    shownOnceText:
      "Kopiere das Token oder direkt einen der Befehle. Danach ist es nur noch als Hash gespeichert.",
    claudeCode: "Claude Code",
    other: "Andere Clients (Streamable HTTP)",
    copy: "Kopieren",
    copied: "Kopiert",
    done: "Fertig",
    cancel: "Abbrechen",
    safety:
      "Interne Daten (Sitzungen, Passwort-Hashes, Schlüssel) sind für den Assistenten nicht lesbar. Jede SQL-Abfrage und jede Aktion steht im Audit-Log.",
  },
  en: {
    title: "AI access (MCP)",
    description:
      "Give AI assistants such as Claude access to this instance through the Model Context Protocol. A token acts with your admin rights.",
    endpoint: "Endpoint",
    tokens: "Tokens",
    create: "Create token",
    none: "No tokens yet.",
    noneText: "Create a token and add it to your AI assistant.",
    name: "Name",
    namePh: "e.g. Claude Code laptop",
    scope: "Permissions",
    read: "Read",
    readHint: "Overview, schema, read-only SQL, users, tenants, files, functions, logs, backups",
    write: "Read and actions",
    writeHint:
      "additionally run functions and start backups – each only after your approval here in the admin (2FA and an expiry required)",
    expires: "Valid for (days, empty = unlimited)",
    created: "Created",
    lastUsed: "Last used",
    expiresAt: "Expires",
    never: "never",
    revoked: "revoked",
    expired: "expired",
    revoke: "Revoke",
    revokeConfirm: "The token stops working immediately. This cannot be undone.",
    shownOnce: "Token created – it is shown only now",
    shownOnceText: "Copy the token or one of the commands. Afterwards only its hash is stored.",
    claudeCode: "Claude Code",
    other: "Other clients (Streamable HTTP)",
    copy: "Copy",
    copied: "Copied",
    done: "Done",
    cancel: "Cancel",
    safety:
      "Internal data (sessions, password hashes, keys) is not readable for the assistant. Every SQL query and every action is in the audit log.",
  },
};

interface TokenRow {
  id: string;
  name: string;
  scope: "read" | "write";
  permissions?: string[] | null;
  tenantId?: string | null;
  projectScope?: string | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

function CopyLine({ value, label }: { value: string; label: { copy: string; copied: string } }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <code className="min-w-0 flex-1 rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
        {value}
      </code>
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
        <span className="sr-only sm:not-sr-only">{done ? label.copied : label.copy}</span>
      </Button>
    </div>
  );
}

export function Mcp() {
  const { lang, fmtDate } = useI18n();
  const c = COPY[lang];
  const { data, error, loading, reload } = useQuery<{ items: TokenRow[] }>("/api/v1/admin/mcp/tokens");
  const scopes = useQuery<{ items: string[] }>("/api/v1/admin/mcp/permissions");
  const approvals = useQuery<{
    items: {
      id: string;
      tool: string;
      preview: string;
      expiresAt: string;
      approvedAt: string | null;
      tokenName: string;
    }[];
  }>("/api/v1/admin/mcp/approvals");
  const oauth = useQuery<{
    items: {
      id: string;
      name: string;
      redirectUri: string;
      permissions: string[];
      revokedAt: string | null;
    }[];
  }>("/api/v1/admin/mcp/oauth/clients");
  const [oauthCreating, setOauthCreating] = useState(false);
  const [oauthCreated, setOauthCreated] = useState<{ clientId: string; clientSecret: string | null } | null>(
    null,
  );
  const [oauthScopes, setOauthScopes] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [pending, setPending] = useState<TokenRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const administration = useQuery<{
    endpoint: string;
    version: string;
    modules: string[];
    tools: { name: string; description: string; readOnly: boolean }[];
    registry: { revision: number; config: unknown } | null;
    migrations: unknown[];
    audit: unknown[];
  }>("/api/v1/admin/mcp/administration");
  const [registryChanges, setRegistryChanges] = useState("[]");
  const [registryPreview, setRegistryPreview] = useState<{
    checksum: string;
    revision: number;
    changes: unknown;
  } | null>(null);
  const [registryToken, setRegistryToken] = useState("");
  const [adminError, setAdminError] = useState<unknown>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const endpoint = administration.data?.endpoint ?? `${location.origin}/mcp`;
  async function previewRegistry() {
    try {
      setAdminError(null);
      setRegistryPreview(null);
      const changes: unknown = JSON.parse(registryChanges);
      const expectedRevision = administration.data?.registry?.revision ?? 0;
      const result = await api<{ checksum: string; revision: number }>("/api/v1/admin/mcp/registry/preview", {
        method: "POST",
        json: { changes, expectedRevision },
      });
      setRegistryPreview({ ...result, changes });
    } catch (error) {
      setAdminError(error);
    }
  }
  async function applyRegistry() {
    if (
      !registryPreview ||
      !registryToken ||
      !window.confirm(
        lang === "de"
          ? "Geprüfte Registry-Änderungen jetzt aktivieren?"
          : "Activate reviewed registry changes now?",
      )
    )
      return;
    try {
      setAdminError(null);
      await api("/api/v1/admin/mcp/registry/apply", {
        method: "POST",
        json: {
          changes: registryPreview.changes,
          expectedRevision: registryPreview.revision,
          checksum: registryPreview.checksum,
          tokenId: registryToken,
        },
      });
      setRegistryPreview(null);
      void administration.reload();
    } catch (error) {
      setAdminError(error);
    }
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setFormError(null);
    try {
      const days = String(f.get("days") ?? "").trim();
      const r = await api<{ token: string }>("/api/v1/admin/mcp/tokens", {
        method: "POST",
        json: {
          name: String(f.get("name") ?? ""),
          scope: f.get("scope") === "write" ? "write" : "read",
          expiresInDays: days ? Number(days) : null,
          ...(String(f.get("tenantId") ?? "").trim() ? { tenantId: String(f.get("tenantId")).trim() } : {}),
          ...(selected.length ? { permissions: selected } : {}),
        },
      });
      setCreating(false);
      setSelected([]);
      setCreated(r.token);
      void reload();
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  }

  async function createOAuth(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setFormError(null);
    try {
      const result = await api<{ clientId: string; clientSecret: string | null }>(
        "/api/v1/admin/mcp/oauth/clients",
        {
          method: "POST",
          json: {
            name: String(form.get("name")),
            redirectUri: String(form.get("redirectUri")),
            confidential: form.get("confidential") === "on",
            permissions: oauthScopes,
          },
        },
      );
      setOauthCreating(false);
      setOauthCreated(result);
      setOauthScopes([]);
      void oauth.reload();
    } catch (error) {
      setFormError(error);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(t: TokenRow) {
    setBusy(true);
    try {
      await api(`/api/v1/admin/mcp/tokens/${t.id}`, { method: "DELETE" });
      setPending(null);
      void reload();
    } finally {
      setBusy(false);
    }
  }

  const status = (t: TokenRow) =>
    t.revokedAt ? (
      <Badge tone="danger">{c.revoked}</Badge>
    ) : t.expiresAt && new Date(t.expiresAt) < new Date() ? (
      <Badge tone="warn">{c.expired}</Badge>
    ) : null;

  return (
    <>
      <PageHeader
        title={c.title}
        description={c.description}
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus className="size-4" aria-hidden />
            {c.create}
          </Button>
        }
      />
      <div className="grid gap-4">
        <Card title={c.endpoint} description={c.safety}>
          <CopyLine value={endpoint} label={c} />
        </Card>
        <ErrorBanner error={error} onRetry={reload} />
        {administration.data && (
          <>
            <Card
              title={
                lang === "de" ? "Verwaltung und Verbindungsstatus" : "Administration and connection status"
              }
            >
              <p className="text-sm">
                LorzoBase {administration.data.version} · {administration.data.tools.length} tools ·{" "}
                {lang === "de" ? "Endpunkt erreichbar" : "Endpoint available"}
              </p>
              <p className="text-xs text-fg-muted">{administration.data.modules.join(", ")}</p>
              <Button size="sm" onClick={() => void administration.reload()}>
                {lang === "de" ? "Aktualisieren" : "Refresh"}
              </Button>
              <details className="mt-3">
                <summary>
                  {lang === "de"
                    ? "Werkzeugkatalog (maximale Berechtigungen)"
                    : "Tool catalog (maximum permissions)"}
                </summary>
                {administration.data.tools.map((tool) => (
                  <div key={tool.name} className="border-b border-border py-2 text-sm">
                    <strong>{tool.name}</strong> · {tool.readOnly ? "read" : "write"}
                    <p className="text-fg-muted">{tool.description}</p>
                  </div>
                ))}
              </details>
              <p className="mt-3 text-xs text-fg-muted">
                {lang === "de"
                  ? "ChatGPT: OAuth-Client registrieren und MCP-Endpunkt in der App hinterlegen. Codex und Claude: Streamable HTTP mit OAuth oder Bearer-Token gemäß Client-Konfiguration."
                  : "ChatGPT: register an OAuth client and configure the MCP endpoint in the app. Codex and Claude: Streamable HTTP with OAuth or bearer authentication as supported by the client."}
              </p>
            </Card>
            <Card title="Data API Registry">
              <ErrorBanner error={adminError} />
              {administration.data.registry && (
                <>
                  <p className="text-sm">Revision {administration.data.registry.revision}</p>
                  <details>
                    <summary>{lang === "de" ? "Aktive Registry" : "Active registry"}</summary>
                    <pre className="max-h-80 overflow-auto text-xs">
                      {JSON.stringify(administration.data.registry.config, null, 2)}
                    </pre>
                  </details>
                  <label className="mt-3 block text-sm" htmlFor="registryChanges">
                    {lang === "de"
                      ? "Änderungen als JSON-Array (register/update/remove_table/remove_rpc)"
                      : "Changes as JSON array (register/update/remove_table/remove_rpc)"}
                  </label>
                  <textarea
                    id="registryChanges"
                    className="w-full rounded-md border border-border bg-muted p-2 font-mono text-xs"
                    rows={6}
                    value={registryChanges}
                    onChange={(e) => {
                      setRegistryChanges(e.target.value);
                      setRegistryPreview(null);
                    }}
                  />
                  <Button size="sm" onClick={() => void previewRegistry()}>
                    {lang === "de" ? "Vorschau prüfen" : "Validate preview"}
                  </Button>
                  {registryPreview && (
                    <div className="mt-3 grid gap-2">
                      <p className="break-all text-xs">SHA-256: {registryPreview.checksum}</p>
                      <pre className="max-h-60 overflow-auto text-xs">
                        {JSON.stringify(registryPreview.changes, null, 2)}
                      </pre>
                      <label htmlFor="registryToken" className="text-sm">
                        API management token
                      </label>
                      <select
                        id="registryToken"
                        className="rounded border border-border bg-muted p-2 text-sm"
                        value={registryToken}
                        onChange={(e) => setRegistryToken(e.target.value)}
                      >
                        <option value="">–</option>
                        {data?.items
                          .filter(
                            (t) =>
                              !t.revokedAt &&
                              !t.tenantId &&
                              t.scope === "write" &&
                              t.permissions?.includes("api:manage"),
                          )
                          .map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                      </select>
                      <Button
                        variant="primary"
                        disabled={!registryToken}
                        onClick={() => void applyRegistry()}
                      >
                        {lang === "de" ? "Aktivieren (MFA)" : "Activate (MFA)"}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </Card>
            <Card title={lang === "de" ? "Migrationen und Schema-Diff" : "Migrations and schema diff"}>
              <Button
                size="sm"
                onClick={() =>
                  void api<{ sql: string }>("/api/v1/admin/mcp/schema-diff")
                    .then((r) => setDiff(r.sql))
                    .catch(setAdminError)
                }
              >
                Schema-Diff
              </Button>
              {diff !== null && <pre className="max-h-80 overflow-auto text-xs">{diff || "–"}</pre>}
              <details className="mt-3">
                <summary>
                  {lang === "de" ? "Installierte Migrationen" : "Installed migrations"} (
                  {administration.data.migrations.length})
                </summary>
                <pre className="max-h-80 overflow-auto text-xs">
                  {JSON.stringify(administration.data.migrations, null, 2)}
                </pre>
              </details>
            </Card>
            <Card title="MCP Audit-Log">
              <pre className="max-h-80 overflow-auto text-xs">
                {JSON.stringify(administration.data.audit, null, 2)}
              </pre>
            </Card>
          </>
        )}
        {oauth.data && (
          <Card title="OAuth 2.1 · ChatGPT / Codex / Claude">
            <p className="mb-3 text-sm text-fg-muted">
              {lang === "de"
                ? "Registriere einen Client mit exakter Callback-URL und minimalen Berechtigungen. Verwende die Client-ID und das einmal angezeigte Secret in der OAuth-Konfiguration."
                : "Register a client with its exact callback URL and least-privilege scopes. Use the client ID and one-time secret in the OAuth configuration."}
            </p>
            <Button onClick={() => setOauthCreating(true)}>
              {lang === "de" ? "Client registrieren" : "Register client"}
            </Button>
            {oauth.data.items.map((client) => (
              <div key={client.id} className="mt-3 grid gap-2 rounded-lg border border-border p-3 text-sm">
                <strong>{client.name}</strong>
                <CopyLine value={client.id} label={c} />
                <span className="break-all">{client.redirectUri}</span>
                <span>{client.permissions.join(", ")}</span>
                {!client.revokedAt && (
                  <Button
                    variant="dangerSubtle"
                    size="sm"
                    onClick={() => {
                      if (window.confirm(c.revokeConfirm))
                        void api(`/api/v1/admin/mcp/oauth/clients/${client.id}`, { method: "DELETE" })
                          .then(() => oauth.reload())
                          .catch(setFormError);
                    }}
                  >
                    {c.revoke}
                  </Button>
                )}
              </div>
            ))}
          </Card>
        )}
        <Card title={lang === "de" ? "Ausstehende Freigaben" : "Pending approvals"}>
          <Button size="sm" onClick={() => void approvals.reload()}>
            {lang === "de" ? "Aktualisieren" : "Refresh"}
          </Button>
          <ErrorBanner error={formError} />
          {approvals.data?.items.map((a) => (
            <div key={a.id} className="mt-3 grid gap-2 rounded-lg border border-border p-3 text-sm">
              <strong>
                {a.tool} · {a.tokenName}
              </strong>
              <code className="break-all text-xs">{a.id}</code>
              <pre className="whitespace-pre-wrap break-all text-xs">{a.preview}</pre>
              <span>{fmtDate(a.expiresAt)}</span>
              <Button
                size="sm"
                disabled={Boolean(a.approvedAt) || busy}
                onClick={() => {
                  if (
                    !window.confirm(
                      lang === "de" ? "Diese konkrete Aktion freigeben?" : "Approve this exact action?",
                    )
                  )
                    return;
                  setBusy(true);
                  setFormError(null);
                  void api(`/api/v1/admin/mcp/approvals/${a.id}`, { method: "POST" })
                    .then(() => approvals.reload())
                    .catch(setFormError)
                    .finally(() => setBusy(false));
                }}
              >
                {a.approvedAt
                  ? lang === "de"
                    ? "Freigegeben"
                    : "Approved"
                  : lang === "de"
                    ? "Freigeben"
                    : "Approve"}
              </Button>
            </div>
          ))}
        </Card>
        <Card flush title={c.tokens}>
          {loading && !data ? (
            <Spinner />
          ) : !data?.items.length ? (
            <EmptyState icon={Bot} title={c.none}>
              {c.noneText}
            </EmptyState>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {data.items.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{t.name}</span>
                      <Badge tone={t.scope === "write" ? "warn" : "neutral"}>
                        {t.scope === "write" ? c.write : c.read}
                      </Badge>
                      {status(t)}
                      {t.tenantId && <Badge tone="neutral">Tenant: {t.tenantId}</Badge>}
                      {t.permissions?.map((permission) => (
                        <Badge key={permission} tone="neutral">
                          {permission}
                        </Badge>
                      ))}
                    </div>
                    <div className="mt-0.5 text-xs text-fg-muted">
                      {c.created} {fmtDate(t.createdAt)} · {c.lastUsed}{" "}
                      {t.lastUsedAt ? fmtDate(t.lastUsedAt) : c.never} · {c.expiresAt}{" "}
                      {t.expiresAt ? fmtDate(t.expiresAt) : c.never}
                    </div>
                  </div>
                  {!t.revokedAt && (
                    <Button size="sm" variant="dangerSubtle" onClick={() => setPending(t)}>
                      {c.revoke}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Modal open={oauthCreating} title="OAuth client" onClose={() => setOauthCreating(false)}>
        <form className="grid gap-3" onSubmit={createOAuth}>
          <ErrorBanner error={formError} />
          <Input label={c.name} name="name" required maxLength={100} />
          <Input label="Redirect URI" name="redirectUri" type="url" required />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="confidential" defaultChecked />
            Client secret
          </label>
          {scopes.data?.items.map((scope) => (
            <label className="flex items-center gap-2 text-sm" key={scope}>
              <input
                type="checkbox"
                checked={oauthScopes.includes(scope)}
                onChange={(e) =>
                  setOauthScopes((current) =>
                    e.target.checked ? [...current, scope] : current.filter((p) => p !== scope),
                  )
                }
              />
              {scope}
            </label>
          ))}
          <Button type="submit" variant="primary" disabled={!oauthScopes.length} loading={busy}>
            {lang === "de" ? "Registrieren" : "Register"}
          </Button>
        </form>
      </Modal>
      <Modal
        open={oauthCreated !== null}
        title="OAuth client credentials"
        onClose={() => setOauthCreated(null)}
      >
        {oauthCreated && (
          <div className="grid gap-3 text-sm">
            <span>Client ID</span>
            <CopyLine value={oauthCreated.clientId} label={c} />
            {oauthCreated.clientSecret && (
              <>
                <span>Client secret · {c.shownOnce}</span>
                <CopyLine value={oauthCreated.clientSecret} label={c} />
              </>
            )}
          </div>
        )}
      </Modal>
      <Modal open={creating} title={c.create} onClose={() => setCreating(false)}>
        <form className="grid gap-4" onSubmit={create}>
          <ErrorBanner error={formError} />
          <Input label={c.name} name="name" required maxLength={100} placeholder={c.namePh} />
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{c.scope}</legend>
            {(["read", "write"] as const).map((s) => (
              <label key={s} className="flex items-start gap-2 rounded-lg border border-border p-3 text-sm">
                <input
                  type="radio"
                  name="scope"
                  value={s}
                  defaultChecked={s === "read"}
                  className="mt-0.5 size-4"
                />
                <span>
                  <span className="font-medium">{s === "read" ? c.read : c.write}</span>
                  <span className="block text-xs text-fg-muted">
                    {s === "read" ? c.readHint : c.writeHint}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">
              {lang === "de" ? "Granulare Rechte (optional)" : "Granular permissions (optional)"}
            </legend>
            <p className="text-xs text-fg-muted">
              {lang === "de"
                ? "Ohne Auswahl gilt der Grundumfang des gewählten Modus. Schreibrechte erfordern 2FA, Schreibmodus und Ablaufdatum."
                : "No selection grants the basic set of the chosen mode. Write permissions require 2FA, write mode and an expiry."}
            </p>
            {scopes.data?.items.map((permission) => (
              <label key={permission} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={selected.includes(permission)}
                  onChange={(e) =>
                    setSelected((current) =>
                      e.target.checked ? [...current, permission] : current.filter((p) => p !== permission),
                    )
                  }
                />
                {permission}
              </label>
            ))}
          </fieldset>
          <Input
            label={
              lang === "de" ? "Mandanten-ID (optional, nur Leserechte)" : "Tenant ID (optional, read-only)"
            }
            name="tenantId"
          />
          <Input label={c.expires} name="days" type="number" min={1} max={365} defaultValue={90} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setCreating(false)}>{c.cancel}</Button>
            <Button type="submit" variant="primary" loading={busy}>
              {c.create}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={created !== null} title={c.shownOnce} onClose={() => setCreated(null)} wide>
        {created && (
          <div className="grid gap-4 text-sm">
            <p className="text-fg-muted">{c.shownOnceText}</p>
            <CopyLine value={created} label={c} />
            <div className="grid gap-1.5">
              <span className="font-medium">{c.claudeCode}</span>
              <CopyLine
                value={`claude mcp add --transport http lorzobase ${endpoint} --header "Authorization: Bearer ${created}"`}
                label={c}
              />
            </div>
            <div className="grid gap-1.5">
              <span className="font-medium">{c.other}</span>
              <CopyLine
                value={JSON.stringify(
                  {
                    mcpServers: {
                      lorzobase: {
                        type: "http",
                        url: endpoint,
                        headers: { Authorization: `Bearer ${created}` },
                      },
                    },
                  },
                  null,
                  2,
                )}
                label={c}
              />
            </div>
            <div className="flex justify-end">
              <Button variant="primary" onClick={() => setCreated(null)}>
                {c.done}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={pending !== null}
        title={pending?.name ?? ""}
        danger
        busy={busy}
        confirmLabel={c.revoke}
        onConfirm={() => pending && void revoke(pending)}
        onClose={() => setPending(null)}
      >
        {c.revokeConfirm}
      </ConfirmDialog>
    </>
  );
}
