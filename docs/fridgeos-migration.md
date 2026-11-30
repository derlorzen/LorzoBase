# FridgeOS → LorzoBase: Analyse und Migrationsplan

Status: **nur Analyse**. Am produktiven FridgeOS-Projekt und an seiner Datenbank wurde nichts verändert. Grundlage ist das Repository `derlorzen/FridgeOS` (Stand v0.4.5). Die Live-Datenbank (`ulgdwmryyxnhjkfkwemr`) war für den verbundenen Supabase-MCP nicht freigegeben (andere Organisation). Der Abgleich mit der Live-Instanz steht deshalb aus (Schritt M0).

## 0. Live-Abgleich (M0, durchgeführt am 28.11.2026, ausschließlich lesend)

Über den Supabase-Connector (Projekt `ulgdwmryyxnhjkfkwemr`, PostgreSQL 17.6) wurden nur `SELECT`-Abfragen und Metadaten-Listen ausgeführt. Am Projekt wurde nichts verändert.

| Bereich               | Live-Befund                                                                                                                                                                                                                                                           | Folge für die Migration                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Datenmenge            | 21 MB Datenbank; 1 Benutzer (E-Mail, bcrypt-Hash), 1 Haushalt, 1 Mitglied, 1 Gerät mit 1 Token; 0 Inventar-Einträge, 0 Produkte                                                                                                                                       | sehr kleine Datenmigration; Abnahme per Zeilen- und Prüfsummenvergleich trivial                                              |
| Tabellen              | 63 in `public` und 6 in `private`; RLS auf allen `public`-Tabellen aktiv. `private.ai_credentials`, `camera_provider_credentials` und `camera_retention_gateway_config` ohne RLS, aber ohne Grants für `anon`/`authenticated`                                         | Grants und Policies 1:1 übernehmbar                                                                                          |
| Funktionen            | 88 in `public` (86 SECURITY DEFINER), 32 in `private` (26 DEFINER, 14 Trigger-Funktionen); **alle** DEFINER-Funktionen mit festem `search_path`; 60 für `authenticated`, 3 für `anon` ausführbar                                                                      | explizite Grants im Ziel erzeugen (LorzoBase vergibt keine Default-Rechte)                                                   |
| Trigger               | 49                                                                                                                                                                                                                                                                    | unverändert übernehmbar                                                                                                      |
| Erweiterungen         | `pgcrypto`, `uuid-ossp`, `pg_cron`, `pg_net`, `supabase_vault`, `pg_stat_statements`                                                                                                                                                                                  | `pg_cron`/`pg_net` → Jobs + Functions; `supabase_vault` → LorzoBaseSecrets                                                   |
| Cronjobs              | `fridgeos-v2-push-dispatch` (`*/10 * * * *`, `private.enqueue_and_dispatch_push()`), `fridgeos-v4-camera-retention` (`17 * * * *`, `private.dispatch_camera_retention()`)                                                                                             | als Function mit `cron`                                                                                                      |
| Vault                 | 4 Secrets (Werte wurden nicht gelesen)                                                                                                                                                                                                                                | Export über die Service-Rolle → Import in LorzoBaseSecrets                                                                   |
| Storage               | Buckets `analysis-images` (privat, 15 MB, jpeg/png/webp) und `receipts` (privat, 15 MB, jpeg/png/webp/pdf); 0 Objekte; 7 Policies auf `storage.objects`                                                                                                               | Buckets 1:1 anlegen (`tenantScoped: false` oder mit Haushalts-Mapping); keine Dateien zu kopieren                            |
| Edge Functions        | 13 aktiv (identisch mit Repo); `verify_jwt=false` bei device-api, camera-snapshot, push-dispatch, recipe-share, camera-event, camera-compare, camera-retention                                                                                                        | entspricht `auth: "public"`/`"webhook"` mit eigener Token-Prüfung                                                            |
| **Drift Repo ↔ Live** | Live 35 Migrationen, Repo 34. Live-Versionen `20260826225048_household_inventory` und `20260826225115_storage_photo_capture` haben **andere Zeitstempel** als die Repo-Dateien (`…143000…`, `…193000…`), und `20260831194906_onboarding_operations` **fehlt im Repo** | vor der Migration das Live-Schema als Quelle nehmen (Schema-Dump) bzw. die fehlende Migration ins FridgeOS-Repo zurückführen |

Fazit: Die Migration ist technisch unkritisch, weil wenige Daten vorhanden sind und keine Dateien im Storage liegen. Der aufwendigste Teil sind die 13 Edge Functions und die Grants für 60+ RPCs. Zu klären ist vorab die Drift (fehlende Migration `onboarding_operations` im Repository).

## 1. Ist-Analyse

