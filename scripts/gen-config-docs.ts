/**
 * Generates docs/reference/configuration.md from packages/config/src/index.ts.
 *
 *   pnpm exec tsx scripts/gen-config-docs.ts          # write
 *   pnpm exec tsx scripts/gen-config-docs.ts --check  # exit 1 if outdated
 *
 * Section headings and descriptions come from the `// --- Section ---` lines and
 * JSDoc comments in the schema; defaults and types from the zod schema itself.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_SHAPE, MODULE_IDS, OPT_IN_MODULES, SECRET_KEYS } from "@lorzobase/config";
import type { z } from "zod";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_SOURCE = join(ROOT, "packages/config/src/index.ts");
export const CONFIG_DOC = join(ROOT, "docs/reference/configuration.md");

const SECTION_DE: Record<string, string> = {
  General: "Allgemein",
  Database: "Datenbank",
  Auth: "Anmeldung",
  "Supabase compatibility": "Supabase-Kompatibilität",
  Mail: "E-Mail",
  Jobs: "Jobs und Audit",
  Secrets: "Secrets",
  Storage: "Storage",
  "Functions & Realtime": "Functions, Realtime und Admin",
  Backups: "Backups, Metriken und Realtime-Grenzen",
  "Supabase compatibility (module supabase-db)": "Supabase-Kompatibilität (Modul supabase-db)",
};

/** German descriptions; every variable needs one (checked by packages/config/test/docs.test.ts). */
export const DESCRIPTIONS: Record<string, string> = {
  NODE_ENV:
    "Betriebsart; `production` schaltet strengere Prüfungen ein (z. B. SMTP-Pflicht, 2FA für Admins).",
  LORZ_APP_NAME: "Name in E-Mails, Admin-Oberfläche und 2FA-Apps.",
  LORZ_MODE:
    "`all` = API und Hintergrundjobs in einem Prozess; `api` bzw. `worker` zum Trennen beim Skalieren.",
  LORZ_MODULES: "Aktive Module, durch Komma getrennt. Opt-in-Module müssen ausdrücklich genannt werden.",
  HOST: "Adresse, auf der der Server lauscht.",
  PORT: "HTTP-Port.",
  PUBLIC_URL:
    "Öffentliche Adresse (für Links in E-Mails, OAuth-Rückrufe, Cookies). In Produktion `https://…`.",
  TRUST_PROXY:
    "Hinter einem Reverse Proxy: `true`, Anzahl der Proxys oder IP/Netz – sonst stimmen Client-IP und Rate-Limit nicht.",
  LOG_LEVEL: "Detailgrad der JSON-Logs.",
  CORS_ORIGINS: "Erlaubte Browser-Origins anderer Domains, durch Komma getrennt (auch für tus-Uploads).",
  RATE_LIMIT_PER_MINUTE:
    "Anfragen pro Minute und IP; `0` schaltet das Limit ab (z. B. wenn der Proxy limitiert).",
  BODY_LIMIT_BYTES: "Höchstgröße eines JSON-Bodys (Datei-Uploads haben eigene Grenzen).",
  DATABASE_URL: "Verbindung des Eigentümers für Bootstrap, Migrationen und Backups.",
  DATABASE_API_URL:
    "Verbindung der API-Rolle; fehlt sie, wird sie aus `DATABASE_URL` und `LORZ_DB_ROLE_SECRET` abgeleitet.",
  DATABASE_AUTH_URL: "Verbindung der Auth-Rolle (abgeleitet wie oben).",
  DATABASE_SERVICE_URL: "Verbindung der Service-Rolle (abgeleitet wie oben).",
  DATABASE_INSPECT_URL: "Nur-Lese-Verbindung der Datenbank-Ansicht im Admin (abgeleitet wie oben).",
  MCP_SQL_MIGRATION_URL:
    "Optionale Verbindung einer eigens eingerichteten, nicht privilegierten Anwendungs-Migrationsrolle für MCP-SQL-Dateien.",
  MCP_SQL_STATEMENT_TIMEOUT_MS: "Maximale Laufzeit einer MCP-Migrationsanweisung in Millisekunden.",
  MCP_SQL_LOCK_TIMEOUT_MS: "Maximale Wartezeit auf Datenbanksperren bei MCP-Migrationen in Millisekunden.",
  MCP_OAUTH_ENABLED: "OAuth 2.1 mit PKCE für vorab registrierte MCP-Clients aktivieren.",
  MCP_FUNCTION_DEPLOYMENT_ENABLED:
    "Freigegebene, versionierte JavaScript-Functions in einem eingeschränkten Deno-Prozess ausführen.",
  MCP_CONFIG_MANAGEMENT_ENABLED:
    "Nicht geheime, freigegebene Konfiguration und optionale Module über MCP für den nächsten Neustart verwalten.",
  LORZ_DB_ROLE_SECRET:
    "Geheimnis, aus dem die Passwörter der Laufzeitrollen abgeleitet werden (mind. 32 Zeichen).",
  LORZ_DB_ROLE_PREFIX: "Präfix der Datenbankrollen; Standard ist der Datenbankname.",
  LORZ_DB_AUTO_BOOTSTRAP: "Rollen und Schemas beim Start anlegen (sonst `lorz db:bootstrap`).",
  LORZ_DB_AUTO_MIGRATE: "Ausstehende Migrationen beim Start ausführen.",
  DB_POOL_MAX: "Verbindungen der API-Rolle pro Prozess.",
  DB_AUTH_POOL_MAX: "Verbindungen der Auth-Rolle pro Prozess.",
  DB_SERVICE_POOL_MAX: "Verbindungen der Service-Rolle pro Prozess.",
  DB_STATEMENT_TIMEOUT_MS: "Abbruch einzelner SQL-Anweisungen nach dieser Zeit.",
  DB_IDLE_TIMEOUT_MS: "Ungenutzte Verbindungen werden danach geschlossen.",
  DB_SSL:
    "TLS für alle Datenbankverbindungen, auch Migrationen und Backups; `verify-full` prüft auch das Zertifikat (private CA über `NODE_EXTRA_CA_CERTS`). Ein `sslmode` in der URL hat Vorrang.",
  AUTH_SECRET: "Schlüssel für Sitzungen und Tokens (mind. 32 Zeichen). Ändern meldet alle ab.",
  AUTH_REQUIRE_EMAIL_VERIFICATION: "Anmeldung erst nach bestätigter E-Mail-Adresse.",
  AUTH_ALLOW_SIGNUP: "Selbstregistrierung erlauben (sonst nur per Einladung oder Admin).",
  AUTH_PASSWORD_MIN_LENGTH: "Mindestlänge von Passwörtern.",
  AUTH_PASSWORD_REQUIRE_CLASSES:
    "Wie viele Zeichenarten (Klein-, Großbuchstaben, Ziffern, Sonderzeichen) ein Passwort enthalten muss.",
  AUTH_SESSION_TTL_SECONDS: "Gültigkeit einer Sitzung (Standard 14 Tage).",
  AUTH_SESSION_COOKIE_CACHE_SECONDS:
    "Sitzung so lange aus dem signierten Cookie lesen statt aus der Datenbank; `0` = jede Anfrage prüft (Sperren wirken sofort).",
  AUTH_LOCKOUT_THRESHOLD: "Fehlversuche, nach denen ein Konto vorübergehend gesperrt wird.",
  AUTH_LOCKOUT_SECONDS: "Dauer der Sperre.",
  GOOGLE_CLIENT_ID: "Anmeldung mit Google (zusammen mit dem Secret).",
  GOOGLE_CLIENT_SECRET: "Secret zur Google-Anmeldung.",
  LORZ_SETUP_TOKEN: "Schützt den Einrichtungsassistenten und das Anlegen des ersten Admins.",
  AUTH_MAGIC_LINK: "Anmeldung per Link in einer E-Mail.",
  AUTH_EMAIL_OTP: "Anmeldung und Bestätigung per 6-stelligem Code.",
  AUTH_ANONYMOUS: "Gastkonten, die später mit einem echten Konto verknüpft werden können.",
  AUTH_ADMIN_REQUIRE_2FA: "Plattform-Admins brauchen Zwei-Faktor-Anmeldung; Standard: an in Produktion.",
  AUTH_OIDC_PROVIDERS: "Weitere OpenID-Connect-Anbieter als JSON-Liste (siehe [Auth](../modules/auth.md)).",
  COMPAT_PUBLISHABLE_KEY:
    "Öffentlicher Schlüssel für supabase-js (`apikey`-Header); ersetzt den Supabase-Anon-Key.",
  LORZ_DATA_API_CONFIG: "Pfad zu einer `data-api.json` außerhalb des Projektordners.",
  LORZ_PROJECT_DIR: "Projektordner mit `migrations/`, `functions/`, `data-api.json`, `lorz.config.mjs`.",
  LORZ_ADMIN_DIR: "Verzeichnis der gebauten Admin-Oberfläche (im Image bereits gesetzt).",
  LORZ_MIGRATIONS_ROOT: "Eigener Ort der Modul-Migrationen (`<pfad>/<modul>`), vor allem für Tests.",
  COMPAT_SERVICE_ROLE_KEYS:
    "Service-Keys im Supabase-Sinn, durch Komma getrennt (Modul `supabase-db`): Anfragen damit laufen als `service_role` und umgehen RLS. Z. B. ein neuer Zufallsschlüssel plus der bisherige Supabase-Service-Key, den übernommene Cron-Jobs verwenden. Mindestens 32 Zeichen.",
  COMPAT_JWT_ISSUER:
    "Aussteller (`iss`) der Access-Tokens und von `auth.jwt()`; Standard `<PUBLIC_URL>/auth/v1`. Für umgezogene Projekte, deren SQL den alten Supabase-Aussteller prüft: `https://<ref>.supabase.co/auth/v1`.",
  COMPAT_JWT_TTL_SECONDS: "Gültigkeit der Access-Tokens (JWT) für supabase-js und das SDK.",
  COMPAT_SITE_URL:
    "Site URL wie bei Supabase: Ziel der Mail-Links (Bestätigung, Passwort-Reset, E-Mail-Wechsel), wenn das redirectTo der App nicht erlaubt ist. Standard: erster Eintrag aus CORS_ORIGINS, sonst PUBLIC_URL.",
  COMPAT_REDIRECT_URLS:
    "Weitere erlaubte redirectTo-Adressen (Redirect URLs wie bei Supabase, Muster mit * und **), kommagetrennt. PUBLIC_URL, CORS_ORIGINS und der Host der Site URL sind immer erlaubt.",
  MAIL_TRANSPORT: "`smtp` zum Versenden, `log` schreibt Mails nur ins Log (Entwicklung).",
  MAIL_FROM: "Absender, z. B. `Firma <no-reply@firma.de>`.",
  SMTP_URL: "`smtp://user:pass@host:587` oder `smtps://…:465`; im Admin unter E-Mail prüfbar.",
  MAIL_DEFAULT_LOCALE: "Sprache der Standard-Vorlagen.",
  JOBS_CONCURRENCY: "Gleichzeitig laufende Hintergrundjobs pro Prozess.",
  JOBS_POOL_MAX: "Datenbankverbindungen der Job-Warteschlange (pg-boss).",
  AUDIT_RETENTION_DAYS: "Aufbewahrung des Audit-Logs.",
  LORZ_MASTER_KEYS:
    "Master-Schlüssel für Secrets, verschlüsselte Dateien und Backups: `<id>:<32 Byte base64|hex>`, mehrere durch Komma, der erste ist aktiv. Getrennt sichern!",
  STORAGE_LOCAL_ROOT: "Ablage des lokalen Storage-Treibers.",
  STORAGE_TMP_DIR: "Zwischenablage für Uploads (auch tus); Standard: System-Temp.",
  STORAGE_MAX_UPLOAD_BYTES: "Höchstgröße einer Datei (Standard 100 MiB).",
  STORAGE_DEFAULT_TENANT_QUOTA_BYTES: "Speicherkontingent pro Mandant; `0` = unbegrenzt.",
  STORAGE_S3_ENDPOINT: "S3-kompatibler Endpunkt (AWS, R2, MinIO, Hetzner …); aktiviert den Treiber `s3`.",
  STORAGE_S3_REGION: "Region des Buckets.",
  STORAGE_S3_BUCKET: "Name des Buckets.",
  STORAGE_S3_ACCESS_KEY_ID: "Zugangsschlüssel.",
  STORAGE_S3_SECRET_ACCESS_KEY: "Geheimer Zugangsschlüssel.",
  STORAGE_S3_FORCE_PATH_STYLE: "Pfad-URLs statt Subdomains (für MinIO und die meisten Anbieter nötig).",
  STORAGE_S3_PREFIX: "Präfix aller Schlüssel im Bucket, z. B. `lorzobase/`.",
  STORAGE_FTP_URL:
    "`ftp://user:pass@host:21/basis` oder `ftps://…` (explizites TLS); aktiviert den Treiber `ftp`.",
  STORAGE_SFTP_URL: "`sftp://user[:pass]@host:22/basis`; aktiviert den Treiber `sftp`.",
  STORAGE_SFTP_PRIVATE_KEY_PATH: "Privater SSH-Schlüssel für SFTP.",
  STORAGE_SFTP_HOST_FINGERPRINT: "Erwarteter Host-Fingerabdruck (SHA256) – schützt vor Man-in-the-Middle.",
  ADMIN_DATABASE_EDIT:
    "Tabelleneditor im Admin (Schemaänderungen und Zeilen bearbeiten); `false` = nur lesen.",
  STORAGE_IMAGE_TRANSFORM: "Bilder beim Abruf verkleinern und umwandeln (WebP/AVIF).",
  STORAGE_TRANSFORM_MAX_SOURCE_BYTES: "Größte Quelldatei für Transformationen.",
  STORAGE_TRANSFORM_MAX_PIXELS: "Höchstzahl Pixel der Quelle (Schutz vor Dekompressionsbomben).",
  STORAGE_TRANSFORM_CONCURRENCY: "Gleichzeitige Transformationen pro Prozess.",
  STORAGE_TRANSFORM_CACHE_MB: "Arbeitsspeicher-Cache für fertige Varianten; `0` = aus.",
  STORAGE_CLAMAV_HOST: "ClamAV-Daemon für Virenscans beim Upload.",
  STORAGE_CLAMAV_PORT: "Port des ClamAV-Daemons.",
  LORZ_FUNCTIONS_DIR: "Verzeichnis mit vertrauenswürdigen, gebauten Functions (`*.mjs`).",
  FUNCTIONS_FETCH_ALLOW_HOSTS:
    "Hosts, die Functions per `fetch` erreichen dürfen, durch Komma getrennt; leer = keine.",
  BACKUP_DRIVER: "Ablage der Backups: `local`, `s3`, `ftp`, `sftp`.",
  BACKUP_CRON: "UTC-Zeitplan automatischer Backups, z. B. `15 3 * * *`; leer = nur manuell.",
  BACKUP_KEEP: "Anzahl aufbewahrter erfolgreicher Backups.",
  BACKUP_ENCRYPT: "Backups verschlüsseln; Standard: an, wenn `LORZ_MASTER_KEYS` gesetzt ist.",
  BACKUP_TIMEOUT_SECONDS: "Abbruch eines Backup-Laufs nach dieser Zeit.",
  BACKUP_FILES: "Storage-Dateien inkrementell und konsistent mitsichern.",
  BACKUP_RESTORE_TEST_CRON:
    "UTC-Zeitplan für automatische Restore-Tests des neuesten Backups, z. B. `30 4 * * 0`.",
  STORAGE_GC_GRACE_SECONDS:
    "Schonfrist, bevor Dateien gelöschter Objekte entfernt werden (Konsistenzfenster für Backups).",
  PG_DUMP_PATH: "Pfad zu `pg_dump`.",
  PG_RESTORE_PATH: "Pfad zu `pg_restore`.",
  METRICS_ENABLED: "Prometheus-Endpunkt `GET /metrics`.",
  METRICS_TOKEN: "Bearer-Token für `/metrics`; ohne Token nur von localhost abrufbar.",
  REALTIME_MAX_CONNECTIONS: "Höchstzahl gleichzeitiger Realtime-Verbindungen pro Prozess.",
  REALTIME_MAX_PER_PRINCIPAL: "Höchstzahl Verbindungen pro Benutzer bzw. API-Schlüssel.",
  REALTIME_RETENTION_HOURS:
    "Aufbewahrung der Realtime-Ereignisse (für Wiederaufnahme nach Verbindungsabbruch).",
  REALTIME_OPEN_CHANNELS:
    "WebSocket-Räume mit frei wählbaren Namen (Broadcast/Presence wie öffentliche Supabase-Channels).",
  REALTIME_MAX_BROADCAST_BYTES: "Höchstgröße einer Broadcast-Nachricht.",
  SUPABASE_PROJECT_URL:
    "Adresse des früheren Supabase-Projekts (`https://<ref>.supabase.co`): `net.http_*`-Aufrufe dorthin gehen an LorzoBase selbst (Modul `supabase-db`).",
  NET_ALLOW_PRIVATE_HOSTS:
    "Hosts, die `net.http_*` trotz privater Adresse erreichen darf, durch Komma getrennt; sonst sind private Netze gesperrt.",
  NET_CONCURRENCY: "Gleichzeitige `net.http_*`-Anfragen pro Instanz.",
  LORZ_EDGE_FUNCTIONS_DIR:
    "Ordner mit Supabase Edge Functions (Deno), je Funktion ein Unterordner – meist `supabase/functions` des Projekts (Modul `supabase-db`). Ohne diese Einstellung startet kein Deno-Prozess.",
  DENO_PATH: "Pfad zu `deno` (im Image enthalten).",
  EDGE_FUNCTIONS_CACHE_DIR:
    "Modul-Cache von Deno (`npm:`, `jsr:`, `https:`-Importe); bleibt über Neustarts erhalten.",
  EDGE_FUNCTIONS_IDLE_SECONDS: "Ein Funktionsprozess wird nach so vielen Sekunden ohne Aufruf beendet.",
  EDGE_FUNCTIONS_MAX: "Höchstzahl gleichzeitig laufender Funktionsprozesse pro Instanz.",
  CRON_CONCURRENCY: "Gleichzeitig laufende pg_cron-Jobs pro Instanz (Modul `supabase-db`).",
  PUSH_VAPID_PUBLIC_KEY:
    "Öffentlicher VAPID-Schlüssel für Web Push (base64url, Modul `notify`). Ohne Schlüsselpaar erzeugt LorzoBase eines und speichert den privaten Teil mit `LORZ_MASTER_KEYS` versiegelt. Erzeugen: `lorz push:keys`.",
  PUSH_VAPID_PRIVATE_KEY: "Privater VAPID-Schlüssel (base64url) zu `PUSH_VAPID_PUBLIC_KEY`.",
  PUSH_VAPID_SUBJECT:
    "Kontakt für die Push-Dienste (`mailto:` oder `https://`). Standard: die Adresse aus `MAIL_FROM`, sonst `PUBLIC_URL`.",
  PUSH_ALLOWED_HOSTS:
    "Weitere erlaubte Push-Dienste (Hosts, `*.` für Subdomains), kommagetrennt. Die Dienste von Chrome, Edge, Firefox, Safari und Windows sind immer erlaubt; andere Endpunkte werden abgelehnt.",
  NOTIFY_CONCURRENCY: "Gleichzeitig versendete Nachrichten (Push und Mail) pro Instanz (Modul `notify`).",
  NOTIFY_MAX_ATTEMPTS:
    "Versuche pro Nachricht, bevor sie als `failed` gilt (Abstände 1 min, 4 min, 16 min, ~1 h, ~4 h, dann 6 h).",
  NOTIFY_RETENTION_DAYS:
    "So lange bleiben versendete und endgültig fehlgeschlagene Nachrichten in `lorz.notify_outbox`.",
};

