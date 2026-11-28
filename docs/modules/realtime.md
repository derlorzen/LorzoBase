# Realtime

- **Transport:** Server-Sent Events (`GET /api/v1/realtime/stream?channel=…`). Der Kanal ist HTTP-, Proxy- und CDN-freundlich und reicht für Benachrichtigungen, Datensatzänderungen und Job-Status. WebSockets sind bewusst noch nicht enthalten; sie folgen erst bei bidirektionalem Bedarf (z. B. Presence).
- **Zuverlässigkeit:** Jedes Ereignis wird zuerst in `lorz.realtime_events` (Outbox) geschrieben. `NOTIFY` weckt die Server nur auf und trägt keine Daten. Verpasste Ereignisse holt der Client über `Last-Event-ID` nach, mit garantierter Reihenfolge und ohne Duplikate pro Verbindung. Die Aufbewahrung ist über `REALTIME_RETENTION_HOURS` einstellbar.
- **Verbindung:** Eine dedizierte LISTEN-Verbindung pro Prozess, nie über PgBouncer im Transaction-Mode. Automatischer Reconnect; zusätzlich ein Sicherheits-Poll alle 5 s.
- **Kanäle:** `tenant:<id>:<topic>` (Recht `realtime.subscribe`), `user:<id>:<topic>` (nur der Benutzer selbst), `public:<topic>`. Die Rechte werden beim Abonnieren und danach jede Minute geprüft. Bei Entzug wird der Stream geschlossen.
- **Datensatzänderungen:** `lorz.realtime_row_change('tenant_id', 'id')` als Trigger sendet nur Operation und Primärschlüssel. Der Client lädt die Daten über die Data API nach, sodass RLS nie umgangen wird.
- **Senden:** serverseitig über `ctx.publish` (Functions) bzw. `lorz.realtime_publish()`. Clients senden über `POST /api/v1/realtime/publish`, und zwar nur an Mandanten mit `data.write` oder an den eigenen Benutzerkanal.
- **Limits:** `REALTIME_MAX_CONNECTIONS`, `REALTIME_MAX_PER_PRINCIPAL`, Heartbeat alle 25 s.

```ts
const sub = client.realtime.subscribe(
  [client.realtime.tenantChannel(tenantId, "table.inventory_batches")],
  (m) => {
    if (m.event === "update") refetch(m.payload.id);
  },
);
```
