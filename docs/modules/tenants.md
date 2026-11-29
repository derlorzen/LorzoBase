# Mandanten, Rollen und Rechte

LorzoBase ist mandantenfähig: Ein **Mandant** (Tenant) ist z. B. eine Firma, ein Team oder ein Haushalt. Benutzer sind über **Mitgliedschaften** mit einer **Rolle** an Mandanten gebunden; Rollen bündeln **Rechte**. Die Datenbank setzt das per Row Level Security durch – auch wenn ein Client die API umgeht.

## Rechte

Rechte haben die Form `<bereich>.<aktion>`, Platzhalter sind `<bereich>.*` und `*`.

| Bereich              | Rechte                                                           |
| -------------------- | ---------------------------------------------------------------- |
| Mandant              | `tenant.read`, `tenant.update`, `tenant.delete`¹                 |
| Eigentum             | `ownership.transfer`¹                                            |
| Mitglieder           | `member.read`, `member.invite`, `member.manage`, `member.remove` |
| Rollen               | `role.read`, `role.manage`                                       |
| API-Schlüssel        | `api_key.read`, `api_key.manage`                                 |
| Einstellungen, Audit | `settings.read`, `settings.manage`, `audit.read`                 |
| Daten, Dateien       | `data.read`, `data.write`, `storage.read`, `storage.write`       |
| Sonstiges            | `secret.manage`, `function.invoke`, `realtime.subscribe`         |

¹ nur der Eigentümer. Anwendungen ergänzen eigene Rechte im Modul (`permissions: ["inventory.write"]`) und prüfen sie in SQL mit `lorz.has_permission(tenant_id, 'inventory.write')`.

## Rollen

| Rolle    | Rechte                                                                                |
| -------- | ------------------------------------------------------------------------------------- |
| `owner`  | alles (`*`), genau ein Eigentümer pro Mandant                                         |
| `admin`  | alles außer `tenant.delete` und `ownership.transfer`                                  |
| `member` | lesen und schreiben: Daten, Dateien, Functions, Realtime; Mitglieder und Rollen sehen |
| `guest`  | nur lesen: Mandant, Daten, Dateien, Realtime                                          |

Eigene Rollen pro Mandant: `POST /api/v1/tenants/:id/roles` mit Schlüssel, Name und Rechteliste (Recht `role.manage`).

## API

| Methode              | Pfad                                     | Zweck                                                                   |
| -------------------- | ---------------------------------------- | ----------------------------------------------------------------------- |
| GET / POST           | `/api/v1/tenants`                        | eigene Mandanten / neuen anlegen (Ersteller wird Eigentümer)            |
| GET / PATCH / DELETE | `/api/v1/tenants/:id`                    | lesen / ändern (mit `version` gegen gleichzeitige Änderungen) / löschen |
| GET                  | `/api/v1/tenants/:id/members`            | Mitglieder (Suche, Seiten)                                              |
| PATCH / DELETE       | `/api/v1/tenants/:id/members/:userId`    | Rolle oder Status (`active`/`suspended`) ändern / entfernen             |
| POST / GET / DELETE  | `/api/v1/tenants/:id/invitations`        | Einladung per E-Mail mit Rolle / offene Einladungen / zurückziehen      |
| POST                 | `/api/v1/invitations/accept`             | `{ token }` aus dem Einladungslink                                      |
| GET / POST / DELETE  | `/api/v1/tenants/:id/roles`              | Rollen (löschen über `/roles/:roleId`)                                  |
| GET / POST / DELETE  | `/api/v1/tenants/:id/api-keys`           | API-Schlüssel (der Schlüssel wird nur einmal angezeigt)                 |
| POST                 | `/api/v1/tenants/:id/transfer-ownership` | Eigentum übertragen                                                     |
| GET                  | `/api/v1/tenants/:id/audit`              | Audit-Log des Mandanten (`audit.read`)                                  |
| GET / DELETE         | `/api/v1/me`, `/api/v1/me/export`        | eigenes Konto, DSGVO-Export, Löschung                                   |

Im SDK: `client.tenants.list()`, `.create()`, `.members()`, `.invite()`, `.createApiKey()`, `.switch(id)` usw.

## Aktiver Mandant

- **Benutzer** (Sitzung oder JWT) wählen ihn pro Anfrage mit dem Header `X-Lorz-Tenant: <id>`. LorzoBase prüft bei jeder Anfrage die Mitgliedschaft – ein falscher Header führt zu `403`, nicht zu fremden Daten.
- **API-Schlüssel** (`lorz_sk_…` für Server, `lorz_dk_…` für Geräte) gehören fest zu einem Mandanten und tragen eigene, auf ihre Aufgabe beschränkte Rechte. Gespeichert wird nur der SHA-256-Hash; Ablaufdatum optional.

## In SQL (RLS)

| Funktion                             | Ergebnis                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `lorz.current_user_id()`             | aktueller Benutzer (mit dem Modul `supabase-compat` auch als `auth.uid()`) |
| `lorz.request_tenant_id()`           | Mandant der Anfrage (Header bzw. API-Schlüssel)                            |
| `lorz.my_tenant_ids()`               | alle Mandanten, in denen der Benutzer aktives Mitglied ist                 |
| `lorz.has_permission(tenant, recht)` | ob der Aufrufer dieses Recht im Mandanten hat                              |

Typische Mandantentabelle (so legt sie auch der [Tabelleneditor](database-browser.md#tabelleneditor) an):

```sql
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);
create index on public.projects (tenant_id);
alter table public.projects enable row level security;
create policy projects_read on public.projects for select to authenticated
  using (lorz.has_permission(tenant_id, 'data.read'));
create policy projects_write on public.projects for all to authenticated
  using (lorz.has_permission(tenant_id, 'data.write'))
  with check (lorz.has_permission(tenant_id, 'data.write'));
grant select, insert, update, delete on public.projects to authenticated;
```

Wird ein Mandant gelöscht, entfernt `on delete cascade` seine Daten; Dateien werden über die Speicherbereinigung gelöscht.

## Admin

**Admin → Mandanten** listet alle Mandanten mit Eigentümer und Mitgliederzahl. Plattform-Admins sind keine automatischen Mitglieder: Zugriff auf Mandantendaten haben sie nur über die [Datenbank-Ansicht](database-browser.md) (protokolliert).
