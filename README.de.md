# LorzoBase

**Lightweight. Self-hosted. Modular. Scalable.**

LorzoBase ist ein selbst hostbares Open-Source-Backend für SaaS-Anwendungen: Authentifizierung, Mandanten, Rollen, Row Level Security, eine PostgREST-kompatible Data API, Jobs, E-Mail, Audit und ein Admin-Dashboard. Alles läuft in **einem Container** neben PostgreSQL.

|                 |                                                                        |
| --------------- | ---------------------------------------------------------------------- |
| Minimalbetrieb  | 1 App-Container + PostgreSQL + Volume                                  |
| RAM im Leerlauf | ~130 MiB für App und PostgreSQL zusammen (App 86 MiB; 0.7.3, gemessen) |
| Start           | < 1 s inkl. Migrationsprüfung                                          |
| Plattformen     | linux/amd64, linux/arm64 (Oracle Ampere A1)                            |
| Lizenz          | AGPL-3.0                                                               |

> [English](README.md) · [React-Demo](examples/clubs/README.md) · [Kompatibilität](docs/compatibility.md). Billing und Entitlements folgen als optionales Paket laut [Roadmap](docs/roadmap.md). Nicht fertige Module sind nicht enthalten. Es gibt keine Platzhalter-Endpunkte.

## Schnellstart

```bash
./scripts/init-env.sh        # .env mit zufälligen Secrets und Setup-Token
docker compose up -d
open http://localhost:3000/admin/setup
```

