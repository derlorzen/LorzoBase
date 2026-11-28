# Architektur- und Technologieanalyse

Stand: 0.1.0 (November 2026)

## 1. Ausgangslage und Ziel

LorzoBase ist ein selbst hostbares Backend-Framework für SaaS-Anwendungen. Es soll die Supabase-Funktionen ersetzen, die reale Projekte wie FridgeOS tatsächlich nutzen, und dabei nur einen Bruchteil der Ressourcen benötigen. Eine Supabase-Installation besteht aus rund 10–13 Containern: Postgres, GoTrue, PostgREST, Realtime (Elixir), Storage, Kong, Studio, Meta, Edge Runtime (Deno), Analytics/Logflare, Vector, Supavisor und ImgProxy. Selbst minimal braucht sie mehrere GB RAM.

LorzoBase reduziert das auf **einen Node.js-Prozess plus PostgreSQL**.

| Kriterium                       | Supabase self-hosted    | LorzoBase 0.1 (gemessen)                           |
| ------------------------------- | ----------------------- | -------------------------------------------------- |
| Container (Minimalbetrieb)      | ~10–13                  | 2 (App + Postgres)                                 |
| RAM App-Schicht im Leerlauf     | mehrere GB gesamt       | 93–113 MB RSS (Bundle), ~40 MiB Container-Speicher |
| Startzeit                       | Minuten                 | ~0,4–0,6 s inkl. Migrationsprüfung                 |
| Laufzeitabhängigkeiten im Image | viele Sprachen/Runtimes | eine JS-Datei-Sammlung, kein `node_modules`        |

## 2. Architekturentscheidung: modularer Monolith

```text
             ┌──────────────────── LorzoBaseProzess (Fastify) ─────────────────────┐
 HTTP ──────►│ Security-Header · CORS · Rate-Limit · Principal-Auflösung · CSRF     │
             │   │                                                                 │
             │   ├── /api/auth/*        Better Auth (Session, 2FA, Passkey, OAuth)   │
             │   ├── /api/v1/tenants…   Mandanten, Rollen, Einladungen, API-Keys    │
             │   ├── /api/v1/data|rpc   Data API (Allowlist, PostgREST-Syntax)      │
             │   ├── /auth/v1, /rest/v1 Supabase-Kompatibilität                     │
             │   ├── /api/v1/admin/*    Plattform-Administration                    │
             │   └── /admin             Admin-SPA (statisch)                        │
             │ Jobs (pg-boss)  ·  Mail  ·  Audit  ·  Event-Bus                      │
             └───────┬──────────────┬───────────────┬──────────────────────────────┘
                     │ api-Pool     │ auth-Pool     │ service-Pool
             ┌───────▼──────────────▼───────────────▼───────┐
             │ PostgreSQL: RLS · Rollen · pg-boss · Audit    │
             └───────────────────────────────────────────────┘
```

- **Ein Prozess, klare Modulgrenzen.** Jedes Modul ist ein eigenes pnpm-Paket mit öffentlicher API (`src/index.ts`). `dependency-cruiser` erzwingt in der CI Folgendes: keine Zyklen, keine Deep-Imports, keine Imports aus `apps/`, `core`/`config` bleiben Blätter, und das SDK bleibt serverfrei. Siehe [ADR 0003](../adr/0003-modular-monolith-boundaries.md).
- **Module sind abschaltbar** (`LORZ_MODULES`). Deaktivierte Module registrieren keine Routen und keine Migrationen.
- **Auslagerbarkeit.** `LORZ_MODE=api|worker|all` trennt API- und Worker-Prozesse ohne Codeänderung. Module kommunizieren über Pakete und Datenbank, nicht über globale Zustände. Das ist die Voraussetzung, um sie später als eigene Services zu betreiben.

## 3. Technologie-Stack – Bewertung

