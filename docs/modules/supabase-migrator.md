# Supabase-Migrator

Paket `@lorzobase/supabase-migrator`, bedient über die CLI `lorz supabase:*`. Ziel: ein bestehendes Supabase-Projekt nachvollziehbar und überprüfbar auf LorzoBase umziehen.

> **Optionales Werkzeug.** LorzoBase ist eine eigenständige Plattform; der Migrator ist nur für den einmaligen Umzug gedacht. Der Server lädt das Paket nicht, es wird ausschließlich von der CLI benutzt.

## Oberfläche im Admin

Mit dem Modul `migration` (`LORZ_MODULES=…,migration`, standardmäßig aus) gibt es unter **Admin → Betrieb → Migration** einen Assistenten mit denselben Schritten wie die CLI: Analyse (gefiltert nach Kategorie, Bericht als Markdown), Schema & Rechte (Grant-Migration und Cron-Functions zum Kopieren/Herunterladen), Benutzer (erst Probelauf, dann Import), Daten, Dateien, Secrets und ein Prüfprotokoll. Lange Schritte laufen im Hintergrund; Tabellen und Dateien erscheinen live mit ihrem Prüfergebnis.

- Verbindungs-URL und Service-Key liegen **nur im Arbeitsspeicher** der Instanz, gehören dem Admin, der die Sitzung geöffnet hat, und verfallen nach 2 Stunden Inaktivität. Sie werden nie gespeichert, geloggt oder an den Browser zurückgegeben.
- Das Modul ist opt-in, weil es Administratoren erlaubt, vom Server aus Verbindungen zu beliebigen Datenbanken aufzubauen. Nach dem Umzug wieder abschalten.
- Bei mehreren Instanzen hinter einem Load Balancer den Assistenten auf einer Instanz bedienen (Sitzungen sind pro Instanz).

## Grundsätze

- **Die Quelle wird nur gelesen.** Jede Verbindung zur Supabase-Datenbank setzt `default_transaction_read_only = on`; Schreibversuche scheitern in PostgreSQL. Ein Test stellt das sicher. Empfohlen ist zusätzlich ein eigener Read-only-Datenbankbenutzer in Supabase.
- **Kein Erfolg ohne Prüfung.** Benutzer werden nach dem Import per ID, E-Mail und Passwort-Hash verglichen, Tabellen per Zeilenzahl und MD5 über alle Zeilen. Bei Abweichungen wird zurückgerollt und der Befehl endet mit Exit-Code 2.
- **Wiederaufnehmbar.** Bereits identische Benutzer und Tabellen werden übersprungen. Abweichende, nicht leere Zieltabellen werden nicht überschrieben (`--truncate` nur bewusst).
- Vault-Werte werden **nie** gelesen, die Analyse zählt nur.

## Ablauf

```bash
export SUPABASE_DB_URL="postgres://readonly_user:…@db.<ref>.supabase.co:5432/postgres"

# 1. Bericht (Markdown oder --json)
lorz supabase:analyze --src ../app/src --functions ../app/supabase/functions --out report.md

# 2. Schema: Supabase-Migrationen in den Projektordner kopieren (Zeitstempel bleiben gültig)
cp ../app/supabase/migrations/*.sql $LORZ_PROJECT_DIR/migrations/
lorz supabase:grants --schema public --out $LORZ_PROJECT_DIR/migrations/29991231000000_supabase_grants.sql
lorz db:migrate

# 3. Cron-Jobs als Functions
lorz supabase:cron                     # schreibt nach $LORZ_PROJECT_DIR/functions

# 4. Benutzer (vor den Daten, wegen Fremdschlüsseln auf auth.users)
lorz supabase:users --dry-run
lorz supabase:users

# 5. Daten
lorz supabase:data --schema public

# 6. Dateien (Bytes über die Storage-API, Liste aus der Datenbank)
export SUPABASE_SERVICE_KEY=…          # Secret-/Service-Role-Key, nur für diesen Lauf
lorz supabase:storage --api-url https://<ref>.supabase.co --driver local --layout personal

# 7. Vault-Secrets (liest entschlüsselte Werte – ausdrücklich bestätigen)
lorz supabase:secrets --confirm-secret-values
```

Für die Schritte 4 und 5 muss `DATABASE_URL` auf die LorzoBase-Datenbank zeigen, mit einem Benutzer, dem die Tabellen gehören (Owner oder Admin), weil während des Kopierens die Benutzer-Trigger der Zieltabellen abgeschaltet werden.

