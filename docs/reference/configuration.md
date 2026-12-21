# Konfiguration

<!-- Generiert aus packages/config/src/index.ts mit `pnpm exec tsx scripts/gen-config-docs.ts`. Nicht von Hand ändern. -->

LorzoBase liest alle Einstellungen aus Umgebungsvariablen. Jede Variable kann auch aus einer Datei kommen (Docker-Secrets): `FOO_FILE=/run/secrets/foo` liest den Wert von `FOO`. Beim Start wird alles geprüft; ungültige Werte brechen den Start mit einer Meldung ab, die den Namen nennt, aber nie den Wert.

🔒 = geheimer Wert: wird in Logs, Diagnose und Admin-Oberfläche nie angezeigt. Am besten über `*_FILE` übergeben.

Module (`LORZ_MODULES`): `auth`, `tenants`, `data-api`, `jobs`, `mail`, `supabase-compat`, `admin`, `secrets`, `storage`, `functions`, `realtime`, `migration`, `mcp`, `supabase-db`, `notify`. Nur auf ausdrücklichen Wunsch aktiv: `migration`, `mcp`, `supabase-db`, `notify`.

## Allgemein

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `NODE_ENV` | `development`, `test`, `production` | `production` | Betriebsart; `production` schaltet strengere Prüfungen ein (z. B. SMTP-Pflicht, 2FA für Admins). |
| `LORZ_APP_NAME` | Text | `LorzoBase` | Name in E-Mails, Admin-Oberfläche und 2FA-Apps. |
| `LORZ_MODE` | `all`, `api`, `worker` | `all` | `all` = API und Hintergrundjobs in einem Prozess; `api` bzw. `worker` zum Trennen beim Skalieren. |
| `LORZ_MODULES` | Text | `auth,tenants,data-api,jobs,mail,supabase-compat,admin,secrets,storage,functions,realtime` | Aktive Module, durch Komma getrennt. Opt-in-Module müssen ausdrücklich genannt werden. |
| `HOST` | Text | `0.0.0.0` | Adresse, auf der der Server lauscht. |
| `PORT` | Zahl | `3000` | HTTP-Port. |
| `PUBLIC_URL` | Text | `http://localhost:3000` | Öffentliche Adresse (für Links in E-Mails, OAuth-Rückrufe, Cookies). In Produktion `https://…`. |
| `TRUST_PROXY` | Text | `false` | Hinter einem Reverse Proxy: `true`, Anzahl der Proxys oder IP/Netz – sonst stimmen Client-IP und Rate-Limit nicht. |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info` | Detailgrad der JSON-Logs. |
| `CORS_ORIGINS` | Text | – | Erlaubte Browser-Origins anderer Domains, durch Komma getrennt (auch für tus-Uploads). |
| `RATE_LIMIT_PER_MINUTE` | Zahl | `600` | Anfragen pro Minute und IP; `0` schaltet das Limit ab (z. B. wenn der Proxy limitiert). |
| `BODY_LIMIT_BYTES` | Zahl | `1048576` | Höchstgröße eines JSON-Bodys (Datei-Uploads haben eigene Grenzen). |

## Datenbank

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `DATABASE_URL` 🔒 | Text | **Pflicht** | Verbindung des Eigentümers für Bootstrap, Migrationen und Backups. |
| `DATABASE_API_URL` 🔒 | Text | – | Verbindung der API-Rolle; fehlt sie, wird sie aus `DATABASE_URL` und `LORZ_DB_ROLE_SECRET` abgeleitet. |
| `DATABASE_AUTH_URL` 🔒 | Text | – | Verbindung der Auth-Rolle (abgeleitet wie oben). |
| `DATABASE_SERVICE_URL` 🔒 | Text | – | Verbindung der Service-Rolle (abgeleitet wie oben). |
| `DATABASE_INSPECT_URL` 🔒 | Text | – | Nur-Lese-Verbindung der Datenbank-Ansicht im Admin (abgeleitet wie oben). |
| `MCP_SQL_MIGRATION_URL` 🔒 | Text | – | Optionale Verbindung einer eigens eingerichteten, nicht privilegierten Anwendungs-Migrationsrolle für MCP-SQL-Dateien. |
| `MCP_SQL_STATEMENT_TIMEOUT_MS` | Zahl | `60000` | Maximale Laufzeit einer MCP-Migrationsanweisung in Millisekunden. |
| `MCP_SQL_LOCK_TIMEOUT_MS` | Zahl | `10000` | Maximale Wartezeit auf Datenbanksperren bei MCP-Migrationen in Millisekunden. |
| `MCP_OAUTH_ENABLED` | `true`/`false` | `false` | OAuth 2.1 mit PKCE für vorab registrierte MCP-Clients aktivieren. |
| `MCP_CONFIG_MANAGEMENT_ENABLED` | `true`/`false` | `false` | Nicht geheime, freigegebene Konfiguration und optionale Module über MCP für den nächsten Neustart verwalten. |
| `MCP_FUNCTION_DEPLOYMENT_ENABLED` | `true`/`false` | `false` | Freigegebene, versionierte JavaScript-Functions in einem eingeschränkten Deno-Prozess ausführen. |
| `LORZ_DB_ROLE_SECRET` 🔒 | Text | – | Geheimnis, aus dem die Passwörter der Laufzeitrollen abgeleitet werden (mind. 32 Zeichen). |
| `LORZ_DB_ROLE_PREFIX` | Text | – | Präfix der Datenbankrollen; Standard ist der Datenbankname. |
| `LORZ_DB_AUTO_BOOTSTRAP` | `true`/`false` | `false` | Rollen und Schemas beim Start anlegen (sonst `lorz db:bootstrap`). |
| `LORZ_DB_AUTO_MIGRATE` | `true`/`false` | `true` | Ausstehende Migrationen beim Start ausführen. |
| `DB_POOL_MAX` | Zahl | `10` | Verbindungen der API-Rolle pro Prozess. |
| `DB_AUTH_POOL_MAX` | Zahl | `3` | Verbindungen der Auth-Rolle pro Prozess. |
| `DB_SERVICE_POOL_MAX` | Zahl | `3` | Verbindungen der Service-Rolle pro Prozess. |
| `DB_STATEMENT_TIMEOUT_MS` | Zahl | `15000` | Abbruch einzelner SQL-Anweisungen nach dieser Zeit. |
| `DB_IDLE_TIMEOUT_MS` | Zahl | `30000` | Ungenutzte Verbindungen werden danach geschlossen. |
| `DB_SSL` | `disable`, `require`, `verify-full` | `disable` | TLS für alle Datenbankverbindungen, auch Migrationen und Backups; `verify-full` prüft auch das Zertifikat (private CA über `NODE_EXTRA_CA_CERTS`). Ein `sslmode` in der URL hat Vorrang. |

## Anmeldung

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `AUTH_SECRET` 🔒 | Text | **Pflicht** | Schlüssel für Sitzungen und Tokens (mind. 32 Zeichen). Ändern meldet alle ab. |
| `AUTH_REQUIRE_EMAIL_VERIFICATION` | `true`/`false` | `true` | Anmeldung erst nach bestätigter E-Mail-Adresse. |
| `AUTH_ALLOW_SIGNUP` | `true`/`false` | `true` | Selbstregistrierung erlauben (sonst nur per Einladung oder Admin). |
| `AUTH_PASSWORD_MIN_LENGTH` | Zahl | `10` | Mindestlänge von Passwörtern. |
| `AUTH_PASSWORD_REQUIRE_CLASSES` | Zahl | `2` | Wie viele Zeichenarten (Klein-, Großbuchstaben, Ziffern, Sonderzeichen) ein Passwort enthalten muss. |
| `AUTH_SESSION_TTL_SECONDS` | Zahl | `1209600` | Gültigkeit einer Sitzung (Standard 14 Tage). |
| `AUTH_SESSION_COOKIE_CACHE_SECONDS` | Zahl | `0` | Sitzung so lange aus dem signierten Cookie lesen statt aus der Datenbank; `0` = jede Anfrage prüft (Sperren wirken sofort). |
| `AUTH_LOCKOUT_THRESHOLD` | Zahl | `8` | Fehlversuche, nach denen ein Konto vorübergehend gesperrt wird. |
| `AUTH_LOCKOUT_SECONDS` | Zahl | `900` | Dauer der Sperre. |
| `GOOGLE_CLIENT_ID` | Text | – | Anmeldung mit Google (zusammen mit dem Secret). |
| `GOOGLE_CLIENT_SECRET` 🔒 | Text | – | Secret zur Google-Anmeldung. |
| `LORZ_SETUP_TOKEN` 🔒 | Text | – | Schützt den Einrichtungsassistenten und das Anlegen des ersten Admins. |
| `AUTH_MAGIC_LINK` | `true`/`false` | `false` | Anmeldung per Link in einer E-Mail. |
| `AUTH_EMAIL_OTP` | `true`/`false` | `false` | Anmeldung und Bestätigung per 6-stelligem Code. |
| `AUTH_ANONYMOUS` | `true`/`false` | `false` | Gastkonten, die später mit einem echten Konto verknüpft werden können. |
| `AUTH_ADMIN_REQUIRE_2FA` | `true`/`false` | – | Plattform-Admins brauchen Zwei-Faktor-Anmeldung; Standard: an in Produktion. |
| `AUTH_OIDC_PROVIDERS` 🔒 | Text | – | Weitere OpenID-Connect-Anbieter als JSON-Liste (siehe [Auth](../modules/auth.md)). |

## Supabase-Kompatibilität

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `COMPAT_PUBLISHABLE_KEY` | Text | – | Öffentlicher Schlüssel für supabase-js (`apikey`-Header); ersetzt den Supabase-Anon-Key. |
| `LORZ_DATA_API_CONFIG` | Text | – | Pfad zu einer `data-api.json` außerhalb des Projektordners. |
| `LORZ_PROJECT_DIR` | Text | – | Projektordner mit `migrations/`, `functions/`, `data-api.json`, `lorz.config.mjs`. |
| `LORZ_ADMIN_DIR` | Text | – | Verzeichnis der gebauten Admin-Oberfläche (im Image bereits gesetzt). |
| `LORZ_MIGRATIONS_ROOT` | Text | – | Eigener Ort der Modul-Migrationen (`<pfad>/<modul>`), vor allem für Tests. |
| `COMPAT_SERVICE_ROLE_KEYS` 🔒 | Text | – | Service-Keys im Supabase-Sinn, durch Komma getrennt (Modul `supabase-db`): Anfragen damit laufen als `service_role` und umgehen RLS. Z. B. ein neuer Zufallsschlüssel plus der bisherige Supabase-Service-Key, den übernommene Cron-Jobs verwenden. Mindestens 32 Zeichen. |
| `COMPAT_JWT_ISSUER` | Text | – | Aussteller (`iss`) der Access-Tokens und von `auth.jwt()`; Standard `<PUBLIC_URL>/auth/v1`. Für umgezogene Projekte, deren SQL den alten Supabase-Aussteller prüft: `https://<ref>.supabase.co/auth/v1`. |
| `COMPAT_JWT_TTL_SECONDS` | Zahl | `900` | Gültigkeit der Access-Tokens (JWT) für supabase-js und das SDK. |
| `COMPAT_SITE_URL` | Text | – | Site URL wie bei Supabase: Ziel der Mail-Links (Bestätigung, Passwort-Reset, E-Mail-Wechsel), wenn das redirectTo der App nicht erlaubt ist. Standard: erster Eintrag aus CORS_ORIGINS, sonst PUBLIC_URL. |
| `COMPAT_REDIRECT_URLS` | Text | – | Weitere erlaubte redirectTo-Adressen (Redirect URLs wie bei Supabase, Muster mit * und **), kommagetrennt. PUBLIC_URL, CORS_ORIGINS und der Host der Site URL sind immer erlaubt. |

