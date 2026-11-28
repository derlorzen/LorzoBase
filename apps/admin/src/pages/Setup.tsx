import {
  ArrowLeft,
  ArrowRight,
  Check,
  CircleAlert,
  Copy as CopyIcon,
  Database,
  Download,
  KeyRound,
  Loader2,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  UserPlus,
} from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, ErrorBanner, Input } from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

/* ------------------------------------------------------------------ types */

type Path = "new" | "migrate";
type Target = "compose" | "coolify" | "docker" | "other";
type StepId = "path" | "config" | "database" | "admin" | "done";

interface SetupCheck {
  id: string;
  status: "ok" | "warn" | "error" | "info";
  key?: string;
  path: "both" | "new" | "migrate";
}
interface Diagnostics {
  config: {
    ok: boolean;
    issues: { key: string; message: string }[];
    present: Record<string, boolean>;
    production: boolean;
  };
  database: { ok: boolean | null; stage?: "connect" | "bootstrap" | "migrate"; error?: string };
  checks: SetupCheck[];
  modules: string[];
}
interface Status {
  mode: "setup" | "normal";
  required: boolean;
  diagnostics?: Diagnostics;
}

/* ------------------------------------------------------------------ helpers */

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes: number) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))));
const masterKey = () => `k${new Date().toISOString().slice(0, 10).replace(/-/g, "")}:${b64(32)}`;

