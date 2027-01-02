# Supabase-Migrator

Paket `@lorzobase/supabase-migrator`, bedient über die CLI `lorz supabase:*`. Ziel: ein bestehendes Supabase-Projekt nachvollziehbar und überprüfbar auf LorzoBase umziehen.

> **Optionales Werkzeug.** LorzoBase ist eine eigenständige Plattform; der Migrator ist nur für den einmaligen Umzug gedacht. Die CLI und der optionale Admin-Assistent nutzen dieselbe Analyse. Siehe [Testmatrix](../compatibility.md).

## Oberfläche im Admin

Mit dem Modul `migration` (`LORZ_MODULES=…,migration`, standardmäßig aus) gibt es unter **Admin → Betrieb → Migration** einen Assistenten mit denselben Schritten wie die CLI: Analyse (gefiltert nach Kategorie, Bericht als Markdown), Schema & Rechte (Grant-Migration und Cron-Functions zum Kopieren/Herunterladen), Benutzer (erst Probelauf, dann Import), Daten, Dateien, Secrets und ein Prüfprotokoll. Lange Schritte laufen im Hintergrund; Tabellen und Dateien erscheinen live mit ihrem Prüfergebnis.

- Verbindungs-URL und Service-Key liegen **nur im Arbeitsspeicher** der Instanz, gehören dem Admin, der die Sitzung geöffnet hat, und verfallen nach 2 Stunden Inaktivität. Sie werden nie gespeichert, geloggt oder an den Browser zurückgegeben.
- Das Modul ist opt-in, weil es Administratoren erlaubt, vom Server aus Verbindungen zu beliebigen Datenbanken aufzubauen. Nach dem Umzug wieder abschalten.
- Bei mehreren Instanzen hinter einem Load Balancer den Assistenten auf einer Instanz bedienen (Sitzungen sind pro Instanz).

## Grundsätze

- **Die Quelle wird nur gelesen.** Jede Verbindung zur Supabase-Datenbank setzt `default_transaction_read_only = on`; Schreibversuche scheitern in PostgreSQL. Ein Test stellt das sicher.
- **Verbindung als `postgres`** (oder mit einer Rolle mit `BYPASSRLS`). Ein Benutzer, den Row Level Security einschränkt, sähe nur einen Teil der Zeilen – Kopie und Prüfsumme wären dann scheinbar korrekt. Der Migrator erkennt das und verweigert solche Tabellen (und `storage.objects`); die Analyse meldet es vorab.
- **Kein Erfolg ohne Prüfung.** Das Schema wird mit der Quelle verglichen (`supabase:verify-schema`), Benutzer per ID, E-Mail und Passwort-Hash, Tabellen per Zeilenzahl und MD5 über alle Zeilen (sortiert nach `"C"`, unabhängig vom Locale), Dateien per SHA-256. Bei Abweichungen wird zurückgerollt und der Befehl endet mit Exit-Code 2.
- **Wiederaufnehmbar.** Bereits identische Benutzer und Tabellen werden übersprungen. Abweichende, nicht leere Zieltabellen werden nicht überschrieben (`--truncate` nur bewusst).
- **Was LorzoBase nicht kann, schlägt laut fehl.** Ohne das Modul `supabase-db` gilt für nicht abgedeckte Funktionen die Portierungspflicht. Für Vault- und pg_net-Objekte, die das Schema benutzt, entstehen Platzhalter, die beim Aufruf mit „not available in LorzoBase – port this code“ abbrechen – nie stilles Fehlverhalten.
- Vault-Werte werden nur mit `supabase:secrets --confirm-secret-values` gelesen, nie ausgegeben; die Analyse zählt nur.

## Ein Befehl für den ganzen Umzug

```bash
# .env: LORZ_MODULES=…,supabase-db  und  LORZ_PROJECT_DIR=/data/project
export SUPABASE_DB_URL="postgres://postgres:…@db.<ref>.supabase.co:5432/postgres"
export SUPABASE_SERVICE_KEY=…            # nur für die Dateien
lorz supabase:migrate --api-url https://<ref>.supabase.co --confirm-secret-values
```

`supabase:migrate` führt alle Schritte unten der Reihe nach aus – Analyse, Schema aus der ausgeführten Historie, Grants, `data-api.json` (was PostgREST bei Supabase freigab), `db:migrate`, Schemaabgleich, Benutzer, Daten, Vault, Cron-Jobs, Dateien – und hält beim ersten Schritt an, der sich nicht verifizieren lässt. Erneut aufgerufen, überspringt er Erledigtes. Die Anwendungstabellen des Ziels werden dabei auf den Stand der Quelle gebracht; die Quelle wird nur gelesen. Am Ende stehen die nötigen Einstellungen (`SUPABASE_PROJECT_URL`, `COMPAT_JWT_ISSUER`, `COMPAT_SERVICE_ROLE_KEYS`, `LORZ_EDGE_FUNCTIONS_DIR` …).