## Befehle

| Befehl             | Ergebnis                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase:analyze` | Bericht in vier Kategorien (automatisch / mit Adapter / manuell / nicht unterstützt): Tabellen, Tabellen ohne RLS mit Client-Rechten, `SECURITY DEFINER` ohne `search_path`, Abhängigkeiten auf `auth.*`, `storage.*`, `vault.*`, `net.*`, Erweiterungen, Cron, Vault, Benutzer, Provider, MFA, Buckets, Realtime-Publikation, Migrationshistorie, Edge Functions und supabase-js-Nutzung im Frontend |
| `supabase:grants`  | Migration mit den tatsächlichen Rechten von `anon`/`authenticated` (Schemas, Tabellen, Sequenzen, Funktionen). `EXECUTE` für `PUBLIC` wird in explizite Grants übersetzt; Erweiterungsfunktionen bleiben außen vor                                                                                                                                                                                    |
| `supabase:cron`    | Eine Function-Datei pro `cron.job` (`auth: "internal"`, `privileged`, gleicher Zeitplan). Reine SQL-Jobs laufen sofort; Jobs mit `net.http_*`/`vault.*` werden als **MANUAL**-Gerüst mit dem Originalbefehl als Kommentar erzeugt                                                                                                                                                                     |
| `supabase:users`   | Import in `auth.users`/`auth.accounts` mit identischen IDs, bcrypt-Hashes (Anmeldung ohne Passwort-Reset), `email_confirmed_at` → `emailVerified`, Name/Avatar aus den Metadaten, Sperren, OAuth-Identitäten. Anonyme und gelöschte Benutzer werden übersprungen; Konflikte (E-Mail mit anderer ID) brechen ohne Schreiben ab                                                                         |
| `supabase:data`    | `COPY` je Tabelle in Fremdschlüssel-Reihenfolge, eine Transaktion pro Tabelle, Sequenzen/Identity-Spalten werden nachgezogen, Prüfsumme danach. Zyklische Fremdschlüssel werden gemeldet                                                                                                                                                                                                              |

## Runbook: Umschaltung und Rollback

1. **Probelauf** auf einer Kopie: alle Schritte oben, danach die eigenen E2E-Tests der Anwendung gegen LorzoBase. Alle Befehle müssen mit Exit-Code 0 enden.
2. **Wartungsfenster** öffnen: die Anwendung auf „nur lesen“ stellen oder Schreibzugriffe sperren (in Supabase z. B. die Client-Grants vorübergehend entziehen – das ist die einzige Änderung an der Quelle und geschieht bewusst von Hand, nicht durch den Migrator).
3. **Delta übernehmen**: `supabase:users`, `supabase:data --truncate`, `supabase:storage` erneut ausführen. Bereits identische Daten werden übersprungen; `--truncate` ersetzt nur Tabellen, deren Inhalt abweicht.
4. **Umschalten**: im Frontend die Supabase-URL auf LorzoBase setzen, `COMPAT_PUBLISHABLE_KEY` = bisheriger Publishable Key. Supabase bleibt unverändert bestehen.
5. **Abnahme**: Anmeldung eines echten Kontos, Lesen/Schreiben über die App, Datei-Download, Cron-Functions im Admin unter Functions prüfen.
6. **Rollback** (innerhalb des Wartungsfensters): Frontend-URL zurücksetzen und die Schreibsperre in Supabase aufheben – fertig, Supabase hat den Stand vor der Umschaltung.
   **Rollback nach Freigabe** (es wurden schon Daten in LorzoBase geschrieben): dieselben Werkzeuge in Gegenrichtung gibt es bewusst nicht. Die seit der Umschaltung geänderten Tabellen per `pg_dump --data-only --table=…` aus LorzoBase exportieren und nach Prüfung von Hand einspielen. Deshalb gilt: Supabase erst abschalten, wenn LorzoBase einige Tage stabil läuft und ein Backup existiert.

## Grenzen

- Edge Functions (Deno) werden nicht automatisch übersetzt; der Bericht listet sie, die Portierung bleibt Handarbeit.
- MFA-Faktoren und aktive Sitzungen werden nicht übernommen (Benutzer melden sich neu an).
- Supabase Realtime: Broadcast und Presence funktionieren mit supabase-js unverändert; `postgres_changes` muss auf Datensatz-Ereignisse (`lorz.realtime_row_change`) umgestellt werden.