| Bereich            | Befund im Repository                                                                                                                                                                  | Bedeutung für die Migration                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Frontend-Client    | eigener Client `apps/web/src/lib/backend/supabase-backend.client.ts`, **kein supabase-js**; spricht `/auth/v1`, `/rest/v1`, `/functions/v1`, `/storage/v1` direkt per `fetch`         | Austausch der Basis-URL genügt für Auth und REST (bereits kompatibel)                           |
| Auth               | Passwort-Login, Sign-up, Refresh, Logout; Fehlercodes `invalid_credentials`, `email_not_confirmed`, `user_already_exists`, `weak_password`, …                                         | `/auth/v1` von LorzoBase liefert identische Felder und Codes (getestet)                         |
| Datenzugriff       | **29 RPC-Aufrufe**, wenige Tabellenzugriffe (`select` mit Embeddings bis 3 Ebenen, `eq/neq/gt`, `order … nullslast`, `insert/update/remove`)                                          | Data API deckt die genutzte Syntax ab (getestet mit FridgeOS-ähnlichem Schema)                  |
| SQL                | 34 Migrationen, ~7.200 Zeilen, ~30 Tabellen (+ Schema `private`), **85 SECURITY-DEFINER-Funktionen**, 38 Policies                                                                     | laufen weitgehend unverändert; `auth.uid()`, `auth.jwt()` sind vorhanden                        |
| `auth.*`-Bezüge    | `auth.uid()` 58×, `auth.jwt()` 18× (meist `->>'role' = 'service_role'`), `auth.users` 18× (FKs)                                                                                       | `auth.users(id uuid)` existiert in LorzoBase (Better Auth, UUID-IDs)                            |
| Erweiterungen      | `pgcrypto` (`digest`, `gen_random_bytes`), `pg_cron`, `pg_net`                                                                                                                        | pgcrypto: verfügbar; pg_cron und pg_net → durch Jobs-Modul ersetzen                             |
| Vault              | `vault.create_secret`, `vault.decrypted_secrets` (BYOK-KI-Schlüssel, VAPID, Cron-Secrets)                                                                                             | **Secrets-Modul (Roadmap 0.2) nötig**                                                           |
| Cronjobs           | `fridgeos-v2-push-dispatch` (10 min), `fridgeos-v4-camera-retention` (stündlich) → `net.http_post` an Edge Functions                                                                  | als pg-boss-Schedules, die Function-Handler direkt aufrufen (kein HTTP-Umweg, kein Cron-Secret) |
| Edge Functions     | 13 (Deno): ai-gateway, receipt-analyze, product-lookup, push-dispatch, recipe-share, ai-credential-test, device-api, location-qr, camera-event/-snapshot/-compare/-control/-retention | **Functions-Modul (Roadmap 0.2) nötig**; Logik ist überwiegend Fetch + RPC und damit portierbar |
| Storage            | Buckets u. a. `analysis-images`, `cameras` (privat), Uploads per `/storage/v1/object`                                                                                                 | **Storage-Modul (Roadmap 0.2) nötig**                                                           |
| Multi-Tenancy      | eigene `households`/`household_members` mit Rollen OWNER/ADMIN/MEMBER/RESTRICTED/GUEST                                                                                                | bleibt als **Anwendungsschema** bestehen (siehe Entscheidung unten)                             |
| Geräte-Tokens      | eigene Tabellen `device_tokens`, `device_pairing_requests` + Gateway-RPCs                                                                                                             | bleibt; optional später auf LorzoBaseGeräteschlüssel (`lorz_dk_…`) umstellen                    |
| Offline-Mutationen | Client-Queue für 4 RPCs (`apply_inventory_delta`, …) mit Versionsprüfung                                                                                                              | unverändert lauffähig (RPC-Semantik identisch, Optimistic Locking getestet)                     |

## 2. Kompatibilitätsbericht (Kategorisierung)

| Komponente                                                               | Kategorie                                                                                   |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Auth (Passwort, Sign-up, Refresh, Logout, Fehlercodes)                   | ✅ automatisch migrierbar                                                                   |
| Benutzer inkl. Passwörter (bcrypt aus `auth.users.encrypted_password`)   | ✅ automatisch (`lorz supabase:users`)                                                      |
| Tabellen, Constraints, Indizes, Trigger, Views, Funktionen, RLS-Policies | ✅ automatisch, **plus** explizite Grants (siehe 3.2)                                       |
| REST-Tabellenzugriffe und RPCs                                           | ✅ mit Adapter (Data-API-Exposure-Datei)                                                    |
| `auth.jwt()->>'role' = 'service_role'`-Prüfungen                         | ✅ mit Adapter (Service-Kontext setzt `role=service_role` in den Claims)                    |
| pgcrypto                                                                 | ✅ automatisch                                                                              |
| Vault                                                                    | 🟡 mit Adapter (nach Secrets-Modul)                                                         |
| pg_cron + pg_net                                                         | 🟡 mit Adapter (Jobs-Modul; `net.http_post` entfällt)                                       |
| Edge Functions                                                           | 🟠 manuelle Anpassung (Deno → Node-Handler; APIs weitgehend identisch: `fetch`, Web Crypto) |
| Storage-Objekte                                                          | 🟡 mit Adapter (nach Storage-Modul)                                                         |
| Supabase Realtime                                                        | – nicht genutzt                                                                             |