Weiter mit den [ersten Schritten](docs/getting-started.md). Der Einrichtungsassistent erklärt jede Einstellung, zeigt, was fehlt, und funktioniert auch, wenn LorzoBase noch nicht vollständig konfiguriert ist – wahlweise für eine neue Installation oder die Übernahme eines Supabase-Projekts ([Details](docs/operations/deployment.md#geführte-einrichtung)).

## Funktionen

- **Auth** (Better Auth): E-Mail/Passwort, Verifizierung, Passwort-Reset, Sessions (Cookie oder Bearer), Session-Übersicht und -Widerruf, TOTP-2FA (Pflicht für Admins), Passkeys, Google und beliebige OIDC-Anbieter, Magic Link, E-Mail-Code, anonyme Gäste, Sperren, Passwortregeln, Brute-Force-Schutz ([Doku](docs/modules/auth.md))
- **Multi-Tenancy**: Mandanten beliebiger Art (Firma, Haushalt, Team …), Einladungen, Rollen Owner/Admin/Member/Guest plus eigene Rollen, granulare Rechte, Eigentümerwechsel, mandantenbezogene API- und Geräteschlüssel, RLS mit Eskalationsschutz ([Doku](docs/modules/tenants.md))
- **Data API**: nur explizit freigegebene Tabellen, Spalten und Funktionen; PostgREST-Syntax (Filter, `or/and`, Sortierung, Embeddings, Upsert, `count=exact`), Keyset-Pagination, RPC ([Doku](docs/modules/data-api.md))
- **Supabase-Kompatibilität**: `/auth/v1`, `/rest/v1`, `/storage/v1`, `/functions/v1`, `/realtime/v1` (Broadcast, Presence), `auth.uid()`/`auth.jwt()`. Mit dem offiziellen `supabase-js` getestet; Umfang und Zusatzmodule siehe [Testmatrix](docs/compatibility.md)
- **Projekte & CLI**: Projektordner wie bei Supabase, Anwendungsmodule, `lorz gen:types` für supabase-js-Typen, `lorz db:diff` erzeugt Migrationen aus der Live-Datenbank ([Doku](docs/modules/projects-cli.md))
- **Betrieb**: verschlüsselte Backups von Datenbank **und Dateien** mit Konsistenzmarke, Zeitplan und **automatischem Restore-Test** ([Doku](docs/operations/backups.md)), Anleitung für [Point-in-Time-Recovery](docs/operations/pitr.md), Prometheus-Metriken, Health-Checks ([Doku](docs/operations/monitoring.md))
- **Supabase-Migrator** (optional, für den einmaligen Umzug – als Assistent im Admin oder per CLI): read-only Bericht, Grants, Cron, Benutzer mit Passwort-Hashes, verifizierte Daten-, Datei- und Secret-Übernahme ([Doku](docs/modules/supabase-migrator.md))
- **Storage**: lokal, S3-kompatibel (AWS, R2, B2, MinIO), FTP/FTPS, SFTP. Verschlüsselung, Quotas, signierte Links und Upload-Links, fortsetzbare Uploads (tus), Bildtransformationen (WebP/AVIF), MIME-Prüfung, Malware-Scan ([Doku](docs/modules/storage.md))
- **Secrets**: verschlüsselter Vault mit Versionen, Rotation, BYOK pro Mandant ([Doku](docs/modules/secrets.md))
- **Functions**: Serverfunktionen für HTTP, Webhooks, Cron, Hintergrund und Events, mit SSRF-Schutz und Aufrufprotokoll ([Doku](docs/modules/functions.md))
- **Realtime**: Server-Sent Events mit persistenter Outbox und Replay, WebSockets mit Broadcast und Presence ([Doku](docs/modules/realtime.md))
- **Jobs** (pg-boss), **Mail** (SMTP, DE/EN, Zustellprotokoll, Einrichtungsassistent mit DNS-Prüfung – [Doku](docs/modules/mail.md)), **Audit-Log** (partitioniert), **DSGVO** (Export, Löschung mit Pseudonymisierung)
- **Datenbank im Admin**: Schema, Daten und lesendes SQL über eine eigene Nur-Lese-Rolle; **Tabelleneditor** mit RLS-Vorlagen, SQL-Vorschau und Verlauf ([Doku](docs/modules/database-browser.md))
- **Push und App-Mails** (optional): Web Push an alle Geräte und eigene Mails, aus SQL, Functions oder Triggern, mit Warteschlange, Wiederholungen, Zeitplanung und Deduplizierung ([Doku](docs/modules/notify.md))
- **MCP-Server** (optional) für KI-Assistenten, granulare Rechte, versionierte API-Registry und bestätigungspflichtige Schreibaktionen (Entwicklungsstand) ([Doku](docs/modules/mcp.md))
- **Admin-Dashboard** (DE/EN, Dark Mode, mobil), **SDK** (`@lorzobase/sdk`) und **React-Hooks** (`@lorzobase/react`, [Doku](docs/modules/react.md))

```ts
import { createClient } from "@lorzobase/sdk";

const client = createClient({ url: "https://api.example.com" });
await client.auth.signIn({ email, password });
const [household] = await client.tenants.list();
client.tenants.switch(household.id);
const batches = await client
  .from("inventory_batches")
  .select("id,quantity,product:products(name)")
  .gt("quantity", 0)
  .order("expiry_date", { nullsFirst: false })
  .limit(50);
```

## Entwicklung

```bash
pnpm install
pnpm check            # Lint, Typen, Modulgrenzen, Tests (benötigt PostgreSQL, TEST_DATABASE_URL)
pnpm dev              # Server mit tsx (Env siehe .env.example)
pnpm dev:admin        # Admin-UI mit Vite (Proxy auf :3000)
```

## Dokumentation

**[Übersicht](docs/README.md)** · [Erste Schritte](docs/getting-started.md) · [Konfiguration](docs/reference/configuration.md) · [Updates](docs/operations/upgrade.md)

- [Architektur- und Technologieanalyse](docs/architecture/analysis.md) · [Open-Source-Komponenten](docs/architecture/open-source-components.md) · [ADRs](docs/adr)
- [Threat Model](docs/security/threat-model.md) · [SECURITY.md](SECURITY.md)
- [Roadmap](docs/roadmap.md) · [CHANGELOG](CHANGELOG.md)
- [Betrieb und Deployment](docs/operations/deployment.md) · [Benchmarks](benchmarks/README.md)
- [Fehlercodes](docs/api/error-codes.md) · OpenAPI: `GET /api/openapi.json`
- [FridgeOS-Migrationsplan](docs/fridgeos-migration.md)

## Struktur

```text
apps/server      Fastify-Komposition, CLI, Bundle
apps/admin       Admin-Dashboard (React, Vite, Tailwind)
packages/        config · core · database · http · auth · tenants · permissions · audit
                 mail · jobs · data-api · supabase-compat · secrets · storage
                 functions · realtime · backups · mcp · sdk · react
tests/           Integrationstests gegen PostgreSQL
benchmarks/      Seed- und Lasttests
docs/            Analyse, ADRs, Threat Model, Roadmap, Betrieb
```

## Lizenz

[AGPL-3.0](LICENSE). Wer LorzoBase verändert und als Netzwerkdienst anbietet, muss den Quellcode der Änderungen bereitstellen.

### MCP administration (0.7)

Scoped tokens, OAuth 2.1, reviewed SQL migrations, persistent API registry, release journals, staged config and versioned restricted functions are available via the optional MCP module. See [MCP configuration, security boundaries and deployment](docs/modules/mcp.md) and [upgrade instructions](docs/operations/upgrade.md#06--07).
