import type { DataApiConfig } from "@lorzobase/data-api";
import { createClient, memoryStore } from "@lorzobase/sdk";
import { signUpVerified, type TestContext } from "./harness";
export const clubOptions = {
  dataApi: {
    tables: [
      {
        table: "duties",
        operations: ["select", "insert"],
        tenantColumn: "tenant_id",
        writableColumns: ["title", "tenant_id"],
      },
    ],
  } satisfies DataApiConfig,
  setupSql: (prefix: string) => `
 set role ${prefix}_owner;
 create table public.duties (id uuid primary key default gen_random_uuid(),tenant_id uuid not null references lorz.tenants(id), title text not null check(length(trim(title)) between 1 and 70));
 create index on public.duties(tenant_id);
 alter table public.duties enable row level security;
 create policy read_duties on public.duties for select to authenticated using(lorz.has_permission(tenant_id,'data.read'));
 create policy insert_duties on public.duties for insert to authenticated with check(lorz.has_permission(tenant_id,'data.write'));
 grant usage on schema public to authenticated;
 grant select,insert on public.duties to authenticated;
 reset role;`,
};
export async function seedClub(t: TestContext, url: string, side: "north" | "south", password: string) {
  const email = side + "@example.com";
  const user = await signUpVerified(t, email, password);
  const tokenStore = memoryStore();
  tokenStore.set(user.token);
  const client = createClient({ url, authMode: "token", tokenStore });
  const team = await client.tenants.create({ name: "Club " + side, slug: "club-" + side });
  client.tenants.switch(team.id);
  for (const title of side === "north"
    ? ["09:30 · Set up the scoreboard", "10:00 · Run the match clock"]
    : ["15:00 · Open the south gate"]) {
    await client.from("duties").insert({ tenant_id: team.id, title });
  }
  return { team, client };
}
