# Projekte, Module und CLI

## Projektordner (wie der `supabase/`-Ordner)

```text
mein-projekt/
├── migrations/            SQL-Migrationen ("0001_x.sql" oder Supabase-Stil "20260820060251_x.sql")
├── functions/             vorgebaute Function-Module (*.mjs, default export)
├── data-api.json          freigegebene Tabellen und RPCs
└── lorz.config.mjs        optional: Module mit eigenen Berechtigungen und Routen
```

`LORZ_PROJECT_DIR=/pfad/mein-projekt` setzen. Beim Start laufen die Projektmigrationen **nach** den Plattform-Modulen. Sie bekommen dieselben Schutzmechanismen: Advisory-Lock, Prüfsummen und Schutz vor älterem Code auf neuerem Schema. Supabase-Migrationsdateien können unverändert übernommen werden. Nur die Grants müssen explizit sein, weil LorzoBase nichts automatisch freigibt.

### Module (`lorz.config.mjs`)

```js
export default [
  {
    name: "inventory",
    permissions: ["inventory.write"], // erscheinen im Rollen-Katalog
    dataApi: { rpc: [{ name: "apply_inventory_delta" }] },
    functions: [
      /* defineFunction(...) */
    ],
    routes(app, ctx) {
      // eigene Fastify-Routen
      app.get("/api/v1/inventory/health", async () => ({ ok: true }));
    },
  },
];
```

Im Code: `buildApp(cfg, { modules: [defineModule({...})] })`.

## CLI

```bash
lorz init ./mein-projekt               # Projektgerüst anlegen
lorz migration:new add_notes           # migrations/<zeitstempel>_add_notes.sql
lorz db:migrate [--dry-run]            # Plattform- und Projektmigrationen
lorz db:status
lorz db:diff [--write <name>]          # Unterschied Live-Datenbank ↔ Migrationsdateien
lorz gen:types --schema public --out src/database.types.ts
lorz secrets:generate-key | secrets:rewrap
```

Im Docker-Image heißt der Befehl `node cli.mjs …`.

### `db:diff`

Zeigt als SQL, was die Live-Datenbank von den Migrationsdateien unterscheidet – etwa Änderungen aus dem [Tabelleneditor](database-browser.md#tabelleneditor) oder von Hand. Ablauf: Die Migrationsdateien (Plattform und Projekt) werden in eine temporäre **Schattendatenbank** eingespielt, die mit [`@pgkit/migra`](https://github.com/mmkal/pgkit) (Portierung von migra) mit der Live-Datenbank verglichen wird; danach wird sie gelöscht. Verglichen werden Tabellen, Spalten, Indizes, Constraints, Views, Funktionen, Trigger, RLS-Policies und Grants der Anwendungsschemas (interne Schemas nur mit `--include-internal`; Rechte der internen Lese-Rolle werden ausgelassen).

```bash
lorz db:diff                               # SQL ausgeben
lorz db:diff --write invoices_table        # als $LORZ_PROJECT_DIR/migrations/<zeitstempel>_invoices_table.sql speichern
lorz db:diff --shadow-url postgres://…/shadow   # wenn DATABASE_URL keine Datenbank anlegen darf
```

Mit `--write` wird die Datei zugleich in der Live-Datenbank als angewendet eingetragen – die Änderungen sind dort ja schon vorhanden. In anderen Umgebungen läuft sie als normale Migration. Die Datei vor dem Commit prüfen: Umbenennungen erscheinen als Löschen und Neuanlegen.

Voraussetzungen: `LORZ_DB_ROLE_SECRET` und ein `DATABASE_URL`-Benutzer mit `CREATEDB` (oder `--shadow-url`). Im Admin gibt es dieselbe Funktion unter **Datenbank → Verlauf → Unterschied berechnen** (ohne Schreiben, als Download).

`gen:types` nutzt `@supabase/postgrest-typegen`, also denselben Generator wie `supabase gen types`. Der erzeugte `Database`-Typ passt deshalb direkt zu `createClient<Database>()` von `supabase-js` und zum Query-Builder des LorzoBaseSDK. Die Ausgabe ist nicht formatiert; dafür den eigenen Formatter (Biome, Prettier) im Projekt verwenden.

## supabase-js

Der offizielle Client funktioniert gegen LorzoBase. Getestet in `tests/integration/supabase-js.test.ts`:

- **Auth:** `signInWithPassword`, `getUser`, `refreshSession`, Fehlercodes
- **Datenbank:** `from().select()` mit Filtern, Embeds, `order`, `limit`, `.single()`, `count: "exact"`; `insert`, `update` und `delete` mit `.select()`
- **RPC:** `rpc()` inklusive `P0001`-Fehlern
- **Storage:** `upload`, `download`, `list`, `createSignedUrl`, `remove`
- **Functions:** `functions.invoke`

Supabase Realtime ist für Broadcast und Presence kompatibel (`supabase.channel()`, Phoenix-Protokoll unter `/realtime/v1/websocket`). `postgres_changes` erfordert das optionale Modul `supabase-db`. Alternativ gibt es Datensatzänderungen über `lorz.realtime_row_change` auf Tenant-Kanälen ([Realtime](realtime.md)).
