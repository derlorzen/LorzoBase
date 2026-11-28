# ADR 0002: Better Auth für Identität, eigene Tabellen für Mandanten

- Status: angenommen · Datum: 2026-11-28

## Kontext

Benötigt werden E-Mail/Passwort, Verifizierung, Reset, Sessions, 2FA, Passkeys, OAuth (Google), Sperren und Bearer-Tokens – vollständig selbst hostbar. Mandanten müssen über PostgreSQL-RLS isoliert werden.

## Entscheidung

- Better Auth (MIT) im Prozess, Speicherung im Schema `auth` über eine eigene Login-Rolle (`<prefix>_auth`).
- Plugins: two-factor, passkey, admin (Rollen/Bann), bearer. **Telemetrie hart deaktiviert.**
- Benutzer-IDs als UUID (`generateId: "uuid"`), damit `auth.users(id)` mit Supabase-Schemata kompatibel ist.
- Mandanten, Rollen und Mitgliedschaften als eigene Tabellen (`lorz.*`) statt Organization-Plugin, um Eskalationsschutz per Trigger und RLS-Funktionen vollständig zu kontrollieren.
- Ergänzend: Passwort-Policy und kontobasierte Sperre als Hooks; bcrypt-Verifikation für importierte Supabase-Hashes.

## Konsequenzen

- Kein separater Auth-Server, geringer Ressourcenbedarf.
- Supabase-Benutzer sind ohne Passwort-Reset migrierbar.
  − Better Auth veröffentlicht häufig neue Versionen → Lockfile und Integrationstests sind Pflicht; das Schema wird per Skript generiert und manuell geprüft (`packages/auth/scripts/generate-schema.ts`).
