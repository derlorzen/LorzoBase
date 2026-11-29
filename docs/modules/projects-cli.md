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
lorz gen:types --schema public --out src/database.types.ts
lorz secrets:generate-key | secrets:rewrap
```

Im Docker-Image heißt der Befehl `node cli.mjs …`.

`gen:types` nutzt `@supabase/postgrest-typegen`, also denselben Generator wie `supabase gen types`. Der erzeugte `Database`-Typ passt deshalb direkt zu `createClient<Database>()` von `supabase-js` und zum Query-Builder des LorzoBaseSDK. Die Ausgabe ist nicht formatiert; dafür den eigenen Formatter (Biome, Prettier) im Projekt verwenden.

## supabase-js

Der offizielle Client funktioniert gegen LorzoBase. Getestet in `tests/integration/supabase-js.test.ts`:

- **Auth:** `signInWithPassword`, `getUser`, `refreshSession`, Fehlercodes
- **Datenbank:** `from().select()` mit Filtern, Embeds, `order`, `limit`, `.single()`, `count: "exact"`; `insert`, `update` und `delete` mit `.select()`
- **RPC:** `rpc()` inklusive `P0001`-Fehlern
- **Storage:** `upload`, `download`, `list`, `createSignedUrl`, `remove`
- **Functions:** `functions.invoke`

Supabase Realtime ist für Broadcast und Presence kompatibel (`supabase.channel()`, Phoenix-Protokoll unter `/realtime/v1/websocket`). `postgres_changes` gibt es nicht; dafür Datensatzänderungen über `lorz.realtime_row_change` auf Tenant-Kanälen ([Realtime](realtime.md)).
