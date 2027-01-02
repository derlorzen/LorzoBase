# Erste Schritte

Von null bis zur ersten App mit Anmeldung, Mandanten, eigener Tabelle, Live-Updates und Datei-Upload, in etwa 15 Minuten. Voraussetzung: Docker mit Compose.

## 1. Starten

```bash
git clone https://github.com/derlorzen/LorzoBase lorzobase && cd lorzobase
./scripts/init-env.sh      # .env mit Zufalls-Secrets und Setup-Token
docker compose up -d
```

Dann `http://localhost:3000/admin/setup` öffnen. Der Assistent prüft die Konfiguration, verbindet die Datenbank und legt den ersten Administrator an (Setup-Token aus `.env` oder dem Log: `docker compose logs app`). Details: [Betrieb und Deployment](operations/deployment.md#geführte-einrichtung).

Die CLI steckt im Container:

```bash
alias lorz='docker compose exec app node cli.mjs'
lorz db:status
```

## 2. Projektordner

Eigene Migrationen, Functions und Freigaben liegen in einem Projektordner (wie `supabase/`):

```bash
lorz init /data/project          # oder lokal: pnpm exec lorz init ./project
```

`/data` ist das Volume des Containers, der Ordner bleibt also bei Updates erhalten. In `.env` `LORZ_PROJECT_DIR=/data/project` eintragen und `docker compose up -d` ausführen. Wer den Ordner lieber im Git-Repository der App pflegt, hängt ihn per `docker-compose.override.yml` ein (`- ./project:/data/project`). Aufbau und Anwendungsmodule: [Projekte und CLI](modules/projects-cli.md).

## 3. Eine Tabelle

Am schnellsten im **Admin → Datenbank → Neue Tabelle** mit der Vorlage _Mandantendaten_: Sie legt `tenant_id`, Index, RLS-Policies und Grants an, zeigt vorher das SQL und speichert die Änderung im Verlauf ([Tabelleneditor](modules/database-browser.md#tabelleneditor)). Mit `lorz db:diff --write notes` wird daraus eine Migrationsdatei im Projekt.

Oder direkt als Migration (`lorz migration:new notes`):

```sql
create table public.notes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  title text not null,
  done boolean not null default false,
  created_at timestamptz not null default now()
);
create index on public.notes (tenant_id);
alter table public.notes enable row level security;
create policy notes_read on public.notes for select to authenticated
  using (lorz.has_permission(tenant_id, 'data.read'));
create policy notes_write on public.notes for all to authenticated
  using (lorz.has_permission(tenant_id, 'data.write'))
  with check (lorz.has_permission(tenant_id, 'data.write'));
grant select, insert, update, delete on public.notes to authenticated;

-- Live-Updates: sendet Operation und ID an "tenant:<id>:table.notes"
create trigger notes_realtime after insert or update or delete on public.notes
  for each row execute function lorz.realtime_row_change('tenant_id', 'id');
```

Dann `lorz db:migrate`.

## 4. Freigeben

Nichts ist automatisch über die API erreichbar. `data-api.json` im Projektordner:

```json
{
  "tables": [
    {
      "table": "notes",
      "operations": ["select", "insert", "update", "delete"],
      "tenantColumn": "tenant_id",
      "writableColumns": ["tenant_id", "title", "done"]
    }
  ]
}
```

Nach einem Neustart (`docker compose restart app`) ist `/api/v1/data/notes` aktiv. Alle Optionen und die Abfragesyntax: [Data API](modules/data-api.md).

## 5. Client

```bash
# Node ab 22.12, pnpm 10.28.0 im LorzoBase-Checkout
pnpm install --frozen-lockfile
pnpm clients:pack
CLIENTS="$PWD/dist/clients"
cd /pfad/zur/frontend-app
npm install "$CLIENTS"/lorzobase-sdk-*.tgz "$CLIENTS"/lorzobase-react-*.tgz
```

```ts
import { createClient } from "@lorzobase/sdk";

const client = createClient({ url: "http://localhost:3000" });

await client.auth.signUp({ email, password, name }); // Bestätigungsmail (MAIL_TRANSPORT=log: im Log)
await client.auth.signIn({ email, password });

const team = await client.tenants.create({ name: "Mein Team", slug: "mein-team" });
client.tenants.switch(team.id); // setzt X-Lorz-Tenant

await client.from("notes").insert({ tenant_id: team.id, title: "Erste Notiz" });
const notes = await client.from("notes").select("id,title,done").eq("done", false).order("created_at");

// Live: bei jeder Änderung neu laden (die Daten selbst kommen über die Data API, also mit RLS)
client.realtime.subscribe([client.realtime.tenantChannel(team.id, "table.notes")], () => reload());

// Dateien: Bucket vorher im Admin unter Storage anlegen
await client.storage.upload("attachments", "notiz-1/foto.jpg", file);
```

Mit React: [`@lorzobase/react`](modules/react.md) (`useSession`, `useTenant`, `useLiveQuery`, `useUpload` …). Vor dem Umzug einer Supabase-App die [Testmatrix](compatibility.md) und benötigten Module prüfen. [Supabase-Kompatibilität](modules/projects-cli.md#supabase-js).

Typen erzeugen: `lorz gen:types --schema public --out src/database.types.ts`.

## 6. Serverlogik

Functions für Webhooks, Cron und Hintergrundarbeit liegen in `functions/` des Projekts ([Functions](modules/functions.md)). Mitglieder einladen und Rollen vergeben: [Mandanten](modules/tenants.md).

## 7. Vor dem Livegang

- [ ] `PUBLIC_URL=https://…`, `TRUST_PROXY` passend zum Reverse Proxy ([Deployment](operations/deployment.md#hinter-reverse-proxy--https-caddy-traefik-coolify))
- [ ] E-Mail: `MAIL_TRANSPORT=smtp`, Admin → E-Mail → **Assistent** und **Domain prüfen** (SPF, DKIM, DMARC) ([E-Mail](modules/mail.md))
- [ ] `LORZ_MASTER_KEYS` gesetzt und **getrennt vom Server** gesichert
- [ ] Backups auf ein anderes System (`BACKUP_DRIVER=s3`/`sftp`, `BACKUP_CRON`, `BACKUP_RESTORE_TEST_CRON`), bei Bedarf [PITR](operations/pitr.md)
- [ ] 2FA für Admins eingerichtet (in Produktion Pflicht)
- [ ] Monitoring auf `/health/ready`, optional `/metrics` ([Monitoring](operations/monitoring.md))
- [ ] Alle Einstellungen: [Konfiguration](reference/configuration.md)
