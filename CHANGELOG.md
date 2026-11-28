# Changelog

Alle nennenswerten Änderungen werden hier dokumentiert. Format: [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), Versionierung: [SemVer](https://semver.org/lang/de/).

## [Unreleased]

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
- **SDK** `@lorzsaas/sdk`: Auth, Mandanten, Query-Builder, RPC, typisierte Fehler; Cookie- und Token-Modus; Schutz gegen API-Keys im Browser.
- **Docker**: Multi-Stage-Image ohne `node_modules`, non-root, read-only, Healthcheck; Compose-Installation mit Secret-Generator.
- **CI/CD**: Lint, Typen, Grenzen, Tests gegen PostgreSQL, Bundle-Build, `pnpm audit`, gitleaks, zizmor, Multi-Arch-Build; Release nach GHCR mit SBOM und Provenance; Dependabot.
- **Benchmarks** für 100k/1M/10M Datensätze und 10/100/1000 VUs; Dokumentation (Analyse, OSS-Bewertung, Threat Model, Roadmap, ADRs, FridgeOS-Migrationsplan, Fehlercodes, Betrieb).

### Sicherheit

- Funktionen sind standardmäßig nicht ausführbar (`REVOKE EXECUTE FROM PUBLIC`), Datenbank-`CONNECT` nur für eigene Rollen.
- API-Key-Nutzung wird gedrosselt geschrieben (kein Write pro Request).
