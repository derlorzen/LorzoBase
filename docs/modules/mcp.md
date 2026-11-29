# MCP-Server (KI-Zugang)

Mit dem Modul `mcp` (`LORZ_MODULES=…,mcp`, standardmäßig aus) können KI-Assistenten wie Claude über das [Model Context Protocol](https://modelcontextprotocol.io) mit einer LorzoBase-Instanz arbeiten: Schema ansehen, lesend abfragen, Fehler und Logs untersuchen, Functions prüfen. Umsetzung mit dem offiziellen `@modelcontextprotocol/sdk` (Streamable HTTP, zustandslos, JSON-Antworten).

## Einrichten

1. Modul aktivieren, neu starten.
2. **Admin → Betrieb → KI-Zugang (MCP)** → _Token anlegen_: Name, Rechte (_Lesen_ oder _Lesen und Aktionen_), Gültigkeit (Standard 90 Tage).
3. Den angezeigten Befehl übernehmen – das Token erscheint nur einmal:

```sh
claude mcp add --transport http lorzobase https://api.example.com/mcp \
  --header "Authorization: Bearer lorz_mcp_…"
```

Andere Clients: Endpunkt `https://<host>/mcp`, Header `Authorization: Bearer lorz_mcp_…`.

## Werkzeuge

| Werkzeug                                        | Rechte   | Inhalt                                                                               |
| ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `overview`                                      | Lesen    | Version, Module, Anzahl Benutzer/Mandanten/Dateien, Datenbankgröße, Anfragestatistik |
| `list_schemas`, `list_tables`, `describe_table` | Lesen    | Struktur, RLS-Policies, Grants (wie [Datenbank-Ansicht](database-browser.md))        |
| `query`                                         | Lesen    | eine lesende SQL-Abfrage, max. 500 Zeilen, 10 s; nur Anwendungsschemas               |
| `list_users`, `list_tenants`                    | Lesen    | ohne Zugangsdaten                                                                    |
| `list_buckets`, `list_objects`                  | Lesen    | nur Metadaten, keine Dateiinhalte                                                    |
| `list_functions`, `function_invocations`        | Lesen    | inkl. Fehlermeldungen und `ctx.log`-Zeilen                                           |
| `recent_errors`, `audit_log`, `list_backups`    | Lesen    | Betrieb und Nachvollziehbarkeit                                                      |
| `invoke_function`, `create_backup`              | Aktionen | nur mit Bestätigung (siehe unten)                                                    |

## Sicherheit

- **Tokens** (`lorz_mcp_…`, 256 Bit) werden nur als SHA-256-Hash gespeichert, sind widerrufbar und laufen ab. Ein Token handelt mit den Rechten des Admins, der es angelegt hat; bei jeder Anfrage wird geprüft, dass dieser noch Plattform-Admin und nicht gesperrt ist.
- **Keine Geheimnisse**: Interne Schemas (Sitzungen, Passwort-Hashes, Schlüsselmaterial, Jobs) sind über `query` nicht lesbar – dieselbe Rolle `<prefix>_inspect` wie die Datenbank-Ansicht. Secrets-Werte gibt es über MCP gar nicht.
- **Aktionen in zwei Schritten**: Der erste Aufruf führt nichts aus, sondern beschreibt die Aktion und liefert einen Bestätigungscode, gebunden an Token, Werkzeug und exakt diese Argumente (5 Minuten gültig). Erst der zweite Aufruf mit Code führt aus. So sieht der Mensch im Chat, was passieren wird.
- **Audit**: Abfragen (`database.query`, `via: mcp:<token-id>`), Aktionen (`mcp.action_executed`) sowie Anlegen und Widerrufen von Tokens stehen im Audit-Log.
- 120 Anfragen pro Minute; der Endpunkt nutzt keine Cookies (kein CSRF).
