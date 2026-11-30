# Realtime

- **Transport:** Server-Sent Events (`GET /api/v1/realtime/stream?channel=…`) – HTTP-, Proxy- und CDN-freundlich, reicht für Benachrichtigungen, Datensatzänderungen und Job-Status. Für Broadcast und Presence zusätzlich **WebSockets** (siehe unten).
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

## WebSockets: Broadcast und Presence

Zwei Endpunkte auf demselben Kern:

| Endpunkt                 | Für                                            | Inhalt                                                                                                                   |
| ------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `/api/v1/realtime/ws`    | `@lorzobase/sdk` (`client.realtime.channel()`) | gespeicherte Ereignisse (mit Fortsetzen nach Verbindungsabbruch), Broadcast, Presence                                    |
| `/realtime/v1/websocket` | supabase-js (`supabase.channel()`)             | Phoenix-Protokoll (vsn 2.0.0 und 1.0.0): Broadcast, Presence, `setAuth`, Heartbeat – mit dem offiziellen Client getestet |

```ts
// @lorzobase/sdk
const room = client.realtime
  .channel("lobby", { presenceKey: user.id })
  .on("cursor", (p) => draw(p))
  .onPresence((state) => setOnline(Object.keys(state)));
await room.subscribe();
room.track({ name: user.name });
room.send("cursor", { x, y });

// supabase-js – unverändert
supabase
  .channel("lobby")
  .on("broadcast", { event: "cursor" }, ({ payload }) => draw(payload))
  .subscribe();
```

**Kanäle**

- Namen im LorzoBase-Schema (`tenant:<id>:…`, `user:<id>:…`, `public:…`) werden wie bei SSE geprüft. Empfangen: `realtime.subscribe` bzw. nur der eigene Benutzer. Senden (Broadcast, Presence): `data.write`, eigener Benutzer bzw. angemeldet. Gespeicherte Ereignisse dieser Kanäle kommen über WebSocket mit; bei supabase-js als Broadcast-Nachricht.
- Andere Namen (z. B. `lobby`, `room-1`) sind **offene Räume** für Broadcast und Presence, wie öffentliche Supabase-Kanäle – auch ohne Anmeldung, nur mit dem Publishable Key. Abschaltbar mit `REALTIME_OPEN_CHANNELS=false`.
- supabase-js `private: true` akzeptiert nur Schema-Namen.
- `postgres_changes` gibt es mit dem Opt-in-Modul `supabase-db` für umgezogene Supabase-Projekte: Tabellen in der Publikation `supabase_realtime` bekommen einen Trigger, Änderungen werden pro Abonnent mit dessen RLS nachgeladen, Filter wie `col=eq.wert` funktionieren. Ohne das Modul wird die Anmeldung mit einer klaren Fehlermeldung abgelehnt; für neue Projekte ist `lorz.realtime_row_change` auf Tenant-Kanälen der schlankere Weg.

**Schutz:** Bei Anmeldung per Cookie muss der `Origin` vertrauenswürdig sein (`PUBLIC_URL`, `CORS_ORIGINS`) – kein Cross-Site WebSocket Hijacking. Tokens werden in Nachrichten gesendet, nicht in der URL. Nachrichten pro Verbindung werden der Reihe nach verarbeitet; 50 pro Sekunde, sonst Trennung. Broadcast höchstens `REALTIME_MAX_BROADCAST_BYTES` (64 KB), Presence-Zustand 4 KB, 100 Kanäle pro Verbindung. Zugang und Token werden jede Minute erneut geprüft.

**Mehrere Instanzen:** Broadcasts bis etwa 7 KB werden per Postgres `NOTIFY` an alle Instanzen verteilt. Presence gilt pro Instanz; Clients eines Raums sollten auf derselben Instanz landen (Sticky Sessions).
