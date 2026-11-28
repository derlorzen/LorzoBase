# Roadmap (priorisiert)

Priorisierung nach **Nutzen für das Referenzprojekt FridgeOS** × Risiko × Aufwand. Jede Stufe wird nur als fertig ausgeliefert, wenn sie die Definition of Done erfüllt (Tests, Doku, CHANGELOG, Sicherheitsprüfung). Nicht fertige Module werden nicht als Platzhalter ausgeliefert.

## ✅ 0.1 – Core & MVP (dieser Stand)

Monorepo mit erzwungenen Grenzen · Konfiguration · Rollenmodell/Bootstrap/Migrationen · Better Auth (E-Mail/Passwort, Verifizierung, Reset, 2FA, Passkeys serverseitig, Google, Bann, Bearer, Sperre, Passwortregeln) · Mandanten/Rollen/Einladungen/API- & Geräteschlüssel/Eigentümerwechsel · RLS · Audit (partitioniert) · Mail (SMTP, DE/EN) · Jobs (pg-boss) · Data API (Allowlist, PostgREST-Syntax, Embeddings, Upsert, Cursor, RPC) · Supabase-Kompatibilität (`/auth/v1`, `/rest/v1`, `auth.uid()`) · DSGVO-Export/Löschung · Admin-Dashboard · SDK · Docker/Compose · CI/Release · Benchmarks

## ✅ 0.2 – Plattform-Module (dieser Stand)

Storage (lokal, S3, FTP/FTPS, SFTP) · Secrets/Vault · Functions (HTTP, Webhook, Cron, Hintergrund, Events) · Realtime (SSE + Outbox) · Supabase-Kompatibilität für `/storage/v1` und `/functions/v1` · Admin-Seiten · SDK.

## 0.3 – FridgeOS-Migration (höchste Priorität)

1. **Supabase-Migrator**: zuerst read-only Analyse mit Bericht; danach Schema, Grants, Daten, Benutzer inkl. bcrypt-Hashes, Storage-Objekte und Vault-Secrets; wiederaufnehmbar, mit Prüfsummen. Grundlage: [FridgeOS-Migrationsplan](fridgeos-migration.md).
2. Kompatibilitätssicht `vault.decrypted_secrets` (nur Service-Rolle) und `cron.schedule`-Übersetzung.
3. Port der 13 FridgeOS-Edge-Functions als Beispiel- und Vertragstests.
4. Admin: 2FA-Pflicht für Plattform-Admins, Passkey-Registrierung im UI.

## 0.4 – SaaS-Funktionalität

Billing-Kern (provider-neutral, Capability-Matrix, Webhook-Inbox mit Signaturprüfung, Idempotenz, Replay-Schutz, DLQ, Reconciliation) mit **Paddle** als erstem Adapter → Entitlements (Feature-Flags, Hard/Soft Limits, Zähler, Credits, Overrides, Kulanzzeiträume) → Stripe-Adapter → Mail-Queue für nicht-sensible Mails.

## 0.5 – Komfort

React-Hooks im SDK · WebSockets/Presence (bei Bedarf) · Admin-Bereiche Datenbank und E-Mail · Bildtransformationen (optional).

## 0.6 – Betrieb

Backups (pg_dump verschlüsselt, Storage-Snapshot mit Konsistenzmarke, externe Ziele, Restore-Test im Job), PITR-Doku, MCP-Server (read-only Standard, Bestätigung + Audit für Schreibaktionen), erweitertes Monitoring (Prometheus-Endpunkt optional), Setup-Assistent für SMTP/Domain.

## 1.0 – Stabilisierung

Vollständige Security-Review (extern), Last- und Restore-Tests auf ARM64 (Oracle Ampere A1), stabile API (v1) mit Deprecation-Policy, Dokumentationsportal.

## Bekannte technische Schulden

- Durchsatz pro Prozess ist CPU-gebunden (~1,5–2,2k req/s Datenabfragen auf 4 vCPU inkl. DB). Mögliche Optimierung: kurzlebiger In-Memory-Cache für API-Key-Auflösung (spart eine Transaktion pro Request) – Abwägung gegen Widerrufslatenz.
- Mail-Versand erfolgt synchron mit Retries (bewusst: keine Reset-Links in der Queue-Tabelle).
