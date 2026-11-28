# Supabase-Migrator

Paket `@lorzobase/supabase-migrator`, bedient über die CLI `lorz supabase:*`. Ziel: ein bestehendes Supabase-Projekt nachvollziehbar und überprüfbar auf LorzoBase umziehen.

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

## Noch offen

Storage-Objekte kopieren (Supabase-Storage-API → LorzoBase-Bucket, SHA-256), Vault-Secrets übertragen (nur mit ausdrücklicher Freigabe, über die Service-Rolle) und ein Runbook für Rollback-Deltas.
