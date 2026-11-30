import { randomBytes } from "node:crypto";
import pg from "pg";
import { ADMIN_URL } from "./harness";

/** Blob contents served by the fake Storage API (keyed by file name). */
export const FILES: Record<string, Buffer> = {
  "a.png": Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(64, 7)]),
  "shopping.txt": Buffer.from("milk\neggs\n"),
};

/** Application schema shared by the fake Supabase source and the LorzoBase target. */
export const appSchema = `
create table public.households (id uuid primary key, name text not null, created_at timestamptz not null default now());
create table public.household_members (
  household_id uuid not null references public.households on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'MEMBER', primary key (household_id, user_id));
create table public.items (
  id bigserial primary key, household_id uuid not null references public.households, name text not null,
  qty numeric(10,3) not null, tags text[], data jsonb, best_before date, note text, touched_at timestamptz);
create table public.item_events (id bigint generated always as identity primary key, item_id bigint not null references public.items, kind text not null);
create table public.categories (id int primary key, parent_id int references public.categories, name text not null);
create or replace function public.touch() returns trigger language plpgsql as $$ begin new.touched_at = now(); return new; end $$;
create trigger items_touch before insert or update on public.items for each row execute function public.touch();
`;

/**
 * A local database that looks like a Supabase project from the migrator's point of view
 * (auth, storage, cron, vault, supabase_migrations schemas and Supabase-style grants).
 */
export async function createFakeSupabase(): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `fake_supabase_${randomBytes(4).toString("hex")}`;
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.query(`do $$ begin create role anon nologin; exception when duplicate_object or unique_violation then null; end $$;
    do $$ begin create role authenticated nologin; exception when duplicate_object or unique_violation then null; end $$;`);
  await root.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query(`
    create extension pgcrypto;
    create schema auth; create schema storage; create schema cron; create schema vault; create schema supabase_migrations;
    create table auth.users (id uuid primary key, email text, encrypted_password text, email_confirmed_at timestamptz,
      raw_user_meta_data jsonb, created_at timestamptz not null default now(), updated_at timestamptz,
      banned_until timestamptz, deleted_at timestamptz, is_anonymous boolean not null default false);
    create table auth.identities (id uuid primary key default gen_random_uuid(), provider_id text not null, user_id uuid references auth.users,
      provider text not null, identity_data jsonb);
    create table auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users);
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create table storage.buckets (id text primary key, name text, public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets, name text, owner uuid, owner_id text, metadata jsonb, user_metadata jsonb);
    alter table storage.objects enable row level security;
    create policy own on storage.objects for select to authenticated using (true);
    create table cron.job (jobid bigserial primary key, jobname text, schedule text not null, command text not null, active boolean default true);
    create table vault.secrets (id uuid primary key default gen_random_uuid(), name text, secret text, description text);
    create view vault.decrypted_secrets as select id, name, description, secret, secret as decrypted_secret from vault.secrets;
    create table supabase_migrations.schema_migrations (version text primary key, name text);
    ${appSchema}
    alter table public.households enable row level security;
    alter table public.household_members enable row level security;
    alter table public.items enable row level security;
    create policy m on public.households for select to authenticated using (true);
    create or replace function public.leaky() returns int language sql security definer as $$ select 1 $$;
    create or replace function public.my_items() returns setof public.items language sql stable security definer set search_path = public
      as $$ select i.* from items i join household_members m on m.household_id = i.household_id where m.user_id = auth.uid() $$;
    grant usage on schema public to anon, authenticated;
    grant select on public.households, public.categories to anon, authenticated;
    grant select, insert, update, delete on public.items to authenticated;
    grant usage on sequence public.items_id_seq to authenticated;
    revoke execute on function public.leaky() from public;
    create publication supabase_realtime for table public.items;

    insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, created_at) values
      ('11111111-1111-4111-8111-111111111111', 'Alice@Example.com', crypt('Alice-Passw0rd!', gen_salt('bf', 6)), now(), '{"full_name":"Alice A."}', '2025-01-01T10:00:00Z'),
      ('22222222-2222-4222-8222-222222222222', 'bob@example.com', crypt('B0b-Password!!', gen_salt('bf', 6)), null, '{}', '2025-02-01T10:00:00Z');
    insert into auth.users (id, is_anonymous) values ('33333333-3333-4333-8333-333333333333', true);
    insert into auth.users (id, email, deleted_at) values ('44444444-4444-4444-8444-444444444444', 'gone@example.com', now());
    insert into auth.identities (provider_id, user_id, provider) values
      ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'email'),
      ('google-sub-123', '11111111-1111-4111-8111-111111111111', 'google');
    insert into storage.buckets values ('photos', 'photos', false, 5242880, '{image/png}'), ('household-files', 'household-files', false, null, null);
    insert into storage.objects (bucket_id, name, owner, metadata) values
      ('photos', '11111111-1111-4111-8111-111111111111/a.png', '11111111-1111-4111-8111-111111111111', '{"size": ${FILES["a.png"]?.length}, "mimetype": "image/png"}'),
      ('photos', 'orphan.png', null, '{"size": ${FILES["a.png"]?.length}}'),
      ('photos', 'folder/.emptyFolderPlaceholder', null, '{"size": 0}'),
      ('household-files', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/lists/shopping.txt', '22222222-2222-4222-8222-222222222222', '{"size": ${FILES["shopping.txt"]?.length}, "mimetype": "text/plain"}');
    insert into cron.job (jobname, schedule, command) values
      ('cleanup-old', '0 3 * * *', 'delete from public.item_events where id < 0'),
      ('push dispatch', '*/10 * * * *', $c$select net.http_post(url := (select secret from vault.secrets where name = 'url'))$c$);
    insert into vault.secrets (name, secret, description) values ('url', 'https://example.invalid', null), ('openai api-key', 'sk-test-vault-value', 'AI key');
    insert into supabase_migrations.schema_migrations values ('20250101000000', 'init');

    insert into public.households (id, name, created_at) values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Home', '2025-03-01T08:00:00.123456Z'),
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', E'Büro "2" \\t tab', '2025-03-02T08:00:00Z');
    insert into public.household_members values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'OWNER'),
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222', 'MEMBER');
    alter table public.items disable trigger items_touch;
    insert into public.items (household_id, name, qty, tags, data, best_before, note, touched_at) values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Milk', 1.5, '{dairy,cold}', '{"a":[1,2]}', '2025-04-01', null, '2025-03-01T00:00:00Z'),
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', E'Line\\nbreak', 0.001, null, null, null, E'back\\\\slash', null),
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Eggs', 12, '{}', '{}', null, '', '2025-03-05T00:00:00Z');
    alter table public.items enable trigger items_touch;
    insert into public.item_events (item_id, kind) values (1, 'created'), (2, 'created'), (1, 'used');
    insert into public.categories values (2, null, 'Food'), (1, 2, 'Dairy'), (3, 1, 'Cheese');
  `);
  await db.end();
  return {
    url,
    async drop() {
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}
