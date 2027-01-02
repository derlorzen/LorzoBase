# Dokumentation

[API v1 und Abkündigungen](api/stability.md) · [Migration vorab prüfen](migration-check.md) · [Wiederherstellung testen](operations/recovery.md)

[English quickstart](quickstart.md) · [Client compatibility](compatibility.md) · [React demo](../examples/clubs/README.md)

**Neu hier?** → [Erste Schritte](getting-started.md): Installation, erste Tabelle, Client, Checkliste für den Livegang.

## Module

| Thema                                                               | Inhalt                                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Auth](modules/auth.md)                                             | E-Mail/Passwort, 2FA, Passkeys, Google/OIDC, Magic Link, Code, Gäste    |
| [Mandanten, Rollen, Rechte](modules/tenants.md)                     | Mandanten, Einladungen, Rollen, API-Schlüssel, RLS-Hilfsfunktionen      |
| [Data API](modules/data-api.md)                                     | Freigaben, Filter- und Abfragesyntax, Schreiben, RPC                    |
| [Storage](modules/storage.md)                                       | Buckets, Treiber, signierte Links, tus-Uploads, Bildtransformationen    |
| [Realtime](modules/realtime.md)                                     | SSE mit Outbox, WebSockets mit Broadcast und Presence                   |
| [Functions](modules/functions.md)                                   | HTTP, Webhooks, Cron, Hintergrund, Events, Aufrufprotokoll              |
| [Secrets](modules/secrets.md)                                       | Verschlüsselter Vault, Rotation, BYOK                                   |
| [E-Mail](modules/mail.md)                                           | SMTP, Vorlagen, Zustellprotokoll, Einrichtungsassistent, DNS-Prüfung    |
| [Datenbank-Ansicht und Tabelleneditor](modules/database-browser.md) | Schema, Daten, lesendes SQL, Tabellen und Zeilen bearbeiten             |
| [Projekte und CLI](modules/projects-cli.md)                         | Projektordner, Anwendungsmodule, `lorz`-Befehle, `db:diff`, supabase-js |
| [React-Hooks](modules/react.md)                                     | `@lorzobase/react`                                                      |
| [Push und App-Mails](modules/notify.md)                             | Web Push und eigene Mails aus SQL, mit Warteschlange (opt-in)           |
| [MCP-Server](modules/mcp.md)                                        | Zugriff für KI-Assistenten (opt-in)                                     |
| [Supabase-Migrator](modules/supabase-migrator.md)                   | Einmaliger Umzug von Supabase (opt-in)                                  |

## Betrieb

- [Deployment](operations/deployment.md): Docker Compose, Einrichtung, Reverse Proxy, Coolify, Skalierung
- [Updates](operations/upgrade.md): Ablauf und Hinweise pro Version
- [Backups und Restore-Test](operations/backups.md) · [Point-in-Time-Recovery](operations/pitr.md)
- [Monitoring](operations/monitoring.md): Health-Checks, Prometheus
- [Konfiguration](reference/configuration.md): alle Umgebungsvariablen (generiert)

## Referenz und Hintergrund

- [Fehlercodes](api/error-codes.md) · OpenAPI unter `GET /api/openapi.json`
- [Threat Model](security/threat-model.md) · [SECURITY.md](../SECURITY.md)
- [Architektur-Analyse](architecture/analysis.md) · [Open-Source-Komponenten](architecture/open-source-components.md) · [ADRs](adr)
- [Roadmap](roadmap.md) · [CHANGELOG](../CHANGELOG.md)
