# E-Mail

LorzoBase verschickt Systemmails (Bestätigung, Passwort, Einladung, Magic Link, Anmeldecode, Kontosperre) über SMTP. Gespeichert werden nur Metadaten: Vorlage, Sprache, **Hash** und Domain des Empfängers, Status, Versuche und Fehler – nie Adressen oder Inhalte.

Eigene Mails der App (Benachrichtigungen, Erinnerungen) verschickt das Modul [`notify`](notify.md) mit `lorz.send_mail` über denselben Versand, mit Warteschlange und Wiederholungen.

## Konfiguration

| Variable              | Bedeutung                                                                               |
| --------------------- | --------------------------------------------------------------------------------------- |
| `MAIL_TRANSPORT`      | `smtp` (Versand) oder `log` (nur Server-Log, für Entwicklung)                           |
| `SMTP_URL`            | z. B. `smtp://user:pass@smtp-relay.brevo.com:587` (STARTTLS) oder `smtps://…:465` (TLS) |
| `MAIL_FROM`           | Absender, z. B. `MeineApp <no-reply@example.com>`                                       |
| `MAIL_DEFAULT_LOCALE` | `de` oder `en`                                                                          |

In Produktion mit E-Mail-Bestätigung ist `MAIL_TRANSPORT=smtp` Pflicht.

## Admin → Betrieb → E-Mail

- **Übersicht**: Versandart, SMTP-Server (Host und Port, nie Zugangsdaten), zugestellt, fehlgeschlagen und unterdrückt in 24 Stunden und 7 Tagen, Domains mit den meisten Fehlern.
- **Testmail** an eine Adresse; **Verbindung testen** prüft Verbindung und Anmeldung am SMTP-Server, ohne zu senden.
- **Zustellprotokoll** mit Filter nach Status. Die Suche nach einer Adresse bildet serverseitig den Hash – die Adresse selbst ist nicht gespeichert.
- **Sperre aufheben**: Nach 5 Fehlern in 24 Stunden wird an eine Adresse nichts mehr geschickt (schützt den Ruf des Absenders). Nach Korrektur (z. B. Postfach wieder erreichbar) lässt sich das aufheben.
- **SMTP einrichten**: Vorlagen für Brevo, Mailgun (EU), Amazon SES, Postmark, Mailjet, ALL-INKL, Microsoft 365, Google Workspace und Mailpit. Erzeugt `MAIL_TRANSPORT`, `SMTP_URL` (Zugangsdaten URL-kodiert) und `MAIL_FROM` zum Kopieren; _Mit diesen Daten testen_ prüft die Verbindung, ohne etwas zu speichern. Erlaubte Ports: 25, 465, 587, 2525, 1025.
- **DNS der Absenderdomain**: prüft MX, SPF (genau ein Eintrag, `-all`/`~all`, kein `+all`, höchstens 10 Abfragen), DKIM (mit dem Selektor des Anbieters) und DMARC (`p=none` nur beobachtend) und erklärt, was zu tun ist.

Alle Aktionen stehen im Audit-Log (`mail.test_sent`, `mail.smtp_verified`, `mail.unsuppressed`).

## Zustellbarkeit in Kürze

1. Eigene Absenderdomain verwenden, keine Freemail-Adresse.
2. SPF: ein TXT-Eintrag `v=spf1 include:<anbieter> -all`.
3. DKIM: den vom Anbieter vorgegebenen Eintrag unter `<selektor>._domainkey.<domain>` anlegen.
4. DMARC: mit `v=DMARC1; p=none; rua=mailto:dmarc@<domain>` beginnen, nach einigen Tagen auf `quarantine` oder `reject` stellen.
5. Testmail schicken und in den Mail-Headern auf `spf=pass`, `dkim=pass`, `dmarc=pass` achten.

## API

| Methode | Pfad                                         | Zweck                                                            |
| ------- | -------------------------------------------- | ---------------------------------------------------------------- |
| GET     | `/api/v1/admin/mail/overview`                | Versandart, Absender, Statistik                                  |
| GET     | `/api/v1/admin/mail/log?status&email&cursor` | Zustellprotokoll                                                 |
| POST    | `/api/v1/admin/mail/test`                    | `{ to, locale? }`                                                |
| POST    | `/api/v1/admin/mail/verify`                  | `{ smtpUrl? }` – aktive oder vorgeschlagene Konfiguration testen |
| GET     | `/api/v1/admin/mail/dns?domain&selectors`    | DNS-Prüfung                                                      |
| POST    | `/api/v1/admin/mail/unsuppress`              | `{ email }`                                                      |
