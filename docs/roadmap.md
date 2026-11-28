# Roadmap (priorisiert)

Priorisierung nach **Nutzen für LorzoBase als eigenständige Plattform** × Risiko × Aufwand. FridgeOS dient als Referenz- und Testprojekt; Migrationen von Supabase sind ein Nebenschauplatz. Jede Stufe wird nur als fertig ausgeliefert, wenn sie die Definition of Done erfüllt (Tests, Doku, CHANGELOG, Sicherheitsprüfung). Nicht fertige Module werden nicht als Platzhalter ausgeliefert.

## ✅ 0.1 – Core & MVP

Monorepo mit erzwungenen Grenzen · Konfiguration · Rollenmodell/Bootstrap/Migrationen · Better Auth (E-Mail/Passwort, Verifizierung, Reset, 2FA, Passkeys serverseitig, Google, Bann, Bearer, Sperre, Passwortregeln) · Mandanten/Rollen/Einladungen/API- & Geräteschlüssel/Eigentümerwechsel · RLS · Audit (partitioniert) · Mail (SMTP, DE/EN) · Jobs (pg-boss) · Data API (Allowlist, PostgREST-Syntax, Embeddings, Upsert, Cursor, RPC) · Supabase-Kompatibilität (`/auth/v1`, `/rest/v1`, `auth.uid()`) · DSGVO-Export/Löschung · Admin-Dashboard · SDK · Docker/Compose · CI/Release · Benchmarks

## ✅ 0.2 – Plattform-Module

Storage (lokal, S3, FTP/FTPS, SFTP) · Secrets/Vault · Functions (HTTP, Webhook, Cron, Hintergrund, Events) · Realtime (SSE + Outbox) · Supabase-Kompatibilität für `/storage/v1` und `/functions/v1` · Admin-Seiten · SDK.

## ✅ 0.3 – Projekte, CLI, supabase-js, Migration, Betrieb (veröffentlicht 28.11.2026)

Enthält auch die ursprünglich für 0.4 geplanten Punkte (Metriken, Backups, Auth-Erweiterungen) sowie geführte Einrichtung und überarbeitete Admin-Oberfläche. Erledigt: Projektordner und Anwendungsmodule, CLI (`init`, `migration:new`, `db:*`, `gen:types`), Kompatibilität mit dem offiziellen `supabase-js`. Offen in dieser Stufe:

1. ~~Supabase-Migrator~~ erledigt ([Doku](modules/supabase-migrator.md)): optionales CLI-Werkzeug für den einmaligen Umzug (Analyse, Grants, Cron, Benutzer, Daten, Dateien, Secrets, Runbook).
2. ~~Admin: 2FA-Pflicht für Plattform-Admins, Passkey-Registrierung im UI~~ erledigt.
3. Nur bei Bedarf (Migrationsthema, kein Kern): Kompatibilitätssicht `vault.decrypted_secrets`, `cron.schedule`-Übersetzung, Port der FridgeOS-Edge-Functions (erst nach Freigabe für FridgeOS).

## Später / optional

- **Billing und Entitlements** (Paddle, Stripe) als **optionales Zusatzpaket**, nicht im Kern. Supabase selbst enthält kein Billing.
- **Datenbank-Ansicht im Admin** (Tabellen, Daten, Policies, SQL-Editor nur lesend); Kandidat für die Introspektion: `@supabase/postgres-meta`.
- `db diff` (Kandidat `@pgkit/migra`, Wartungszustand prüfen).

## ✅ Betrieb und Auth-Erweiterungen (in 0.3 enthalten)

Erledigt: `/metrics` für Prometheus ([Doku](operations/monitoring.md)), Magic Link, E-Mail-OTP, anonyme Anmeldung, generische OIDC/OAuth-Anbieter ([Doku](modules/auth.md)). Backups und Restore ([Doku](operations/backups.md)), Anfrageprotokoll im Admin.

## (vormals 0.4) SaaS-Funktionalität – als optionales Paket

Billing-Kern (provider-neutral, Capability-Matrix, Webhook-Inbox mit Signaturprüfung, Idempotenz, Replay-Schutz, DLQ, Reconciliation) mit **Paddle** als erstem Adapter → Entitlements (Feature-Flags, Hard/Soft Limits, Zähler, Credits, Overrides, Kulanzzeiträume) → Stripe-Adapter → Mail-Queue für nicht-sensible Mails.

## 0.4 – Komfort (nächste Stufe)

Datenbank-Ansicht im Admin (lesend) · E-Mail-Bereich im Admin · React-Hooks im SDK · WebSockets/Presence (bei Bedarf) · Bildtransformationen (optional) · `db diff`.

## 0.5 – Betrieb

Storage-Snapshot mit Konsistenzmarke, automatischer Restore-Test im Job, PITR-Doku (pgBackRest/WAL-G), MCP-Server (read-only Standard, Bestätigung + Audit für Schreibaktionen), Assistent für SMTP/Domain im Admin.

## 1.0 – Stabilisierung

Vollständige Security-Review (extern), Last- und Restore-Tests auf ARM64 (Oracle Ampere A1), stabile API (v1) mit Deprecation-Policy, Dokumentationsportal.

## Bekannte technische Schulden

- Durchsatz pro Prozess ist CPU-gebunden (~1,5–2,2k req/s Datenabfragen auf 4 vCPU inkl. DB). Mögliche Optimierung: kurzlebiger In-Memory-Cache für API-Key-Auflösung (spart eine Transaktion pro Request) – Abwägung gegen Widerrufslatenz.
- Mail-Versand erfolgt synchron mit Retries (bewusst: keine Reset-Links in der Queue-Tabelle).
