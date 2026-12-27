# Threat Model (initial)

Stand 0.7.3 · Methode: STRIDE je Vertrauensgrenze · Status: lebendes Dokument (bei jeder Moduländerung prüfen)

## 1. Schützenswerte Güter

| Gut                                                              | Schutzziel                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------- |
| Mandantendaten (Anwendungstabellen)                              | Vertraulichkeit, Integrität, **Isolation zwischen Mandanten** |
| Zugangsdaten (Passwort-Hashes, Sessions, API-Keys, TOTP-Secrets) | Vertraulichkeit                                               |
| Rollen und Berechtigungen                                        | Integrität (keine Rechteausweitung)                           |
| Audit-Log                                                        | Integrität, Nachvollziehbarkeit                               |
| Secrets (`AUTH_SECRET`, `LORZ_DB_ROLE_SECRET`, SMTP)             | Vertraulichkeit                                               |
| Verfügbarkeit von API und Datenbank                              | Verfügbarkeit                                                 |

## 2. Akteure

Anonyme Internetnutzer · registrierte Benutzer · Mandanten-Admins/Owner · Inhaber von API-/Geräteschlüsseln (z. B. Kitchen-Hub) · Plattform-Administratoren · Betreiber mit Datenbankzugriff · kompromittierte Abhängigkeit (Supply Chain).

## 3. Vertrauensgrenzen

```text
[Browser/App/Gerät] --TLS--> [Reverse Proxy] --> [LorzoBaseProzess] --rollenbasiert--> [PostgreSQL]
                                                      │
                                                      └--> [SMTP] [Google OAuth]
```

TB1 Internet → API · TB2 API → Datenbank (Rollenwechsel pro Transaktion) · TB3 Mandant ↔ Mandant · TB4 Plattform-Admin ↔ Mandant · TB5 Build/CI → Image.

## 4. Bedrohungen und Gegenmaßnahmen

