# Functions

Serverseitige TypeScript-Funktionen als Ersatz für Supabase Edge Functions. Funktionen sind **vertrauenswürdiger Anwendungscode**. Sie werden im Code an `buildApp({ functions })` übergeben oder als vorgebaute Module in `LORZ_FUNCTIONS_DIR` abgelegt. Hochgeladener Code von Benutzern wird nicht ausgeführt.

```ts
import { defineFunction } from "@lorzobase/functions";
import { z } from "zod";

export default defineFunction({
  name: "receipt-analyze",
  auth: "tenant",                 // public | user | tenant | admin | webhook | internal
  permission: "data.write",       // für auth "tenant" (Standard: function.invoke)
  input: z.object({ receiptId: z.uuid() }),
  timeoutMs: 20_000,
  rateLimit: { max: 30, windowSeconds: 60 },
  secrets: ["GROQ_API_KEY"],      // nur deklarierte Secrets sind lesbar
  handler: async ({ input, tenantId, db, secret, fetch, publish, log }) => {
    const key = await secret("GROQ_API_KEY");
    const res = await fetch("https://api.groq.com/…", { headers: { authorization: `Bearer ${key}` } });
    await db((c) => c.query("select public.store_receipt_result($1, $2)", [input.receiptId, await res.json()]));
    await publish?.(`tenant:${tenantId}:receipts`, "analyzed", { id: input.receiptId });
    return { ok: true };
  },
});
```

| Fähigkeit   | Umsetzung                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP        | `POST/GET /api/v1/functions/<name>` und `/functions/v1/<name>` (Supabase-kompatibel)                                                         |
| Webhooks    | `auth: "webhook"` + HMAC-Prüfung über den **rohen Body** (`webhook: { secret, header, prefix }`)                                             |
| Cron        | `cron: "*/10 * * * *"` → pg-boss-Schedule (ersetzt `pg_cron` + `pg_net`)                                                                     |
| Hintergrund | `Prefer: respond-async` → Job; `ctx.enqueue(name, input)`                                                                                    |
| Events      | `events: ["user.created"]`                                                                                                                   |
| Datenbank   | `ctx.db()` mit der Identität des Aufrufers (RLS); `ctx.serviceDb()` nur mit `privileged: true`                                               |
| Netzwerk    | `ctx.fetch` blockiert private Adressen, Loopback und Cloud-Metadaten (SSRF); Ausnahmen über `FUNCTIONS_FETCH_ALLOW_HOSTS`                    |
| Protokoll   | `lorz.function_invocations`: Name, Auslöser, Status, Dauer, Fehlercode. Eingaben und Ausgaben werden nicht gespeichert. Aufbewahrung 30 Tage |

Grenzen: Timeouts brechen das Warten ab und signalisieren `ctx.signal`. Synchrone Endlosschleifen kann der Prozess aber nicht unterbrechen; deshalb sind Funktionen nur für vertrauenswürdigen Code gedacht. Rate-Limits gelten pro Instanz.