## E-Mail

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `MAIL_TRANSPORT` | `smtp`, `log` | `log` | `smtp` zum Versenden, `log` schreibt Mails nur ins Log (Entwicklung). |
| `MAIL_FROM` | Text | `LorzoBase <no-reply@localhost>` | Absender, z. B. `Firma <no-reply@firma.de>`. |
| `SMTP_URL` 🔒 | Text | – | `smtp://user:pass@host:587` oder `smtps://…:465`; im Admin unter E-Mail prüfbar. |
| `MAIL_DEFAULT_LOCALE` | `de`, `en` | `de` | Sprache der Standard-Vorlagen. |

## Jobs und Audit

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `JOBS_CONCURRENCY` | Zahl | `2` | Gleichzeitig laufende Hintergrundjobs pro Prozess. |
| `JOBS_POOL_MAX` | Zahl | `2` | Datenbankverbindungen der Job-Warteschlange (pg-boss). |
| `AUDIT_RETENTION_DAYS` | Zahl | `365` | Aufbewahrung des Audit-Logs. |

## Secrets

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `LORZ_MASTER_KEYS` 🔒 | Text | – | Master-Schlüssel für Secrets, verschlüsselte Dateien und Backups: `<id>:<32 Byte base64\|hex>`, mehrere durch Komma, der erste ist aktiv. Getrennt sichern! |

