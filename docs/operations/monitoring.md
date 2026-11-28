# Monitoring

## Health

`GET /health/live` (Liveness) und `GET /health/ready` (Datenbank erreichbar) – ohne Authentifizierung, vom Rate-Limit ausgenommen.

## Prometheus

`METRICS_ENABLED=true` aktiviert `GET /metrics` (Bibliothek [prom-client](https://github.com/siimon/prom-client), Apache-2.0).

- Zugriff nur mit `Authorization: Bearer $METRICS_TOKEN`; ohne Token nur direkt von `127.0.0.1`/`::1` (z. B. Sidecar) – Anfragen mit Proxy-Headern (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`) werden dann abgelehnt, damit ein Reverse Proxy auf demselben Host die Metriken nicht versehentlich veröffentlicht. In Produktion immer einen Token setzen.
- Metriken: Prozess/Node-Laufzeit (`lorz_process_*`, `lorz_nodejs_*`), `lorz_http_requests_total` und `lorz_http_request_duration_seconds` je Methode und **Routen-Vorlage** (z. B. `/rest/v1/:table`; unbekannte URLs werden als `unmatched` zusammengefasst, damit die Kardinalität begrenzt bleibt), `lorz_db_pool_connections` je Pool und Zustand, `lorz_realtime_connections`, `lorz_build_info`.
- Es werden keine Benutzerdaten, IDs oder Rohpfade exportiert.

```yaml
scrape_configs:
  - job_name: lorzobase
    authorization: { credentials_file: /etc/prometheus/lorz-token }
    static_configs: [{ targets: ["lorzobase:3000"] }]
```

Sinnvolle Alarme: Anteil `status="5xx"` > 1 %, `lorz_db_pool_connections{state="waiting"} > 0` über mehrere Minuten, p95 von `lorz_http_request_duration_seconds` > 1 s.

## Anfrageprotokoll im Admin

Admin → System zeigt die letzten 500 fehlerhaften (Status ≥ 400) und langsamen (≥ 1 s) Anfragen **dieser Instanz** (`GET /api/v1/admin/requests`). Gespeichert werden nur Zeit, Request-ID, Methode, **Routen-Vorlage**, Status, Dauer, Fehlercode und Art des Aufrufers – keine URLs mit IDs, keine Query-Parameter, keine Fehlermeldungen und keine Benutzerdaten. Der Puffer liegt im Speicher und ist nach einem Neustart leer; für dauerhafte Logs stdout (JSON, pino) an Loki/ELK o. Ä. weiterleiten. Die Request-ID steht auch im Antwort-Header `x-request-id` und in den Serverlogs.
