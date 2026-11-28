# Monitoring

## Health

`GET /health/live` (Liveness) und `GET /health/ready` (Datenbank erreichbar) – ohne Authentifizierung, vom Rate-Limit ausgenommen.

## Prometheus

`METRICS_ENABLED=true` aktiviert `GET /metrics` (Bibliothek [prom-client](https://github.com/siimon/prom-client), Apache-2.0).

- Zugriff nur mit `Authorization: Bearer $METRICS_TOKEN`; ohne Token nur von `127.0.0.1`/`::1` (z. B. Sidecar).
- Metriken: Prozess/Node-Laufzeit (`lorz_process_*`, `lorz_nodejs_*`), `lorz_http_requests_total` und `lorz_http_request_duration_seconds` je Methode und **Routen-Vorlage** (z. B. `/rest/v1/:table`; unbekannte URLs werden als `unmatched` zusammengefasst, damit die Kardinalität begrenzt bleibt), `lorz_db_pool_connections` je Pool und Zustand, `lorz_realtime_connections`, `lorz_build_info`.
- Es werden keine Benutzerdaten, IDs oder Rohpfade exportiert.

```yaml
scrape_configs:
  - job_name: lorzobase
    authorization: { credentials_file: /etc/prometheus/lorz-token }
    static_configs: [{ targets: ["lorzobase:3000"] }]
```

Sinnvolle Alarme: Anteil `status="5xx"` > 1 %, `lorz_db_pool_connections{state="waiting"} > 0` über mehrere Minuten, p95 von `lorz_http_request_duration_seconds` > 1 s.
