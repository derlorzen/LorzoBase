import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy as CopyIcon,
  Download,
  Loader2,
  Lock,
  Plug,
  ScanSearch,
  ShieldCheck,
  Unplug,
  X,
} from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

/* ------------------------------------------------------------------ types */

type Category = "auto" | "adapter" | "manual" | "unsupported";
type Step = "analyze" | "schema" | "users" | "data" | "storage" | "secrets" | "done";
type RunStep = "users" | "data" | "storage" | "secrets";

interface Finding {
  area: string;
  item: string;
  category: Category;
  detail: string;
}
interface Report {
  generatedAt: string;
  source: { version: string; database: string; sizeBytes: number };
  findings: Finding[];
  summary: Record<Category, number>;
}
interface Run {
  id: string;
  step: RunStep;
  status: "running" | "ok" | "failed";
  startedAt: string;
  finishedAt: string | null;
  dryRun: boolean;
  items: Record<string, unknown>[];
  result: Record<string, unknown> | null;
  error: string | null;
}
interface HistoryItem {
  id: string;
  step: RunStep;
  status: "ok" | "failed" | "running";
  startedAt: string;
  finishedAt: string | null;
  dryRun: boolean;
  error: string | null;
  summary: string;
}
interface Session {
  id: string;
  source: { host: string; database: string; version: string };
  storageApi: boolean;
  apiHost: string | null;
  expiresAt: string;
  run: Run | null;
  history: HistoryItem[];
  target: { storage: boolean; drivers: string[]; secrets: boolean };
}

/* ------------------------------------------------------------------ copy */