## Storage

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `STORAGE_LOCAL_ROOT` | Text | `./data/storage` | Ablage des lokalen Storage-Treibers. |
| `STORAGE_TMP_DIR` | Text | – | Zwischenablage für Uploads (auch tus); Standard: System-Temp. |
| `STORAGE_MAX_UPLOAD_BYTES` | Zahl | `104857600` | Höchstgröße einer Datei (Standard 100 MiB). |
| `STORAGE_DEFAULT_TENANT_QUOTA_BYTES` | Zahl | `0` | Speicherkontingent pro Mandant; `0` = unbegrenzt. |
| `STORAGE_S3_ENDPOINT` | Text | – | S3-kompatibler Endpunkt (AWS, R2, MinIO, Hetzner …); aktiviert den Treiber `s3`. |
| `STORAGE_S3_REGION` | Text | `auto` | Region des Buckets. |
| `STORAGE_S3_BUCKET` | Text | – | Name des Buckets. |
| `STORAGE_S3_ACCESS_KEY_ID` | Text | – | Zugangsschlüssel. |
| `STORAGE_S3_SECRET_ACCESS_KEY` 🔒 | Text | – | Geheimer Zugangsschlüssel. |
| `STORAGE_S3_FORCE_PATH_STYLE` | `true`/`false` | `true` | Pfad-URLs statt Subdomains (für MinIO und die meisten Anbieter nötig). |
| `STORAGE_S3_PREFIX` | Text | `` | Präfix aller Schlüssel im Bucket, z. B. `lorzobase/`. |
| `STORAGE_FTP_URL` 🔒 | Text | – | `ftp://user:pass@host:21/basis` oder `ftps://…` (explizites TLS); aktiviert den Treiber `ftp`. |
| `STORAGE_SFTP_URL` 🔒 | Text | – | `sftp://user[:pass]@host:22/basis`; aktiviert den Treiber `sftp`. |
| `STORAGE_SFTP_PRIVATE_KEY_PATH` | Text | – | Privater SSH-Schlüssel für SFTP. |
| `STORAGE_SFTP_HOST_FINGERPRINT` | Text | – | Erwarteter Host-Fingerabdruck (SHA256) – schützt vor Man-in-the-Middle. |
| `ADMIN_DATABASE_EDIT` | `true`/`false` | `true` | Tabelleneditor im Admin (Schemaänderungen und Zeilen bearbeiten); `false` = nur lesen. |
| `STORAGE_IMAGE_TRANSFORM` | `true`/`false` | `true` | Bilder beim Abruf verkleinern und umwandeln (WebP/AVIF). |
| `STORAGE_TRANSFORM_MAX_SOURCE_BYTES` | Zahl | `26214400` | Größte Quelldatei für Transformationen. |
| `STORAGE_TRANSFORM_MAX_PIXELS` | Zahl | `40000000` | Höchstzahl Pixel der Quelle (Schutz vor Dekompressionsbomben). |
| `STORAGE_TRANSFORM_CONCURRENCY` | Zahl | `2` | Gleichzeitige Transformationen pro Prozess. |
| `STORAGE_TRANSFORM_CACHE_MB` | Zahl | `64` | Arbeitsspeicher-Cache für fertige Varianten; `0` = aus. |
| `STORAGE_CLAMAV_HOST` | Text | – | ClamAV-Daemon für Virenscans beim Upload. |
| `STORAGE_CLAMAV_PORT` | Zahl | `3310` | Port des ClamAV-Daemons. |

