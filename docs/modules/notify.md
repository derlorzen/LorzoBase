# Push und App-Mails (Modul `notify`)

Benachrichtigungen, die Apps sonst selbst bauen: **Web Push** an alle Geräte eines Benutzers und **eigene Mails** der App. Beides wird aus SQL, Functions oder Triggern ausgelöst und über eine gemeinsame Warteschlange zugestellt: mit Wiederholungen, Zeitplanung und Schutz vor doppeltem Versand.

Das Modul ist opt-in: `LORZ_MODULES=…,notify`. Ohne das Modul gibt es weder Tabellen noch Worker noch Datenbankverbindung.

## So funktioniert es

- `lorz.send_push(…)` und `lorz.send_mail(…)` schreiben eine Zeile in `lorz.notify_outbox`. Das geschieht **in der Transaktion des Aufrufers**: Wird sie zurückgerollt, geht nichts raus.
- Nach dem Commit weckt ein `NOTIFY` den Worker. Es gibt kein Polling: Zwischen zwei Nachrichten schläft der Worker bis zur nächsten fälligen Nachricht, höchstens 5 Minuten.
- Jede Nachricht stellt immer nur eine Instanz zu (`SKIP LOCKED`). Die Reservierung gilt 5 Minuten und wird während der Zustellung verlängert. Stürzt der Prozess ab, nachdem der Mailserver die Nachricht angenommen hat, aber bevor das vermerkt ist, geht sie ein zweites Mal raus (_at least once_).
- **Fehler** werden wiederholt: nach 1 min, 4 min, 16 min, ~1 h, ~4 h, dann alle 6 h. `NOTIFY_MAX_ATTEMPTS` (Standard 6) begrenzt die Versuche, danach ist der Status `failed`.
- Erledigte Nachrichten bleiben `NOTIFY_RETENTION_DAYS` (Standard 14) in der Tabelle, mit `status`, `attempts`, `last_error` und `result`.

| Status    | Bedeutung                                                                                |
| --------- | ---------------------------------------------------------------------------------------- |
| `pending` | wartet (geplant oder vor dem nächsten Versuch)                                           |
| `sending` | wird gerade zugestellt                                                                   |
| `sent`    | zugestellt (Push: an mindestens ein Gerät)                                               |
| `skipped` | nichts zuzustellen: kein Gerät, Adresse gesperrt (Zustellprobleme), Benutzer ohne E-Mail |
| `failed`  | endgültig gescheitert                                                                    |

## Aufrufen

Ausführen dürfen die Service-Rolle (`ctx.serviceDb` in Functions, Jobs), der Eigentümer (Migrationen, `SECURITY DEFINER`-Funktionen, Trigger) und `service_role`. **Angemeldete Benutzer nicht direkt**, sonst könnte jeder beliebige Mails verschicken. Für Aktionen von Benutzern eine eigene `SECURITY DEFINER`-Funktion schreiben, die prüft, wer an wen schreiben darf.

```sql
-- Push an alle Geräte eines Benutzers
select lorz.send_push(
  p_user_id    => member.user_id,
  p_title      => 'Training fällt aus',
  p_body       => 'Halle 2 ist heute gesperrt',
  p_url        => '/termine/42',          -- öffnet der Service Worker beim Klick
  p_tag        => 'training-42',          -- ersetzt eine ältere Meldung mit demselben Tag
  p_urgency    => 'high',                 -- very-low | low | normal | high
  p_ttl_seconds => 3600,                  -- so lange hält der Push-Dienst die Meldung vor
  p_send_at    => now() + interval '1 hour',
  p_dedupe_key => 'training-42:' || member.user_id)
from team_members member where member.team_id = 7;

-- Mail an eine Adresse oder an die aktuelle Adresse eines Benutzers
select lorz.send_mail('vorstand@verein.example', 'Neue Anmeldung', 'Max hat sich angemeldet.', p_tag => 'signup');
select lorz.send_mail_to_user(user_id, 'Erinnerung', 'Bitte bestätige deinen Termin.',
                              p_html => '<p>Bitte <b>bestätige</b> deinen Termin.</p>',
                              p_reply_to => 'trainer@verein.example',
                              p_dedupe_key => 'reminder:' || termin_id);
```