const COPY = {
  de: {
    title: "Migration von Supabase",
    description:
      "Übernimmt ein bestehendes Supabase-Projekt Schritt für Schritt. Die Quelle wird ausschließlich lesend geöffnet und nie verändert.",
    connectTitle: "Mit der Supabase-Datenbank verbinden",
    connectHint:
      "Connection-String aus Supabase → Project Settings → Database. Am besten einen eigenen Read-only-Benutzer verwenden.",
    dbUrl: "PostgreSQL-Connection-String",
    filesTitle: "Dateien übernehmen (optional)",
    filesHint: "Für den Schritt „Dateien“: API-URL und Secret-/Service-Role-Key des Projekts.",
    apiUrl: "Supabase-API-URL",
    serviceKey: "Service-Role-Key",
    connect: "Verbinden",
    privacy: [
      "Verbindung wird schreibgeschützt geöffnet (read-only).",
      "Zugangsdaten bleiben nur im Arbeitsspeicher dieser Instanz – nie gespeichert, nie geloggt.",
      "Die Sitzung gehört nur dir und läuft nach 2 Stunden Inaktivität ab.",
    ],
    safety: "Sicherheit",
    userStats: {
      source: "In Supabase",
      inserted: "Neu",
      unchanged: "Unverändert",
      conflicts: "Konflikte",
      withoutSignIn: "Ohne Anmeldung",
    },
    connected: "Verbunden mit",
    disconnect: "Trennen",
    expires: "läuft ab",
    steps: {
      analyze: "Analyse",
      schema: "Schema & Rechte",
      users: "Benutzer",
      data: "Daten",
      storage: "Dateien",
      secrets: "Secrets",
      done: "Abschluss",
    } as Record<Step, string>,
    stepHint: {
      analyze: "Was lässt sich übernehmen?",
      schema: "Tabellen, Funktionen, Grants, Cron",
      users: "Konten mit Passwort-Hashes",
      data: "Tabelleninhalte, geprüft",
      storage: "Buckets und Objekte",
      secrets: "Vault → LorzoBase",
      done: "Prüfprotokoll",
    } as Record<Step, string>,
    cat: {
      auto: "Automatisch",
      adapter: "Mit Adapter",
      manual: "Manuell",
      unsupported: "Nicht unterstützt",
    } as Record<Category, string>,
    runAnalysis: "Analyse starten",
    notAnalyzed: "Noch nicht analysiert",
    rerun: "Erneut analysieren",
    downloadCounts: "Nur Anzahlen (.json)",
    downloadReport: "Bericht (.md)",
    all: "Alle",
    analysisIntro:
      "Die Analyse liest Struktur, Rechte, Cron-Jobs, Buckets und Benutzerzahlen. Werte aus dem Vault werden nicht gelesen.",
    noFindings: "Keine Einträge in dieser Kategorie.",
    schemaIntro:
      "Das Schema kommt aus deinen Supabase-Migrationsdateien: Lege sie in den Projektordner (migrations/) und führe „lorz db:migrate“ aus. Danach ergänzt du hier Grants und Cron-Jobs.",
    grants: "Rechte für anon und authenticated",
    grantsHint:
      "LorzoBase vergibt standardmäßig keine Rechte. Diese Migration bildet die Rechte der Quelle nach.",
    schemaName: "Schema",
    generate: "Erzeugen",
    copy: "Kopieren",
    copied: "Kopiert",
    download: "Herunterladen",
    cron: "Cron-Jobs als Functions",
    cronHint:
      "Eine Datei pro pg_cron-Job für den Ordner functions/. Jobs mit HTTP-Aufrufen brauchen Handarbeit.",
    cronNone: "Keine Cron-Jobs gefunden.",
    cronIdle: "Noch nicht erzeugt – „Erzeugen“ liest cron.job aus der Quelle.",
    manual: "manuell",
    usersIntro:
      "Benutzer werden mit identischen IDs und ihren bcrypt-Passwörtern übernommen – niemand muss das Passwort zurücksetzen. Erst ein Probelauf, dann der Import.",
    dryRun: "Probelauf",
    importUsers: "Benutzer importieren",
    needDryRun: "Erst einen erfolgreichen Probelauf durchführen.",
    dataIntro:
      "Kopiert alle Tabellen in Fremdschlüssel-Reihenfolge per COPY und prüft jede Tabelle mit Zeilenzahl und Prüfsumme. Benutzer vorher importieren.",
    schemas: "Schemas (kommagetrennt)",
    allSchemas: "leer = alle Anwendungsschemas",
    appMetadata: "Nicht übernommene app_metadata-Schlüssel",
    exclude: "Tabellen auslassen (optional)",
    truncate: "Abweichende Zieltabellen ersetzen",
    truncateHint: "Nur für einen erneuten Lauf, z. B. das Delta im Wartungsfenster.",
    copyData: "Daten kopieren",
    storageIntro:
      "Legt fehlende Buckets an und kopiert jede Datei über die Storage-API. Jede Datei wird per SHA-256 geprüft.",
    storageNeedsApi: "Für diesen Schritt beim Verbinden API-URL und Service-Role-Key angeben.",
    storageDisabled: "Das Storage-Modul ist in LorzoBase nicht aktiv.",
    layout: "Zuordnung der Dateien",
    layoutPersonal: "Persönlich",
    layoutPersonalHint: "Eigentümer aus storage.objects.owner",
    layoutTenant: "Mandant",
    layoutTenantHint: "Erstes Pfadsegment ist die Mandanten-ID",
    allowOwnerless: "Dateien ohne Eigentümer auch aus privaten Buckets übernehmen",
    allowOwnerlessHint:
      "Uploads mit dem Service-Key haben keinen Eigentümer. In öffentlichen Buckets werden sie immer übernommen; in privaten sind sie danach nur serverseitig und per signiertem Link erreichbar.",
    driver: "Ziel-Treiber",
    buckets: "Nur diese Buckets (optional)",
    copyFiles: "Dateien kopieren",
    secretsIntro:
      "Liest die entschlüsselten Vault-Werte und speichert sie mit dem LorzoBase-Master-Key neu verschlüsselt. Werte werden nirgends angezeigt.",
    secretsDisabled: "Das Secrets-Modul ist nicht aktiv (LORZ_MASTER_KEYS fehlt).",
    secretsConfirm: "Ich bestätige, dass die entschlüsselten Werte aus Supabase gelesen werden dürfen.",
    importSecrets: "Secrets übernehmen",
    doneIntro:
      "Jeder Schritt wurde geprüft. Erst umschalten, wenn alle Schritte grün sind und die App gegen LorzoBase getestet wurde. Supabase bleibt unverändert als Rückfallebene bestehen.",
    noRuns: "Noch keine Schritte ausgeführt.",
    running: "läuft …",
    ok: "geprüft",
    failed: "fehlgeschlagen",
    dry: "Probelauf",
    result: "Ergebnis",
    next: "Weiter",
    table: "Tabelle",
    rows: "Zeilen",
    checksum: "Prüfsumme",
    file: "Datei",
    size: "Größe",
    status: "Status",
  },
  en: {
    title: "Migrate from Supabase",
    description:
      "Moves an existing Supabase project step by step. The source is opened read-only and is never modified.",
    connectTitle: "Connect to the Supabase database",
    connectHint:
      "Connection string from Supabase → Project Settings → Database. Preferably use a dedicated read-only user.",
    dbUrl: "PostgreSQL connection string",
    filesTitle: "Copy files (optional)",
    filesHint: "Needed for the “Files” step: the project's API URL and secret/service-role key.",
    apiUrl: "Supabase API URL",
    serviceKey: "Service-role key",
    connect: "Connect",
    privacy: [
      "The connection is opened read-only.",
      "Credentials stay in this instance's memory only – never stored, never logged.",
      "The session belongs to you and expires after 2 hours of inactivity.",
    ],
    safety: "Safety",
    userStats: {
      source: "In Supabase",
      inserted: "New",
      unchanged: "Unchanged",
      conflicts: "Conflicts",
      withoutSignIn: "Without sign-in",
    },
    connected: "Connected to",
    disconnect: "Disconnect",
    expires: "expires",
    steps: {
      analyze: "Analysis",
      schema: "Schema & grants",
      users: "Users",
      data: "Data",
      storage: "Files",
      secrets: "Secrets",
      done: "Summary",
    } as Record<Step, string>,
    stepHint: {
      analyze: "What can be migrated?",
      schema: "Tables, functions, grants, cron",
      users: "Accounts with password hashes",
      data: "Table contents, verified",
      storage: "Buckets and objects",
      secrets: "Vault → LorzoBase",
      done: "Verification log",
    } as Record<Step, string>,
    cat: {
      auto: "Automatic",
      adapter: "With adapter",
      manual: "Manual",
      unsupported: "Not supported",
    } as Record<Category, string>,
    runAnalysis: "Run analysis",
    notAnalyzed: "Not analyzed yet",
    rerun: "Analyze again",
    downloadCounts: "Counts only (.json)",
    downloadReport: "Report (.md)",
    all: "All",
    analysisIntro:
      "The analysis reads structure, privileges, cron jobs, buckets and user counts. Vault values are not read.",
    noFindings: "No entries in this category.",
    schemaIntro:
      "The schema comes from your Supabase migration files: put them into the project folder (migrations/) and run “lorz db:migrate”. Then add grants and cron jobs here.",
    grants: "Privileges for anon and authenticated",
    grantsHint: "LorzoBase grants nothing by default. This migration mirrors the source's privileges.",
    schemaName: "Schema",
    generate: "Generate",
    copy: "Copy",
    copied: "Copied",
    download: "Download",
    cron: "Cron jobs as functions",
    cronHint: "One file per pg_cron job for the functions/ folder. Jobs making HTTP calls need manual work.",
    cronNone: "No cron jobs found.",
    cronIdle: "Not generated yet – “Generate” reads cron.job from the source.",
    manual: "manual",
    usersIntro:
      "Users keep their ids and bcrypt passwords – nobody has to reset their password. Do a dry run first, then import.",
    dryRun: "Dry run",
    importUsers: "Import users",
    needDryRun: "Run a successful dry run first.",
    dataIntro:
      "Copies all tables in foreign-key order with COPY and verifies each table by row count and checksum. Import users first.",
    schemas: "Schemas (comma separated)",
    allSchemas: "empty = all application schemas",
    appMetadata: "app_metadata keys not migrated",
    exclude: "Skip tables (optional)",
    truncate: "Replace target tables that differ",
    truncateHint: "Only for a repeated run, e.g. the delta in the maintenance window.",
    copyData: "Copy data",
    storageIntro:
      "Creates missing buckets and copies every file through the Storage API. Each file is verified with SHA-256.",
    storageNeedsApi: "For this step provide the API URL and service-role key when connecting.",
    storageDisabled: "The storage module is not enabled in LorzoBase.",
    layout: "File ownership",
    layoutPersonal: "Personal",
    layoutPersonalHint: "Owner from storage.objects.owner",
    layoutTenant: "Tenant",
    layoutTenantHint: "First path segment is the tenant id",
    allowOwnerless: "Also import ownerless files of private buckets",
    allowOwnerlessHint:
      "Uploads made with the service key have no owner. Public buckets always import them; in private buckets they are afterwards reachable server-side and via signed links only.",
    driver: "Target driver",
    buckets: "Only these buckets (optional)",
    copyFiles: "Copy files",
    secretsIntro:
      "Reads the decrypted Vault values and stores them re-encrypted with the LorzoBase master key. Values are never displayed.",
    secretsDisabled: "The secrets module is not enabled (LORZ_MASTER_KEYS missing).",
    secretsConfirm: "I confirm that the decrypted values may be read from Supabase.",
    importSecrets: "Import secrets",
    doneIntro:
      "Every step was verified. Switch over only when all steps are green and the app was tested against LorzoBase. Supabase stays untouched as a fallback.",
    noRuns: "No steps run yet.",
    running: "running …",
    ok: "verified",
    failed: "failed",
    dry: "dry run",
    result: "Result",
    next: "Next",
    table: "Table",
    rows: "Rows",
    checksum: "Checksum",
    file: "File",
    size: "Size",
    status: "Status",
  },
};
type Copy = (typeof COPY)["de"];