## Functions, Realtime und Admin

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `LORZ_FUNCTIONS_DIR` | Text | – | Verzeichnis mit vertrauenswürdigen, gebauten Functions (`*.mjs`). |
| `FUNCTIONS_FETCH_ALLOW_HOSTS` | Text | – | Hosts, die Functions per `fetch` erreichen dürfen, durch Komma getrennt; leer = keine. |

## Backups, Metriken und Realtime-Grenzen

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `BACKUP_DRIVER` | Text | `local` | Ablage der Backups: `local`, `s3`, `ftp`, `sftp`. |
| `BACKUP_CRON` | Text | – | UTC-Zeitplan automatischer Backups, z. B. `15 3 * * *`; leer = nur manuell. |
| `BACKUP_KEEP` | Zahl | `7` | Anzahl aufbewahrter erfolgreicher Backups. |
| `BACKUP_ENCRYPT` | `true`/`false` | – | Backups verschlüsseln; Standard: an, wenn `LORZ_MASTER_KEYS` gesetzt ist. |
| `BACKUP_TIMEOUT_SECONDS` | Zahl | `3600` | Abbruch eines Backup-Laufs nach dieser Zeit. |
| `BACKUP_FILES` | `true`/`false` | `true` | Storage-Dateien inkrementell und konsistent mitsichern. |
| `BACKUP_RESTORE_TEST_CRON` | Text | – | UTC-Zeitplan für automatische Restore-Tests des neuesten Backups, z. B. `30 4 * * 0`. |
| `STORAGE_GC_GRACE_SECONDS` | Zahl | `3600` | Schonfrist, bevor Dateien gelöschter Objekte entfernt werden (Konsistenzfenster für Backups). |
| `PG_DUMP_PATH` | Text | `pg_dump` | Pfad zu `pg_dump`. |
| `PG_RESTORE_PATH` | Text | `pg_restore` | Pfad zu `pg_restore`. |
| `METRICS_ENABLED` | `true`/`false` | `false` | Prometheus-Endpunkt `GET /metrics`. |
| `METRICS_TOKEN` 🔒 | Text | – | Bearer-Token für `/metrics`; ohne Token nur von localhost abrufbar. |
| `REALTIME_MAX_CONNECTIONS` | Zahl | `2000` | Höchstzahl gleichzeitiger Realtime-Verbindungen pro Prozess. |
| `REALTIME_MAX_PER_PRINCIPAL` | Zahl | `10` | Höchstzahl Verbindungen pro Benutzer bzw. API-Schlüssel. |
| `REALTIME_RETENTION_HOURS` | Zahl | `24` | Aufbewahrung der Realtime-Ereignisse (für Wiederaufnahme nach Verbindungsabbruch). |
| `REALTIME_OPEN_CHANNELS` | `true`/`false` | `true` | WebSocket-Räume mit frei wählbaren Namen (Broadcast/Presence wie öffentliche Supabase-Channels). |

