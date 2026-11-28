# ADR 0004: Minimal privilegierte Datenbankrollen und transaktionslokaler Identitätskontext

- Status: angenommen · Datum: 2026-11-28

## Entscheidung

- Rollen pro Anwendung: `<prefix>_owner` (besitzt Objekte), `<prefix>_api` (NOINHERIT, keine eigenen Rechte), `<prefix>_auth` (nur Schema `auth`), `<prefix>_service` (BYPASSRLS, nur Worker/Plattform) sowie die Gruppenrollen `anon`, `authenticated`, `service_role` (Supabase-kompatibel).
- Passwörter der Login-Rollen werden aus `LORZ_DB_ROLE_SECRET` abgeleitet (HMAC-SHA256 je Rolle); Rotation = Secret ändern und Bootstrap erneut ausführen.
- Jede Anfrage läuft in einer Transaktion mit `set_config(…, true)` für Rolle, Claims, Tenant und API-Key – niemals `SET` ohne `LOCAL`.
- Mandantenrechte werden in SQL berechnet (`lorz.tenant_permissions`); Policies nutzen `(select lorz.my_tenant_ids())` (Initplan statt Aufruf pro Zeile).
- `EXECUTE` auf Funktionen ist standardmäßig entzogen; `CONNECT` auf die Datenbank nur für eigene Rollen.

## Konsequenzen

- SQL-Injection oder Logikfehler im Service-Layer führen nicht zu mandantenübergreifendem Zugriff.
- Kompatibel mit PgBouncer im Transaction-Mode.
  − Supabase-Schemata benötigen explizite Grants (vom Migrator erzeugt).
