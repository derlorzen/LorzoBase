# Fehlercodes

Native API (`/api/v1/*`) antwortet im Fehlerfall immer mit

```json
{ "error": { "code": "TENANT_ACCESS_DENIED", "message": "no access to this tenant", "details": {} } }
```

`code` ist stabil und für Programmlogik gedacht; `message` ist für Menschen.

| Code                            | HTTP | Bedeutung                                                                                                                         |
| ------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| `BAD_REQUEST`                   | 400  | Ungültige Anfrage (z. B. durch Datenbankfunktion abgelehnt)                                                                       |
| `VALIDATION_FAILED`             | 400  | Eingabe verletzt Schema oder Policy (`details.issues` bzw. `details.code = weak_password`)                                        |
| `TENANT_REQUIRED`               | 400  | Operation benötigt einen Mandanten                                                                                                |
| `UNAUTHENTICATED`               | 401  | Keine oder ungültige Anmeldedaten                                                                                                 |
| `INVALID_CREDENTIALS`           | 401  | Anmeldung fehlgeschlagen                                                                                                          |
| `SESSION_EXPIRED`               | 401  | Sitzung abgelaufen                                                                                                                |
| `FORBIDDEN`                     | 403  | Berechtigung fehlt (`details.permission`), CSRF-Ablehnung, Reauthentifizierung nötig (`details.code = reauthentication_required`) |
| `ACCOUNT_BANNED`                | 403  | Konto gesperrt                                                                                                                    |
| `EMAIL_NOT_VERIFIED`            | 403  | E-Mail zuerst bestätigen                                                                                                          |
| `TENANT_ACCESS_DENIED`          | 403  | Kein Zugriff auf diesen Mandanten                                                                                                 |
| `NOT_FOUND` / `MODULE_DISABLED` | 404  | Ressource nicht vorhanden / Modul deaktiviert                                                                                     |
| `CONFLICT`                      | 409  | Konflikt (z. B. noch referenziert, `details.code = owns_tenants`)                                                                 |
| `VERSION_CONFLICT`              | 409  | Optimistic Locking: Ressource wurde zwischenzeitlich geändert                                                                     |
| `ALREADY_EXISTS`                | 409  | Eindeutigkeitsverletzung                                                                                                          |
| `SETUP_ALREADY_COMPLETED`       | 409  | Ersteinrichtung bereits erfolgt                                                                                                   |
| `GONE`                          | 410  | Nicht mehr verfügbar                                                                                                              |
| `PAYLOAD_TOO_LARGE`             | 413  | Body zu groß                                                                                                                      |
| `ACCOUNT_LOCKED`                | 423  | Zu viele Fehlversuche (`details.retryAfterSeconds`)                                                                               |
| `RATE_LIMITED`                  | 429  | Rate-Limit erreicht                                                                                                               |
| `INTERNAL`                      | 500  | Unerwarteter Fehler (Details nur im Server-Log)                                                                                   |
| `SERVICE_UNAVAILABLE`           | 503  | Datenbank nicht erreichbar / Timeout                                                                                              |

## Data API (`/api/v1/data`, `/api/v1/rpc`, `/rest/v1`)

PostgREST-kompatible Codes: `PGRST100` (Syntax), `PGRST102` (Body), `PGRST105` (Operation nicht freigegeben, 405), `PGRST106` (Update/Delete ohne Filter), `PGRST200`/`PGRST201` (Relation nicht gefunden/mehrdeutig), `PGRST202` (Funktion/Argument), `PGRST204` (Spalte nicht schreibbar), `PGRST205` (Ressource nicht freigegeben), `PGRST301` (Anmeldung nötig), `42501` (RLS/Rechte), `P0001` (von Datenbankfunktion ausgelöst, `message`/`hint` werden durchgereicht), `23505`/`23503` (409).

Unter `/rest/v1` ist das Format `{ code, message, details, hint }` (wie PostgREST). Unter `/api/v1` ist es das native Format oben.

## Supabase-Auth-Kompatibilität (`/auth/v1`)

`{ code, error_code, msg }` mit `invalid_credentials`, `email_not_confirmed`, `user_already_exists`, `weak_password`, `over_request_rate_limit`, `user_banned`, `signup_disabled`, `refresh_token_not_found`, `mfa_verification_required`, `bad_jwt`, `no_api_key`.

### Administrative MCP API

`POST /mcp` uses the scoped bearer or OAuth credential. Browser-only admin routes under `/api/v1/admin/mcp/administration`, `/schema-diff`, `/registry/preview`, `/registry/apply`, `/tokens`, `/approvals` and `/oauth/clients` are described in [MCP](../modules/mcp.md). Registry activation requires an MFA browser session, an active scoped token, exact revision and preview checksum. Stale revisions and changed checksums return `CONFLICT`; absent permissions return `FORBIDDEN`. MCP tool errors are returned as tool results with `isError` and a structured error code, not as successful changes.
