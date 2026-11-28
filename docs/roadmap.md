# Roadmap (priorisiert)

Priorisierung nach **Nutzen für das Referenzprojekt FridgeOS** × Risiko × Aufwand. Jede Stufe wird nur als fertig ausgeliefert, wenn sie die Definition of Done erfüllt (Tests, Doku, CHANGELOG, Sicherheitsprüfung). Nicht fertige Module werden nicht als Platzhalter ausgeliefert.

## ✅ 0.1 – Core & MVP (dieser Stand)

Monorepo mit erzwungenen Grenzen · Konfiguration · Rollenmodell/Bootstrap/Migrationen · Better Auth (E-Mail/Passwort, Verifizierung, Reset, 2FA, Passkeys serverseitig, Google, Bann, Bearer, Sperre, Passwortregeln) · Mandanten/Rollen/Einladungen/API- & Geräteschlüssel/Eigentümerwechsel · RLS · Audit (partitioniert) · Mail (SMTP, DE/EN) · Jobs (pg-boss) · Data API (Allowlist, PostgREST-Syntax, Embeddings, Upsert, Cursor, RPC) · Supabase-Kompatibilität (`/auth/v1`, `/rest/v1`, `auth.uid()`) · DSGVO-Export/Löschung · Admin-Dashboard · SDK · Docker/Compose · CI/Release · Benchmarks

## 0.2 – FridgeOS-Lücken schließen (höchste Priorität)

1. **Storage-Modul** (lokal + S3-kompatibel; private Buckets, signierte URLs, MIME-/Größenprüfung, Pfad-Normalisierung, Quotas) und `/storage/v1/object`-Kompatibilität – FridgeOS lädt Bon- und Kamerabilder hoch.
2. **Functions-Modul** – registrierte TypeScript-Handler (HTTP, Webhook, Cron, Event) mit Zod-Validierung, Timeouts, Rate-Limits, Secret-Zugriff; `/functions/v1/<name>`-Kompatibilität. Ziel: die 13 FridgeOS-Edge-Functions als Module.
3. **Secrets/Vault** – Envelope-Verschlüsselung (AES-256-GCM), Master-Key nur aus Env/Docker-Secret, Versionierung, Rotation, BYOK pro Mandant, Audit; SQL-Kompatibilitätsview für `vault.decrypted_secrets` nur für die Service-Rolle.
4. **Cron-Kompatibilität** – `cron.schedule`-Aufgaben als pg-boss-Schedules.
5. **Supabase-Migrator** (Analyse read-only → Bericht; dann Schema/Daten/Benutzer inkl. bcrypt-Hashes) – Grundlage: [FridgeOS-Migrationsplan](fridgeos-migration.md).
6. Admin: 2FA-Pflicht für Plattform-Admins, Passkey-Registrierung im UI.

## 0.3 – SaaS-Funktionalität

Billing-Kern (provider-neutral, Capability-Matrix, Webhook-Inbox mit Signaturprüfung, Idempotenz, Replay-Schutz, DLQ, Reconciliation) mit **Paddle** als erstem Adapter → Entitlements (Feature-Flags, Hard/Soft Limits, Zähler, Credits, Overrides, Kulanzzeiträume) → Stripe-Adapter → Mail-Queue für nicht-sensible Mails.

## 0.4 – Backend-Plattform

Realtime (SSE zuerst; LISTEN/NOTIFY nur als Wake-up über eine dedizierte Verbindung; persistente Outbox als Wahrheitsquelle) · React-Hooks im SDK · Admin-Bereiche Datenbank, Storage, Functions, E-Mail, Secrets.

## 0.5 – Betrieb

Backups (pg_dump verschlüsselt, Storage-Snapshot mit Konsistenzmarke, externe Ziele, Restore-Test im Job), PITR-Doku, MCP-Server (read-only Standard, Bestätigung + Audit für Schreibaktionen), erweitertes Monitoring (Prometheus-Endpunkt optional), Setup-Assistent für SMTP/Domain.

## 1.0 – Stabilisierung

Vollständige Security-Review (extern), Last- und Restore-Tests auf ARM64 (Oracle Ampere A1), stabile API (v1) mit Deprecation-Policy, Dokumentationsportal.

## Bekannte technische Schulden

- Durchsatz pro Prozess ist CPU-gebunden (~1,5–2,2k req/s Datenabfragen auf 4 vCPU inkl. DB). Mögliche Optimierung: kurzlebiger In-Memory-Cache für API-Key-Auflösung (spart eine Transaktion pro Request) – Abwägung gegen Widerrufslatenz.
- Mail-Versand erfolgt synchron mit Retries (bewusst: keine Reset-Links in der Queue-Tabelle).