| Komponente                     | Entscheidung                      | Begründung / Abweichung                                                                                                                                                                                                                                                                                   |
| ------------------------------ | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js 22 LTS                 | übernommen                        | ARM64/AMD64; natives `fetch`; LTS bis 2027                                                                                                                                                                                                                                                                |
| TypeScript (strict)            | **6.0** statt 7.0                 | TS 7 (Go-Port) ist erst seit Kurzem stabil; Werkzeugkette (tsx/esbuild/Vite) ist gegen 6.x erprobt. Wechsel nach Stabilisierung.                                                                                                                                                                          |
| Fastify 5                      | übernommen                        | geringster Overhead unter den etablierten Node-Frameworks, Plugin-Kapselung passt zu Modulen                                                                                                                                                                                                              |
| PostgreSQL ≥ 15                | übernommen                        | `unique nulls not distinct`, RLS, LISTEN/NOTIFY; getestet mit 16, Compose nutzt 17                                                                                                                                                                                                                        |
| Drizzle + natives SQL          | **SQL-first**                     | Migrationen sind reines SQL (RLS, Policies, Funktionen und Grants sind in Drizzle-Kit nicht sauber abbildbar). Kernmodule nutzen parametrisiertes SQL. `drizzleFor(client)` stellt Drizzle für Anwendungsmodule bereit – RLS-Kontext inklusive. [ADR 0005](../adr/0005-sql-first-migrations.md)           |
| Better Auth                    | übernommen                        | Self-hosted, MIT, Plugins für 2FA, Passkeys, Admin/Bann, Bearer, OAuth. **Telemetry wird hart deaktiviert.** Mandanten werden _nicht_ über das Organization-Plugin, sondern über eigene Tabellen modelliert, damit RLS vollständig unter eigener Kontrolle bleibt. [ADR 0002](../adr/0002-better-auth.md) |
| pg-boss                        | übernommen                        | Queue in PostgreSQL, kein Redis. LISTEN/NOTIFY-Wakeup plus 30 s Fallback-Polling für geringe Leerlauflast                                                                                                                                                                                                 |
| Zod 4                          | übernommen                        | Validierung + `z.toJSONSchema` → OpenAPI via `fastify-type-provider-zod`                                                                                                                                                                                                                                  |
| React 19 + Vite 8 + Tailwind 4 | übernommen                        | Admin-SPA, 81 KB gzip                                                                                                                                                                                                                                                                                     |
| shadcn/ui                      | **Konvention statt Abhängigkeit** | Komponenten im shadcn-Stil (Tokens, Varianten), aber ohne Radix: Dialoge nutzen natives `<dialog>` (barrierefrei, keine Zusatzpakete).                                                                                                                                                                    |
| Biome                          | **statt ESLint+Prettier**         | ein Werkzeug, eine Abhängigkeit, ~100× schneller                                                                                                                                                                                                                                                          |
| esbuild-Bundle                 | ergänzt                           | Produktionsimage ohne `node_modules` und ohne Transpiler zur Laufzeit → weniger RAM, schneller Start, kleinere Angriffsfläche                                                                                                                                                                             |
| Vitest + Playwright            | übernommen                        | Integrationstests laufen gegen echtes PostgreSQL (keine Mocks)                                                                                                                                                                                                                                            |
| PostgREST                      | **nicht als Pflichtmodul**        | siehe Abschnitt 5                                                                                                                                                                                                                                                                                         |

## 4. Datenbank-Rollenmodell und Mandantenisolation

Zentrale Sicherheitsentscheidung ([ADR 0004](../adr/0004-database-roles-and-rls.md)):

| Rolle                                   | Login | Rechte                                                                                                |
| --------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------- |
| `<prefix>_owner`                        | nein  | besitzt alle Objekte; Migrationen laufen per `SET ROLE` als Owner, nie als Superuser                  |
| `<prefix>_api`                          | ja    | **NOINHERIT**, keinerlei Tabellenrechte; darf nur pro Transaktion `SET LOCAL ROLE anon/authenticated` |
| `<prefix>_auth`                         | ja    | DML ausschließlich im Schema `auth` (Better Auth)                                                     |
| `<prefix>_service`                      | ja    | BYPASSRLS; nur Worker und explizite Plattform-Operationen                                             |
| `anon`, `authenticated`, `service_role` | nein  | Supabase-kompatible Gruppenrollen                                                                     |

Jede Anfrage läuft in einer Transaktion. Die Identität wird ausschließlich mit `set_config(…, true)` gesetzt (= `SET LOCAL`): `role`, `request.jwt.claims`, `request.jwt.claim.sub`, `lorz.tenant_id` und `lorz.api_key_id`. Nach `COMMIT` oder `ROLLBACK` sind die Werte weg, ein Übertragen zwischen gepoolten Verbindungen ist damit ausgeschlossen. Ein Integrationstest prüft genau das. Clientseitige Tenant-IDs werden **immer** innerhalb derselben Transaktion gegen `lorz.tenant_permissions()` geprüft.

Zusätzlich:

- Bootstrap entzieht `PUBLIC` das `CONNECT` auf die Datenbank (Shared-Infrastructure-Modus).
- Bootstrap entzieht standardmäßig `EXECUTE` auf neue Funktionen (`ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE FROM PUBLIC`).

