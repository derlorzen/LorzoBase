# Changelog

Alle nennenswerten Änderungen werden hier dokumentiert. Format: [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), Versionierung: [SemVer](https://semver.org/lang/de/).

## [Unreleased]

## [1.0.0-rc.1] – Release candidate

- Make the workspace CLI available immediately after installation. Check a second Supabase JS version separately.
- Check documented application routes against a v1 baseline and publish a deprecation policy.
- Extend the React demo with a single account that can edit one schedule and read the other.
- Add a manual Pages workflow, container persistence tests and a measured recovery comparison.
- Release candidates use separate distribution tags. External review and Oracle A1 verification are pending.
- No database migration or configuration changes required for upgrades from 0.7.3. See [release checks](docs/release.md).

### 0.9 – Migration and recovery

- Preview a synthetic migration report or export just four category counts in the CLI and dashboard.
- Recover a fresh database and an encrypted file on a second PostgreSQL cluster. Measure access checks and read latency on x64 and ARM64 in CI.
- Update ws to 8.23.4. No database migration required.

### 0.8 – Developer onboarding

- Build the SDK and React ESM packages with TypeScript declarations. Test them together in a fresh Vite app with PostgreSQL and two accounts.
- Add a searchable documentation site, English quickstart, compatibility table, Coolify example and GitHub contribution guides.
- Existing installations keep their configuration. No database migration required.

## [0.7.3] – 2026-12-27

Schnelleres Container-Image, keine Änderungen an API oder Datenbank. Wer noch 0.7.1 oder älter nutzt, sollte wegen der Sicherheitsfixes aus 0.7.2 bald aktualisieren. Hinweise zum Update: [Updates](https://github.com/derlorzen/LorzoBase/blob/v0.7.3/docs/operations/upgrade.md#072--073).

### Geändert

- **Das App-Image basiert auf Debian 13 statt Alpine** und verarbeitet im Standard-Compose 50 bis 84 % mehr Anfragen pro Sekunde ([Messwerte](https://github.com/derlorzen/LorzoBase/blob/v0.7.3/benchmarks/README.md)). Dafür braucht die App mehr Speicher: 86 statt 66 MiB im Leerlauf, höchstens 150 statt 99 MiB mit 100 Verbindungen. Der Download wächst von 133 auf 164 MB. Benutzer-ID, Pfade und Volumes bleiben gleich. Das PostgreSQL-Image bleibt unverändert.
- Node startet mit `--max-semi-space-size=16`. Unter dem Speicherlimit des Containers lief die Speicherbereinigung sonst fast ununterbrochen.

### Hinzugefügt

- CI startet das fertige Image auf amd64 und auf echter ARM64-Hardware und prüft Bildumwandlung, Edge Functions, Backup und Wiederherstellung (`scripts/smoke-image.sh`).

## [0.7.2] – 2026-12-27

Sicherheitsupdate, allen Installationen empfohlen. Hinweise zum Update: [Updates](https://github.com/derlorzen/LorzoBase/blob/v0.7.2/docs/operations/upgrade.md#071--072).

### Sicherheit

- **Sitzung konnte über einen Link an die Weiterleitung gelangen.** `GET /auth/v1/verify?type=signup` übergab die Sitzung von jedem, der sich in den letzten zwei Minuten angemeldet hatte, ohne dass eine Bestätigungsmail im Spiel war. Der Link braucht jetzt ein einmaliges Ticket aus der Mail an genau diese Adresse.
- **`COMPAT_REDIRECT_URLS` mit Platzhalter im Host war umgehbar** (z. B. `https://*.example.com/**` durch `https://evil%2ecom?.example.com/`). Verglichen wird jetzt die geparste Adresse, getrennt nach Schema, Host und Pfad. Adressen mit Zugangsdaten und der Wechsel von `https` auf `http` beim Host der Site URL sind nicht mehr erlaubt.
- **Der Service-Key konnte Plattform-Admins übernehmen, sperren oder löschen.** `auth.admin.updateUserById` und `deleteUser` verweigern das jetzt mit `user_is_platform_admin`; Metadaten bleiben änderbar. Alle Änderungen über `auth.admin.*` stehen im Audit-Log (nur Feldnamen, keine Werte).
- **SSRF-Schutz erkannte IPv4-Adressen in IPv6-Schreibweise nicht** (`[::ffff:127.0.0.1]`, NAT64, 6to4). Betroffen waren `ctx.fetch`, `net.http_*` und Web Push.
- **Registrierungsdaten ließen sich für fremde Adressen hinterlegen** (Modul `supabase-db`): Eine gescheiterte Registrierung bestimmte zehn Minuten lang die `raw_user_meta_data` der nächsten Person mit dieser Adresse. Sie hängen jetzt an der Benutzer-ID, die der Server vorab vergibt.
- **Hinweis-Mails** bei geändertem Passwort und, an die bisherige Adresse, bei geänderter E-Mail.
- **MCP: Jede Aktion braucht die Freigabe im Admin.** Bei Tokens ohne Einzelrechte genügte der Code, den der Assistent selbst erhielt. Tokens mit Aktionen lassen sich nur noch mit 2FA und Ablaufdatum anlegen.

### Geändert

- MCP: Die Freigabe zeigt bei Zeilenänderungen und Function-Aufrufen die Werte statt nur der Feldnamen. Felder, die nach Zugangsdaten aussehen, bleiben verdeckt.
- `ctx.fetch` und `net.http_*` erlauben jetzt öffentliche Adressen in `192.0.0.0/16` außerhalb der reservierten Netze (z. B. `192.0.78.0/24`), die vorher fälschlich gesperrt waren.

### Behoben

- **MCP-OAuth funktionierte in keinem Browser:** Die Zustimmungsseite scheiterte an der eigenen Herkunftsprüfung und an ihrer Content-Security-Policy. Ein Test mit echtem Chromium läuft jetzt in der CI.
- `notify`: Bei langsamem Mailserver konnten Nachrichten doppelt rausgehen. Beansprucht wird nur, was sofort zugestellt wird, und die Lease wird während der Zustellung verlängert.

## [0.7.1] – 2026-12-21

Sicherheitsupdate, allen Installationen empfohlen. 0.7.0 hatte kein eigenes Release: Wer von 0.6 kommt, erhält auch dessen Änderungen. Direkt nach dem Update `lorz backup:create` ausführen. Hinweise zum Update: [Updates](https://github.com/derlorzen/LorzoBase/blob/v0.7.1/docs/operations/upgrade.md#07--071).

### Sicherheit

- **2FA ließ sich mit Zugriff auf das Postfach umgehen.** Der Link aus `/auth/v1/recover`, E-Mail-Codes, Magic Links und Bestätigungslinks lieferten auch bei Konten mit TOTP eine volle Sitzung, für Plattform-Admins einschließlich Admin-API. Jetzt folgt immer die 2FA-Abfrage; unter `/auth/v1` der Fehler `mfa_verification_required`.
- **Das allgemeine Rate-Limit griff zu spät.** Edge Functions, abgelehnte Zugangsdaten und unbekannte Pfade wurden nie begrenzt. Es läuft jetzt vor der Identitätsprüfung; Anfragen mit gültigem Service-Key sind ausgenommen.

### Hinzugefügt

- **`lorz backup:import <uuid|latest>`** und eine Wiederherstellungsdatei neben jedem Backup. Bisher lagen Datenschlüssel, IV und Tag nur in der gesicherten Datenbank selbst: Nach deren Verlust waren verschlüsselte Backups trotz Master-Key nicht lesbar. Vorhandene Backups erhalten die Datei mit dem nächsten Backup ([Doku](https://github.com/derlorzen/LorzoBase/blob/v0.7.1/docs/operations/backups.md#wenn-die-datenbank-verloren-ist)).

### Behoben

- `DB_SSL` galt nur für die Verbindungspools. Start, Bootstrap, Migrationen, Backups, Tabelleneditor, `db diff` und CLI verbanden sich ohne TLS und scheiterten an Servern, die es verlangen.
- CORS: Schreibzugriffe mit `PUT`, `PATCH` und `DELETE` sowie Header von supabase-js (`x-supabase-api-version`, `accept-profile`, `x-retry-count`, `x-upsert` …) scheiterten im Browser an der Preflight-Prüfung. Für Origins aus `CORS_ORIGINS` werden jetzt alle Methoden der API und die angefragten Header bestätigt.

## [0.7.0] – 2026-12-10

- MCP-Administration: granulare Berechtigungen und instanz-/mandantengebundene Tokens, Browser-Freigaben, OAuth 2.1 mit PKCE und rotierenden Tokens, persistente Registry-Revisionen, strukturierte und freigegebene SQL-Dateimigrationen mit Prüfsummen, Backup-Prüfung und isolierter Validierung, wiederaufnehmbare Releases, Secret-Verwaltung, versionierte eingeschränkte Function-Deployments, Konfigurationsrevisionen und getrennte Recovery-Datenbanken. Die Admin-Oberfläche bietet Werkzeugkatalog, Registry-Editor, Schema-Diff und Audit-Ansicht. Neue Schreibfunktionen bleiben explizit freizuschalten; kein Restore über die laufende Produktionsdatenbank.
- Sicherheitskorrektur: Die Inspektionsrolle erhält keinen Zugriff auf die internen Supabase-Kompatibilitätsschemas Vault, net und cron mehr.

### Hinzugefügt

- **Modul `notify` (opt-in): Web Push und App-Mails** – `lorz.send_push`, `lorz.send_mail` und `lorz.send_mail_to_user` aus SQL, Functions oder Triggern. Eine gemeinsame Warteschlange, transaktional (Rollback sendet nichts), per `NOTIFY` geweckt statt gepollt, über alle Instanzen genau einmal, Wiederholungen mit Backoff, Zeitplanung (`p_send_at`) und Deduplizierung (`p_dedupe_key`). Push an alle Geräte eines Benutzers nach RFC 8291/8292, ohne zusätzliche Abhängigkeit und gegen die RFC-Testvektoren geprüft; VAPID-Schlüssel werden erzeugt und mit dem Master-Key versiegelt; abgelaufene Geräte werden entfernt; nur bekannte Push-Dienste (kein SSRF). Browser-Seite im SDK: `client.push.subscribe`, `unsubscribe`, `devices`; `lorz push:keys`. App-Mails nutzen Versand, Zustellprotokoll und Sperrliste der Plattform. Ersetzt den Eigenbau (Abo-Tabellen, Schlüssel, Versand-Functions, Retry, Cron) der geprüften Apps ([Doku](docs/modules/notify.md)).

## [0.6.0] – 2026-12-01

Supabase-Projekte ziehen mit einem Befehl um und laufen danach ohne Codeänderung: Modul `supabase-db` (pg_net, pg_cron, Vault, `postgres_changes`, Storage-Policies, Service-Key, Edge Functions in Deno) und die Konto-Abläufe von supabase-js. Neuinstallationen ohne das Modul bleiben unverändert schlank. Hinweise zum Update: [Updates](docs/operations/upgrade.md#05--06).

### Hinzugefügt

- Supabase-Migrator: **`lorz supabase:schema`** exportiert das Schema aus der Migrationshistorie, die Supabase tatsächlich ausgeführt hat (`supabase_migrations.schema_migrations.statements`), statt aus Repository-Dateien, die oft abweichen. Dazu eine Kompatibilitätsmigration: Schema `extensions` mit den portablen Erweiterungen und Supabase-`search_path`, Storage-Tabellen für Bucket- und Policy-Migrationen, Platzhalter für benutzte Vault- und pg_net-Objekte, die beim Aufruf laut abbrechen, und pg_cron-Funktionen, die Jobs nur verzeichnen.
- **`lorz supabase:verify-schema`**: vergleicht Quelle und Ziel mit migra (Exit-Code 2 und SQL bei Abweichungen).
- **Opt-in-Modul `supabase-db`** für umgezogene Supabase-Projekte; Neuinstallationen bleiben ohne jeden Zusatzaufwand. Erster Baustein: **Supabase-Spalten in `auth.users`**: `raw_user_meta_data`, `raw_app_meta_data`, `email_confirmed_at`, `last_sign_in_at`, `created_at`, `phone` u. a., synchron gehalten durch einen Trigger vor allen App-Triggern. Supabase-Trigger wie `on_auth_user_created` (Profil aus `raw_user_meta_data`) und Login-Tracker laufen damit unverändert; `signUp({ options: { data } })` landet in `raw_user_meta_data` und kommt als `user_metadata` zurück. Ohne diese Spalten schlug nach einem Umzug jede Registrierung fehl.
- `supabase-db`: **pg_net-Kompatibilität** – `net.http_get`, `net.http_post`, `net.http_delete` mit den Signaturen von pg_net. Anfragen werden in der Transaktion vorgemerkt und erst nach dem Commit gesendet, Antworten stehen 6 Stunden in `net._http_response`. Der Worker wird per `NOTIFY` geweckt (kein Polling) und holt mit `SKIP LOCKED` ab, also genau einmal über alle Instanzen. Private Adressen sind gesperrt (`NET_ALLOW_PRIVATE_HOSTS` für Ausnahmen); Aufrufe an das frühere Supabase-Projekt (`SUPABASE_PROJECT_URL`) gehen an LorzoBase selbst. Der Schema-Export legt für vom Modul bereitgestellte Schemas keine Platzhalter mehr an.
- `supabase-db`: **pg_cron-Kompatibilität** – `cron.schedule`, `cron.unschedule`, `cron.alter_job`, `cron.schedule_in_database`, Tabellen `cron.job` und `cron.job_run_details` wie bei Supabase. Jobs laufen in UTC mit der Eigentümer-Rolle (Gegenstück zu `postgres`), Ausdrücke mit 5 Feldern, `@hourly`-Makros und `N seconds`. Der Ausführer schläft bis zur nächsten Fälligkeit und wird bei Änderungen per `NOTIFY` geweckt (kein Polling); jeder Lauf wird über `(jobid, scheduled_at)` beansprucht und läuft so genau einmal über alle Instanzen, ohne sich mit dem vorherigen Lauf zu überschneiden. Fehler stehen in `job_run_details`, Einträge älter als 14 Tage werden entfernt. `CRON_CONCURRENCY` begrenzt parallele Jobs.
- `supabase-db`: **Vault-Kompatibilität** – `vault.secrets`, `vault.decrypted_secrets`, `vault.create_secret`, `vault.update_secret` mit Supabase-Spalten und -Signaturen; Werte AES-256-verschlüsselt (pgcrypto in `extensions`), nur für privilegierte Rollen und `SECURITY DEFINER`-Funktionen lesbar. `supabase:secrets` (und der Assistent) übernimmt Vault-Secrets dann **mit denselben IDs** und prüft jeden Wert; in App-Tabellen gespeicherte Secret-IDs bleiben gültig. Schutzniveau wie Supabase bei Live-Zugriff; anders als dort liegt der Datenschlüssel in der Datenbank (ein ungeschützter `pg_dump` enthält ihn, LorzoBase-Backups sind verschlüsselt).
- `supabase-db`: **Realtime `postgres_changes`** für supabase-js – mit dem offiziellen Client getestet. Nur Tabellen in `supabase_realtime` bekommen einen Trigger (nur Operation und Primärschlüssel per `NOTIFY`); jede Änderung wird pro Abonnent mit dessen RLS nachgeladen und typgerecht über den Primärschlüssel-Index gelesen; Filter `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `in`; Reihenfolge wie beim Commit. Trigger folgen der Publikation nach jedem Migrationslauf und beim Start.
- `supabase-db`: **`auth.jwt()` wie bei Supabase** – zusätzlich `iss`, `aud`, `app_metadata` und `user_metadata` (aus `auth.users`), nur beim Aufruf berechnet und pro Transaktion zwischengespeichert. **`COMPAT_JWT_ISSUER`** setzt den Aussteller der Access-Tokens und von `auth.jwt()`, z. B. auf die frühere Supabase-Adresse, wenn SQL ihn prüft.
- `supabase-db`: **Supabase-Storage-Policies bleiben gültig** – Buckets im Modus `supabase_policies` (setzt der Migrator bei übernommenen Buckets) entscheiden Zugriffe nach den unverändert übernommenen RLS-Policies auf `storage.objects`: Lesen über eine restriktive Policy, Hochladen, Verschieben und Löschen über Spiegel-Einträge, die als handelnder Benutzer geschrieben werden. `storage.foldername` & Co. sind für Policies ausführbar. Andere Buckets und Installationen ohne Modul sind unberührt.
- `supabase-db`: **Service-Key wie bei Supabase** – `COMPAT_SERVICE_ROLE_KEYS` (mehrere, z. B. ein neuer und der bisherige Supabase-Service-Key übernommener Cron-Jobs). Anfragen damit laufen als `service_role` und umgehen RLS (`/rest/v1`, Storage-Uploads ohne Eigentümer); auch als `apikey` akzeptiert, konstanter Zeitvergleich. Nur mit dem Modul darf die API-Rolle zu `service_role` wechseln – Neuinstallationen behalten die minimalen Rechte.
- `supabase-db`: **Supabase Edge Functions laufen unverändert** in Deno 2.9 (im Image enthalten, amd64/arm64, Download prüfsummengesichert): `LORZ_EDGE_FUNCTIONS_DIR` zeigt auf `supabase/functions`. Je Funktion ein Deno-Prozess, gestartet beim ersten Aufruf und nach `EDGE_FUNCTIONS_IDLE_SECONDS` beendet – ohne Aufrufe kein Prozess und kein Speicher. `Deno.serve` wird auf einen internen Port umgelenkt, `/functions/v1/<name>` wird gestreamt weitergereicht; `verify_jwt` aus `config.toml`; Umgebung wie bei Supabase (`SUPABASE_URL` → LorzoBase, Publishable- und Service-Key, `.env` des Ordners). Rechte wie bei Supabase, aber ohne Unterprozesse und FFI. Getestet u. a. mit `npm:@supabase/supabase-js` innerhalb der Funktion.
- Supabase-Migrator: **`lorz supabase:migrate`** – der ganze Umzug in einem Befehl, Schritt für Schritt verifiziert, wiederaufnehmbar; geprüft mit dem FridgeOS-Schema auf einer echten Supabase-Postgres-Instanz (Schema identisch, 69 Tabellen per Prüfsumme, Benutzer, Vault mit gleichen IDs, Cron-Jobs). Neu: **`supabase:data-api`** erzeugt die Freigaben aus den Supabase-Grants; `supabase:cron` übernimmt Jobs mit dem Modul direkt nach `cron.job`. Die Analyse stuft alles, was `supabase-db` abdeckt, als „mit Adapter“ statt „manuell“ ein.
- **supabase-js-Abläufe für Konten** unter `/auth/v1`, für umgezogene Apps und Neuinstallationen: `updateUser` (Passwort, `user_metadata`, E-Mail-Wechsel mit Bestätigung an die neue Adresse), Mail-Links mit `redirectTo`/`emailRedirectTo` wie GoTrue (Passwort-Reset mit `PASSWORD_RECOVERY`, Registrierungsbestätigung mit Sitzung), `resend`, PKCE (`flowType: "pkce"`, `exchangeCodeForSession`) und die Admin-API `auth.admin.*` (`listUsers`, `getUserById`, `createUser`, `updateUserById` mit `ban_duration`, `deleteUser`) für den Service-Key. Ziele der Weiterleitung nach GoTrue-Regeln: Site URL (`COMPAT_SITE_URL`), `CORS_ORIGINS` und `COMPAT_REDIRECT_URLS`. Alles auf den Better-Auth-Abläufen aufgesetzt, nichts läuft im Hintergrund. Mit dem offiziellen supabase-js getestet; damit laufen die drei geprüften Supabase-Apps ohne Codeänderung.
- Supabase-Migrator: `supabase:users` übernimmt Metadaten, Bestätigungs- und Anmeldezeitpunkt und pausiert App-Trigger auf `auth.users` während des Imports. Die Analyse bewertet jeden Trigger auf `auth.users` (unterstützte Spalten, fehlende Spalten, Schreibsperren).
- Supabase-Migrator: Dateien ohne Eigentümer (Service-Key-Uploads) werden aus öffentlichen Buckets übernommen und weiter öffentlich ausgeliefert; aus privaten nur mit `--allow-ownerless` (auch im Assistenten).
- Analysebericht: betroffene Funktionen mit Vault/pg_net/Cron namentlich, Spalten mit Vault-Secret-IDs, eigene `app_metadata`, für die Verbindung unsichtbare RLS-Zeilen, Migrationen ohne gespeichertes SQL. `supabase:secrets` gibt Vault-ID → Secret-Name aus.

### Geändert

- `supabase:data` (CLI und Assistent) kopiert standardmäßig **alle Anwendungsschemas** (z. B. `public` und `private`), nicht nur `public`.
- `supabase:data --truncate` ersetzt Tabellen mit Primärschlüssel zeilenweise. Stammdaten aus Migrationen, auf die schon kopierte Tabellen verweisen, scheiterten vorher an Fremdschlüsseln.
- `supabase:users` übernimmt anonyme Benutzer und Konten ohne E-Mail mit Platzhalteradresse (ohne Anmeldemöglichkeit), damit ihre Daten gültig bleiben; vorher scheiterte deren Datenkopie.
- `supabase:cron` erkennt pg_net/Vault auch in aufgerufenen Funktionen (bis drei Ebenen) und erzeugt dann ein MANUAL-Gerüst.
- Analyse: anonyme Benutzer und weitere OAuth-Anbieter sind „mit Adapter“ (Gastkonten und OIDC gibt es seit 0.3); Vault in SQL ist „manuell“.

### Behoben

- `supabase-db`: Gab es die Rolle `service_role` schon ohne `BYPASSRLS` (z. B. von Hand oder aus einem fremden Dump angelegt), beachtete der Service-Key stillschweigend RLS. Der Bootstrap setzt das Attribut jetzt (als Superuser) oder meldet einen Fehler mit dem nötigen Befehl.
- `supabase-db` ohne das Storage-Modul: Die Migration für Storage-Policies brach ab (`schema "storage" does not exist`). Sie wartet jetzt, bis Storage aktiviert ist.
- Setup-Diagnose: `TRUST_PROXY` galt immer als nicht gesetzt, auch wenn der Wert griff. Ebenso `AUTH_REQUIRE_EMAIL_VERIFICATION=false`; ein leeres `CORS_ORIGINS` galt dagegen als gesetzt.
- Migrator: Ein Lesebenutzer ohne `BYPASSRLS` sah in RLS-Tabellen nur einen Teil der Zeilen, und Kopie wie Prüfsumme meldeten trotzdem Erfolg. Solche Tabellen (und `storage.objects`) werden jetzt verweigert.
- Migrator: Die Prüfsumme hing von der Sortierung (Collation) der Datenbanken ab; jetzt `collate "C"`.
- Fehlende Migrationsordner eines Plattform-Moduls (z. B. falsches `LORZ_MIGRATIONS_ROOT`) galten stillschweigend als „keine Migrationen“; jetzt bricht der Start mit klarer Meldung ab.

## [0.5.0] – 2026-11-29

Enthält die Roadmap-Stufen 0.4 (Komfort) und 0.5 (Betrieb). Hinweise zum Update: [Updates](docs/operations/upgrade.md#03--05).

### Hinzugefügt

- Storage: **Verschieben und Kopieren** (auch zwischen Buckets; ohne Dateikopie, wenn möglich) und **signierte Upload-Links** für Uploads ohne Sitzung – nativ und Supabase-kompatibel (`move`, `copy`, `createSignedUploadUrl`, `uploadToSignedUrl`, mit dem offiziellen Client getestet).
- Admin: **Datenbank-Ansicht** – Schemas, Tabellen, Spalten, Indizes, Constraints, Trigger, RLS-Policies und Grants; Tabellendaten seitenweise und sortierbar; **SQL-Editor nur lesend** (500 Zeilen, 10 s, Audit). Läuft über die neue Rolle `<prefix>_inspect` ohne Zugriff auf interne Schemas ([Doku](docs/modules/database-browser.md)). Bestehende Installationen: einmal `lorz db:bootstrap`.
- Backups mit **Konsistenzmarke**: Zeilenzahlen aller Tabellen und Dateiliste werden im selben exportierten Snapshot erfasst, den `pg_dump --snapshot` sichert.
- **Storage-Dateien im Backup** (`BACKUP_FILES`, Standard an): inkrementell (jede Datei wird einmal kopiert und von allen Backups geteilt), verschlüsselte Dateien bleiben verschlüsselt, nicht mehr benötigte Kopien werden mit alten Backups entfernt; `lorz backup:restore-files <id>` holt fehlende Dateien zurück. Gelöschte Dateien entfernt die Speicherbereinigung erst nach `STORAGE_GC_GRACE_SECONDS` (Konsistenzfenster).
- **Automatischer Restore-Test**: spielt ein Backup in eine Wegwerf-Datenbank ein, vergleicht die Zeilenzahl jeder Tabelle exakt und prüft eine Stichprobe der Dateien – im Admin (_Restore testen_), per CLI (`lorz backup:test-restore <id|latest>`, Exit-Code für Monitoring) und nach Zeitplan (`BACKUP_RESTORE_TEST_CRON`) ([Doku](docs/operations/backups.md#restore-test)).
- Doku: **Point-in-Time-Recovery** mit pgBackRest oder WAL-G für Docker Compose ([Doku](docs/operations/pitr.md)).
- Doku: [Erste Schritte](docs/getting-started.md), [Data API](docs/modules/data-api.md), [Mandanten und Rechte](docs/modules/tenants.md), [Updates](docs/operations/upgrade.md), [Übersicht](docs/README.md) und eine aus dem Code **generierte [Konfigurationsreferenz](docs/reference/configuration.md)** aller Umgebungsvariablen (ein Test schlägt an, wenn sie veraltet ist).
- **`lorz db:diff`**: Unterschied zwischen Live-Datenbank und Migrationsdateien als SQL (Schattendatenbank + `@pgkit/migra`), mit `--write` als Projektmigration gespeichert und als angewendet markiert; auch im Admin unter _Datenbank → Verlauf_ ([Doku](docs/modules/projects-cli.md#dbdiff)).
- Admin: **E-Mail-Bereich** mit Zustellprotokoll (ohne Adressen, Suche über Hash), Statistik, Testmail, SMTP-Verbindungstest, Sperre aufheben, **SMTP-Einrichtungsassistent** mit Anbieter-Vorlagen und **DNS-Prüfung** der Absenderdomain (MX, SPF, DKIM, DMARC) mit Erklärungen ([Doku](docs/modules/mail.md)).
- Admin: **Tabelleneditor** – Tabellen anlegen (Vorlagen für Mandantendaten mit RLS-Policies, nur Admins, öffentlich lesbar), Spalten hinzufügen/ändern/umbenennen/löschen, Zeilen anlegen/bearbeiten/löschen. Schemaänderungen zeigen vorher das SQL, laufen wie Migrationen (Modul `studio`) und stehen im Verlauf mit SQL-Export; alles im Audit-Log ([Doku](docs/modules/database-browser.md#tabelleneditor)). Abschaltbar mit `ADMIN_DATABASE_EDIT=false`.
- **Realtime über WebSockets**: Broadcast und Presence, eigenes Protokoll (`/api/v1/realtime/ws`, SDK `client.realtime.channel()` mit gespeicherten Ereignissen und Wiederverbinden) und **Supabase-kompatibel** (`/realtime/v1/websocket`, `supabase.channel()` mit Broadcast, Presence und privaten Kanälen – mit supabase-js getestet). Broadcasts über Instanzen per `NOTIFY`; Schutz vor Cross-Site WebSocket Hijacking, Größen- und Ratenlimits ([Doku](docs/modules/realtime.md#websockets-broadcast-und-presence)).
- **MCP-Server** (Modul `mcp`, opt-in) für KI-Assistenten unter `/mcp`: Übersicht, Schema, lesendes SQL, Benutzer, Mandanten, Dateien, Functions, Fehler- und Audit-Log, Backups; Aktionen (Function ausführen, Backup starten) nur mit Schreib-Token und Bestätigung in zwei Schritten. Token-Verwaltung im Admin mit fertigem Befehl für Claude Code ([Doku](docs/modules/mcp.md)).
- Storage: **fortsetzbare Uploads** nach tus 1.0 (`@tus/server`) – nativ unter `/api/v1/storage/uploads` und Supabase-kompatibel unter `/storage/v1/upload/resumable` (mit `tus-js-client` getestet). Fertige Dateien durchlaufen alle Upload-Prüfungen; nur der Ersteller kann fortsetzen oder abbrechen ([Doku](docs/modules/storage.md#fortsetzbare-uploads-tus)).
- Storage: **Bildtransformationen** (Breite/Höhe, `cover`/`contain`/`fill`, Qualität, WebP/AVIF/JPEG/PNG) über sharp – nativ, im SDK, in signierten Links und Supabase-kompatibel (`/storage/v1/render/image/…`, mit supabase-js getestet); Schutz vor Dekompressionsbomben, Metadaten werden entfernt ([Doku](docs/modules/storage.md#bildtransformationen)).
- **React-Hooks** `@lorzobase/react` ([Doku](docs/modules/react.md)): `LorzProvider`, `useSession`, `useTenant`, `useQuery`, `useRealtime`, `useLiveQuery`, `useMutation`, `useUpload`. SDK: `auth.onChange` und `tenants.onSwitch`; `verifyTotp` speichert jetzt das Token.
- Admin: **Function-Details** mit Aufrufprotokoll (Fehlermeldung, Aufrufer, Request-ID, `ctx.log`-Zeilen) und **Testaufruf** mit JSON-Eingabe (Auslöser `manual`, Audit).
- Admin: **Dateiansicht** pro Bucket (Ordner, Mandant, Eigentümer, Download, Löschen mit Audit) und **Bucket-Einstellungen** nachträglich ändern.

### Sicherheit

- `@pgkit/migra` (für `db:diff`) brachte zod 3 mit, das von GHSA-mrhx-c7xc-m3w5 betroffen ist (Speichererschöpfung bei übergroßen Eingaben); per Override auf das gepatchte zod 4.6.7 umgestellt.

### Behoben

- Docker Compose gab nur die in `docker-compose.yml` aufgeführten Variablen an den Container weiter; Einstellungen wie `BACKUP_CRON` aus `.env` wirkten nicht. Die `.env` wird jetzt vollständig übernommen (optional, Compose startet weiterhin ohne).
- Das Modul `migration` war entgegen der Doku standardmäßig aktiv. Optionale Module (`migration`, `mcp`) sind jetzt nur aktiv, wenn sie in `LORZ_MODULES` stehen.

## [0.3.0] – 2026-11-28

### Hinzugefügt

- **Projektordner** (`LORZ_PROJECT_DIR`) im Stil des `supabase/`-Ordners: Migrationen (auch Supabase-Zeitstempel), Functions, `data-api.json`, `lorz.config.mjs`.
- **Anwendungsmodule** (`defineModule`): eigene Migrationen, Berechtigungen, Data-API-Freigaben, Functions und Routen.
- **CLI** `lorz`: `init`, `migration:new`, `db:migrate`, `db:status`, `gen:types` (supabase-js-kompatible Typen über `@supabase/postgrest-typegen`).
- **supabase-js-Kompatibilität**, verifiziert mit dem offiziellen Client: `.single()` (`application/vnd.pgrst.object+json`), Publishable Key als Bearer-Token für anonyme Anfragen, leere JSON-Bodies, Storage-Routen `sign`, `list`, Download und Mehrfach-Löschen.
- **Supabase-Migrator** (`lorz supabase:analyze|grants|cron|users|data`): read-only Analyse mit Kompatibilitätsbericht, Grant-Migration aus den Quellrechten, pg_cron-Jobs als Functions, Benutzerimport mit identischen IDs und bcrypt-Hashes, Datenkopie per `COPY` in Fremdschlüssel-Reihenfolge mit Zeilenzahl- und MD5-Prüfung, Datei-Import (`supabase:storage`, SHA-256-geprüft) und Vault-Import (`supabase:secrets`); wiederaufnehmbar, Quelle wird nie verändert. Optionales Werkzeug, vom Server nicht geladen.
- Storage: administrativer Import (`importObject`, nur CLI) mit Audit-Aktion `storage.object.imported`.

- **Auth-Erweiterungen** (abschaltbar, Standard aus): Magic Link, E-Mail-Code (6 Ziffern), anonyme Gäste, beliebige OIDC/OAuth2-Anbieter (`AUTH_OIDC_PROVIDERS`, PKCE); Supabase-kompatibel `signInWithOtp`/`verifyOtp`/`signInAnonymously`; `is_anonymous` im Token.
- **2FA-Pflicht für Plattform-Admins** (`AUTH_ADMIN_REQUIRE_2FA`, in Produktion standardmäßig an) – Server und Admin-Oberfläche.
- Admin: Passkeys registrieren/löschen und Anmeldung per Passkey.
- **Geführte Einrichtung** unter `/admin/setup` (neu oder Übernahme von Supabase): Status und Erklärung jeder Variable, fertige Konfiguration für Docker Compose/Coolify/`docker run` mit im Browser erzeugten Geheimnissen, Prüfungen, Datenbank-Diagnose, erster Admin. **Einrichtungsmodus**: Bei ungültiger Konfiguration oder nicht erreichbarer Datenbank startet LorzoBase trotzdem mit Assistent (ohne Werte preiszugeben) und wechselt nach erfolgreicher Datenbankverbindung automatisch in den Normalbetrieb. Docker Compose startet auch ohne `.env`.
- **Migrations-Assistent im Admin** (Modul `migration`, opt-in): alle Schritte des Supabase-Migrators mit Live-Fortschritt; Zugangsdaten nur im Arbeitsspeicher, an den Admin gebunden, Ablauf nach 2 Stunden.
- **Admin-Oberfläche überarbeitet**: gruppierte Navigation, Menü-Drawer auf dem Handy, leere Zustände mit Handlungshinweis, Formulare für Buckets und Secrets im Dialog (Secrets mit „Neue Version“), dezente Gefahr-Aktionen mit Bestätigung, Tabellen auf dem Handy mit allen Feldern, Übersicht mit Kennzahl-Leisten und Pool-Auslastung, Animationen mit Reduced-Motion-Fallback.
- **Backups und Restore**: `pg_dump`-Backups über die Storage-Treiber (lokal, S3, FTP, SFTP), geprüft (`pg_restore --list`, SHA-256), verschlüsselt mit dem Master-Key, Zeitplan (`BACKUP_CRON`), Aufbewahrung, Admin-Ansicht, CLI `backup:create|list|verify|restore` (Restore nie in die laufende Datenbank ohne ausdrückliche Option). Docker-Image enthält den PostgreSQL-17-Client.
- Admin: Anfrageprotokoll fehlerhafter und langsamer Anfragen (im Speicher, ohne personenbezogene Daten).
- **Prometheus-Metriken** unter `/metrics` (`METRICS_ENABLED`, `METRICS_TOKEN`).

### Geändert

- Realtime: Die LISTEN-Verbindung verbindet sich nach einem Datenbank-Ausfall mit Wiederholung (1–10 s) neu, auch wenn die ersten Versuche scheitern (vorher blieb sie nach einem fehlgeschlagenen Versuch getrennt; Zustellung lief dann nur über die 5-s-Sicherheitsabfrage). Regressionstest für Verbindungsabbrüche.
- `LORZ_ADMIN_DIR` darf ein relativer Pfad sein.
- `scripts/init-env.sh` setzt zusätzlich `LORZ_SETUP_TOKEN`.
- CPU-Anzeige im Admin auf die Kernzahl normiert (vorher über 100 % möglich).

- Bucket-Namen, die Supabase-Storage-Pfadsegmente sind (`sign`, `list`, `public`, …), sind reserviert.

## [0.2.0] – 2026-11-28

### Hinzugefügt

- **Secrets (Vault-Ersatz)**: Envelope-Verschlüsselung (AES-256-GCM, Datenschlüssel pro Version, Master-Keys nur aus Env/Docker-Secret), Versionen und Rotation, Master-Key-Rotation mit `secrets:rewrap`, globale und mandantenbezogene Secrets (BYOK, Recht `secret.manage`), Fallback auf `LORZ_SECRET_<NAME>`, Audit; keine API gibt Werte zurück.
- **Storage**: Treiber für lokales Dateisystem, S3-kompatible Speicher (AWS S3, Cloudflare R2, Backblaze B2, MinIO), FTP/FTPS und SFTP; Buckets mit Treiberwahl, öffentlich/privat, mandantenbezogen oder persönlich, Verschlüsselung at rest, MIME-Prüfung per Magic Bytes, Blockade gefährlicher Typen, Größenlimits, Quotas pro Mandant, optionaler ClamAV-Scan, signierte Links, Range-Requests, ETags, Aufbewahrungsfristen, transaktionale Blob-Garbage-Collection, Supabase-`/storage/v1`-Kompatibilität.
- **Functions**: typisierte Serverfunktionen (public/user/tenant/admin/webhook/internal) mit Zod-Validierung, Timeouts, Rate-Limits, Secret-Allowlist, HMAC-Webhooks über den Roh-Body, SSRF-geschütztem `fetch`, Cron- und Hintergrundausführung, Event-Handlern, Aufrufprotokoll; Laden aus `LORZ_FUNCTIONS_DIR`; `/functions/v1`-Kompatibilität.
- **Realtime**: Server-Sent Events mit persistenter Outbox, LISTEN/NOTIFY als Weckruf über dedizierte Verbindung, Replay per `Last-Event-ID` (geordnet, ohne Duplikate), Kanalrechte mit periodischer Neuprüfung, Row-Change-Trigger (nur IDs), Publish-API.
- **SDK**: `client.storage`, `client.functions`, `client.realtime` (Fetch-Streaming mit Reconnect).
- **Admin**: Seiten Storage, Secrets und Functions; Realtime-Verbindungen im System-Bereich.
- Neue Berechtigungen `storage.read`, `storage.write`, `secret.manage`, `function.invoke`, `realtime.subscribe` (Migration für bestehende Rollen).
- CLI: `secrets:generate-key`, `secrets:rewrap`. Compose: Daten-Volume, Master-Key-Generierung.

### Geändert

- Server-Bundle stellt `__dirname`/`__filename` für gebündelte CommonJS-Abhängigkeiten bereit; optionale native Add-ons bleiben extern.

### Sicherheit

- Uploads über dem Limit enden mit sauberem 413 (Rest wird verworfen, Verbindung danach geschlossen) statt mit Verbindungsabbruch.
- Gleichförmige Master-Keys (z. B. lauter Nullen) werden abgelehnt; Beispielkonfiguration enthält keinen gültigen Schlüssel mehr.

## [0.1.0] – 2026-11-28

Erste lauffähige MVP-Version (Phase 1 sowie Teile von Phase 2, 3 und 5).

### Hinzugefügt

- **Monorepo** (pnpm Workspaces) mit technisch erzwungenen Modulgrenzen (dependency-cruiser), Biome, TypeScript strict.
- **config**: validierte Konfiguration (Zod), Docker-Secrets über `*_FILE`, Fail-fast bei unsicheren Kombinationen, maskierte Ausgabe.
- **database**: Rollenmodell (owner/api/auth/service + anon/authenticated/service_role), idempotenter Bootstrap mit abgeleiteten Rollenpasswörtern, Migrations-Runner (Advisory-Lock, Prüfsummen, Downgrade-Schutz, Rollenplatzhalter), transaktionslokaler Identitätskontext, Lazy Pools, Drizzle-Integration.
- **auth** (Better Auth): Registrierung, Login, E-Mail-Verifizierung, Passwort-Reset (widerruft Sessions), Session-Übersicht und -Widerruf, TOTP-2FA mit Backup-Codes, Passkeys (serverseitig), Google OAuth (optional), Bearer-Tokens, Bann/Sperre durch Admins, konfigurierbare Passwortregeln, kontobasierte Brute-Force-Sperre mit Benachrichtigung, DB-gestütztes Rate-Limit, Telemetrie deaktiviert, bcrypt-Kompatibilität für Supabase-Importe.
- **tenants**: Mandanten beliebiger Art, Mitgliedschaften, Standardrollen Owner/Admin/Member/Guest, eigene Rollen mit Rechte-Katalog, Einladungen (Link + Mail, einmalig, E-Mail-gebunden), Eigentümerwechsel, mandantenbezogene API- und Geräteschlüssel, mandantenspezifische Einstellungen mit Optimistic Locking, RLS mit Eskalationsschutz per Trigger, Audit-Abfrage.
- **audit**: monatlich partitioniertes Audit-Log, fälschungssichere Akteursermittlung, Aufbewahrung über Partition-Drop.
- **mail**: SMTP- und Log-Transport, HTML-/Text-Templates (DE/EN), Retry, Unterdrückung nach wiederholten Fehlern, Metadaten-Log ohne Inhalte.
- **jobs**: pg-boss mit Retries, Backoff, Dead-Letter-Queues, Cron, Parallelitätslimits; Wartungsjobs (Audit-Partitionen, Session-/Token-Bereinigung, Mail-Log-Aufbewahrung).
- **data-api**: explizit freigegebene Tabellen und RPCs, PostgREST-kompatible Filter/Logik/Sortierung, Embeddings über Fremdschlüssel, Insert/Upsert/Update/Delete mit `Prefer`, `count=exact`, Keyset-Cursor, automatisches Tenant-Prädikat, JSON-Konfigurationsdatei.
- **supabase-compat**: `/auth/v1` (signup, token password/refresh, logout, user, recover) mit GoTrue-Fehlercodes, `/rest/v1`, `auth.uid()`, `auth.jwt()`, `auth.role()`, `auth.email()`; sofortiger Token-Widerruf.
- **Server**: Fastify mit Helmet/CSP, CORS, Rate-Limit, Kompression, CSRF-Origin-Prüfung, OpenAPI (`/api/openapi.json`), Health-Checks, Graceful Shutdown, Betriebsmodi `all|api|worker`, Setup-Assistent mit Einmal-Token, Plattform-Admin-API, DSGVO-Datenexport und Kontolöschung mit Pseudonymisierung.
- **Admin-Dashboard**: Übersicht (Ressourcen, DB-Größe, Verbindungen, Jobs, Mail-Fehler), Benutzer (Suche, Sperren, Sessions beenden), Mandanten (Sperren/Aktivieren), Jobs, Audit-Log, Sicherheit (2FA, Sessions), System; DE/EN, Hell/Dunkel/System, responsiv, Bestätigungsdialoge.
- **SDK** `@lorzobase/sdk`: Auth, Mandanten, Query-Builder, RPC, typisierte Fehler; Cookie- und Token-Modus; Schutz gegen API-Keys im Browser.
- **Docker**: Multi-Stage-Image ohne `node_modules`, non-root, read-only, Healthcheck; Compose-Installation mit Secret-Generator.
- **CI/CD**: Lint, Typen, Grenzen, Tests gegen PostgreSQL, Bundle-Build, `pnpm audit`, gitleaks, zizmor, Multi-Arch-Build; Release nach GHCR mit SBOM und Provenance; Dependabot.
- **Benchmarks** für 100k/1M/10M Datensätze und 10/100/1000 VUs; Dokumentation (Analyse, OSS-Bewertung, Threat Model, Roadmap, ADRs, FridgeOS-Migrationsplan, Fehlercodes, Betrieb).

### Sicherheit

- Funktionen sind standardmäßig nicht ausführbar (`REVOKE EXECUTE FROM PUBLIC`), Datenbank-`CONNECT` nur für eigene Rollen.
- API-Key-Nutzung wird gedrosselt geschrieben (kein Write pro Request).
