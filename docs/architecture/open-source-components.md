# Open-Source-Komponenten – Bewertung

Stand: 28.11.2026. Lizenzen sind kompatibel mit AGPL-3.0. `pnpm audit --prod`: keine bekannten Schwachstellen.

## Im Einsatz (Laufzeit)

| Paket                                                        | Version | Lizenz     | Letzte Veröffentlichung | Zweck                                     | Bewertung                                                                                       |
| ------------------------------------------------------------ | ------- | ---------- | ----------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| fastify                                                      | 5.12    | MIT        | 11/2026                 | HTTP-Server                               | sehr aktiv, OpenJS Foundation                                                                   |
| better-auth (+passkey)                                       | 1.7.28  | MIT        | 11/2026                 | Authentifizierung                         | sehr aktiv; schnelle Releases → Lockfile + Integrationstests als Schutz; Telemetrie deaktiviert |
| pg                                                           | 8.23    | MIT        | 09/2026                 | PostgreSQL-Treiber                        | Standard, stabil                                                                                |
| pg-boss                                                      | 12.40   | MIT        | 11/2026                 | Jobs/Scheduler                            | aktiv; benötigt `@opentelemetry/api` (nur API, keine Daten-Übertragung)                         |
| drizzle-orm                                                  | 0.45    | Apache-2.0 | 11/2026                 | optionaler Typed Query Builder            | aktiv; nur für App-Module                                                                       |
| zod                                                          | 4.6     | MIT        | 10/2026                 | Validierung                               | Standard                                                                                        |
| fastify-type-provider-zod                                    | 7.0     | MIT        | 06/2026                 | Zod ↔ Fastify/OpenAPI                     | stabil                                                                                          |
| @fastify/helmet, cors, rate-limit, compress, static, swagger | aktuell | MIT        | 10–11/2026              | Infrastruktur                             | offizielle Fastify-Plugins                                                                      |
| jose                                                         | 6.2     | MIT        | 11/2026                 | JWT (Kompat-Token)                        | Referenzimplementierung, keine Abhängigkeiten                                                   |
| bcryptjs                                                     | 3.0     | BSD-3      | 04/2026                 | Verifikation importierter Supabase-Hashes | reines JS, kein natives Build                                                                   |
| nodemailer                                                   | 10.6    | MIT-0      | 11/2026                 | SMTP                                      | Standard                                                                                        |
| pino                                                         | 10.4    | MIT        | 10/2026                 | Logging mit Redaction                     | Standard                                                                                        |

## Werkzeuge (Entwicklung/CI)

TypeScript 6.0 (Apache-2.0), Vite 8, Tailwind 4, React 19, lucide-react (ISC), Biome 2.6, Vitest 5, Playwright 1.63, esbuild 0.28, dependency-cruiser 18, autocannon 9 – alle MIT/Apache.

## Betrachtet und (vorerst) nicht übernommen

| Projekt                              | Grund                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Supabase** (Apache-2.0)            | Vorbild für API-Formen (GoTrue/PostgREST-Kompatibilität, `auth.uid()`). Komplett-Stack zu ressourcenintensiv.                                     |
| **PostgREST** (MIT)                  | Gibt ganze Schemas frei; widerspricht „explizite Freigabe“. Siehe Analyse §5.                                                                     |
| **PocketBase** (MIT)                 | Hervorragende Ein-Binary-Philosophie, aber SQLite-basiert (PostgreSQL ist Pflicht). Übernommen: Admin-UI-Schlichtheit, Setup-Assistent mit Token. |
| **Saasfly** (MIT)                    | Next.js-Starter; Next.js ist bewusst keine Pflicht. Übernommen: Konzepte für Billing und Entitlements (Phase 2).                                  |
| **Better Auth Organization-Plugin**  | Funktional ähnlich, aber eigene RLS-Integration und eskalationssichere Trigger erfordern Kontrolle über das Schema.                               |
| **Kysely als zweiter Query Builder** | Kommt indirekt über Better Auth; für eigene Module kein Mehrwert gegenüber SQL + Drizzle.                                                         |
| **Redis/BullMQ**                     | Explizit nicht gewünscht; pg-boss genügt für den Zielbereich.                                                                                     |
| **Keycloak/Zitadel**                 | Separate Auth-Server, hoher Ressourcenbedarf.                                                                                                     |
| **ESLint + Prettier**                | Durch Biome ersetzt.                                                                                                                              |
| **Radix UI**                         | Für den aktuellen Komponentenumfang nicht nötig (native `<dialog>`); kann bei komplexeren Widgets (Combobox, Menüs) ergänzt werden.               |

## Agent-Skills im Repository

Unter `.claude/skills` liegen unveränderte Skills für Security-Reviews (Trail of Bits: sharp-edges, supply-chain-risk-auditor, differential-review, agentic-actions-auditor; CC BY-SA 4.0) und PostgreSQL (Supabase agent-skills; MIT). Siehe `.claude/skills/THIRD_PARTY.md`.

## Laufende Bewertung fertiger Bausteine

Vor jedem neuen Baustein wird geprüft, ob es eine gepflegte, lizenzkompatible Lösung gibt.

| Bedarf                          | Kandidat                                                                      | Entscheidung                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Typ-Generierung                 | `@supabase/postgrest-typegen` (MIT, 11/2026; Engine von `supabase gen types`) | **übernommen**: identische `Database`-Typen wie Supabase                                                                                    |
| Formatierung der Typen          | `oxfmt` (optionale Abhängigkeit des Generators)                               | nicht übernommen: Formatierung über den eigenen Formatter im Projekt                                                                        |
| Schema-Diff (`db diff`)         | `@pgkit/migra` (Apache-2.0, zuletzt 08/2025)                                  | zurückgestellt: über 1 Jahr ohne Release; erneut prüfen, wenn `db diff` ansteht                                                             |
| Typ-Generierung (Alternativen)  | `kanel` (MIT), `kysely-codegen` (MIT)                                         | nicht nötig: der Supabase-Generator deckt den Bedarf exakt ab                                                                               |
| Supabase-Studio-Funktionen      | `@supabase/postgres-meta` (MIT)                                               | für die spätere Datenbank-Ansicht im Admin vormerken (Introspektion)                                                                        |
| S3-Zugriff                      | `aws4fetch` (MIT) statt `@aws-sdk/client-s3`                                  | übernommen: kleiner, keine Abhängigkeiten                                                                                                   |
| FTP / SFTP                      | `basic-ftp` (MIT), `ssh2-sftp-client` (Apache-2.0)                            | übernommen                                                                                                                                  |
| Datenkopie Supabase → LorzoBase | `pg-copy-streams` (MIT, 05/2025; Streams für `COPY`)                          | übernommen: Standardbaustein von node-postgres, keine eigenen Abhängigkeiten                                                                |
| Schema-Übernahme                | `pg_dump`/`pg_restore`                                                        | nicht eingebaut: Supabase-Migrationsdateien werden direkt als Projektmigrationen genutzt; `pg_dump --schema-only` bleibt Fallback bei Drift |
| Metriken                        | `prom-client` (Apache-2.0)                                                    | übernommen: De-facto-Standard für Node.js                                                                                                   |
| Passwortlos, Gäste, OIDC        | Better-Auth-Plugins `magicLink`, `emailOTP`, `anonymous`, `genericOAuth`      | übernommen statt Eigenbau: gleiche Bibliothek, gleiches Schema                                                                              |
| Passkeys im Browser             | `@simplewebauthn/browser` (MIT)                                               | übernommen: ohnehin Abhängigkeit des Better-Auth-Passkey-Plugins                                                                            |
