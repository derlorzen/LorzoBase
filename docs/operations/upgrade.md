# Updates

## Allgemein

1. **Backup**: `lorz backup:create` (oder Admin → System → Datenbank-Backups), bei eigenem PostgreSQL zusätzlich `pg_dump -Fc`.
2. **CHANGELOG lesen**, vor allem die Abschnitte _Geändert_ und _Behoben_.
3. Image-Tag erhöhen (`LORZ_IMAGE=ghcr.io/derlorzen/lorzobase:<version>` in `.env`) und `docker compose pull && docker compose up -d`.
4. Beim Start laufen Bootstrap (bei `LORZ_DB_AUTO_BOOTSTRAP=true`, Standard in Docker Compose) und Migrationen genau einmal. `lorz db:status` zeigt den Stand.

Ein älteres Image verweigert den Start, wenn die Datenbank neuere Migrationen enthält. Ein Rollback gelingt deshalb nur zusammen mit dem Backup vom Update-Zeitpunkt ([Deployment](deployment.md#updates-und-rollback)).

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
