# React-Hooks (`@lorzobase/react`)

Dünne Hooks über `@lorzobase/sdk` für React 18 und 19. Es gibt keine Cache-Bibliothek: Jeder Hook hält seinen eigenen Zustand, verwirft veraltete Antworten und lädt neu, wenn sich seine Abhängigkeiten oder der aktive Mandant ändern. Wer TanStack Query oder SWR nutzt, ruft das SDK einfach dort auf; diese Hooks sind dann nicht nötig.

```tsx
import { createClient } from "@lorzobase/sdk";
import { LorzProvider, useLiveQuery, useMutation, useSession, useTenant } from "@lorzobase/react";

const client = createClient({ url: "https://api.example.com" });

export function App() {
  return (
    <LorzProvider client={client}>
      <Items />
    </LorzProvider>
  );
}

function Items() {
  const { user, loading } = useSession();
  const { tenantId, switchTenant } = useTenant();
  const { data, error } = useLiveQuery(
    (c) => c.from<{ id: number; name: string }>("items").select("id,name").order("name"),
    tenantId ? [`tenant:${tenantId}:items`] : [],
    [],
    { enabled: Boolean(tenantId) },
  );
  const add = useMutation((c, name: string) => c.from("items").insert({ name }));
  // …
}
```

| Hook                               | Zweck                                                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `LorzProvider`, `useLorz()`        | Client für den Baum bereitstellen bzw. lesen                                                             |
| `useSession()`                     | `user`, `session`, `loading`, `refresh`; aktualisiert sich nach `signIn`/`signOut` über denselben Client |
| `useTenant()`                      | aktiver Mandant und `switchTenant(id)`; ein Wechsel lädt alle `useQuery` neu                             |
| `useQuery(fn, deps, { enabled })`  | `data`, `error`, `loading` (erstes Laden), `fetching` (auch Hintergrund), `refetch`                      |
| `useRealtime(channels, onMessage)` | Abo, solange die Komponente lebt; neu abonniert nur bei geänderten Kanälen                               |
| `useLiveQuery(fn, channels, deps)` | `useQuery`, das bei Nachrichten auf den Kanälen neu lädt (gebündelt, Standard 100 ms)                    |
| `useMutation(fn)`                  | `mutate(...args)`, `pending`, `error`, `data`, `reset`; Fehler werden auch weitergeworfen                |
| `useUpload(bucket)`                | `useMutation` für `storage.upload`                                                                       |

Das SDK selbst bietet dafür `client.auth.onChange(listener)` (`"SIGNED_IN"` / `"SIGNED_OUT"`) und `client.tenants.onSwitch(listener)`; beide geben eine Abmeldefunktion zurück.
