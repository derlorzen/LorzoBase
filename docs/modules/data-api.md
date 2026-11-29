# Data API

REST-Zugriff auf Tabellen, Views und Funktionen im Stil von PostgREST – unter `/api/v1/data/<name>` und `/api/v1/rpc/<name>`, Supabase-kompatibel zusätzlich unter `/rest/v1/<name>` (mit supabase-js getestet).

Grundsätze:

- **Nichts ist automatisch erreichbar.** Jede Tabelle und jede Funktion wird ausdrücklich freigegeben (`data-api.json` bzw. Anwendungsmodul) – mit Operationen, Spalten und Limits.
- **Row Level Security entscheidet über Zeilen.** Jede Anfrage läuft in einer Transaktion mit der Rolle `authenticated` oder `anon` und der Identität des Aufrufers (`auth.uid()`, `lorz.current_user_id()`, Mandant aus Header oder API-Schlüssel). Die Freigabe regelt nur, _was_ erreichbar ist, RLS regelt, _welche Zeilen_.
- Alle Werte werden als Parameter übergeben; Bezeichner werden gegen den Katalog geprüft.

## Freigabe (`data-api.json`)

Im Projektordner (`LORZ_PROJECT_DIR`) oder als `dataApi` eines Anwendungsmoduls:

```json
{
  "tables": [
    {
      "table": "notes",
      "operations": ["select", "insert", "update", "delete"],
      "tenantColumn": "tenant_id",
      "columns": ["id", "tenant_id", "title", "body", "created_at"],
      "writableColumns": ["tenant_id", "title", "body"],
      "maxRows": 500
    },
    { "name": "products", "table": "product_catalog", "operations": ["select"], "anonymous": true }
  ],
  "rpc": [{ "name": "notes_count" }, { "name": "search_products", "anonymous": true }]
}
```

| Feld                    | Bedeutung                                                                                                                                   | Standard        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `table`, `schema`       | Tabelle oder View                                                                                                                           | Schema `public` |
| `name`                  | öffentlicher Name in der URL                                                                                                                | = `table`       |
| `operations`            | `select`, `insert`, `update`, `delete`                                                                                                      | – (Pflicht)     |
| `columns`               | lesbare Spalten                                                                                                                             | alle            |
| `writableColumns`       | Spalten, die Insert/Update annehmen                                                                                                         | lesbare Spalten |
| `maxRows`               | Höchstzahl Zeilen pro Anfrage                                                                                                               | 1000            |
| `anonymous`             | ohne Anmeldung (Rolle `anon`)                                                                                                               | `false`         |
| `tenantColumn`          | Spalte mit der Mandanten-ID; bei bekanntem Mandanten wird zusätzlich `spalte = mandant` gefiltert (RLS gilt weiter, Indizes greifen besser) | –               |
| `allowUnfilteredWrites` | Update/Delete ohne Filter erlauben                                                                                                          | `false`         |
| `allowCount`            | `Prefer: count=exact` erlauben                                                                                                              | `true`          |
| RPC `allowGet`          | GET für `STABLE`/`IMMUTABLE`-Funktionen                                                                                                     | `true`          |

Zusätzlich braucht die Datenbank die passenden **Grants** (`grant select … to authenticated`) und **RLS-Policies** – die Freigabe allein öffnet nichts. Der [Tabelleneditor](database-browser.md#tabelleneditor) legt beides mit der Vorlage „Mandantendaten“ an.

## Lesen

```http
GET /api/v1/data/notes?select=id,title,author:profiles(name)&title=ilike.*rechnung*&order=created_at.desc&limit=20
X-Lorz-Tenant: <tenant-id>
Authorization: Bearer <token>
```

| Parameter         | Syntax                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `select`          | Spalten, `alias:spalte`, `*`; Einbettung über Fremdschlüssel: `kategorie(name)`, `alias:tabelle!fk_name(…)`, bis 3 Ebenen                                                      |
| Filter            | `spalte=op.wert` mit `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike` (`*` als Platzhalter), `in.(a,b,"c d")`, `is.null`/`true`/`false`/`unknown`; Verneinung `not.eq.…` |
| Logik             | `or=(status.eq.offen,and(prio.gt.2,faellig.lt.2026-12-31))`, `and=(…)`, `not.or=(…)`                                                                                           |
| `order`           | `spalte.asc`, `spalte.desc.nullslast`, mehrere mit Komma                                                                                                                       |
| `limit`, `offset` | Seiten (höchstens `maxRows`)                                                                                                                                                   |
| `cursor`          | Keyset-Seiten: Antwort-Header `x-next-cursor` beim nächsten Aufruf als `cursor=` mitgeben (stabil und schnell bei großen Tabellen)                                             |

Nicht unterstützt: Casts (`::`), JSON-Pfade (`->`), Filter auf eingebettete Ressourcen.

Antwort: JSON-Array. Mit `Accept: application/vnd.pgrst.object+json` genau ein Objekt (sonst 406). Mit `Prefer: count=exact` liefert `Content-Range` die Gesamtzahl.

## Schreiben

```http
POST   /api/v1/data/notes             { "tenant_id": "…", "title": "Neu" }   oder ein Array
PATCH  /api/v1/data/notes?id=eq.42    { "title": "Geändert" }
DELETE /api/v1/data/notes?id=eq.42
```

| `Prefer`                                            | Wirkung                             |
| --------------------------------------------------- | ----------------------------------- |
| `return=representation`                             | geänderte Zeilen zurückgeben        |
| `resolution=merge-duplicates` / `ignore-duplicates` | Upsert (mit `on_conflict=spalte,…`) |
| `count=exact`                                       | Anzahl im `Content-Range`           |

Update und Delete ohne Filter werden abgelehnt, außer `allowUnfilteredWrites` ist gesetzt.

## Funktionen (RPC)

```http
POST /api/v1/rpc/search_products     { "q": "kaffee", "max": 10 }
GET  /api/v1/rpc/notes_count?tenant=…   (nur STABLE/IMMUTABLE; Argumente als Query-Parameter)
```

Die Funktion braucht `grant execute … to authenticated` (bzw. `anon`). Mengenwertige Funktionen (`returns setof …`/`table`) liefern ein JSON-Array, skalare einen Wert, `void` ein `204`. Filter, Sortierung und Seiten gehören in die Funktion selbst (Parameter), nicht in die URL. Flüchtige (`VOLATILE`) Funktionen nur per POST.

## Mandant

Bei Anmeldung per Sitzung oder JWT wählt der Header `X-Lorz-Tenant` den Mandanten; LorzoBase prüft bei jeder Anfrage die Mitgliedschaft. API-Schlüssel sind an ihren Mandanten gebunden. In SQL stehen `lorz.request_tenant_id()`, `lorz.has_permission(tenant, 'data.read')` und `lorz.my_tenant_ids()` zur Verfügung (siehe [Mandanten](tenants.md)).

## Clients

```ts
// @lorzobase/sdk
const { data } = await client
  .from("notes")
  .select("id,title")
  .eq("done", false)
  .order("created_at", { ascending: false });

// supabase-js – unverändert gegen /rest/v1
const { data } = await supabase.from("notes").select("id,title").eq("done", false);
```

Typen: `lorz gen:types --schema public --out src/database.types.ts` erzeugt den `Database`-Typ für beide Clients.

## Fehler

Fehler kommen als JSON mit stabilem `code` (siehe [Fehlercodes](../api/error-codes.md)); unter `/rest/v1` im PostgREST-Format (`code`, `message`, `details`, `hint`), damit supabase-js sie wie gewohnt auswertet.