## 3. Migrationsplan

### M0 – Live-Abgleich (read-only)

Zugriff auf die FridgeOS-Organisation im Supabase-MCP freigeben oder einen read-only Connection-String bereitstellen. Danach werden folgende Daten erhoben: Tabellen und Zeilenzahlen, tatsächliche Grants, aktive Cronjobs, Bucket-Größen, Anzahl der Benutzer nach Provider sowie Abweichungen zwischen Migrationen und Live-Schema (Drift).

### M1 – Zielsystem vorbereiten (LorzoBase ≥ 0.2)

1. LorzoBaseInstanz mit eigener Datenbank `fridgeos` (Standalone oder Shared Infrastructure).
2. Module: `auth,tenants,data-api,jobs,mail,supabase-compat,admin` (+ storage, functions, secrets ab 0.2).
3. `COMPAT_PUBLISHABLE_KEY` = bisheriger Publishable Key. Das Frontend bleibt so unverändert, nur `VITE_SUPABASE_URL` zeigt auf LorzoBase.

### M2 – Schema übernehmen

1. Das Schema mit `lorz supabase:schema` **aus der Live-Historie** exportieren (nicht aus dem Repository, siehe Probelauf unten), mit `lorz db:migrate` als Owner-Rolle einspielen und mit `lorz supabase:verify-schema` gegen die Quelle prüfen.
2. **Grants ergänzen.** Supabase vergibt standardmäßig `EXECUTE` für alle Funktionen und Rechte auf alle Tabellen an `anon` und `authenticated`. LorzoBase vergibt bewusst nichts automatisch. `lorz supabase:grants` erzeugt eine Grant-Migration aus den tatsächlichen Quellrechten; danach auf die genutzten Ressourcen kürzen (29 RPCs, die per REST genutzten Tabellen, Hilfsfunktionen wie `is_household_member`). Der Integrationstest `data-api.test.ts` zeigt dieses Verhalten.
3. `pg_cron`-/`pg_net`-Aufrufe: Die Migrationen laufen dank Kompatibilitätsmigration durch (Jobs werden nur verzeichnet). `private.enqueue_and_dispatch_push` und `private.dispatch_camera_retention` rufen `net.http_post` und Vault auf und müssen als Functions portiert werden (`ctx.fetch`, `ctx.secret`); bis dahin brechen ihre Platzhalter laut ab.
4. Data-API-Exposure-Datei `fridgeos.data-api.json` erzeugen: alle 29 RPCs, die Tabellen `shopping_lists`, `shopping_items`, `purchases`, `household_products`, `inventory_batches`, `recipes`, `leftovers`, `storage_locations`, `devices`, `notifications` usw. mit Spalten-Allowlists sowie `tenantColumn: "household_id"` für indexfreundliche Abfragen.

### M3 – Daten und Benutzer

1. `lorz supabase:users --dry-run`, danach `lorz supabase:users` und `lorz supabase:data` (Zeilenzahlen und MD5 je Tabelle auf Quelle und Ziel).
2. `auth.users` → `auth.users`/`auth.accounts` (Provider `credential`, Passwort-Hash bcrypt unverändert; `email_confirmed_at` → `emailVerified`). Benutzer-IDs bleiben identisch, damit alle Fremdschlüssel gültig bleiben.
3. Anwendungsdaten per `COPY` in Abhängigkeitsreihenfolge; Trigger während des Imports deaktiviert und danach validiert.
4. Storage-Objekte mit SHA-256-Prüfsumme kopieren (wiederaufnehmbar über eine Fortschrittstabelle).
5. Vault-Secrets: Export über die Service-Rolle → Import in das LorzoBaseSecrets-Modul (neu verschlüsselt).

### M4 – Funktionen

Die 13 Edge Functions als LorzoBaseFunctions portieren. Reihenfolge nach Kritikalität: `device-api`, `product-lookup`, `receipt-analyze`, `ai-gateway`, danach Kamera und Push. Für jede Funktion gibt es einen Vertragstest (Request/Response-Fixture aus Produktion, anonymisiert).

### M5 – Abnahme und Umschaltung

