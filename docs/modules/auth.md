# Authentifizierung

Grundlage ist [Better Auth](https://www.better-auth.com) (siehe [ADR 0002](../adr/0002-better-auth.md)). Endpunkte unter `/api/auth/*`, Supabase-kompatibel zusätzlich unter `/auth/v1/*`.

## Anmeldeverfahren

| Verfahren                    | Schalter                     | Endpunkte (Better Auth)                                                           | supabase-js                             |
| ---------------------------- | ---------------------------- | --------------------------------------------------------------------------------- | --------------------------------------- |
| E-Mail + Passwort            | immer                        | `/sign-up/email`, `/sign-in/email`                                                | `signUp`, `signInWithPassword`          |
| Zwei-Faktor (TOTP, Backup)   | immer                        | `/two-factor/*`                                                                   | –                                       |
| Passkeys (WebAuthn)          | immer                        | `/passkey/*`                                                                      | –                                       |
| Google                       | `GOOGLE_CLIENT_ID/SECRET`    | `/sign-in/social` (`provider: "google"`)                                          | –                                       |
| Weitere OIDC/OAuth2-Anbieter | `AUTH_OIDC_PROVIDERS` (JSON) | `/sign-in/social` (`provider: "<id>"`), Callback `/api/auth/oauth2/callback/<id>` | –                                       |
| Magic Link                   | `AUTH_MAGIC_LINK=true`       | `/sign-in/magic-link`, `/magic-link/verify`                                       | –                                       |
| E-Mail-Code (6 Ziffern)      | `AUTH_EMAIL_OTP=true`        | `/email-otp/send-verification-otp`, `/sign-in/email-otp`                          | `signInWithOtp({ email })`, `verifyOtp` |
| Anonyme Gäste                | `AUTH_ANONYMOUS=true`        | `/sign-in/anonymous`; späteres Verknüpfen mit einem echten Konto                  | `signInAnonymously()`                   |

## supabase-js: Mail-Links, Profil und Admin-API

Die Abläufe von GoTrue unter `/auth/v1`, aufgesetzt auf die Better-Auth-Abläufe (keine zweite Token-Logik). Mit dem offiziellen supabase-js getestet.

| supabase-js                                                                         | Verhalten                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resetPasswordForEmail(email, { redirectTo })`                                      | Der Link meldet an und leitet auf `redirectTo` mit `#access_token=…&type=recovery` weiter; supabase-js meldet `PASSWORD_RECOVERY`. Der Link gilt eine Stunde und nur einmal.                                                                                                                                                                                                              |
| `signUp(…, { options: { emailRedirectTo } })`, `resend({ type: "signup" })`         | Der Bestätigungslink leitet mit Sitzung (`type=signup`) auf `emailRedirectTo` weiter.                                                                                                                                                                                                                                                                                                     |
| `updateUser({ password })`                                                          | Passwort-Regeln wie bei der Registrierung; dasselbe Passwort → `same_password`. Andere Sitzungen des Benutzers enden, die aktuelle bleibt.                                                                                                                                                                                                                                                |
| `updateUser({ data })`                                                              | Führt `user_metadata` zusammen (`null` entfernt einen Schlüssel), `name`/`full_name` setzt den Anzeigenamen. Gespeichert wird `user_metadata` mit dem Modul `supabase-db`.                                                                                                                                                                                                                |
| `updateUser({ email }, { emailRedirectTo })`, `resend({ type: "email_change" })`    | Bestätigung an die **neue** Adresse; erst der Link übernimmt sie (`new_email` zeigt die wartende Änderung).                                                                                                                                                                                                                                                                               |
| `flowType: "pkce"` (z. B. `@supabase/ssr`), `exchangeCodeForSession`                | Statt Tokens kommt `?code=`; der Code gilt fünf Minuten, nur einmal und nur mit dem passenden `code_verifier`.                                                                                                                                                                                                                                                                            |
| `auth.admin.listUsers`, `getUserById`, `createUser`, `updateUserById`, `deleteUser` | Nur mit dem Service-Key (Modul `supabase-db`). `ban_duration` (`"24h"`, `"none"`) sperrt bzw. entsperrt und beendet Sitzungen; `email_confirm`, `user_metadata`, `app_metadata` wie bei Supabase. Kein Rate-Limit für den Service-Key. Passwort, E-Mail, Sperre und Löschen von **Plattform-Admins** sind damit nicht möglich (`user_is_platform_admin`). Änderungen stehen im Audit-Log. |

**Wohin Mail-Links führen** (wie GoTrue): Erlaubt sind Adressen auf dem Host der Site URL (`COMPAT_SITE_URL`, Standard: erster Eintrag aus `CORS_ORIGINS`, sonst `PUBLIC_URL`), die Origins aus `PUBLIC_URL` und `CORS_ORIGINS` sowie Muster aus `COMPAT_REDIRECT_URLS` (z. B. `com.example.app://**` für Apps, `https://*.example.com/**`). Im Host steht `*` für genau einen Namensteil, `**` für beliebig viele. Verglichen wird die geparste Adresse, wie der Browser sie öffnet. Alles andere landet auf der Site URL; `javascript:`- und `data:`-Adressen nie. Nach einem Umzug die Werte aus Supabase (Authentication → URL Configuration) übernehmen.

Nicht nachgebildet: Telefon-Anmeldung, `generateLink`, `inviteUserByEmail`, weiches Löschen (`deleteUser(id, true)`) und eine Bestätigung des Adresswechsels zusätzlich an die alte Adresse.

## Sicherheitsmerkmale

- **Hinweis-Mails:** Nach jeder Passwortänderung bekommt der Benutzer eine Mail, nach einem Adresswechsel die **bisherige** Adresse.
- **Kontosperre** nach `AUTH_LOCKOUT_THRESHOLD` Fehlversuchen (datenbankgestützt, gilt über alle Instanzen) und Rate-Limits pro Endpunkt (z. B. 5 Magic Links bzw. Codes pro Stunde, 10 Code-Versuche pro Minute, max. 5 Versuche pro Code).
- Magic-Link-Token und E-Mail-Codes werden **gehasht** gespeichert, sind 10 Minuten gültig und nur einmal verwendbar.
- Ohne `AUTH_ALLOW_SIGNUP` legen weder Magic Link, Code noch OIDC neue Konten an.
- OIDC immer mit PKCE; Client-Secrets nur aus der Umgebung (`AUTH_OIDC_PROVIDERS_FILE` für Docker-Secrets), sie erscheinen nie in Logs oder Antworten.
- **Ein Postfach ersetzt nie den zweiten Faktor**: Ist TOTP aktiviert, führen auch Magic Link, E-Mail-Code und Bestätigungslink nur zur 2FA-Abfrage. `/sign-in/email-otp` antwortet mit `{ twoFactorRedirect: true }`, Mail-Links leiten mit `?twoFactorRedirect=true` weiter; danach meldet `/two-factor/verify-totp` an. Unter `/auth/v1` (supabase-js) gibt es stattdessen den Fehler `mfa_verification_required`, auch beim Link aus `resetPasswordForEmail`. Diese Konten setzen ihr Passwort über `/api/auth/request-password-reset` zurück. Bei Google, OIDC und Passkeys ist der Anbieter bzw. das Gerät für den zweiten Faktor zuständig.
- **2FA-Pflicht für Plattform-Admins** (`AUTH_ADMIN_REQUIRE_2FA`, in Produktion standardmäßig an): Die Admin-API antwortet mit `403 two_factor_required`, bis TOTP aktiviert ist; die Admin-Oberfläche zeigt dann nur die Sicherheitsseite.
- Anonyme Konten sind in `request.jwt.claims` bzw. im Kompat-Token als `is_anonymous: true` markiert. RLS-Policies können Gäste damit gezielt einschränken, z. B. `using (not coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false))`.
- Importierte Supabase-Passwörter (bcrypt) werden weiter akzeptiert.

## Beispiel: Keycloak

```bash
AUTH_OIDC_PROVIDERS='[{"id":"keycloak","name":"Firmen-Login","discoveryUrl":"https://sso.example.com/realms/acme/.well-known/openid-configuration","clientId":"lorzobase","clientSecret":"…"}]'
```

Redirect-URI beim Anbieter: `https://<PUBLIC_URL>/api/auth/oauth2/callback/keycloak`.