- **`p_dedupe_key`**: Derselbe Schlüssel ergibt keine zweite Nachricht; die Funktion gibt die ID der vorhandenen zurück. Das passt für Cron-Erinnerungen, die mehrfach laufen.
- **Mails:** Ohne `p_html` wird der Text im Layout der Plattform verschickt. Versendet wird über den konfigurierten Versand (`SMTP_URL`, Einrichtungsassistent im Admin). Mails erscheinen im Zustellprotokoll als `app:<tag>`; die Sperre nach wiederholten Fehlern gilt auch hier. Grenzen: Betreff 300 Zeichen, Text und HTML je 1 MB.
- **Push-Inhalt:** Der Service Worker bekommt JSON `{ title, body?, url?, tag?, data? }`, höchstens 3500 Bytes.

Aus einer Function:

```ts
await ctx.serviceDb((db) =>
  db.query("select lorz.send_push($1, $2, p_url => $3)", [userId, "Neue Nachricht", `/chat/${chatId}`]),
);
```

Für supabase-js (`rpc`) eine Funktion in `public` anlegen, die nach eigener Prüfung `lorz.send_push` aufruft, und sie in der Data API freigeben.

## Web Push im Browser

Schlüssel (VAPID): Mit `LORZ_MASTER_KEYS` erzeugt LorzoBase beim ersten Start ein Schlüsselpaar. Der private Schlüssel liegt nur mit dem Master-Key versiegelt in `lorz.push_vapid`. Alternativ `PUSH_VAPID_PUBLIC_KEY`/`PUSH_VAPID_PRIVATE_KEY` setzen (`lorz push:keys` erzeugt ein Paar). Beim Umzug einer App die bisherigen Schlüssel eintragen, dann bleiben bestehende Browser-Abos gültig. Kontaktadresse für die Push-Dienste: `PUSH_VAPID_SUBJECT`, Standard ist die Adresse aus `MAIL_FROM`.

```ts
// Seite: nach einem Klick (Browser verlangen eine Nutzeraktion)
const registration = await navigator.serviceWorker.register("/sw.js");
if (client.push.supported()) await client.push.subscribe(registration); // false = abgelehnt
// Abmelden: await client.push.unsubscribe(registration);
// Geräte anzeigen: (await client.push.devices()).items
```

```js
// sw.js
self.addEventListener("push", (event) => {
  const m = event.data?.json() ?? {};
  event.waitUntil(self.registration.showNotification(m.title, { body: m.body, tag: m.tag, data: m }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow(event.notification.data?.url ?? "/"));
});
```

HTTP ohne SDK: `GET /api/v1/push/public-key`, dann `POST /api/v1/push/subscriptions` mit dem JSON von `pushManager.subscribe()`. `GET` liefert die eigenen Geräte, `DELETE` (Body `{ endpoint }`) meldet ein Gerät ab. Ein Gerät gehört dem zuletzt angemeldeten Benutzer; pro Benutzer werden höchstens 20 Geräte gespeichert.

## Sicherheit

- Verschlüsselung nach RFC 8291 (aes128gcm), Absenderkennung nach RFC 8292 (VAPID, ES256), umgesetzt mit `node:crypto` ohne weitere Abhängigkeiten und gegen die Testvektoren des RFC geprüft.
- **Nur bekannte Push-Dienste** werden angenommen und angesprochen: Chrome/Edge (FCM), Firefox, Safari und Windows, immer über https. Private Adressen sind gesperrt. Weitere Dienste mit `PUSH_ALLOWED_HOSTS`. Damit kann niemand über ein gefälschtes Abo Anfragen ins interne Netz auslösen.
- Abgemeldete oder abgelaufene Geräte (Antwort 404/410) werden sofort gelöscht.
- Endpunkte sind geheime Adressen der Push-Dienste: Die API zeigt nur den Dienst (Host), nie die Adresse.
- **Datensparsam:** Sobald eine Nachricht erledigt ist, werden Text, HTML, Push-Text und -Daten gelöscht. Bis zum Ablauf von `NOTIFY_RETENTION_DAYS` bleiben nur Empfänger, Betreff bzw. Titel, Tag, Status und Fehler.
- Mail-Adressen werden geprüft, Zeilenumbrüche im Betreff entfernt (keine Header-Injection).

## Umzug von Supabase-Apps

Push und Mail aus Supabase-Projekten (z. B. `web-push` oder `nodemailer` in Edge Functions) laufen mit dem Modul `supabase-db` unverändert weiter. Dieses Modul ersetzt den Eigenbau, wenn eine App ihn loswerden will: Abo-Tabelle, Schlüsselverwaltung, Versand-Function, Retry-Logik und Cron-Auslöser entfallen. Die eigene Benachrichtigungstabelle kann per Trigger `lorz.send_push` aufrufen.