## Supabase-Kompatibilität (Modul supabase-db)

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `SUPABASE_PROJECT_URL` | Text | – | Adresse des früheren Supabase-Projekts (`https://<ref>.supabase.co`): `net.http_*`-Aufrufe dorthin gehen an LorzoBase selbst (Modul `supabase-db`). |
| `NET_ALLOW_PRIVATE_HOSTS` | Text | – | Hosts, die `net.http_*` trotz privater Adresse erreichen darf, durch Komma getrennt; sonst sind private Netze gesperrt. |
| `NET_CONCURRENCY` | Zahl | `8` | Gleichzeitige `net.http_*`-Anfragen pro Instanz. |
| `LORZ_EDGE_FUNCTIONS_DIR` | Text | – | Ordner mit Supabase Edge Functions (Deno), je Funktion ein Unterordner – meist `supabase/functions` des Projekts (Modul `supabase-db`). Ohne diese Einstellung startet kein Deno-Prozess. |
| `DENO_PATH` | Text | `deno` | Pfad zu `deno` (im Image enthalten). |
| `EDGE_FUNCTIONS_CACHE_DIR` | Text | `./data/deno` | Modul-Cache von Deno (`npm:`, `jsr:`, `https:`-Importe); bleibt über Neustarts erhalten. |
| `EDGE_FUNCTIONS_IDLE_SECONDS` | Zahl | `300` | Ein Funktionsprozess wird nach so vielen Sekunden ohne Aufruf beendet. |
| `EDGE_FUNCTIONS_MAX` | Zahl | `20` | Höchstzahl gleichzeitig laufender Funktionsprozesse pro Instanz. |
| `CRON_CONCURRENCY` | Zahl | `4` | Gleichzeitig laufende pg_cron-Jobs pro Instanz (Modul `supabase-db`). |