## 5. PostgREST: Eigenimplementierung oder Modul?

|                 | PostgREST als Sidecar                       | Eigene Data API (gewählt)                                                                                                                                                                                                          |
| --------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ressourcen      | zusätzlicher Container (Haskell, ~30–60 MB) | im Prozess                                                                                                                                                                                                                         |
| Freigabe        | ganzes Schema über `db-schemas`             | **jede Tabelle und Funktion explizit** (Anforderung „nichts automatisch öffentlich“)                                                                                                                                               |
| Spaltenfreigabe | über Grants                                 | Allowlist pro Ressource **plus** Grants und RLS                                                                                                                                                                                    |
| Auth            | JWT-Secret teilen                           | nutzt dieselbe Principal-Auflösung (Session, API-Key, JWT)                                                                                                                                                                         |
| Kompatibilität  | 100 %                                       | die von FridgeOS genutzte Teilmenge: `select` mit Embeddings (3 Ebenen), `eq/neq/gt/gte/lt/lte/like/ilike/in/is`, `not`, `or/and`, `order` mit `nulls*`, `limit/offset`, `Prefer: return/count/resolution`, Upsert, RPC (GET/POST) |

Fazit: Die Eigenimplementierung ist kleiner, sicherer, voreingestellt restriktiv und deckt FridgeOS vollständig ab. Ein PostgREST-Sidecar bleibt als optionale Betriebsvariante dokumentierbar, ist aber kein Bestandteil des Kerns.

## 6. Betriebsmodelle

| Modell                | Konfiguration                                                                                                                                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone            | `docker compose up` (App + Postgres + Volume), `LORZ_DB_AUTO_BOOTSTRAP=true`                                                                                                                                                             |
| Shared Infrastructure | gemeinsamer Postgres-Server; pro App eigene Datenbank und eigener `LORZ_DB_ROLE_PREFIX`; Bootstrap entzieht fremden Rollen `CONNECT`                                                                                                     |
| Scalable              | mehrere `LORZ_MODE=api`-Instanzen hinter einem Load Balancer (zustandslos; Sessions in PostgreSQL), separate `LORZ_MODE=worker`-Instanzen, PgBouncer im Transaction-Mode möglich (Identität ist transaktionslokal), `DB_SSL=verify-full` |

## 7. Ressourceneffizienz – umgesetzte Maßnahmen

- Lazy Connection Pools pro Rolle mit konfigurierbaren Limits und Idle-Timeout
- Server-Bundle ohne Transpiler; V8-Heap im Container auf 192 MB begrenzt
- Keine Per-Request-Info-Logs (nur langsame und fehlerhafte Anfragen)
- Kompression (Brotli/Gzip ab 2 KB)
- Keyset-Pagination (`cursor`) für Admin-Listen, Mandantenlisten und die Data API
- JSON wird direkt in PostgreSQL erzeugt (`row_to_json`), kein Parsen und Re-Serialisieren in Node
- Embeddings als korrelierte Subqueries in **einer** Abfrage (kein N+1)
- Zusammengesetzte Indizes; automatischer Tenant-Prädikat-Zusatz (`tenantColumn`) → ~4× Durchsatz bei 1 Mio. Zeilen
- Audit-Log monatlich partitioniert; Aufbewahrung durch Löschen ganzer Partitionen
- API-Key-Nutzung wird höchstens einmal pro Minute geschrieben
- pg-boss: LISTEN/NOTIFY statt aggressivem Polling; konfigurierbare Parallelität

Messwerte: [benchmarks/README.md](../../benchmarks/README.md).

## 8. Bewusste Lücken (nicht als Platzhalter ausgeliefert)

Billing (Paddle/Stripe), Entitlements, Backups, MCP-Server und der Supabase-Migrator sind **noch nicht enthalten**. Es gibt dafür weder Routen noch Attrappen. Reihenfolge und Begründung: [Roadmap](../roadmap.md).

## 9. Module ab 0.2

- [Storage](../modules/storage.md): Treiber-Schnittstelle mit lokal, S3, FTP/FTPS und SFTP; Metadaten und Rechte in PostgreSQL.
- [Secrets](../modules/secrets.md): Envelope-Verschlüsselung, Master-Key außerhalb der Datenbank.
- [Functions](../modules/functions.md): vertrauenswürdiger TypeScript-Code im Prozess, mit Timeouts, Rate-Limits und SSRF-Schutz.
- [Realtime](../modules/realtime.md): SSE, Outbox, LISTEN/NOTIFY nur als Weckruf.
