# Updates

## Allgemein

1. **Backup**: `lorz backup:create` (oder Admin → System → Datenbank-Backups), bei eigenem PostgreSQL zusätzlich `pg_dump -Fc`.
2. **CHANGELOG lesen**, vor allem die Abschnitte _Geändert_ und _Behoben_.
3. Image-Tag erhöhen (`LORZ_IMAGE=ghcr.io/derlorzen/lorzobase:<version>` in `.env`) und `docker compose pull && docker compose up -d`.
4. Beim Start laufen Bootstrap (bei `LORZ_DB_AUTO_BOOTSTRAP=true`, Standard in Docker Compose) und Migrationen genau einmal. `lorz db:status` zeigt den Stand.

Ein älteres Image verweigert den Start, wenn die Datenbank neuere Migrationen enthält. Ein Rollback gelingt deshalb nur zusammen mit dem Backup vom Update-Zeitpunkt ([Deployment](deployment.md#updates-und-rollback)).

## 0.7.2 → nächste Version (noch nicht veröffentlicht)

| Punkt                | Was tun                                                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Image auf Debian** | Bei Docker Compose und Coolify nichts. Eigene Images mit `FROM ghcr.io/derlorzen/lorzobase` installieren Pakete jetzt mit `apt-get` statt `apk`. Wer den Startbefehl überschreibt, ergänzt `--max-semi-space-size=16`. |
| **Speicher**         | Die App braucht im Leerlauf etwa 20 MiB und unter Last etwa 50 MiB mehr. Das Limit von 384 MB in der Compose-Datei reicht weiterhin.                                                                                   |
| **PostgreSQL**       | `postgres:17-alpine` beibehalten. Ein Wechsel des Datenbank-Images auf Debian ändert die Textsortierung und kann Indizes beschädigen.                                                                                  |

Keine neuen Migrationen.

## 0.7.1 → 0.7.2

| Punkt                        | Was tun                                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`COMPAT_REDIRECT_URLS`**   | Einträge prüfen. Verglichen wird die geparste Adresse: `*` im Host steht für genau einen Namensteil, `**` für beliebig viele. Ein Eintrag ohne Pfad (`https://app.example.com`) erlaubt nur die Startseite; für alles darunter `https://app.example.com/**`. |
| **Offene Bestätigungsmails** | Links aus Registrierungsmails, die vor dem Update verschickt wurden, bestätigen die Adresse noch, melden aber nicht mehr automatisch an (`otp_expired`). Betroffene melden sich normal an.                                                                   |
| **Service-Key**              | Skripte, die mit `auth.admin.*` Passwort, E-Mail oder Sperre eines Plattform-Admins ändern, bekommen `403 user_is_platform_admin`. Plattform-Admins im Admin-Bereich verwalten.                                                                              |
| **MCP-Tokens**               | Auch Tokens ohne Einzelrechte brauchen für jede Aktion die Freigabe unter **Admin → KI-Zugang (MCP)**. Dafür muss beim Admin 2FA aktiv sein. Lesezugriffe sind unverändert.                                                                                  |
| **Hinweis-Mails**            | Benutzer bekommen eine Mail, wenn ihr Passwort oder ihre E-Mail-Adresse geändert wurde.                                                                                                                                                                      |

Neue Migration nur mit dem Modul `supabase-db`: `supabase-db/0008` (Registrierungsdaten nach Benutzer-ID).

## 0.7 → 0.7.1

| Punkt          | Was tun                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Backups**    | Direkt nach dem Update `lorz backup:create` ausführen. Damit bekommen auch vorhandene Backups ihre Wiederherstellungsdatei. Ohne sie lassen sich verschlüsselte Backups nach Verlust der Datenbank nicht öffnen.                                 |
| **2FA**        | Konten mit TOTP bekommen per Mail-Link oder Mail-Code keine Sitzung mehr, sondern die 2FA-Abfrage bzw. `mfa_verification_required` ([Auth](../modules/auth.md)). Apps mit supabase-js sollten diesen Fehlercode anzeigen.                        |
| **Rate-Limit** | `RATE_LIMIT_PER_MINUTE` gilt jetzt auch für Edge Functions, abgelehnte Zugangsdaten und unbekannte Pfade. Bei viel Webhook-Verkehr von einer Adresse den Wert prüfen und `TRUST_PROXY` richtig setzen. Aufrufe mit Service-Key sind ausgenommen. |
| **`DB_SSL`**   | Gilt jetzt für alle Verbindungen. Bei `verify-full` mit privater CA `NODE_EXTRA_CA_CERTS` setzen.                                                                                                                                                |

## Kommende MCP-Erweiterung (noch nicht veröffentlicht)

Vor einem Update ein verifiziertes Backup erstellen. Bei aktiviertem MCP werden neue additive Migrationen für Registry, Bestätigungen und Migrationsherkunft installiert. Legacy-Tokens erhalten keine neuen privilegierten Rechte; neue granulare Schreibrechte benötigen MFA, Ablaufdatum und Browser-Freigabe. Die persistente Registry bleibt nach Dateiänderungen maßgeblich; `baselineChanged` meldet Abweichungen. Die Inspektionsrolle verliert versehentlich gewährte Rechte auf Vault, net und cron. Bestehende Anwendungsrollen bleiben unverändert. Kein Downgrade auf ein Image ohne diese Migrationen ohne vorherige Wiederherstellung des Update-Backups.

## 0.5 → 0.6

Ohne das neue Modul `supabase-db` ändert sich an Datenbank und Betrieb nichts: keine neuen Migrationen, keine neuen Prozesse. Diese Punkte betreffen die Supabase-Kompatibilität (`/auth/v1`, supabase-js):

| Punkt                                                          | Was tun                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mail-Links von supabase-js führen in die App**               | Passwort-Reset und Registrierungsbestätigung über `/auth/v1` enden jetzt wie bei Supabase auf `redirectTo` bzw. der Site URL – mit Sitzung, supabase-js meldet `PASSWORD_RECOVERY`. Bisher führte der Reset-Link fest auf `<PUBLIC_URL>/reset-password`. `COMPAT_SITE_URL` setzen, wenn die App nicht unter dem ersten Eintrag von `CORS_ORIGINS` läuft; zusätzliche Ziele (z. B. App-Schemas) in `COMPAT_REDIRECT_URLS`. Die Abläufe unter `/api/auth` sind unverändert. |
| **`updateUser({ password })` beendet andere Sitzungen**        | Die aktuelle Sitzung bleibt; andere Geräte melden sich mit dem neuen Passwort an.                                                                                                                                                                                                                                                                                                                                                                                         |
| **Modul `supabase-db`** (nur für umgezogene Supabase-Projekte) | Aktivieren mit `LORZ_MODULES=…,supabase-db`. Legt die Schemas `net`, `cron`, `vault`, `storage` und Spalten in `auth.users` an (Migrationen `supabase-db/0001`–`0007`; `0007` erst, wenn auch Storage aktiv ist). Der Umzug selbst: `lorz supabase:migrate` ([Doku](../modules/supabase-migrator.md)).                                                                                                                                                                    |
| **Image wird größer**                                          | Deno 2.9 für Supabase Edge Functions ist enthalten (amd64 und arm64). Es startet nur, wenn `LORZ_EDGE_FUNCTIONS_DIR` gesetzt ist und eine Funktion aufgerufen wird.                                                                                                                                                                                                                                                                                                       |

Alle neuen Variablen mit Standardwerten: [Konfiguration](../reference/configuration.md).

## 0.3 → 0.5

0.5.0 enthält die Roadmap-Stufen 0.4 (Komfort) und 0.5 (Betrieb). Es gibt keine Änderungen, die bestehende Clients brechen. Diese Punkte bitte prüfen:

| Punkt                                                                              | Was tun                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Neue Datenbankrolle `<prefix>_inspect`** für die Datenbank-Ansicht               | Docker Compose: nichts, der Bootstrap beim Start legt sie an. Mit `LORZ_DB_AUTO_BOOTSTRAP=false` (eigener PostgreSQL-Server) einmal `lorz db:bootstrap` mit einem Konto mit `CREATEROLE` ausführen. Alternativ `DATABASE_INSPECT_URL` setzen. Fehlt die Rolle, zeigt die Datenbank-Ansicht nur die Struktur und einen Hinweis; Tabellendaten und SQL-Editor sind dann aus, alles andere läuft weiter. |
| **Modul `migration` ist jetzt opt-in**                                             | Es war entgegen der Doku standardmäßig aktiv. Wer den Supabase-Migrations-Assistenten im Admin braucht, setzt `LORZ_MODULES=…,migration`. Ebenso `mcp` für den [MCP-Server](../modules/mcp.md).                                                                                                                                                                                                       |
| **Docker Compose liest `.env` vollständig**                                        | Bisher kamen nur die in `docker-compose.yml` aufgeführten Variablen im Container an; z. B. `BACKUP_CRON` aus `.env` wirkte nicht. Jetzt gilt jede Variable aus `.env`. Vorher prüfen, ob dort Werte stehen, die nicht wirken sollen.                                                                                                                                                                  |
| **Backups sichern jetzt auch Dateien** (`BACKUP_FILES=true`)                       | Der Backup-Speicher braucht zusätzlich Platz für eine Kopie aller Storage-Dateien (inkrementell, jede Datei nur einmal). Abschalten mit `BACKUP_FILES=false`. Backup-Speicher und Storage auf getrennte Systeme legen.                                                                                                                                                                                |
| **Gelöschte Dateien bleiben eine Stunde liegen** (`STORAGE_GC_GRACE_SECONDS=3600`) | Konsistenzfenster für Backups; `0` stellt das alte Verhalten her.                                                                                                                                                                                                                                                                                                                                     |
| **Restore-Test**                                                                   | Optional `BACKUP_RESTORE_TEST_CRON=30 4 * * 0`. Der `DATABASE_URL`-Benutzer braucht dafür `CREATEDB` (in Docker Compose vorhanden).                                                                                                                                                                                                                                                                   |
| **Tabelleneditor im Admin** (Standard an)                                          | Schemaänderungen durch Plattform-Admins laufen als Migrationen des Moduls `studio`. Wer Schemas nur über Dateien pflegt: `ADMIN_DATABASE_EDIT=false`, oder Änderungen mit `lorz db:diff --write <name>` ins Projekt übernehmen.                                                                                                                                                                       |
| **Bildtransformationen** (Standard an)                                             | Brauchen sharp; im offiziellen Image enthalten (amd64 und arm64). Bei eigenem Build ohne sharp: `STORAGE_IMAGE_TRANSFORM=false`.                                                                                                                                                                                                                                                                      |
| **WebSockets** unter `/api/v1/realtime/ws` und `/realtime/v1/websocket`            | Der Reverse Proxy muss `Upgrade`-Header durchreichen (Caddy, Traefik und Coolify tun das von selbst; nginx: `proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`). Offene Räume abschalten: `REALTIME_OPEN_CHANNELS=false`.                                                                                                                                               |

Neue Migrationen: `backups/0002` (Konsistenz, Dateien, Restore-Test), `functions/0002` (Aufrufprotokoll) und – nur mit dem Modul `mcp` – `mcp/0001` (Tokens). Sie legen Tabellen, Spalten und Indizes an (`functions/0002` erweitert außerdem die erlaubten Auslöser um `manual`) und laufen automatisch. Die Tabelle `lorz_meta.studio_migrations` legt der Migrations-Runner selbst an.

Alle neuen Variablen mit Standardwerten: [Konfiguration](../reference/configuration.md).

## 0.2 → 0.3

Siehe [CHANGELOG](../../CHANGELOG.md#030--2026-11-28). Ohne besondere Schritte; neue Funktionen sind standardmäßig aus.

## 0.6 → 0.7

Back up the instance and verify the backup before upgrading. Existing tokens retain their legacy permissions; they do not receive new write scopes automatically. Enable `mcp` and run the normal versioned database migrations using the supported migration command or automatic migration at startup. No destructive data migration is needed. Opt in separately to `MCP_OAUTH_ENABLED`, `MCP_CONFIG_MANAGEMENT_ENABLED`, `MCP_FUNCTION_DEPLOYMENT_ENABLED`, and a dedicated `MCP_SQL_MIGRATION_URL` only after reviewing [MCP security and operational limits](../modules/mcp.md). For OAuth use HTTPS and exact registered redirects. Config changes and native function deployments require coordinated restarts. Roll back application images only after evaluating database schema compatibility; never overwrite live data with an automatic restore.