function read(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function write(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    // private mode – the choice lives for this tab only
  }
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------------ variable catalogue */

type Need = "required" | "recommended" | "optional";
interface VarDef {
  key: string;
  need: Need | ((p: Path) => Need);
  paths: Path[];
  /** Value generator for secrets (runs in the browser only). */
  generate?: () => string;
  /** Suggested value when nothing is generated. */
  suggest?: (ctx: { origin: string; path: Path }) => string;
  /** Never suggest a new value once set (changing it breaks the installation). */
  locked?: boolean;
}

const ALL_MODULES =
  "auth,tenants,data-api,jobs,mail,supabase-compat,admin,secrets,storage,functions,realtime";

const VARS: VarDef[] = [
  {
    key: "DATABASE_URL",
    need: "required",
    paths: ["new", "migrate"],
    suggest: () => "postgres://postgres:PASSWORT@postgres:5432/lorzobase",
  },
  {
    key: "LORZ_DB_ROLE_SECRET",
    need: "required",
    paths: ["new", "migrate"],
    generate: () => hex(32),
    locked: true,
  },
  { key: "AUTH_SECRET", need: "required", paths: ["new", "migrate"], generate: () => hex(32), locked: true },
  { key: "PUBLIC_URL", need: "required", paths: ["new", "migrate"], suggest: ({ origin }) => origin },
  {
    key: "LORZ_MASTER_KEYS",
    need: "recommended",
    paths: ["new", "migrate"],
    generate: masterKey,
    locked: true,
  },
  { key: "LORZ_SETUP_TOKEN", need: "recommended", paths: ["new", "migrate"], generate: () => hex(24) },
  {
    key: "COMPAT_PUBLISHABLE_KEY",
    need: (p) => (p === "migrate" ? "required" : "optional"),
    paths: ["migrate"],
    suggest: () => "sb_publishable_…",
  },
  {
    key: "LORZ_MODULES",
    need: (p) => (p === "migrate" ? "required" : "optional"),
    paths: ["migrate"],
    suggest: () => `${ALL_MODULES},migration`,
  },
  { key: "MAIL_TRANSPORT", need: "recommended", paths: ["new", "migrate"], suggest: () => "smtp" },
  {
    key: "SMTP_URL",
    need: "recommended",
    paths: ["new", "migrate"],
    suggest: () => "smtp://benutzer:passwort@smtp.example.com:587",
  },
  {
    key: "MAIL_FROM",
    need: "optional",
    paths: ["new", "migrate"],
    suggest: () => "Meine App <no-reply@example.com>",
  },
  {
    key: "AUTH_REQUIRE_EMAIL_VERIFICATION",
    need: "optional",
    paths: ["new", "migrate"],
    suggest: () => "true",
  },
  { key: "TRUST_PROXY", need: "optional", paths: ["new", "migrate"], suggest: () => "1" },
];

const needOf = (v: VarDef, p: Path): Need => (typeof v.need === "function" ? v.need(p) : v.need);

/* ------------------------------------------------------------------ copy */

const COPY = {
  de: {
    title: "LorzoBase einrichten",
    subtitle: "Der Assistent zeigt, was noch fehlt, und erklärt, wo welcher Wert hingehört.",
    setupMode:
      "LorzoBase läuft im Einrichtungsmodus: Die Konfiguration ist unvollständig oder die Datenbank nicht erreichbar. Alle anderen Funktionen sind bis dahin abgeschaltet.",
    steps: {
      path: "Weg wählen",
      config: "Konfiguration",
      database: "Datenbank",
      admin: "Administrator",
      done: "Fertig",
    } as Record<StepId, string>,
    pathTitle: "Was möchtest du einrichten?",
    pathNew: "Neu einrichten",
    pathNewText: "Eine frische Installation für ein neues Projekt.",
    pathMigrate: "Von Supabase übernehmen",
    pathMigrateText:
      "Ein bestehendes Supabase-Projekt umziehen: Tabellen, Benutzer mit Passwörtern, Daten, Dateien und Secrets. Bestehende Apps müssen nur die URL ändern.",
    configTitle: "Umgebungsvariablen",
    configIntro:
      "LorzoBase wird über Umgebungsvariablen konfiguriert. Die Liste zeigt den aktuellen Stand – Werte selbst werden aus Sicherheitsgründen nie angezeigt.",
    status: {
      ok: "gesetzt",
      missing: "fehlt",
      invalid: "ungültig",
      recommended: "empfohlen",
      optional: "optional",
    },
    need: { required: "Pflicht", recommended: "Empfohlen", optional: "Optional" } as Record<Need, string>,
    where: "Woher?",
    example: "Beispiel",
    envTitle: "Fertige Konfiguration",
    envIntro:
      "Fehlende Geheimnisse wurden eben in deinem Browser erzeugt – sie werden nirgends gespeichert oder übertragen. Bereits gesetzte Geheimnisse bleiben unverändert.",
    regenerate: "Neu erzeugen",
    copy: "Kopieren",
    copied: "Kopiert",
    download: "Herunterladen",
    target: {
      compose: "Docker Compose",
      coolify: "Coolify",
      docker: "docker run",
      other: "Andere",
    } as Record<Target, string>,
    targetHelp: {
      compose: [
        "Speichere den Block als Datei .env im selben Ordner wie docker-compose.yml.",
        "Starte neu: docker compose up -d",
        "POSTGRES_PASSWORD nur bei einer neuen Datenbank setzen – bei einer bestehenden muss er zum vorhandenen Passwort passen.",
      ],
      coolify: [
        "Öffne die Ressource → Environment Variables → „Developer view“ und füge den Block ein.",
        "Geheimnisse als „Is Secret“ markieren (in Coolify standardmäßig verborgen).",
        "Danach „Redeploy“.",
      ],
      docker: [
        "Speichere den Block als lorzobase.env (nur für dich lesbar: chmod 600).",
        "Start: docker run --env-file lorzobase.env -p 3000:3000 -v lorzodata:/data ghcr.io/derlorzen/lorzobase",
      ],
      other: [
        "Setze die Variablen in deiner Umgebung (systemd EnvironmentFile, Kubernetes Secret …).",
        "Jede Variable kann auch aus einer Datei kommen: NAME_FILE=/run/secrets/name.",
      ],
    } as Record<Target, string[]>,
    restartHint: "Nach jeder Änderung den Container neu starten und dann „Erneut prüfen“.",
    recheck: "Erneut prüfen",
    checksTitle: "Prüfungen",
    keepWarnings: "Warnungen blockieren die Einrichtung nicht – du kannst sie auch später beheben.",
    dbTitle: "Datenbank",
    dbWaiting: "Wird geprüft, sobald die Konfiguration vollständig ist.",
    dbOk: "Verbunden, Rollen angelegt, Migrationen eingespielt.",
    dbRetry: "LorzoBase versucht es alle 10 Sekunden erneut und wechselt automatisch in den Normalbetrieb.",
    dbStage: {
      connect:
        "Keine Verbindung. Prüfe Host, Port, Benutzer und Passwort in DATABASE_URL. Bei Docker Compose: Ist POSTGRES_PASSWORD in .env gesetzt und läuft der Container „postgres“ (docker compose ps)?",
      bootstrap:
        "Die Datenbankrollen konnten nicht angelegt werden. Der Benutzer in DATABASE_URL braucht die Rechte CREATEROLE und CREATEDB (oder Superuser), alternativ „lorz db:bootstrap“ mit einem Admin-Zugang ausführen.",
      migrate:
        "Die Migrationen sind fehlgeschlagen. Häufigste Ursache: Rollen fehlen – LORZ_DB_AUTO_BOOTSTRAP=true setzen oder „lorz db:bootstrap“ ausführen. Details stehen im Server-Log.",
    },
    adminTitle: "Ersten Administrator anlegen",
    adminLocked: "Zuerst Konfiguration und Datenbank in Ordnung bringen.",
    tokenFromEnv: "Den Wert von LORZ_SETUP_TOKEN aus deiner Konfiguration eintragen.",
    tokenFromLog:
      "Der Token steht einmalig im Server-Log: docker compose logs app | grep setupToken – oder setze LORZ_SETUP_TOKEN selbst (siehe Konfiguration).",
    token: "Setup-Token",
    name: "Name",
    email: "E-Mail-Adresse",
    password: "Passwort",
    passwordHint: "Mindestens 10 Zeichen, gemischte Zeichenarten.",
    createAdmin: "Administrator anlegen",
    doneTitle: "Geschafft",
    doneNew: [
      "Anmelden und unter Sicherheit die Zwei-Faktor-Authentifizierung einrichten (in Produktion Pflicht).",
      "E-Mail-Versand (SMTP) konfigurieren, falls noch nicht geschehen.",
      "Backups auf ein anderes System einrichten (BACKUP_DRIVER=s3 oder sftp, BACKUP_CRON).",
      "Buckets, Functions und Data-API-Freigaben für dein Projekt anlegen.",
    ],
    doneMigrate: [
      "Anmelden und die Zwei-Faktor-Authentifizierung einrichten.",
      "Betrieb → Migration öffnen und Schritt für Schritt übernehmen (Analyse, Schema, Benutzer, Daten, Dateien, Secrets).",
      "Im Frontend nur die Supabase-URL auf diese LorzoBase-Adresse ändern – der Publishable Key bleibt gleich.",
      "Nach dem Umzug das Modul „migration“ wieder aus LORZ_MODULES entfernen.",
    ],
    signIn: "Zur Anmeldung",
    toMigration: "Anmelden und Migration öffnen",
    back: "Zurück",
    next: "Weiter",
    checks: {
      public_url: "Öffentliche Adresse ist gesetzt.",
      public_url_localhost:
        "PUBLIC_URL zeigt auf localhost – in Produktion die echte Adresse (https://…) eintragen.",
      public_url_http: "PUBLIC_URL nutzt http. Für Passkeys und sichere Cookies https verwenden.",
      trust_proxy:
        "Läuft LorzoBase hinter einem Reverse Proxy (Caddy, Traefik, Coolify)? Dann TRUST_PROXY=true.",
      master_keys:
        "LORZ_MASTER_KEYS fehlt: Secrets, verschlüsselte Buckets und Backup-Verschlüsselung sind deaktiviert.",
      mail: "Kein E-Mail-Versand (MAIL_TRANSPORT=log): Bestätigungs- und Reset-Mails landen nur im Log.",
      email_verification:
        "E-Mail-Bestätigung ist aus. Nach der SMTP-Einrichtung AUTH_REQUIRE_EMAIL_VERIFICATION=true setzen.",
      storage_writable: "Speicherordner (STORAGE_LOCAL_ROOT) ist nicht beschreibbar – Volume /data prüfen.",
      pg_dump: "pg_dump nicht gefunden: Backups funktionieren nicht (im offiziellen Docker-Image enthalten).",
      setup_token: "Kein LORZ_SETUP_TOKEN gesetzt: Der Token für das erste Admin-Konto steht im Server-Log.",
      compat_key: "COMPAT_PUBLISHABLE_KEY fehlt: Bestehende Supabase-Apps senden diesen Key mit.",
      migration_module: "Modul „migration“ ist nicht aktiv: LORZ_MODULES um ,migration ergänzen.",
      compat_module:
        "Modul „supabase-compat“ ist nicht aktiv – ohne es funktionieren Supabase-Clients nicht.",
    } as Record<string, string>,
    checksOk: {
      master_keys: "Master-Key vorhanden.",
      mail: "E-Mail-Versand per SMTP.",
      storage_writable: "Speicherordner beschreibbar.",
      pg_dump: "pg_dump für Backups vorhanden.",
      setup_token: "Setup-Token aus der Konfiguration.",
      compat_key: "Publishable Key für Supabase-Clients gesetzt.",
      migration_module: "Migrations-Assistent aktiv.",
      compat_module: "Supabase-Kompatibilität aktiv.",
    } as Record<string, string>,
    vars: {
      DATABASE_URL: {
        what: "Verbindung zu PostgreSQL (ab Version 15) mit einem Benutzer, der Rollen anlegen darf.",
        where:
          "Bei Docker Compose automatisch aus POSTGRES_PASSWORD. Sonst vom Datenbank-Anbieter bzw. eigenen Server.",
      },
      LORZ_DB_ROLE_SECRET: {
        what: "Daraus leitet LorzoBase die Passwörter seiner Datenbankrollen ab.",
        where: "Zufällig erzeugen (siehe unten). Nach der Installation nie mehr ändern.",
      },
      AUTH_SECRET: {
        what: "Signiert Sitzungen und Tokens.",
        where: "Zufällig erzeugen. Eine Änderung meldet alle Benutzer ab.",
      },
      PUBLIC_URL: {
        what: "Adresse, unter der LorzoBase erreichbar ist – für Links in E-Mails, Passkeys und OAuth.",
        where: "Deine Domain inkl. https://, z. B. https://api.meine-app.de",
      },
      LORZ_MASTER_KEYS: {
        what: "Hauptschlüssel für Secrets, verschlüsselte Dateien und Backups.",
        where:
          "Zufällig erzeugen und zusätzlich getrennt von den Backups sichern – ohne ihn sind verschlüsselte Daten verloren.",
      },
      LORZ_SETUP_TOKEN: {
        what: "Einmal-Passwort, um das erste Admin-Konto anzulegen.",
        where: "Zufällig erzeugen. Ohne diesen Wert steht ein Token im Server-Log.",
      },
      COMPAT_PUBLISHABLE_KEY: {
        what: "Der bisherige Supabase-Publishable-Key (früher „anon key“). Bestehende Apps senden ihn weiter mit.",
        where: "Supabase → Project Settings → API Keys → Publishable key.",
      },
      LORZ_MODULES: {
        what: "Aktive Module. Für die Übernahme zusätzlich „migration“ (nach dem Umzug wieder entfernen).",
        where: "Kommagetrennte Liste, Vorschlag siehe unten.",
      },
      MAIL_TRANSPORT: {
        what: "„smtp“ für echten E-Mail-Versand, „log“ nur zum Testen.",
        where: "smtp, sobald ein Mail-Server verfügbar ist.",
      },
      SMTP_URL: {
        what: "Zugang zum Mail-Server für Bestätigungs-, Reset- und Einladungsmails.",
        where: "Vom Mail-Anbieter (z. B. Postmark, Brevo, Mailgun oder dein Webhoster).",
      },
      MAIL_FROM: { what: "Absender der E-Mails.", where: "Eine Adresse deiner Domain." },
      AUTH_REQUIRE_EMAIL_VERIFICATION: {
        what: "Neue Konten müssen ihre E-Mail-Adresse bestätigen.",
        where: "true, sobald SMTP eingerichtet ist.",
      },
      TRUST_PROXY: {
        what: "Echte Client-IP hinter einem Reverse Proxy verwenden (Rate-Limits, Sperren, Audit).",
        where:
          "1 hinter einem Proxy (Caddy, Traefik, nginx, Coolify) – Anzahl der Proxys. Nicht true, wenn der Port auch direkt erreichbar ist.",
      },
    } as Record<string, { what: string; where: string }>,
    composeOnly: "Nur Docker Compose: Passwort der mitgelieferten PostgreSQL-Datenbank",
    alreadySet: "ist gesetzt – nicht ändern",
    fillIn: "bitte ausfüllen",
  },
  en: {
    title: "Set up LorzoBase",
    subtitle: "The assistant shows what is missing and explains where each value goes.",
    setupMode:
      "LorzoBase is running in setup mode: the configuration is incomplete or the database is not reachable. Everything else is switched off until then.",
    steps: {
      path: "Choose path",
      config: "Configuration",
      database: "Database",
      admin: "Administrator",
      done: "Done",
    } as Record<StepId, string>,
    pathTitle: "What do you want to set up?",
    pathNew: "Fresh installation",
    pathNewText: "A new installation for a new project.",
    pathMigrate: "Move from Supabase",
    pathMigrateText:
      "Move an existing Supabase project: tables, users with passwords, data, files and secrets. Existing apps only change the URL.",
    configTitle: "Environment variables",
    configIntro:
      "LorzoBase is configured through environment variables. The list shows the current state – values themselves are never displayed for security reasons.",
    status: {
      ok: "set",
      missing: "missing",
      invalid: "invalid",
      recommended: "recommended",
      optional: "optional",
    },
    need: { required: "Required", recommended: "Recommended", optional: "Optional" } as Record<Need, string>,
    where: "Where from?",
    example: "Example",
    envTitle: "Ready-made configuration",
    envIntro:
      "Missing secrets were just generated in your browser – they are not stored or sent anywhere. Secrets that are already set stay unchanged.",
    regenerate: "Regenerate",
    copy: "Copy",
    copied: "Copied",
    download: "Download",
    target: { compose: "Docker Compose", coolify: "Coolify", docker: "docker run", other: "Other" } as Record<
      Target,
      string
    >,
    targetHelp: {
      compose: [
        "Save the block as a file named .env in the same folder as docker-compose.yml.",
        "Restart: docker compose up -d",
        "Only set POSTGRES_PASSWORD for a new database – for an existing one it must match the current password.",
      ],
      coolify: [
        "Open the resource → Environment Variables → “Developer view” and paste the block.",
        "Mark secrets as “Is Secret”.",
        "Then “Redeploy”.",
      ],
      docker: [
        "Save the block as lorzobase.env (readable only by you: chmod 600).",
        "Start: docker run --env-file lorzobase.env -p 3000:3000 -v lorzodata:/data ghcr.io/derlorzen/lorzobase",
      ],
      other: [
        "Set the variables in your environment (systemd EnvironmentFile, Kubernetes Secret …).",
        "Every variable can also come from a file: NAME_FILE=/run/secrets/name.",
      ],
    } as Record<Target, string[]>,
    restartHint: "Restart the container after every change, then “Check again”.",
    recheck: "Check again",
    checksTitle: "Checks",
    keepWarnings: "Warnings do not block the setup – you can also fix them later.",
    dbTitle: "Database",
    dbWaiting: "Checked as soon as the configuration is complete.",
    dbOk: "Connected, roles created, migrations applied.",
    dbRetry: "LorzoBase retries every 10 seconds and switches to normal operation automatically.",
    dbStage: {
      connect:
        "No connection. Check host, port, user and password in DATABASE_URL. With Docker Compose: is POSTGRES_PASSWORD set in .env and is the “postgres” container running (docker compose ps)?",
      bootstrap:
        "The database roles could not be created. The user in DATABASE_URL needs CREATEROLE and CREATEDB (or superuser); alternatively run “lorz db:bootstrap” with an admin login.",
      migrate:
        "Migrations failed. Most common cause: roles are missing – set LORZ_DB_AUTO_BOOTSTRAP=true or run “lorz db:bootstrap”. Details are in the server log.",
    },
    adminTitle: "Create the first administrator",
    adminLocked: "Fix the configuration and the database first.",
    tokenFromEnv: "Enter the value of LORZ_SETUP_TOKEN from your configuration.",
    tokenFromLog:
      "The token is printed once in the server log: docker compose logs app | grep setupToken – or set LORZ_SETUP_TOKEN yourself (see configuration).",
    token: "Setup token",
    name: "Name",
    email: "Email address",
    password: "Password",
    passwordHint: "At least 10 characters, mixed character classes.",
    createAdmin: "Create administrator",
    doneTitle: "All set",
    doneNew: [
      "Sign in and set up two-factor authentication under Security (required in production).",
      "Configure email delivery (SMTP) if you haven't yet.",
      "Set up backups to another system (BACKUP_DRIVER=s3 or sftp, BACKUP_CRON).",
      "Create buckets, functions and data API exposures for your project.",
    ],
    doneMigrate: [
      "Sign in and set up two-factor authentication.",
      "Open Operations → Migration and move everything step by step (analysis, schema, users, data, files, secrets).",
      "In your frontend only change the Supabase URL to this LorzoBase address – the publishable key stays the same.",
      "After the move remove “migration” from LORZ_MODULES again.",
    ],
    signIn: "Go to sign-in",
    toMigration: "Sign in and open migration",
    back: "Back",
    next: "Next",
    checks: {
      public_url: "Public address is set.",
      public_url_localhost:
        "PUBLIC_URL points to localhost – use the real address (https://…) in production.",
      public_url_http: "PUBLIC_URL uses http. Use https for passkeys and secure cookies.",
      trust_proxy:
        "Is LorzoBase behind a reverse proxy (Caddy, Traefik, Coolify)? Then set TRUST_PROXY=true.",
      master_keys:
        "LORZ_MASTER_KEYS is missing: secrets, encrypted buckets and backup encryption are disabled.",
      mail: "No email delivery (MAIL_TRANSPORT=log): confirmation and reset emails only go to the log.",
      email_verification:
        "Email confirmation is off. Set AUTH_REQUIRE_EMAIL_VERIFICATION=true once SMTP works.",
      storage_writable: "Storage folder (STORAGE_LOCAL_ROOT) is not writable – check the /data volume.",
      pg_dump: "pg_dump not found: backups won't work (included in the official Docker image).",
      setup_token: "No LORZ_SETUP_TOKEN: the token for the first admin account is in the server log.",
      compat_key: "COMPAT_PUBLISHABLE_KEY is missing: existing Supabase apps send this key.",
      migration_module: "Module “migration” is not enabled: add ,migration to LORZ_MODULES.",
      compat_module: "Module “supabase-compat” is not enabled – Supabase clients won't work without it.",
    } as Record<string, string>,
    checksOk: {
      master_keys: "Master key present.",
      mail: "Email delivery via SMTP.",
      storage_writable: "Storage folder writable.",
      pg_dump: "pg_dump available for backups.",
      setup_token: "Setup token from configuration.",
      compat_key: "Publishable key for Supabase clients set.",
      migration_module: "Migration assistant enabled.",
      compat_module: "Supabase compatibility enabled.",
    } as Record<string, string>,
    vars: {
      DATABASE_URL: {
        what: "Connection to PostgreSQL (15 or newer) with a user that may create roles.",
        where:
          "With Docker Compose it is built from POSTGRES_PASSWORD. Otherwise from your database provider or server.",
      },
      LORZ_DB_ROLE_SECRET: {
        what: "LorzoBase derives the passwords of its database roles from it.",
        where: "Generate randomly (see below). Never change it after installation.",
      },
      AUTH_SECRET: {
        what: "Signs sessions and tokens.",
        where: "Generate randomly. Changing it signs everybody out.",
      },
      PUBLIC_URL: {
        what: "Address LorzoBase is reachable at – for email links, passkeys and OAuth.",
        where: "Your domain including https://, e.g. https://api.my-app.com",
      },
      LORZ_MASTER_KEYS: {
        what: "Master key for secrets, encrypted files and backups.",
        where: "Generate randomly and keep a copy separate from backups – without it encrypted data is lost.",
      },
      LORZ_SETUP_TOKEN: {
        what: "One-time password to create the first admin account.",
        where: "Generate randomly. Without it a token is printed in the server log.",
      },
      COMPAT_PUBLISHABLE_KEY: {
        what: "Your existing Supabase publishable key (formerly “anon key”). Existing apps keep sending it.",
        where: "Supabase → Project Settings → API Keys → Publishable key.",
      },
      LORZ_MODULES: {
        what: "Enabled modules. For the move additionally “migration” (remove after the move).",
        where: "Comma separated list, suggestion below.",
      },
      MAIL_TRANSPORT: {
        what: "“smtp” for real email delivery, “log” for testing only.",
        where: "smtp once a mail server is available.",
      },
      SMTP_URL: {
        what: "Mail server access for confirmation, reset and invitation emails.",
        where: "From your mail provider (e.g. Postmark, Brevo, Mailgun or your web host).",
      },
      MAIL_FROM: { what: "Sender of the emails.", where: "An address of your domain." },
      AUTH_REQUIRE_EMAIL_VERIFICATION: {
        what: "New accounts must confirm their email address.",
        where: "true once SMTP works.",
      },
      TRUST_PROXY: {
        what: "Use the real client IP behind a reverse proxy (rate limits, lockout, audit).",
        where:
          "1 behind one proxy (Caddy, Traefik, nginx, Coolify) – the number of proxies. Not true if the port is also directly reachable.",
      },
    } as Record<string, { what: string; where: string }>,
    composeOnly: "Docker Compose only: password of the bundled PostgreSQL database",
    alreadySet: "is set – do not change",
    fillIn: "please fill in",
  },
};
type Copy = (typeof COPY)["de"];

/* ------------------------------------------------------------------ small parts */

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

function Panel({
  title,
  icon: Icon,
  children,
  actions,
}: {
  title: string;
  icon?: typeof Database;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-xl border border-border bg-surface shadow-xs">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          {Icon && <Icon className="size-4 text-fg-muted" aria-hidden />}
          {title}
        </h2>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </header>
      <div className="p-4">{children}</div>
    </section>
  );
}

function CheckRow({
  ok,
  tone,
  children,
}: {
  ok?: boolean;
  tone: "ok" | "warn" | "error" | "info";
  children: ReactNode;
}) {
  const Icon =
    tone === "ok" ? Check : tone === "error" ? CircleAlert : tone === "warn" ? TriangleAlert : CircleAlert;
  const color =
    tone === "ok"
      ? "text-ok"
      : tone === "error"
        ? "text-danger"
        : tone === "warn"
          ? "text-warn"
          : "text-fg-muted";
  return (
    <li className="flex items-start gap-2.5 py-2 text-sm">
      <Icon className={`mt-0.5 size-4 shrink-0 ${color}`} aria-label={ok ? "ok" : tone} />
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/* ------------------------------------------------------------------ page */

export function SetupWizard({ onDone }: { onDone: (target: "login" | "migration") => void }) {
  const { lang, setLang } = useI18n();
  const c = COPY[lang];
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [checking, setChecking] = useState(false);
  const [path, setPathState] = useState<Path | null>(() => (read("lorz.setupPath") as Path | null) ?? null);
  const [step, setStep] = useState<StepId>(() => (read("lorz.setupPath") ? "config" : "path"));
  const setPath = (p: Path) => {
    setPathState(p);
    write("lorz.setupPath", p);
  };

  const load = useCallback(async () => {
    setChecking(true);
    try {
      setStatus(await api<Status>("/api/v1/setup/status"));
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // While the database is not ready the server retries on its own: follow along.
  const waitingForDb = status?.mode === "setup" && status.diagnostics?.config.ok === true;
  useEffect(() => {
    if (!waitingForDb) return;
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [waitingForDb, load]);

  const d = status?.diagnostics;
  const configOk = Boolean(d?.config.ok);
  const dbOk = status?.mode === "normal" || d?.database.ok === true;
  const canAdmin = status?.mode === "normal" && status.required;
  const order: StepId[] = ["path", "config", "database", "admin", "done"];
  const idx = order.indexOf(step);

  const stepDone = (s: StepId): boolean =>
    s === "path"
      ? Boolean(path)
      : s === "config"
        ? configOk
        : s === "database"
          ? dbOk
          : s === "admin"
            ? step === "done"
            : false;

  return (
    <main className="min-h-dvh">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5 font-semibold tracking-tight">
            <span className="grid size-7 place-items-center rounded-lg bg-accent text-[13px] font-bold text-accent-fg">
              L
            </span>
            LorzoBase
            <Badge>setup</Badge>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setLang(lang === "de" ? "en" : "de")}
            aria-label="Language"
          >
            <span className="text-xs font-semibold">{lang.toUpperCase()}</span>
          </Button>
        </div>
      </header>
      <div className="mx-auto grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-6 px-4 py-8">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-balance">{c.title}</h1>
          <p className="mt-1 text-sm text-fg-muted text-pretty">{c.subtitle}</p>
        </div>
        {status?.mode === "setup" && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-warn/40 bg-warn/8 p-3 text-sm"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
            {c.setupMode}
          </div>
        )}
        <ErrorBanner error={error} onRetry={() => void load()} />

        <ol className="-mx-4 flex gap-1 overflow-x-auto px-4 sm:mx-0 sm:grid sm:grid-cols-5 sm:px-0">
          {order.map((s, i) => {
            const done = stepDone(s) && s !== step;
            return (
              <li key={s} className="shrink-0">
                <button
                  type="button"
                  onClick={() => setStep(s)}
                  disabled={s !== "path" && !path}
                  aria-current={step === s ? "step" : undefined}
                  className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors disabled:opacity-40 ${step === s ? "bg-surface font-medium shadow-xs ring-1 ring-border" : "text-fg-muted hover:bg-muted"}`}
                >
                  <span
                    className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${done ? "bg-ok text-white" : "border border-border"}`}
                  >
                    {done ? <Check className="size-3.5" aria-hidden /> : i + 1}
                  </span>
                  {c.steps[s]}
                </button>
              </li>
            );
          })}
        </ol>

        {!status ? (
          <div className="flex items-center gap-2 py-10 text-sm text-fg-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden />
          </div>
        ) : (
          <>
            {step === "path" && (
              <PathStep
                c={c}
                path={path}
                onPick={(p) => {
                  setPath(p);
                  setStep("config");
                }}
              />
            )}
            {step === "config" && path && (
              <ConfigStep c={c} path={path} status={status} checking={checking} recheck={load} />
            )}
            {step === "database" && <DatabaseStep c={c} status={status} checking={checking} recheck={load} />}
            {step === "admin" && path && (
              <AdminStep c={c} status={status} enabled={canAdmin} onCreated={() => setStep("done")} />
            )}
            {step === "done" && path && <DoneStep c={c} path={path} status={status} onDone={onDone} />}

            {step !== "path" && step !== "done" && (
              <div className="flex justify-between gap-2">
                <Button variant="ghost" onClick={() => setStep(order[idx - 1] as StepId)}>
                  <ArrowLeft className="size-4" aria-hidden />
                  {c.back}
                </Button>
                {step !== "admin" && (
                  <Button variant="primary" onClick={() => setStep(order[idx + 1] as StepId)}>
                    {c.next}: {c.steps[order[idx + 1] as StepId]}
                    <ArrowRight className="size-4" aria-hidden />
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}

/* ------------------------------------------------------------------ steps */

function PathStep({ c, path, onPick }: { c: Copy; path: Path | null; onPick: (p: Path) => void }) {
  const options: { id: Path; icon: typeof Sparkles; title: string; text: string }[] = [
    { id: "new", icon: Sparkles, title: c.pathNew, text: c.pathNewText },
    { id: "migrate", icon: Rocket, title: c.pathMigrate, text: c.pathMigrateText },
  ];
  return (
    <section className="grid gap-3">
      <h2 className="text-base font-semibold">{c.pathTitle}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            onClick={() => onPick(o.id)}
            aria-pressed={path === o.id}
            className={`group grid gap-2 rounded-xl border bg-surface p-5 text-left shadow-xs transition-colors hover:border-fg/40 ${path === o.id ? "border-fg" : "border-border"}`}
          >
            <span className="grid size-9 place-items-center rounded-lg bg-muted">
              <o.icon className="size-5" aria-hidden />
            </span>
            <span className="text-base font-semibold">{o.title}</span>
            <span className="text-sm text-fg-muted">{o.text}</span>
            <span className="mt-1 inline-flex items-center gap-1 text-sm font-medium">
              {c.next}
              <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function varState(v: VarDef, path: Path, d: Diagnostics | undefined) {
  const issue = d?.config.issues.find((i) => i.key === v.key);
  const present = d?.config.present[v.key] ?? false;
  const need = needOf(v, path);
  if (issue) return { tone: "error" as const, label: present ? "invalid" : "missing", issue: issue.message };
  if (present) return { tone: "ok" as const, label: "ok" };
  if (need === "required") return { tone: "error" as const, label: "missing" };
  if (need === "recommended") return { tone: "warn" as const, label: "recommended" };
  return { tone: "neutral" as const, label: "optional" };
}

function ConfigStep({
  c,
  path,
  status,
  checking,
  recheck,
}: {
  c: Copy;
  path: Path;
  status: Status;
  checking: boolean;
  recheck: () => Promise<void>;
}) {
  const d = status.diagnostics;
  const vars = VARS.filter((v) => v.paths.includes(path));
  const [target, setTarget] = useState<Target>("compose");
  const [seed, setSeed] = useState(0);
  const origin = typeof location !== "undefined" ? location.origin : "https://example.com";

  // Generated in the browser; regenerated on demand.
  // biome-ignore lint/correctness/useExhaustiveDependencies: seed forces regeneration
  const generated = useMemo(
    () =>
      Object.fromEntries(VARS.filter((v) => v.generate).map((v) => [v.key, (v.generate as () => string)()])),
    [seed],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: seed forces regeneration
  const pgPassword = useMemo(() => hex(24), [seed]);

  const env = useMemo(() => {
    const lines: string[] = [`# LorzoBase – ${path === "migrate" ? c.pathMigrate : c.pathNew}`];
    if (target === "compose" && d?.database.ok !== true) {
      lines.push(`# ${c.composeOnly}`, `POSTGRES_PASSWORD=${pgPassword}`);
    }
    for (const v of vars) {
      if (target === "compose" && v.key === "DATABASE_URL") continue; // built by docker-compose.yml
      const present = d?.config.present[v.key] ?? false;
      const invalid = d?.config.issues.some((i) => i.key === v.key);
      const need = needOf(v, path);
      if (present && !invalid) {
        lines.push(`# ${v.key} ${c.alreadySet}`);
        continue;
      }
      const value = generated[v.key] ?? v.suggest?.({ origin, path }) ?? "";
      const commentOut = need === "optional" && !generated[v.key];
      lines.push(`# ${c.vars[v.key]?.what ?? ""}`, `${commentOut ? "# " : ""}${v.key}=${value}`);
    }
    return `${lines.join("\n")}\n`;
  }, [vars, d, generated, pgPassword, target, path, c, origin]);

  const relevantChecks = (d?.checks ?? []).filter((x) => x.path === "both" || x.path === path);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Panel
        title={c.configTitle}
        icon={KeyRound}
        actions={
          <Button size="sm" onClick={() => void recheck()} loading={checking}>
            <RefreshCw className="size-4" aria-hidden />
            {c.recheck}
          </Button>
        }
      >
        <p className="mb-3 text-sm text-fg-muted">{c.configIntro}</p>
        <ul className="divide-y divide-border rounded-lg border border-border">
          {vars.map((v) => {
            const s = varState(v, path, d);
            const info = c.vars[v.key];
            return (
              <li
                key={v.key}
                className="grid gap-1.5 px-3 py-3 sm:grid-cols-[minmax(0,240px)_minmax(0,1fr)] sm:gap-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <code className="font-mono text-xs font-semibold break-all">{v.key}</code>
                  <Badge tone={s.tone === "neutral" ? "neutral" : s.tone === "error" ? "danger" : s.tone}>
                    {c.status[s.label as keyof Copy["status"]]}
                  </Badge>
                  <span className="text-xs text-fg-muted">{c.need[needOf(v, path)]}</span>
                </div>
                <div className="min-w-0 text-sm">
                  <p>{info?.what}</p>
                  <p className="text-xs text-fg-muted">
                    <span className="font-medium">{c.where}</span> {info?.where}
                  </p>
                  {"issue" in s && s.issue && <p className="mt-1 text-xs text-danger">{s.issue}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      </Panel>

      <Panel
        title={c.envTitle}
        icon={ShieldCheck}
        actions={
          <>
            <Button size="sm" onClick={() => setSeed((n) => n + 1)}>
              <RefreshCw className="size-4" aria-hidden />
              {c.regenerate}
            </Button>
            <CopyButton text={env} c={c} />
            <Button size="sm" onClick={() => download(target === "docker" ? "lorzobase.env" : ".env", env)}>
              <Download className="size-4" aria-hidden />
              {c.download}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-fg-muted">{c.envIntro}</p>
        <div role="tablist" className="mb-3 flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {(Object.keys(c.target) as Target[]).map((tg) => (
            <button
              key={tg}
              type="button"
              role="tab"
              aria-selected={target === tg}
              onClick={() => setTarget(tg)}
              className={`rounded-md px-3 py-1.5 text-sm transition-colors ${target === tg ? "bg-surface font-medium shadow-xs" : "text-fg-muted hover:text-fg"}`}
            >
              {c.target[tg]}
            </button>
          ))}
        </div>
        <ol className="mb-3 grid list-decimal gap-1 pl-5 text-sm">
          {c.targetHelp[target].map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ol>
        <pre className="max-h-96 overflow-auto rounded-lg border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed">
          {env}
        </pre>
        <p className="mt-2 text-xs text-fg-muted">{c.restartHint}</p>
      </Panel>

      {relevantChecks.length > 0 && (
        <Panel title={c.checksTitle} icon={Check}>
          <ul className="divide-y divide-border">
            {relevantChecks.map((x) => (
              <CheckRow key={x.id} tone={x.status} ok={x.status === "ok"}>
                {x.status === "ok" ? (c.checksOk[x.id] ?? c.checks[x.id] ?? x.id) : (c.checks[x.id] ?? x.id)}
              </CheckRow>
            ))}
          </ul>
          <p className="mt-2 text-xs text-fg-muted">{c.keepWarnings}</p>
        </Panel>
      )}
    </div>
  );
}

function DatabaseStep({
  c,
  status,
  checking,
  recheck,
}: {
  c: Copy;
  status: Status;
  checking: boolean;
  recheck: () => Promise<void>;
}) {
  const db = status.mode === "normal" ? { ok: true } : (status.diagnostics?.database ?? { ok: null });
  const configOk = status.mode === "normal" || status.diagnostics?.config.ok;
  return (
    <Panel
      title={c.dbTitle}
      icon={Database}
      actions={
        <Button size="sm" onClick={() => void recheck()} loading={checking}>
          <RefreshCw className="size-4" aria-hidden />
          {c.recheck}
        </Button>
      }
    >
      {!configOk || db.ok === null ? (
        <p className="text-sm text-fg-muted">{c.dbWaiting}</p>
      ) : db.ok ? (
        <ul>
          <CheckRow tone="ok" ok>
            {c.dbOk}
          </CheckRow>
        </ul>
      ) : (
        <div className="grid gap-3 text-sm">
          <ul>
            <CheckRow tone="error">{c.dbStage[db.stage ?? "connect"]}</CheckRow>
          </ul>
          {db.error && (
            <pre className="overflow-auto rounded-lg border border-border bg-muted/60 p-3 font-mono text-xs">
              {db.error}
            </pre>
          )}
          <p className="flex items-center gap-2 text-xs text-fg-muted">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {c.dbRetry}
          </p>
        </div>
      )}
    </Panel>
  );
}

function AdminStep({
  c,
  status,
  enabled,
  onCreated,
}: {
  c: Copy;
  status: Status;
  enabled: boolean;
  onCreated: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const tokenFromEnv = status.diagnostics?.checks.find((x) => x.id === "setup_token")?.status === "ok";
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("/api/v1/setup", {
        method: "POST",
        json: {
          token: String(f.get("token")).trim(),
          email: f.get("email"),
          name: f.get("name"),
          password: f.get("password"),
        },
      });
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel title={c.adminTitle} icon={UserPlus}>
      {!enabled ? (
        <p className="text-sm text-fg-muted">{c.adminLocked}</p>
      ) : (
        <form className="grid max-w-lg gap-4" onSubmit={submit}>
          <ErrorBanner error={error} />
          <div className="grid gap-1.5">
            <Input
              label={c.token}
              name="token"
              required
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
            />
            <p className="text-xs text-fg-muted">{tokenFromEnv ? c.tokenFromEnv : c.tokenFromLog}</p>
          </div>
          <Input label={c.name} name="name" required autoComplete="name" />
          <Input label={c.email} name="email" type="email" required autoComplete="username" />
          <div className="grid gap-1.5">
            <Input
              label={c.password}
              name="password"
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
            />
            <p className="text-xs text-fg-muted">{c.passwordHint}</p>
          </div>
          <div>
            <Button type="submit" variant="primary" loading={busy}>
              {c.createAdmin}
            </Button>
          </div>
        </form>
      )}
    </Panel>
  );
}

function DoneStep({
  c,
  path,
  status,
  onDone,
}: {
  c: Copy;
  path: Path;
  status: Status;
  onDone: (target: "login" | "migration") => void;
}) {
  const items = path === "migrate" ? c.doneMigrate : c.doneNew;
  const migrationEnabled = status.diagnostics?.modules.includes("migration") ?? false;
  return (
    <Panel title={c.doneTitle} icon={Check}>
      <ol className="grid list-decimal gap-2 pl-5 text-sm">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ol>
      <div className="mt-5 flex flex-wrap gap-2">
        {path === "migrate" && migrationEnabled ? (
          <Button variant="primary" onClick={() => onDone("migration")}>
            {c.toMigration}
            <ArrowRight className="size-4" aria-hidden />
          </Button>
        ) : (
          <Button variant="primary" onClick={() => onDone("login")}>
            {c.signIn}
            <ArrowRight className="size-4" aria-hidden />
          </Button>
        )}
      </div>
    </Panel>
  );
}