| #   | STRIDE | Bedrohung                                         | Gegenmaßnahme (implementiert)                                                                                                                                                        | Test                                                    |
| --- | ------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| T1  | S      | Credential Stuffing / Brute Force                 | Better-Auth-Rate-Limit (DB-gestützt, instanzübergreifend), Konto-Sperre nach N Fehlversuchen (auch für unbekannte E-Mails, kein Enumeration-Orakel), Sperr-Mail                      | `auth.test.ts`                                          |
| T2  | S      | Session-Hijacking                                 | HttpOnly, SameSite=Lax, `Secure` bei HTTPS, `__Secure-`-Präfix; Sessions in DB, sofort widerrufbar; Passwort-Reset widerruft alle Sessions                                           | `auth.test.ts`                                          |
| T3  | S      | Gefälschte Kompat-JWTs                            | HS256 mit aus `AUTH_SECRET` abgeleitetem Schlüssel, `iss`/`aud`/`exp` geprüft, **Session-Existenz pro Request geprüft** (Logout wirkt sofort), nur `HS256` erlaubt (kein `alg=none`) | `data-api.test.ts`                                      |
| T4  | T/E    | **Tenant-Ausbruch (IDOR/BOLA)**                   | Tenant-ID nie ungeprüft: `tenant_permissions()` in derselben Transaktion; RLS auf allen Tabellen; API-Role ohne eigene Rechte                                                        | `tenants.test.ts` (Service-Layer **und** direktes SQL)  |
| T5  | I      | Kontext-Leck über Connection-Pool                 | ausschließlich `set_config(…, true)`; kaputte Clients werden verworfen                                                                                                               | `tenants.test.ts`                                       |
| T6  | E      | Rechteausweitung innerhalb eines Mandanten        | Trigger `guard_membership`/`guard_grants`: Owner-Rolle nur per `transfer_ownership`, Rollen/Einladungen/Keys nie mächtiger als der Ausführende, `*` nur Owner                        | `tenants.test.ts`                                       |
| T7  | T      | SQL-Injection über Data API                       | Identifier nur aus introspektiertem Katalog + Allowlist und `quoteIdent` mit strenger Regex; Werte immer parametrisiert; RPC-Argumente über `json_to_record` mit Katalogtypen        | `parser.test.ts`, `builder.test.ts`, `data-api.test.ts` |
| T8  | I      | Versehentliche Datenfreigabe                      | Nichts ist öffentlich ohne Exposure; Spalten-Allowlist (lesen/schreiben getrennt); anonym nur mit `anonymous: true`; Funktionen ohne Default-`EXECUTE`                               | `data-api.test.ts`                                      |
| T9  | T      | Massen-Updates/-Deletes                           | Update/Delete ohne Filter verboten (opt-in)                                                                                                                                          | `data-api.test.ts`                                      |
| T10 | S      | CSRF                                              | Cookie-authentifizierte Schreibzugriffe nur von vertrauenswürdigen Origins; Better Auth prüft `trustedOrigins`                                                                       | `auth.test.ts`                                          |
| T11 | I      | XSS im Admin                                      | React-Escaping, `noDangerouslySetInnerHtml` per Lint verboten, CSP `script-src 'self'`, `frame-ancestors 'none'`                                                                     | `auth.test.ts` (Header)                                 |
| T12 | I      | Secret-Leck in Logs                               | pino-Redaction (Authorization, Cookies, Passwörter, Tokens, Keys); Config-Ausgabe maskiert; Mail-Bodies nur im Dev-Log                                                               | `config.test.ts`                                        |
| T13 | I      | API-Key-Diebstahl aus DB-Dump                     | nur SHA-256-Hash (256-Bit-Zufall) gespeichert; Key nur einmal ausgegeben; Spalte `key_hash` für `authenticated` nicht lesbar                                                         | `tenants.test.ts`                                       |
| T14 | D      | Ressourcenerschöpfung                             | Body-Limit, globales Rate-Limit, `statement_timeout`, `idle_in_transaction_session_timeout`, max. 1.000 `in`-Werte, Embedding-Tiefe 3, Zeilenlimits pro Ressource, begrenzte Pools   | –                                                       |
| T15 | E      | Kompromittierter Mandanten-Admin sperrt Plattform | Mandantenstatus nur durch Plattform-Admins änderbar (Trigger)                                                                                                                        | –                                                       |
| T16 | R      | Abstreitbarkeit                                   | Audit-Einträge transaktional mit der Änderung; Akteur aus Request-Kontext abgeleitet (nicht übergebbar)                                                                              | `tenants.test.ts`                                       |
| T17 | I      | Cross-App-Zugriff bei Shared Infrastructure       | `REVOKE CONNECT FROM PUBLIC`, Rollen pro App-Präfix                                                                                                                                  | –                                                       |
| T18 | T      | Supply Chain                                      | Lockfile, `--frozen-lockfile`, Actions auf Commit-SHA gepinnt, Dependabot, `pnpm audit`, gitleaks, zizmor; Laufzeit-Image ohne Paketmanager, non-root, read-only FS, `cap_drop: ALL` | CI                                                      |
| T19 | I      | Personenbezogene Daten im Log                     | Mail-Log speichert nur Hash + Domain; Audit-IP nur als Hash; Löschung pseudonymisiert Audit-Akteure                                                                                  | `tenants.test.ts`                                       |

### Ergänzungen 0.2 (Storage, Secrets, Functions, Realtime)

