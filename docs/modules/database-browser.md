# Datenbank-Ansicht (Admin)

Plattform-Admins sehen unter **Admin → Datenbank** alle Schemas und Tabellen und können lesende Abfragen ausführen. Nichts hier kann Daten verändern.

## Funktionen

- **Tabellen**: Schema wählen, Tabellen filtern, geschätzte Zeilenzahl, Größe, RLS-Status (Tabellen ohne RLS sind markiert).
- **Daten**: Zeilen seitenweise (50 pro Seite), sortierbar nach jeder Spalte. Lange Werte werden nach 2000 Zeichen gekürzt, `bytea` als Hex angezeigt.
- **Struktur**: Spalten mit Typ, `NOT NULL`, Standardwert, Identity/Generated, Primärschlüssel und Kommentar; Indizes mit Definition und Größe; Constraints; Trigger; View-Definition.
- **Zugriff**: RLS (an/aus/erzwungen), Policies mit Befehl, Rollen, `USING` und `WITH CHECK`, Grants pro Rolle.
- **SQL-Editor**: `SELECT`, `WITH … SELECT`, `VALUES`, `TABLE`; höchstens 500 Zeilen, 10 Sekunden. `Strg/⌘ + Enter` führt aus; die letzten Abfragen merkt sich der Browser lokal.

## Sicherheitsmodell

Die Struktur stammt aus dem Systemkatalog (keine Zeilendaten). **Zeilen und SQL-Editor** laufen über eine eigene Login-Rolle `<prefix>_inspect`:

| Schutz                | Umsetzung                                                                                                                                                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keine Schreibzugriffe | Rolle mit `default_transaction_read_only`, jede Anfrage in `BEGIN … READ ONLY`, danach immer `ROLLBACK`                                                                                                                                            |
| Nur eine Anweisung    | Abfrage wird als Cursor (`DECLARE … CURSOR FOR`) im Extended-Protokoll ausgeführt: nur `SELECT`/`VALUES`, keine zweite Anweisung, kein `COMMIT`                                                                                                    |
| Keine Geheimnisse     | Die Rolle hat nur `SELECT` auf Anwendungsschemas. Interne Schemas (`lorz`, `lorz_meta`, `auth`, `pgboss`: Sitzungen, Passwort-Hashes, Schlüsselmaterial, Jobs) sind gesperrt – ihre Zeilen werden auch über die Tabellenansicht nicht ausgeliefert |
| Kein Rollenwechsel    | `<prefix>_inspect` ist Mitglied keiner anderen Rolle; `SET ROLE` oder `set_config('role', …)` auf eine privilegierte Rolle schlägt fehl                                                                                                            |
| Ressourcen            | `statement_timeout` 10 s, `work_mem` 16 MB, Pool mit 2 Verbindungen, 30 Abfragen pro Minute, 500 Zeilen                                                                                                                                            |
| Nachvollziehbarkeit   | Jede Abfrage (`database.query`, SQL gekürzt auf 2000 Zeichen) und jede Zeilenansicht (`database.rows_viewed`) steht im Audit-Log                                                                                                                   |

Damit Admins in Tabellen mit Row Level Security alle Zeilen sehen, hat die Rolle `BYPASSRLS`. Das geht nur, wenn `db:bootstrap` als Superuser läuft; sonst weist die Seite darauf hin, dass RLS-Tabellen leer erscheinen.

Die Rechte vergibt LorzoBase nach jeder Migration neu (`GRANT SELECT` auf alle Tabellen der Anwendungsschemas plus Default Privileges für künftige Tabellen). Schemas mit Tabellen fremder Eigentümer werden übersprungen und im Log gemeldet.

## Einrichtung

Neue Installationen brauchen nichts weiter. **Bestehende Installationen** führen nach dem Update einmal `lorz db:bootstrap` aus (legt die Rolle an); bis dahin zeigt die Seite nur die Struktur.

Ohne `LORZ_DB_ROLE_SECRET` (alle Verbindungen explizit konfiguriert) wird die Verbindung über `DATABASE_INSPECT_URL` angegeben; fehlt sie, bleibt die Datenansicht aus.

## API

| Methode | Pfad                                                | Zweck                                                 |
| ------- | --------------------------------------------------- | ----------------------------------------------------- |
| GET     | `/api/v1/admin/database/schemas`                    | Schemas, Tabellenzahl, Verfügbarkeit der Datenansicht |
| GET     | `/api/v1/admin/database/schemas/:schema/tables`     | Tabellen und Views eines Schemas                      |
| GET     | `/api/v1/admin/database/tables/:schema/:table`      | Struktur, Policies, Grants                            |
| GET     | `/api/v1/admin/database/tables/:schema/:table/rows` | Zeilen (`limit` ≤ 500, `offset`, `order`, `dir`)      |
| POST    | `/api/v1/admin/database/query`                      | `{ "sql": "…" }` – lesende Abfrage                    |

Alle Endpunkte verlangen einen Plattform-Admin. SQL-Fehler kommen als `400 BAD_REQUEST` mit `details.sqlState` (und `position`).

## Bewertete Alternativen

`@supabase/postgres-meta` liefert eine vollständige Introspektions-API, ist aber ein eigener Dienst mit Schreib-Endpunkten. Für die lesende Ansicht reichen wenige Katalogabfragen; die Sicherheitsgrenze liegt ohnehin in der Datenbankrolle.
