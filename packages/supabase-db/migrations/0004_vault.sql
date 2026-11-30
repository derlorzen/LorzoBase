-- Supabase Vault compatibility: vault.secrets, vault.decrypted_secrets, vault.create_secret and
-- vault.update_secret with Supabase's columns and signatures, so SQL that stores or reads
-- secrets (e.g. API keys used by pg_net calls) keeps working unchanged. Secret ids are kept by
-- the migrator, so ids stored in application tables stay valid.
--
-- Protection level: like Supabase Vault for live access – only privileged roles (the owner,
-- SECURITY DEFINER functions, the service role) can decrypt. Unlike Supabase, the data key
-- lives in the database (vault._lorz_key) instead of a server key file, so a plain pg_dump
-- contains key and ciphertext together; LorzoBase backups are encrypted with the master key.
-- For secrets used by LorzoBase functions, prefer LorzoBase secrets (key outside the database).

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create schema if not exists vault;
-- Marker: the Supabase migrator's schema export leaves this schema alone (no stubs).
comment on schema vault is 'lorzobase:supabase-db';

create table if not exists vault._lorz_key (
  id smallint primary key default 1 check (id = 1),
  key bytea not null
);
insert into vault._lorz_key (id, key) values (1, extensions.gen_random_bytes(32)) on conflict (id) do nothing;
revoke all on vault._lorz_key from public;

create table if not exists vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text,
  description text not null default '',
  secret text not null,
  key_id uuid,
  nonce bytea,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists secrets_name_idx on vault.secrets (name) where name is not null;

create or replace function vault._lorz_encrypt(value text) returns text
language sql volatile security definer
set search_path = pg_catalog
as $$
  select encode(extensions.pgp_sym_encrypt(value, encode((select key from vault._lorz_key where id = 1), 'hex'),
                                           'cipher-algo=aes256'), 'base64')
$$;

create or replace function vault._lorz_decrypt(value text) returns text
language sql stable security definer
set search_path = pg_catalog
as $$
  select extensions.pgp_sym_decrypt(decode(value, 'base64'), encode((select key from vault._lorz_key where id = 1), 'hex'))
$$;

create or replace view vault.decrypted_secrets as
  select s.id, s.name, s.description, s.secret, vault._lorz_decrypt(s.secret) as decrypted_secret,
         s.key_id, s.nonce, s.created_at, s.updated_at
  from vault.secrets s;

create or replace function vault.create_secret(
  new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null
) returns uuid
language sql volatile
set search_path = pg_catalog
as $$
  insert into vault.secrets (secret, name, description, key_id)
  values (vault._lorz_encrypt(new_secret), new_name, coalesce(new_description, ''), new_key_id)
  returning id
$$;

create or replace function vault.update_secret(
  secret_id uuid, new_secret text default null, new_name text default null,
  new_description text default null, new_key_id uuid default null
) returns void
language sql volatile
set search_path = pg_catalog
as $$
  update vault.secrets set
    secret = case when new_secret is null then secret else vault._lorz_encrypt(new_secret) end,
    name = coalesce(new_name, name),
    description = coalesce(new_description, description),
    key_id = coalesce(new_key_id, key_id),
    updated_at = now()
  where id = secret_id
$$;

-- Migrator import: keeps the Supabase id (application tables reference it).
create or replace function vault._lorz_import(secret_id uuid, secret_name text, secret_description text, value text)
returns void
language sql volatile
set search_path = pg_catalog
as $$
  insert into vault.secrets (id, name, description, secret)
  values (secret_id, secret_name, coalesce(secret_description, ''), vault._lorz_encrypt(value))
  on conflict (id) do update set name = excluded.name, description = excluded.description,
                                 secret = excluded.secret, updated_at = now()
$$;

-- Like Supabase: no access for clients; privileged roles only.
revoke all on schema vault from public;
revoke execute on all functions in schema vault from public;
revoke all on vault.secrets, vault.decrypted_secrets from public;
grant usage on schema vault to service_role;
grant select, insert, update, delete on vault.secrets to service_role;
grant select on vault.decrypted_secrets to service_role;
grant execute on function vault.create_secret(text, text, text, uuid), vault.update_secret(uuid, text, text, text, uuid)
  to service_role;
-- Functions used by the view and by create/update_secret are checked against the caller.
grant execute on function vault._lorz_encrypt(text), vault._lorz_decrypt(text) to service_role;