| #   | STRIDE | Bedrohung                                  | Gegenmaßnahme (implementiert)                                                                                                  | Test                                         |
| --- | ------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| T20 | T/I    | Path Traversal über Dateipfade             | physische Schlüssel sind UUIDs; strenge Pfadvalidierung; Treiber prüfen Schlüsselformat                                        | `storage.test.ts`, `storage-drivers.test.ts` |
| T21 | E      | Stored XSS über Uploads (HTML/SVG)         | Magic-Byte-Sniffing, gefährliche Typen blockiert, `nosniff`, `CSP: sandbox`, riskante Typen als `attachment`                   | `storage.test.ts`                            |
| T22 | I      | Mandantenübergreifender Dateizugriff       | RLS auf `storage_objects` + Rechte `storage.*`; Vorabprüfung vor Upload                                                        | `storage.test.ts`                            |
| T23 | D      | Speicher-Erschöpfung                       | Größenlimits je Bucket und global, Quotas pro Mandant (serialisiert), temporäre Dateien werden immer gelöscht                  | `storage.test.ts`                            |
| T24 | I      | Gefälschte oder abgelaufene Download-Links | HMAC-signierte Tokens mit Ablaufzeit, Prüfung der Rechte beim Erstellen                                                        | `storage.test.ts`                            |
| T25 | I      | Secret-Leck über API, Logs oder DB-Dump    | keine Lese-API; Envelope-Verschlüsselung mit Master-Key außerhalb der DB; Functions lesen nur deklarierte Secrets              | `secrets.test.ts`, `functions.test.ts`       |
| T26 | T      | SSRF aus Functions                         | `ctx.fetch` löst DNS auf und blockiert private, Loopback-, Link-local- und Metadaten-Adressen; Redirects werden erneut geprüft | `functions.test.ts`                          |
| T27 | S      | Gefälschte Webhooks                        | HMAC über den Roh-Body, konstante Vergleichszeit                                                                               | `functions.test.ts`                          |
| T28 | I      | Datenleck über Realtime                    | Kanalrechte bei Abo und minütlich; Row-Change-Events enthalten nur IDs                                                         | `realtime.test.ts`                           |

### Ergänzungen 0.7.1

| #   | STRIDE | Bedrohung                                             | Gegenmaßnahme (implementiert)                                                                | Test                       |
| --- | ------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------- |
| T29 | S/E    | Übernommenes Postfach umgeht TOTP                     | Mail-Link und Mail-Code führen bei Konten mit TOTP nur zur 2FA-Abfrage, nie zu einer Sitzung | `two-factor-mail.test.ts`  |
| T30 | D/S    | Raten von Zugangsdaten und Überlast an Edge Functions | allgemeines Limit pro IP vor Identitätsprüfung und Edge Functions                            | `request-limits.test.ts`   |
| T31 | D      | Verschlüsselte Backups nach Datenbankverlust wertlos  | Wiederherstellungsdatei neben jedem Backup, Datenschlüssel mit Master-Key verpackt           | `backups-recovery.test.ts` |

### Ergänzungen 0.7.2 (Supabase-Kompatibilität, MCP, notify)

| #   | STRIDE | Bedrohung                                                                      | Gegenmaßnahme (implementiert)                                                                                                                                     | Test                                              |
| --- | ------ | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| T32 | S      | Link auf `/auth/v1/verify` leitet eine fremde Sitzung an die Weiterleitung     | Einmal-Ticket aus der Mail, an die Adresse gebunden; ohne Ticket keine Sitzung und kein Abmelden                                                                  | `account-takeover.test.ts`                        |
| T33 | S/I    | Weiterleitung mit Tokens auf eine fremde Adresse trotz Freigabeliste           | Vergleich der geparsten Adresse nach Schema, Host und Pfad; keine Zugangsdaten in der Adresse, kein Wechsel auf `http`                                            | `redirects.test.ts`                               |
| T34 | E      | Inhaber des Service-Keys macht sich zum Plattform-Admin                        | Zugangsdaten, Sperre und Löschen von Plattform-Admins verweigert; `auth.admin.*` im Audit-Log                                                                     | `account-takeover.test.ts`                        |
| T35 | T      | Vorbelegte Registrierungsdaten für fremde Adressen                             | Daten hängen an der serverseitig vergebenen Benutzer-ID                                                                                                           | `account-takeover.test.ts`                        |
| T36 | S      | Unbemerkte Kontoübernahme mit gestohlener Sitzung                              | Hinweis-Mails nach Passwort- und Adressänderung, bei Adressen an die bisherige                                                                                    | `account-takeover.test.ts`                        |
| T37 | T      | SSRF über IPv4 in IPv6-Schreibweise                                            | Eingebettete IPv4-Adressen werden ausgewertet, reservierte Netze gesperrt                                                                                         | `safe-fetch.test.ts`                              |
| T38 | E      | KI-Assistent (auch durch eingeschleuste Anweisungen) führt Aktionen selbst aus | Jede Aktion einzeln durch einen Admin mit 2FA im Browser freigegeben, an Token, Werkzeug und Argumente gebunden, einmalig, 5 Minuten; Vorschau zeigt Werte        | `mcp.test.ts`                                     |
| T39 | E      | MCP-SQL greift auf Plattformdaten zu                                           | eigener Datenbank-Login ohne Sonderrechte, vor jedem Lauf geprüft; frisches Backup nötig                                                                          | `mcp-sql-migration.test.ts`                       |
| T40 | S      | Missbrauch der OAuth-Anmeldung für MCP                                         | feste Rücksprungadresse, PKCE S256, 15-Minuten-Tokens, rotierende Refresh-Tokens mit Widerruf bei Wiederverwendung, Zustimmung nur mit 2FA von derselben Herkunft | `mcp-oauth.test.ts`, `mcp-oauth-browser.test.ts`  |
| T41 | T      | Edge Functions und verwaltete Functions greifen auf den Host zu                | ohne Unterprozesse und FFI; verwaltete Functions zusätzlich ohne Netz, Dateien und Umgebung                                                                       | `supabase-db-edge.test.ts`, `mcp-managed.test.ts` |
| T42 | D      | Benutzer verschicken Mails oder Push-Nachrichten an Dritte                     | nur Service-Rolle und Eigentümer dürfen senden; nur bekannte Push-Dienste                                                                                         | `notify.test.ts`                                  |

