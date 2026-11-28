# ADR 0007: In-Process-Event-Bus jetzt, persistente Outbox für dauerhafte Ereignisse

- Status: angenommen · Datum: 2026-11-28

## Entscheidung

Module kommunizieren über einen typisierten In-Process-`EventBus` (fehlerisoliert). Ereignisse, die Neustarts überleben müssen (Realtime, Webhooks, Billing), werden ab 0.4 in einer Outbox-Tabelle gespeichert; LISTEN/NOTIFY dient nur als Weckruf über eine dedizierte Verbindung (nicht über Transaction-Pooler), nie als Wahrheitsquelle.