- Abnahmebericht: Zeilenzahlen und Prüfsummen identisch, RLS-Testmatrix (Haushalt A ↔ B, alle 5 Rollen) grün, alle RPCs über einen Smoke-Test, E2E-Tests von FridgeOS gegen LorzoBase grün.
- Umschalten per Konfiguration (`VITE_SUPABASE_URL`). Supabase bleibt **unverändert** als Rollback-Ziel bestehen. Der Migrator löscht oder verändert die Quelle nicht.
- Rollback: Frontend-URL zurücksetzen; Delta-Daten seit der Umschaltung per Export zurückspielen (Runbook folgt mit dem Migrator).

### Entscheidung: Haushalte bleiben Anwendungsschema

FridgeOS hat ein ausgereiftes, eigenes Haushalts- und Rollenmodell (fünf Rollen, Geräteberechtigungen). Eine sofortige Umstellung auf `lorz.tenants` würde ~85 Funktionen berühren, ohne Nutzen für die Migration. Deshalb laufen Haushalte zunächst unverändert als Anwendungsschema. Die LorzoBaseMandanten können später zusätzlich genutzt werden, etwa für Billing pro Haushalt. Ein Mapping `households.id = lorz.tenants.id` ist dafür vorgesehen.

## Probelauf des Migrators (30.11.2026)

Quelle: lokales `supabase/postgres:17.6.1`-Image mit `auth`/`storage` in der Struktur der Live-Instanz, dem Live-Schema-Snapshot aus dem FridgeOS-Repository (Stand V4) plus den späteren Migrationen und synthetischen Daten (keine echten Benutzer oder Haushalte). Die Live-Datenbank wurde nur lesend abgefragt (Katalog, Zählungen, Prüfsummen).

| Schritt                                                                   | Ergebnis                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository-Migrationen der Reihe nach                                     | **scheitert**: 15 Migrationen sind Platzhalter (Baseline `usable_core`), `add_remaining_foreign_key_indexes` verweist auf erst später angelegte Tabellen, `public.ai_providers` wird nirgends angelegt, `onboarding_operations` fehlt |
| Live-Historie (`schema_migrations.statements`, 35 Einträge, alle mit SQL) | vollständige Quelle → `lorz supabase:schema`                                                                                                                                                                                          |
| Schema auf LorzoBase                                                      | 69 Tabellen, 65 Funktionen, 93 Policies, 45 Trigger, 134 Indizes, 16 Enums; `supabase:verify-schema`: identisch                                                                                                                       |
| Benutzer                                                                  | 4 von 4 (bcrypt, Google-Identität, anonym, unbestätigt), verifiziert                                                                                                                                                                  |
| Daten                                                                     | 69 Tabellen verifiziert; Stammdaten aus Migrationen (`plans`, `ai_providers`, `ai_credit_costs`) brauchen `--truncate`                                                                                                                |
| Dateien                                                                   | mit Eigentümer kopiert und per SHA-256 geprüft; vom Service-Role-Key hochgeladene Dateien (ohne Eigentümer) brauchen Haushalte als LorzoBase-Mandanten                                                                                |
| Secrets                                                                   | übernommen; 5 Spalten mit Vault-IDs (`dispatch_secret_id`, `vault_secret_id`, …) müssen auf Secret-Namen umgestellt werden                                                                                                            |

Behoben im Migrator dabei: Schema aus der Historie, Kompatibilitätsmigration (`extensions`, Storage-Tabellen, Platzhalter für Vault/pg_net/pg_cron), Schema-Abgleich, alle Anwendungsschemas statt nur `public` (FridgeOS hat `private`), RLS-Prüfung der Quellverbindung, locale-unabhängige Prüfsumme, Cron-Erkennung über aufgerufene Funktionen, anonyme Benutzer, `--truncate` per Primärschlüssel, Vault-ID-Zuordnung.

Offen für den echten Umzug (Handarbeit, im Bericht als „manuell“): 13 Edge Functions und die 3 SQL-Funktionen mit Vault/pg_net portieren, 7 Storage-Policies auf Bucket-Regeln abbilden, Vault-ID-Spalten umstellen.

## 4. Was FridgeOS für LorzoBase lehrt (eingeflossen)

- RPC-zentrierte APIs sind wichtiger als generische Tabellen-APIs → RPC mit benannten Argumenten, GET für STABLE-Funktionen.
- Geräte brauchen eigene, widerrufbare, mandantengebundene Schlüssel → `lorz_dk_…`-Geräteschlüssel mit `subject_id`.
- Offline-Clients brauchen Optimistic Locking → Version-Spalten und `VERSION_CONFLICT`-Fehlercode.
- Defense in Depth mit RLS **und** Gateway-Funktionen → Prüfung in Service-Layer **und** Datenbank.