const STEPS: Step[] = ["analyze", "schema", "users", "data", "storage", "secrets", "done"];
const CAT_TONE: Record<Category, "ok" | "neutral" | "warn" | "danger"> = {
  auto: "ok",
  adapter: "neutral",
  manual: "warn",
  unsupported: "danger",
};

function download(name: string, text: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CopyButton({ text, c }: { text: string; c: Copy }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        })
      }
    >
      {done ? <Check className="size-4" aria-hidden /> : <CopyIcon className="size-4" aria-hidden />}
      {done ? c.copied : c.copy}
    </Button>
  );
}

/* ------------------------------------------------------------------ page */

export function Migration() {
  const { lang } = useI18n();
  const c = COPY[lang];
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<Step>("analyze");

  const load = useCallback(async () => {
    try {
      const r = await api<{ session: Session | null }>("/api/v1/admin/migration/sessions/current");
      setSession(r.session);
    } catch (e) {
      setError(e);
      setSession(null);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // Poll while a step is running.
  const running = session?.run?.status === "running";
  useEffect(() => {
    if (!running || !session) return;
    const id = setInterval(() => {
      api<Session>(`/api/v1/admin/migration/sessions/${session.id}`).then(setSession).catch(setError);
    }, 1000);
    return () => clearInterval(id);
  }, [running, session]);

  if (session === undefined) return <Spinner />;
  return (
    <>
      <PageHeader title={c.title} description={c.description} />
      <ErrorBanner error={error} />
      {session ? (
        <Wizard
          c={c}
          session={session}
          setSession={setSession}
          step={step}
          setStep={setStep}
          onDisconnect={async () => {
            await api(`/api/v1/admin/migration/sessions/${session.id}`, { method: "DELETE" });
            setSession(null);
            setStep("analyze");
          }}
        />
      ) : (
        <Connect c={c} onConnected={setSession} />
      )}
    </>
  );
}

/* ------------------------------------------------------------------ connect */

function Connect({ c, onConnected }: { c: Copy; onConnected: (s: Session) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const apiUrl = String(f.get("apiUrl") || "").trim();
    const serviceKey = String(f.get("serviceKey") || "").trim();
    setBusy(true);
    setError(null);
    try {
      onConnected(
        await api<Session>("/api/v1/admin/migration/sessions", {
          method: "POST",
          json: {
            sourceUrl: String(f.get("sourceUrl")).trim(),
            ...(apiUrl ? { apiUrl } : {}),
            ...(serviceKey ? { serviceKey } : {}),
          },
        }),
      );
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
      <Card title={c.connectTitle} description={c.connectHint}>
        <form className="grid gap-5" onSubmit={submit} autoComplete="off">
          <ErrorBanner error={error} />
          <Input
            label={c.dbUrl}
            name="sourceUrl"
            type="password"
            required
            spellCheck={false}
            placeholder="postgresql://postgres.ref:••••@aws-0-eu-central-1.pooler.supabase.com:5432/postgres"
            className="font-mono"
          />
          <fieldset className="grid gap-3 rounded-lg border border-border p-4">
            <legend className="px-1 text-sm font-medium">{c.filesTitle}</legend>
            <p className="-mt-1 text-xs text-fg-muted">{c.filesHint}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label={c.apiUrl} name="apiUrl" type="url" placeholder="https://<ref>.supabase.co" />
              <Input label={c.serviceKey} name="serviceKey" type="password" spellCheck={false} />
            </div>
          </fieldset>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={busy}>
              <Plug className="size-4" aria-hidden />
              {c.connect}
            </Button>
          </div>
        </form>
      </Card>
      <aside className="grid content-start gap-3 rounded-xl border border-border bg-muted/50 p-4 text-sm">
        <div className="flex items-center gap-2 font-medium">
          <ShieldCheck className="size-4 text-ok" aria-hidden />
          {c.safety}
        </div>
        <ul className="grid gap-2 text-fg-muted">
          {c.privacy.map((p) => (
            <li key={p} className="flex gap-2">
              <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{p}</span>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

/* ------------------------------------------------------------------ wizard */

function stepState(s: Session, step: Step): "idle" | "running" | "ok" | "failed" {
  if (step === "analyze" || step === "schema" || step === "done") return "idle";
  if (s.run?.step === step && s.run.status === "running") return "running";
  const last = s.history.find((h) => h.step === step && !h.dryRun);
  return last ? (last.status as "ok" | "failed") : "idle";
}

function StepIcon({ state, index }: { state: ReturnType<typeof stepState>; index: number }) {
  const base = "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold";
  if (state === "ok")
    return (
      <span className={`${base} bg-ok text-white`}>
        <Check className="size-3.5" aria-hidden />
      </span>
    );
  if (state === "failed")
    return (
      <span className={`${base} bg-danger text-white`}>
        <X className="size-3.5" aria-hidden />
      </span>
    );
  if (state === "running")
    return (
      <span className={`${base} bg-muted`}>
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
      </span>
    );
  return <span className={`${base} border border-border text-fg-muted`}>{index + 1}</span>;
}

function Wizard({
  c,
  session,
  setSession,
  step,
  setStep,
  onDisconnect,
}: {
  c: Copy;
  session: Session;
  setSession: (s: Session) => void;
  step: Step;
  setStep: (s: Step) => void;
  onDisconnect: () => Promise<void>;
}) {
  const { fmtDate } = useI18n();
  const [error, setError] = useState<unknown>(null);

  const start = async (body: Record<string, unknown>) => {
    setError(null);
    try {
      await api(`/api/v1/admin/migration/sessions/${session.id}/runs`, { method: "POST", json: body });
      setSession(await api<Session>(`/api/v1/admin/migration/sessions/${session.id}`));
    } catch (e) {
      setError(e);
    }
  };
  const busy = session.run?.status === "running";
  const idx = STEPS.indexOf(step);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-surface px-4 py-3 text-sm shadow-xs">
        <span className="inline-flex items-center gap-2">
          <span className="size-2 rounded-full bg-ok" aria-hidden />
          {c.connected}
        </span>
        <code className="min-w-0 truncate font-mono text-xs">
          {session.source.host}/{session.source.database}
        </code>
        <Badge>PostgreSQL {session.source.version.split(" ")[0]}</Badge>
        {session.apiHost && <Badge>API {session.apiHost}</Badge>}
        <span className="text-xs text-fg-muted">
          {c.expires} {fmtDate(session.expiresAt)}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={busy}
          onClick={() => void onDisconnect()}
        >
          <Unplug className="size-4" aria-hidden />
          {c.disconnect}
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        {/* Step list: vertical on desktop, horizontal scroller on phones */}
        <ol className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 lg:mx-0 lg:grid lg:content-start lg:gap-0.5 lg:overflow-visible lg:px-0">
          {STEPS.map((s, i) => {
            const state = stepState(session, s);
            return (
              <li key={s} className="shrink-0">
                <button
                  type="button"
                  onClick={() => setStep(s)}
                  aria-current={step === s ? "step" : undefined}
                  className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors ${step === s ? "bg-surface font-medium shadow-xs ring-1 ring-border" : "text-fg-muted hover:bg-muted"}`}
                >
                  <StepIcon state={state} index={i} />
                  <span className="grid">
                    <span className={step === s ? "text-fg" : ""}>{c.steps[s]}</span>
                    <span className="hidden text-xs font-normal text-fg-muted lg:block">{c.stepHint[s]}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="grid min-w-0 content-start gap-4">
          <ErrorBanner error={error} />
          {step === "analyze" && <AnalyzeStep c={c} session={session} />}
          {step === "schema" && <SchemaStep c={c} session={session} />}
          {step === "users" && <UsersStep c={c} session={session} busy={busy} start={start} />}
          {step === "data" && <DataStep c={c} session={session} busy={busy} start={start} />}
          {step === "storage" && <StorageStep c={c} session={session} busy={busy} start={start} />}
          {step === "secrets" && <SecretsStep c={c} session={session} busy={busy} start={start} />}
          {step === "done" && <DoneStep c={c} session={session} />}
          {idx < STEPS.length - 1 && (
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setStep(STEPS[idx + 1] as Step)}>
                {c.next}: {c.steps[STEPS[idx + 1] as Step]}
                <ChevronRight className="size-4" aria-hidden />
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ steps */

function AnalyzeStep({ c, session }: { c: Copy; session: Session }) {
  const [data, setData] = useState<{ report: Report; markdown: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [filter, setFilter] = useState<Category | "all">("all");
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(
        await api(`/api/v1/admin/migration/sessions/${session.id}/analyze`, { method: "POST", json: {} }),
      );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const findings = useMemo(
    () => (data ? data.report.findings.filter((f) => filter === "all" || f.category === filter) : []),
    [data, filter],
  );
  return (
    <Card
      title={c.steps.analyze}
      description={c.analysisIntro}
      actions={
        <>
          {data && (
            <Button
              size="sm"
              onClick={() => {
                const { auto, adapter, manual, unsupported } = data.report.summary;
                download(
                  "counts.json",
                  JSON.stringify({ auto, adapter, manual, unsupported }, null, 2),
                  "application/json",
                );
              }}
            >
              <Download className="size-4" aria-hidden />
              {c.downloadCounts}
            </Button>
          )}
          {data && (
            <Button size="sm" onClick={() => download("supabase-report.md", data.markdown, "text/markdown")}>
              <Download className="size-4" aria-hidden />
              {c.downloadReport}
            </Button>
          )}
          <Button
            size="sm"
            variant={data ? "secondary" : "primary"}
            loading={busy}
            onClick={() => void run()}
          >
            {data ? c.rerun : c.runAnalysis}
          </Button>
        </>
      }
    >
      <ErrorBanner error={error} />
      {!data ? (
        busy ? (
          <Spinner />
        ) : (
          <EmptyState
            icon={ScanSearch}
            title={c.notAnalyzed}
            action={
              <Button variant="primary" onClick={() => void run()}>
                {c.runAnalysis}
              </Button>
            }
          />
        )
      ) : (
        <div className="grid gap-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(Object.keys(c.cat) as Category[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(filter === k ? "all" : k)}
                aria-pressed={filter === k}
                className={`rounded-lg border p-3 text-left transition-colors ${filter === k ? "border-fg" : "border-border hover:bg-muted"}`}
              >
                <div className="text-2xl font-semibold tabular-nums">{data.report.summary[k]}</div>
                <div className="mt-1">
                  <Badge tone={CAT_TONE[k]}>{c.cat[k]}</Badge>
                </div>
              </button>
            ))}
          </div>
          {findings.length === 0 ? (
            <p className="py-6 text-center text-sm text-fg-muted">{c.noFindings}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {findings.map((f) => (
                <li
                  key={`${f.category}:${f.area}:${f.item}`}
                  className="grid gap-1 px-3 py-2.5 text-sm sm:grid-cols-[110px_minmax(0,1fr)]"
                >
                  <div className="flex items-start gap-2 sm:block">
                    <Badge tone={CAT_TONE[f.category]}>{c.cat[f.category]}</Badge>
                    <div className="text-xs text-fg-muted sm:mt-1">{f.area}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="font-medium break-words">{f.item}</div>
                    <div className="text-xs text-fg-muted break-words">{f.detail}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

function CodeBlock({ code, name, c }: { code: string; name: string; c: Copy }) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code className="font-mono text-xs text-fg-muted">{name}</code>
        <div className="flex gap-2">
          <CopyButton text={code} c={c} />
          <Button size="sm" onClick={() => download(name, code)}>
            <Download className="size-4" aria-hidden />
            {c.download}
          </Button>
        </div>
      </div>
      <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed">
        {code}
      </pre>
    </div>
  );
}

function SchemaStep({ c, session }: { c: Copy; session: Session }) {
  const [schema, setSchema] = useState("public");
  const [sql, setSql] = useState<string | null>(null);
  const [cron, setCron] = useState<{ file: string; content: string; manual: boolean }[] | null>(null);
  const [busy, setBusy] = useState<"grants" | "cron" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = async (what: "grants" | "cron") => {
    setBusy(what);
    setError(null);
    try {
      if (what === "grants")
        setSql(
          (
            await api<{ sql: string }>(
              `/api/v1/admin/migration/sessions/${session.id}/grants?schema=${encodeURIComponent(schema)}`,
            )
          ).sql,
        );
      else
        setCron(
          (await api<{ modules: typeof cron }>(`/api/v1/admin/migration/sessions/${session.id}/cron`))
            .modules,
        );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const stamp = "29991231000000";
  return (
    <>
      <p className="rounded-lg border border-border bg-muted/50 p-3 text-sm text-fg-muted">{c.schemaIntro}</p>
      <ErrorBanner error={error} />
      <Card title={c.grants} description={c.grantsHint}>
        <form
          className="mb-4 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void load("grants");
          }}
        >
          <div className="w-48">
            <Input
              label={c.schemaName}
              value={schema}
              onChange={(e) => setSchema(e.target.value)}
              pattern="[a-z_][a-z0-9_]{0,62}"
              required
            />
          </div>
          <Button type="submit" loading={busy === "grants"}>
            {c.generate}
          </Button>
        </form>
        {sql && <CodeBlock code={sql} name={`${stamp}_supabase_grants_${schema}.sql`} c={c} />}
      </Card>
      <Card
        title={c.cron}
        description={c.cronHint}
        actions={
          <Button size="sm" loading={busy === "cron"} onClick={() => void load("cron")}>
            {c.generate}
          </Button>
        }
      >
        {cron === null ? (
          <p className="text-sm text-fg-muted">{c.cronIdle}</p>
        ) : cron.length === 0 ? (
          <p className="text-sm text-fg-muted">{c.cronNone}</p>
        ) : (
          <ul className="grid gap-2">
            {cron.map((m) => (
              <li
                key={m.file}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <code className="truncate font-mono text-sm">{m.file}</code>
                  {m.manual && <Badge tone="warn">{c.manual}</Badge>}
                </div>
                <Button size="sm" onClick={() => download(m.file, m.content, "text/javascript")}>
                  <Download className="size-4" aria-hidden />
                  {c.download}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

type StartFn = (body: Record<string, unknown>) => Promise<void>;

function RunPanel({ c, run, children }: { c: Copy; run: Run | null; children?: (run: Run) => ReactNode }) {
  if (!run) return null;
  return (
    <div className="grid gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {run.status === "running" ? (
          <Badge>
            <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />
            {c.running}
          </Badge>
        ) : run.status === "ok" ? (
          <Badge tone="ok">
            <Check className="mr-1 size-3" aria-hidden />
            {c.ok}
          </Badge>
        ) : (
          <Badge tone="danger">
            <AlertTriangle className="mr-1 size-3" aria-hidden />
            {c.failed}
          </Badge>
        )}
        {run.dryRun && <Badge>{c.dry}</Badge>}
        {run.error && <span className="text-danger">{run.error}</span>}
      </div>
      {children?.(run)}
    </div>
  );
}

const statusTone = (s: unknown): "ok" | "warn" | "danger" | "neutral" =>
  s === "copied" || s === "imported" || s === "already-synced" || s === "already-present" || s === "unchanged"
    ? s === "copied" || s === "imported"
      ? "ok"
      : "neutral"
    : s === "failed" || s === "conflict"
      ? "danger"
      : "warn";

function ItemList({
  items,
  render,
}: {
  items: Record<string, unknown>[];
  render: (i: Record<string, unknown>) => ReactNode;
}) {
  if (!items.length) return null;
  return (
    <ul className="max-h-96 divide-y divide-border overflow-auto rounded-lg border border-border text-sm">
      {items.map((i, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: progress items are append-only and have no stable id
        <li key={n} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
          {render(i)}
        </li>
      ))}
    </ul>
  );
}

const lastRun = (s: Session, step: RunStep): Run | null => (s.run?.step === step ? s.run : null);

function UsersStep({
  c,
  session,
  busy,
  start,
}: {
  c: Copy;
  session: Session;
  busy: boolean;
  start: StartFn;
}) {
  const dryOk = session.history.some((h) => h.step === "users" && h.dryRun && h.status === "ok");
  const run = lastRun(session, "users");
  return (
    <Card
      title={c.steps.users}
      description={c.usersIntro}
      actions={
        <>
          <Button size="sm" disabled={busy} onClick={() => void start({ step: "users", dryRun: true })}>
            {c.dryRun}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !dryOk}
            title={dryOk ? undefined : c.needDryRun}
            onClick={() => void start({ step: "users", dryRun: false })}
          >
            {c.importUsers}
          </Button>
        </>
      }
    >
      {!run && !dryOk && <p className="text-sm text-fg-muted">{c.needDryRun}</p>}
      <RunPanel c={c} run={run}>
        {(r) => (
          <>
            {r.result && (
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                {(["source", "inserted", "unchanged", "conflicts", "withoutSignIn"] as const).map((k) => (
                  <div key={k} className="rounded-lg border border-border p-3">
                    <dt className="text-xs text-fg-muted">{c.userStats[k]}</dt>
                    <dd className="text-xl font-semibold tabular-nums">{String(r.result?.[k] ?? 0)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {Array.isArray(r.result?.appMetadataKeys) && r.result.appMetadataKeys.length > 0 && (
              <p className="text-sm text-fg-muted">
                {c.appMetadata}: {(r.result.appMetadataKeys as string[]).join(", ")}
              </p>
            )}
            <ItemList
              items={r.items}
              render={(i) => (
                <>
                  <span className="min-w-0 truncate">{String(i.email ?? i.id)}</span>
                  <span className="flex items-center gap-2 text-xs text-fg-muted">
                    {String(i.reason ?? "")}
                    <Badge tone={statusTone(i.kind)}>{String(i.kind)}</Badge>
                  </span>
                </>
              )}
            />
          </>
        )}
      </RunPanel>
    </Card>
  );
}

function DataStep({ c, session, busy, start }: { c: Copy; session: Session; busy: boolean; start: StartFn }) {
  const run = lastRun(session, "data");
  const { fmtNumber } = useI18n();
  return (
    <Card title={c.steps.data} description={c.dataIntro}>
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const list = (v: FormDataEntryValue | null) =>
            String(v || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean);
          void start({
            step: "data",
            // empty: every application schema of the source (public, private, …)
            schemas: list(f.get("schemas")).length ? list(f.get("schemas")) : undefined,
            exclude: list(f.get("exclude")),
            truncate: f.get("truncate") === "on",
          });
        }}
      >
        <Input label={c.schemas} name="schemas" placeholder={c.allSchemas} />
        <Input label={c.exclude} name="exclude" placeholder="public.audit_log" />
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" name="truncate" className="mt-0.5 size-4" />
          <span>
            {c.truncate}
            <span className="block text-xs text-fg-muted">{c.truncateHint}</span>
          </span>
        </label>
        <div className="flex justify-end sm:col-span-2">
          <Button type="submit" variant="primary" disabled={busy}>
            {c.copyData}
          </Button>
        </div>
      </form>
      <div className="mt-4">
        <RunPanel c={c} run={run}>
          {(r) => (
            <ItemList
              items={r.items}
              render={(i) => (
                <>
                  <code className="min-w-0 truncate font-mono text-xs">{String(i.table)}</code>
                  <span className="flex items-center gap-2 text-xs text-fg-muted tabular-nums">
                    {fmtNumber(Number(i.sourceRows))} → {fmtNumber(Number(i.targetRows))}
                    {i.checksumMatch ? <Check className="size-3.5 text-ok" aria-label={c.checksum} /> : null}
                    <Badge tone={statusTone(i.status)}>{String(i.status)}</Badge>
                  </span>
                  {i.detail ? <span className="w-full text-xs text-danger">{String(i.detail)}</span> : null}
                </>
              )}
            />
          )}
        </RunPanel>
      </div>
    </Card>
  );
}

function StorageStep({
  c,
  session,
  busy,
  start,
}: {
  c: Copy;
  session: Session;
  busy: boolean;
  start: StartFn;
}) {
  const run = lastRun(session, "storage");
  const [layout, setLayout] = useState<"personal" | "tenant">("personal");
  if (!session.target.storage) return <Card title={c.steps.storage}>{c.storageDisabled}</Card>;
  return (
    <Card title={c.steps.storage} description={c.storageIntro}>
      {!session.storageApi ? (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">{c.storageNeedsApi}</p>
      ) : (
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const buckets = String(f.get("buckets") || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean);
            void start({
              step: "storage",
              layout,
              allowOwnerless: f.get("allowOwnerless") === "on",
              driver: String(f.get("driver")),
              ...(buckets.length ? { buckets } : {}),
            });
          }}
        >
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-sm font-medium">{c.layout}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(["personal", "tenant"] as const).map((l) => (
                <label
                  key={l}
                  className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm ${layout === l ? "border-fg" : "border-border hover:bg-muted"}`}
                >
                  <input
                    type="radio"
                    name="layout"
                    checked={layout === l}
                    onChange={() => setLayout(l)}
                    className="mt-0.5 size-4"
                  />
                  <span>
                    <span className="font-medium">
                      {l === "personal" ? c.layoutPersonal : c.layoutTenant}
                    </span>
                    <span className="block text-xs text-fg-muted">
                      {l === "personal" ? c.layoutPersonalHint : c.layoutTenantHint}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {layout === "personal" && (
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" name="allowOwnerless" className="mt-0.5 size-4" />
              <span>
                <span className="font-medium">{c.allowOwnerless}</span>
                <span className="block text-xs text-fg-muted">{c.allowOwnerlessHint}</span>
              </span>
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-medium">
              {c.driver}
              <select name="driver" className="h-10 rounded-lg border border-border bg-surface px-3 text-sm">
                {session.target.drivers.map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </label>
            <Input label={c.buckets} name="buckets" placeholder="avatars, receipts" />
          </div>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={busy}>
              {c.copyFiles}
            </Button>
          </div>
        </form>
      )}
      <div className="mt-4">
        <RunPanel c={c} run={run}>
          {(r) => (
            <ItemList
              items={r.items}
              render={(i) => (
                <>
                  <code className="min-w-0 truncate font-mono text-xs">
                    {String(i.bucket)}/{String(i.name)}
                  </code>
                  <span className="flex items-center gap-2 text-xs text-fg-muted">
                    <Badge tone={statusTone(i.status)}>{String(i.status)}</Badge>
                  </span>
                  {i.detail ? <span className="w-full text-xs text-danger">{String(i.detail)}</span> : null}
                </>
              )}
            />
          )}
        </RunPanel>
      </div>
    </Card>
  );
}

function SecretsStep({
  c,
  session,
  busy,
  start,
}: {
  c: Copy;
  session: Session;
  busy: boolean;
  start: StartFn;
}) {
  const [confirm, setConfirm] = useState(false);
  const run = lastRun(session, "secrets");
  if (!session.target.secrets) return <Card title={c.steps.secrets}>{c.secretsDisabled}</Card>;
  return (
    <Card title={c.steps.secrets} description={c.secretsIntro}>
      <div className="grid gap-4">
        <label className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
          <input
            type="checkbox"
            checked={confirm}
            onChange={(e) => setConfirm(e.target.checked)}
            className="mt-0.5 size-4"
          />
          {c.secretsConfirm}
        </label>
        <div className="flex justify-end">
          <Button
            variant="primary"
            disabled={!confirm || busy}
            onClick={() => void start({ step: "secrets", confirmSecretValues: true })}
          >
            {c.importSecrets}
          </Button>
        </div>
        <RunPanel c={c} run={run}>
          {(r) => (
            <ItemList
              items={r.items}
              render={(i) => (
                <>
                  <span className="min-w-0 truncate text-xs">
                    {String(i.source)} → <code className="font-mono">{String(i.target)}</code>
                  </span>
                  <Badge tone={statusTone(i.status)}>{String(i.status)}</Badge>
                  {i.detail ? <span className="w-full text-xs text-danger">{String(i.detail)}</span> : null}
                </>
              )}
            />
          )}
        </RunPanel>
      </div>
    </Card>
  );
}

function DoneStep({ c, session }: { c: Copy; session: Session }) {
  const { fmtDate } = useI18n();
  return (
    <Card title={c.steps.done} description={c.doneIntro} flush>
      {session.history.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-fg-muted">{c.noRuns}</p>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {session.history.map((h) => (
            <li key={h.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
              <Badge tone={h.status === "ok" ? "ok" : h.status === "failed" ? "danger" : "neutral"}>
                {h.status === "ok" ? c.ok : h.status === "failed" ? c.failed : c.running}
              </Badge>
              <span className="font-medium">{c.steps[h.step]}</span>
              {h.dryRun && <Badge>{c.dry}</Badge>}
              <span className="text-fg-muted">{h.summary}</span>
              <span className="ml-auto text-xs text-fg-muted">{fmtDate(h.finishedAt ?? h.startedAt)}</span>
              {h.error && <span className="w-full text-xs text-danger">{h.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
