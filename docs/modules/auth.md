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

## Sicherheitsmerkmale

- **Kontosperre** nach `AUTH_LOCKOUT_THRESHOLD` Fehlversuchen (datenbankgestützt, gilt über alle Instanzen) und Rate-Limits pro Endpunkt (z. B. 5 Magic Links bzw. Codes pro Stunde, 10 Code-Versuche pro Minute, max. 5 Versuche pro Code).
- Magic-Link-Token und E-Mail-Codes werden **gehasht** gespeichert, sind 10 Minuten gültig und nur einmal verwendbar.
- Ohne `AUTH_ALLOW_SIGNUP` legen weder Magic Link, Code noch OIDC neue Konten an.
- OIDC immer mit PKCE; Client-Secrets nur aus der Umgebung (`AUTH_OIDC_PROVIDERS_FILE` für Docker-Secrets), sie erscheinen nie in Logs oder Antworten.
- **2FA-Pflicht für Plattform-Admins** (`AUTH_ADMIN_REQUIRE_2FA`, in Produktion standardmäßig an): Die Admin-API antwortet mit `403 two_factor_required`, bis TOTP aktiviert ist; die Admin-Oberfläche zeigt dann nur die Sicherheitsseite.
- Anonyme Konten sind in `request.jwt.claims` bzw. im Kompat-Token als `is_anonymous: true` markiert. RLS-Policies können Gäste damit gezielt einschränken, z. B. `using (not coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false))`.
- Importierte Supabase-Passwörter (bcrypt) werden weiter akzeptiert.

## Beispiel: Keycloak

```bash
AUTH_OIDC_PROVIDERS='[{"id":"keycloak","name":"Firmen-Login","discoveryUrl":"https://sso.example.com/realms/acme/.well-known/openid-configuration","clientId":"lorzobase","clientSecret":"…"}]'
```

Redirect-URI beim Anbieter: `https://<PUBLIC_URL>/api/auth/oauth2/callback/keycloak`.