Was danach noch zu tun bleibt: die Werte der Edge-Function-Secrets in `supabase/functions/.env` eintragen (Supabase gibt sie nicht heraus) und im Frontend die URL auf LorzoBase umstellen.

## Ablauf

```bash
export SUPABASE_DB_URL="postgres://postgres:…@db.<ref>.supabase.co:5432/postgres"

# 1. Bericht (Markdown oder --json)
lorz supabase:analyze --src ../app/src --functions ../app/supabase/functions --out report.md

# 2. Schema: genau das SQL, das in Supabase ausgeführt wurde
lorz supabase:schema                   # schreibt nach $LORZ_PROJECT_DIR/migrations
lorz supabase:grants --out $LORZ_PROJECT_DIR/migrations/29991231000000_supabase_grants.sql
lorz db:migrate
lorz supabase:verify-schema            # Exit-Code 2 bei Abweichungen, mit dem SQL dazu

# 3. Cron-Jobs als Functions
lorz supabase:cron                     # schreibt nach $LORZ_PROJECT_DIR/functions

# 4. Benutzer (vor den Daten, wegen Fremdschlüsseln auf auth.users)
lorz supabase:users --dry-run
lorz supabase:users

# 5. Daten (alle Anwendungsschemas, z. B. public und private)
lorz supabase:data                     # Tabellen mit Stammdaten aus Migrationen: --truncate

# 6. Dateien (Bytes über die Storage-API, Liste aus der Datenbank)
lorz supabase:storage --api-url https://<ref>.supabase.co --service-key-file ./service.key --layout personal

# 7. Vault-Secrets (liest entschlüsselte Werte – ausdrücklich bestätigen)
lorz supabase:secrets --confirm-secret-values
```

Für die Schritte 4 und 5 muss `DATABASE_URL` auf die LorzoBase-Datenbank zeigen, mit einem Benutzer, dem die Tabellen gehören (Owner oder Admin), weil während des Kopierens die Benutzer-Trigger der Zieltabellen abgeschaltet werden.

### Warum das Schema aus der Historie und nicht aus dem Repository

Supabase speichert jede angewendete Migration mit ihrem SQL in `supabase_migrations.schema_migrations`. Repositories weichen davon oft ab: zusammengefasste Baselines mit leeren Platzhalterdateien, nachträglich geänderte Dateien, Migrationen, die nur über das Dashboard oder einen MCP-Client angewendet wurden. Beim Test mit FridgeOS ließ sich das Repository gar nicht der Reihe nach einspielen, während die Historie das Live-Schema exakt ergab. Änderungen ganz ohne Migration (direkt im Dashboard) findet `supabase:verify-schema`.

`supabase:schema` erzeugt zusätzlich `00000000000000_supabase_compat.sql`:

| Inhalt                                                                                                                                          | Zweck                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema `extensions` mit den portablen Erweiterungen der Quelle (pgcrypto, uuid-ossp, pg_trgm …) und `search_path = "$user", public, extensions` | wie in Supabase, damit `extensions.digest()` und unqualifizierte Aufrufe funktionieren                                                                                     |
| `storage.buckets`/`storage.objects` (leer, gleiche Spalten) und `storage.foldername()` usw.                                                     | Migrationen, die Buckets und Storage-Policies anlegen, laufen durch. Die Policies wirken nicht – Zugriff regeln LorzoBase-Buckets (Bericht: „policies on storage.objects“) |
| Platzhalter für benutzte `vault.*`- und `net.*`-Objekte                                                                                         | gleiche Signatur; Aufruf bricht mit „port this code“ ab                                                                                                                    |
| `cron.job`, `cron.schedule()`, `cron.unschedule()`                                                                                              | Migrationen, die Jobs planen, laufen durch; Jobs werden nur verzeichnet (Warnung) und über `supabase:cron` als Functions umgesetzt                                         |

## Befehle