interface Entry {
  key: string;
  section: string;
  doc: string;
}

/** Reads keys in source order with their section and JSDoc text. */
function scanSource(source: string): Entry[] {
  const start = source.indexOf("const baseSchema = z.object({");
  const end = source.indexOf("\n});", start);
  const lines = source.slice(start, end).split("\n").slice(1);
  const out: Entry[] = [];
  let section = "General";
  let doc: string[] = [];
  let inDoc = false;
  for (const line of lines) {
    const t = line.trim();
    const sec = /^\/\/ --- (.+?) -+$/.exec(t);
    if (sec?.[1]) {
      section = sec[1];
      continue;
    }
    if (t.startsWith("/**")) {
      inDoc = true;
      doc = [];
    }
    if (inDoc) {
      const text = t
        .replace(/^\/\*\*/, "")
        .replace(/\*\/$/, "")
        .replace(/^\*/, "")
        .trim();
      if (text) doc.push(text);
      if (t.endsWith("*/")) inDoc = false;
      continue;
    }
    const key = /^ {2}([A-Z][A-Z0-9_]+):/.exec(line)?.[1];
    if (key) {
      out.push({ key, section, doc: doc.join(" ") });
      doc = [];
    }
  }
  return out;
}

function typeOf(field: z.ZodType): string {
  let def = (field as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
  // Unwrap default/optional/pipe wrappers down to the input type.
  for (let i = 0; i < 6; i++) {
    const inner = (def.innerType ?? def.in) as { _zod: { def: Record<string, unknown> } } | undefined;
    if (!inner) break;
    def = inner._zod.def;
  }
  switch (def.type) {
    case "enum": {
      const values = Object.values(def.entries as Record<string, string>);
      return values.includes("yes") && values.includes("no")
        ? "`true`/`false`"
        : values.map((v) => `\`${v}\``).join(", ");
    }
    case "number":
      return "Zahl";
    default:
      return "Text";
  }
}

function defaultOf(field: z.ZodType): { required: boolean; value: string } {
  const r = field.safeParse(undefined);
  if (!r.success) return { required: true, value: "" };
  const v = r.data;
  if (v === undefined) return { required: false, value: "" };
  if (Array.isArray(v)) return { required: false, value: v.length ? `\`${v.join(",")}\`` : "" };
  return { required: false, value: `\`${String(v)}\`` };
}

const esc = (s: string) => s.replace(/\|/g, "\\|");

export function renderConfigDocs(source = readFileSync(CONFIG_SOURCE, "utf8")): string {
  const shape = CONFIG_SHAPE as Record<string, z.ZodType>;
  const entries = scanSource(source);
  const missing = Object.keys(shape).filter((k) => !entries.some((e) => e.key === k));
  if (missing.length) throw new Error(`keys not found in source: ${missing.join(", ")}`);
  const secrets = new Set<string>(SECRET_KEYS);
  const out: string[] = [
    "# Konfiguration",
    "",
    "<!-- Generiert aus packages/config/src/index.ts mit `pnpm exec tsx scripts/gen-config-docs.ts`. Nicht von Hand ändern. -->",
    "",
    "LorzoBase liest alle Einstellungen aus Umgebungsvariablen. Jede Variable kann auch aus einer Datei kommen (Docker-Secrets): `FOO_FILE=/run/secrets/foo` liest den Wert von `FOO`. Beim Start wird alles geprüft; ungültige Werte brechen den Start mit einer Meldung ab, die den Namen nennt, aber nie den Wert.",
    "",
    "🔒 = geheimer Wert: wird in Logs, Diagnose und Admin-Oberfläche nie angezeigt. Am besten über `*_FILE` übergeben.",
    "",
    `Module (\`LORZ_MODULES\`): ${MODULE_IDS.map((m) => `\`${m}\``).join(", ")}. Nur auf ausdrücklichen Wunsch aktiv: ${OPT_IN_MODULES.map((m) => `\`${m}\``).join(", ")}.`,
  ];
  let section = "";
  for (const e of entries) {
    const field = shape[e.key];
    if (!field) continue;
    if (e.section !== section) {
      section = e.section;
      out.push(
        "",
        `## ${SECTION_DE[section] ?? section}`,
        "",
        "| Variable | Typ | Standard | Beschreibung |",
        "| --- | --- | --- | --- |",
      );
    }
    const d = defaultOf(field);
    const name = `\`${e.key}\`${secrets.has(e.key) ? " 🔒" : ""}`;
    out.push(
      `| ${name} | ${esc(typeOf(field))} | ${d.required ? "**Pflicht**" : esc(d.value) || "–"} | ${esc(DESCRIPTIONS[e.key] ?? e.doc)} |`,
    );
  }
  out.push(
    "",
    "Weitere Pflichtregeln: `LORZ_DB_ROLE_SECRET` oder die drei `DATABASE_*_URL`; `SMTP_URL` bei `MAIL_TRANSPORT=smtp`; in Produktion mit E-Mail-Bestätigung `MAIL_TRANSPORT=smtp`; `GOOGLE_CLIENT_ID` und `GOOGLE_CLIENT_SECRET` nur zusammen.",
    "",
  );
  return out.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const next = renderConfigDocs();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(CONFIG_DOC, "utf8");
    } catch {}
    if (current !== next) {
      console.error(
        "docs/reference/configuration.md is outdated – run: pnpm exec tsx scripts/gen-config-docs.ts",
      );
      process.exit(1);
    }
  } else {
    writeFileSync(CONFIG_DOC, next);
    console.log(`wrote ${CONFIG_DOC}`);
  }
}