## 5. Bekannte Restrisiken / offene Punkte

| Risiko                                                               | Bewertung                              | Geplante Maßnahme                                                                     |
| -------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------- |
| Anmeldung über Google/OIDC fragt TOTP nicht ab                       | niedrig–mittel                         | zweiter Faktor beim Anbieter erzwingen; ggf. Bestätigung pro Sitzung speichern        |
| `list-sessions` (Better Auth) liefert Session-Tokens an Browser-JS   | niedrig (CSP mindert XSS)              | Upstream-Option prüfen / Proxy-Endpunkt ohne Token                                    |
| Sign-up kann existierende E-Mails offenlegen (`USER_ALREADY_EXISTS`) | niedrig–mittel                         | Verhalten von Better Auth mit Verifizierungspflicht prüfen; ggf. einheitliche Antwort |
| Rate-Limit der Kompat-Auth-Endpunkte nur pro Instanz                 | niedrig (DB-Sperre greift global)      | gemeinsamer Store über PostgreSQL                                                     |
| `SECURITY DEFINER`-Funktionen der Anwendung (z. B. FridgeOS)         | anwendungsabhängig                     | Migrator prüft `search_path` und Berechtigungsprüfungen (Phase 5)                     |
| Refresh-Tokens von `/auth/v1` werden nicht rotiert (Token = Sitzung) | niedrig–mittel (jederzeit widerrufbar) | Rotation mit Erkennung von Wiederverwendung                                           |
| DNS-Rebinding zwischen Prüfung und Verbindung bei `ctx.fetch`        | niedrig                                | Verbindung an die geprüfte Adresse binden                                             |
| Dateibasierte Edge Functions haben Dateizugriff und den Service-Key  | nur eigener Code                       | keine fremden Functions einspielen                                                    |
| OpenAPI-Spezifikation öffentlich                                     | niedrig                                | optional abschaltbar machen                                                           |
| Setup-Endpunkt: theoretische Race bei paralleler Einrichtung         | sehr niedrig (Token nötig)             | Advisory-Lock                                                                         |

## 6. Sicherheitsprüfungen

- Automatisiert in CI: Typen, Lint (`noExplicitAny`, `noDangerouslySetInnerHtml`), Modulgrenzen, Unit- und Integrationstests (Sicherheitsfälle s. o.), `pnpm audit`, gitleaks, zizmor.
- Manuell: Review anhand der Trail-of-Bits-Skills `sharp-edges` und `insecure-defaults` (Konfiguration schlägt bei unsicheren Werten fehl: kurze Secrets, `MAIL_TRANSPORT=log` in Produktion mit Verifizierungspflicht, halb gesetzte OAuth-Daten).
- Penetrationstests (z. B. Strix) ausschließlich gegen eigene, isolierte Testumgebungen. Noch nicht durchgeführt.