| Befehl                   | Ergebnis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase:analyze`       | Bericht in vier Kategorien (automatisch / mit Adapter / manuell / nicht unterstützt): Tabellen, RLS, `SECURITY DEFINER` ohne `search_path`, Funktionen mit `auth.*`, `storage.*`, `vault.*`, `net.*`, `cron.*` (**namentlich**), Spalten mit Vault-Secret-IDs, nicht sichtbare Zeilen, Erweiterungen, Cron, Vault, Benutzer, eigene `app_metadata`, Provider, MFA, Buckets, Realtime, Migrationshistorie, Edge Functions und supabase-js-Nutzung im Frontend                                                                                                            |
| `supabase:schema`        | Projektmigrationen aus der Historie plus Kompatibilitätsmigration (siehe oben). Exit-Code 2, wenn Einträge ohne SQL vorliegen (z. B. nach `supabase migration repair`)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `supabase:verify-schema` | Vergleicht die Anwendungsschemas von Quelle und `DATABASE_URL` mit migra: Tabellen, Spalten, Typen, Constraints, Indizes, Views, Funktionen, Trigger, Policies. Bewusst ersetzte Erweiterungen (pg_net, pg_cron, Vault …) werden ausgewiesen, nicht als Abweichung gezählt                                                                                                                                                                                                                                                                                              |
| `supabase:grants`        | Migration mit den tatsächlichen Rechten von `anon`/`authenticated` (Schemas, Tabellen, Sequenzen, Funktionen). `EXECUTE` für `PUBLIC` wird in explizite Grants übersetzt; Erweiterungsfunktionen bleiben außen vor                                                                                                                                                                                                                                                                                                                                                      |
| `supabase:cron`          | Eine Function-Datei pro `cron.job` (`auth: "internal"`, `privileged`, gleicher Zeitplan). Reine SQL-Jobs laufen sofort. Nutzt der Job – direkt oder über aufgerufene Funktionen (bis drei Ebenen) – `net.http_*`/`vault.*`, entsteht ein **MANUAL**-Gerüst mit Originalbefehl und den betroffenen Funktionen                                                                                                                                                                                                                                                            |
| `supabase:users`         | Import in `auth.users`/`auth.accounts` mit identischen IDs, bcrypt-Hashes (Anmeldung ohne Passwort-Reset), `email_confirmed_at` → `emailVerified`, Name/Avatar aus den Metadaten, Sperren, OAuth-Identitäten. Anonyme Benutzer und Konten ohne E-Mail werden mit Platzhalteradresse übernommen (`withoutSignIn`), damit Daten, die auf sie verweisen, gültig bleiben; anmelden können sie sich nicht. Eigene `app_metadata` werden nur als Schlüsselnamen gemeldet. Gelöschte Benutzer werden übersprungen; Konflikte (E-Mail mit anderer ID) brechen ohne Schreiben ab |
| `supabase:data`          | `COPY` je Tabelle aller Anwendungsschemas in Fremdschlüssel-Reihenfolge, eine Transaktion pro Tabelle, Sequenzen/Identity-Spalten werden nachgezogen, Prüfsumme danach. `--truncate` ersetzt abweichende Tabellen, bei Primärschlüssel zeilenweise (aktualisieren, einfügen, fehlende löschen) – so bleiben Stammdaten, auf die schon kopierte Tabellen verweisen, gültig. Zyklische Fremdschlüssel werden gemeldet                                                                                                                                                     |
| `supabase:storage`       | Buckets und Dateien, `--layout personal` (Eigentümer aus `owner`) oder `tenant` (erster Pfadteil = Mandanten-ID). Dateien ohne Eigentümer (vom Service-Role-Key hochgeladen) brauchen `tenant`                                                                                                                                                                                                                                                                                                                                                                          |
| `supabase:secrets`       | Vault-Secrets → LorzoBase-Secrets (`UPPER_SNAKE_CASE`), Ausgabe mit Vault-ID → Name, damit Spalten wie `dispatch_secret_id` umgestellt werden können                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Runbook: Umschaltung und Rollback

1. **Probelauf** auf einer Kopie: alle Schritte oben, danach die eigenen E2E-Tests der Anwendung gegen LorzoBase. Alle Befehle müssen mit Exit-Code 0 enden.
2. **Wartungsfenster** öffnen: die Anwendung auf „nur lesen“ stellen oder Schreibzugriffe sperren (in Supabase z. B. die Client-Grants vorübergehend entziehen – das ist die einzige Änderung an der Quelle und geschieht bewusst von Hand, nicht durch den Migrator).
3. **Delta übernehmen**: `supabase:users`, `supabase:data --truncate`, `supabase:storage` erneut ausführen. Bereits identische Daten werden übersprungen; `--truncate` ersetzt nur Tabellen, deren Inhalt abweicht.
4. **Umschalten**: im Frontend die Supabase-URL auf LorzoBase setzen, `COMPAT_PUBLISHABLE_KEY` = bisheriger Publishable Key. Supabase bleibt unverändert bestehen.
5. **Abnahme**: Anmeldung eines echten Kontos, Lesen/Schreiben über die App, Datei-Download, Cron-Functions im Admin unter Functions prüfen.
6. **Rollback** (innerhalb des Wartungsfensters): Frontend-URL zurücksetzen und die Schreibsperre in Supabase aufheben – fertig, Supabase hat den Stand vor der Umschaltung.
   **Rollback nach Freigabe** (es wurden schon Daten in LorzoBase geschrieben): dieselben Werkzeuge in Gegenrichtung gibt es bewusst nicht. Die seit der Umschaltung geänderten Tabellen per `pg_dump --data-only --table=…` aus LorzoBase exportieren und nach Prüfung von Hand einspielen. Deshalb gilt: Supabase erst abschalten, wenn LorzoBase einige Tage stabil läuft und ein Backup existiert.

## Modul `supabase-db`: Supabase-SQL läuft unverändert

Alles, was nur umgezogene Supabase-Projekte brauchen, steckt im Opt-in-Modul `supabase-db`. Neuinstallationen schalten es nicht ein und haben dadurch keine zusätzlichen Trigger, Tabellen oder Hintergrundprozesse. Der Analysebericht sagt, ob ein Projekt das Modul braucht.

## Trigger und Spalten von `auth.users`

Supabase-Apps hängen oft Trigger an `auth.users`, etwa `on_auth_user_created`, das aus `new.raw_user_meta_data` ein Profil anlegt, oder lesen `email_confirmed_at` und `last_sign_in_at`. Mit dem Opt-in-Modul `supabase-db` (`LORZ_MODULES=…,supabase-db`) hat LorzoBases `auth.users` dieselben Spalten (`raw_user_meta_data`, `raw_app_meta_data`, `created_at`, `email_confirmed_at`, `confirmed_at`, `last_sign_in_at`, `phone`, `banned_until`, `deleted_at`, `is_anonymous` …). Ein Trigger, der vor allen App-Triggern läuft, hält sie mit LorzoBases eigenen Spalten synchron:

- `supabase.auth.signUp({ options: { data } })` landet in `raw_user_meta_data`, bevor App-Trigger laufen (ergänzt um `sub`, `email`, `full_name`, `avatar_url` wie bei GoTrue). `getUser()` liefert es als `user_metadata`.
- `last_sign_in_at` wird bei jeder Anmeldung gesetzt; Login-Tracker per `UPDATE`-Trigger funktionieren wie in Supabase.
- `supabase:users` übernimmt diese Spalten aus der Quelle und **pausiert App-Trigger auf `auth.users` während des Imports**: Die Profile kommen mit `supabase:data`, nicht doppelt aus dem Trigger. Danach sind die Trigger wieder aktiv (bei einem Abbruch rollt alles zurück).
- Die Analyse listet jeden Trigger auf `auth.users`: „automatisch“, wenn er nur unterstützte Spalten liest; „manuell“ mit den fehlenden Spalten, sonst; und „manuell“ bei Triggern, die jeden Schreibzugriff ablehnen (Schreibsperren eines früheren Umzugs).

## Dateien ohne Eigentümer

Mit dem Service-Key hochgeladene Dateien haben in Supabase keinen Eigentümer (`owner_id` leer).

- **Öffentliche Buckets:** Sie werden ohne Eigentümer übernommen und weiter über die öffentliche URL ausgeliefert, auch über `getPublicUrl()` von supabase-js.
- **Private Buckets:** Ihr Zugriff kam in Supabase aus Storage-Policies, die nur mit passendem Modul und Layout gelten. Ohne Entscheidung schlägt die Übernahme fehl. Mit `--allow-ownerless` (im Assistenten: Häkchen) werden sie übernommen und sind dann nur serverseitig und per signiertem Link erreichbar. Alternativ `--layout tenant`.

## Grenzen

- Das Modul `supabase-db` unterstützt ausgewählte Vault- und pg_net-Aufrufe. Prüfe jede abhängige Funktion und ersetze verbleibende Platzhalter vor dem Wechsel.
- Edge Functions können mit `supabase-db` in Deno laufen. Stelle Quellcode, `LORZ_EDGE_FUNCTIONS_DIR` und Secrets bereit. Die Analyse ersetzt keinen Laufzeittest.
- Policies auf `storage.objects` gelten mit dem Modul `supabase-db` unverändert weiter: `supabase:storage` (Layout `personal`) setzt übernommene Buckets in den Modus `supabase_policies`. Ohne das Modul regeln LorzoBase-Buckets den Zugriff (`tenantScoped` bzw. persönlich).
- `raw_app_meta_data` (eigene Claims) wird nach `auth.users.raw_app_meta_data` übernommen und ist in SQL lesbar, ist mit `supabase-db` auch in `auth.jwt()` als `app_metadata` verfügbar.
- MFA-Faktoren und aktive Sitzungen werden nicht übernommen (Benutzer melden sich neu an).
- Supabase Realtime: Broadcast und Presence funktionieren mit supabase-js unverändert, `postgres_changes` mit dem Modul `supabase-db`. Zeilen werden beim Zustellen mit der RLS des Abonnenten nachgeladen (wie die Sichtbarkeitsprüfung von Supabase); wird eine Zeile gelöscht, bevor ihre Änderung zugestellt ist, kommt nur das `DELETE` an. `DELETE` enthält nur den Primärschlüssel und ist nicht filterbar, wie bei Supabase.