## Module notify (web push, app mails)

| Variable | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `PUSH_VAPID_PUBLIC_KEY` | Text | – | Öffentlicher VAPID-Schlüssel für Web Push (base64url, Modul `notify`). Ohne Schlüsselpaar erzeugt LorzoBase eines und speichert den privaten Teil mit `LORZ_MASTER_KEYS` versiegelt. Erzeugen: `lorz push:keys`. |
| `PUSH_VAPID_PRIVATE_KEY` 🔒 | Text | – | Privater VAPID-Schlüssel (base64url) zu `PUSH_VAPID_PUBLIC_KEY`. |
| `PUSH_VAPID_SUBJECT` | Text | – | Kontakt für die Push-Dienste (`mailto:` oder `https://`). Standard: die Adresse aus `MAIL_FROM`, sonst `PUBLIC_URL`. |
| `PUSH_ALLOWED_HOSTS` | Text | – | Weitere erlaubte Push-Dienste (Hosts, `*.` für Subdomains), kommagetrennt. Die Dienste von Chrome, Edge, Firefox, Safari und Windows sind immer erlaubt; andere Endpunkte werden abgelehnt. |
| `NOTIFY_CONCURRENCY` | Zahl | `8` | Gleichzeitig versendete Nachrichten (Push und Mail) pro Instanz (Modul `notify`). |
| `NOTIFY_MAX_ATTEMPTS` | Zahl | `6` | Versuche pro Nachricht, bevor sie als `failed` gilt (Abstände 1 min, 4 min, 16 min, ~1 h, ~4 h, dann 6 h). |
| `NOTIFY_RETENTION_DAYS` | Zahl | `14` | So lange bleiben versendete und endgültig fehlgeschlagene Nachrichten in `lorz.notify_outbox`. |
| `REALTIME_MAX_BROADCAST_BYTES` | Zahl | `65536` | Höchstgröße einer Broadcast-Nachricht. |

Weitere Pflichtregeln: `LORZ_DB_ROLE_SECRET` oder die drei `DATABASE_*_URL`; `SMTP_URL` bei `MAIL_TRANSPORT=smtp`; in Produktion mit E-Mail-Bestätigung `MAIL_TRANSPORT=smtp`; `GOOGLE_CLIENT_ID` und `GOOGLE_CLIENT_SECRET` nur zusammen.
