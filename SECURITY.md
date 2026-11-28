# Sicherheitsrichtlinie

## Schwachstellen melden

Bitte **keine öffentlichen Issues** für Sicherheitslücken. Nutze die private Meldung über GitHub („Security“ → „Report a vulnerability“) dieses Repositories. Wir bestätigen den Eingang innerhalb von 72 Stunden und stimmen Veröffentlichung und Fix gemeinsam ab.

## Unterstützte Versionen

Bis 1.0 erhält nur die jeweils neueste Minor-Version Sicherheitsupdates.

## Grundsätze

- Security by Design: Mandantenisolation per RLS **und** Service-Layer, minimal privilegierte Datenbankrollen, explizite Freigabe aller Ressourcen. Siehe [Threat Model](docs/security/threat-model.md).
- Secrets nur über Umgebungsvariablen oder Docker-Secrets (`*_FILE`). Niemals im Repository, in Logs oder API-Antworten.
- Sicherheitstests (z. B. Strix, DAST) ausschließlich gegen eigene, isolierte Testumgebungen.
- Vor jedem Release: keine offenen kritischen Findings, `pnpm audit` ohne High/Critical.

## Härtung im Betrieb (Kurzfassung)

1. `PUBLIC_URL` mit `https://` (aktiviert Secure-Cookies und HSTS).
2. `TRUST_PROXY` nur auf die tatsächliche Proxy-Kette setzen.
3. SMTP konfigurieren und `AUTH_REQUIRE_EMAIL_VERIFICATION=true`.
4. 2FA für alle Plattform-Administratoren aktivieren (Admin → Sicherheit).
5. Regelmäßige verschlüsselte Backups der Datenbank; Restore testen.
