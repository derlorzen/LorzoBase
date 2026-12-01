-- Storage buckets that keep Supabase's access rules: the RLS policies the project defined on
-- storage.objects (migrated unchanged) decide who may read, upload, overwrite or delete.
--
-- How: every file of such a bucket has a mirror row in storage.objects (bucket_id = bucket
-- name, name = path, owner). A restrictive policy on lorz.storage_objects lets a user see a
-- file only if the user may see its mirror row – under exactly the Supabase SELECT policies.
-- Triggers write the mirror rows as the acting user, so the INSERT/UPDATE/DELETE policies of
-- storage.objects apply as well; a refused mirror write refuses the whole operation.
-- Buckets without the flag (and installations without this module) are not affected.

do $$ begin
  if to_regclass('lorz.storage_objects') is null then
    raise notice 'storage module not enabled: Supabase storage policies are not available';
    return;
  end if;

  alter table lorz.storage_buckets add column if not exists supabase_policies boolean not null default false;

  -- Supabase-shaped tables (created by the schema export as well – whichever runs first).
  create schema if not exists storage;
  create table if not exists storage.buckets (
    id text primary key, name text not null, owner uuid, created_at timestamptz default now(),
    updated_at timestamptz default now(), public boolean default false, avif_autodetection boolean default false,
    file_size_limit bigint, allowed_mime_types text[], owner_id text);
  create table if not exists storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid,
    created_at timestamptz default now(), updated_at timestamptz default now(),
    last_accessed_at timestamptz default now(), metadata jsonb, path_tokens text[], version text,
    owner_id text, user_metadata jsonb);
  create unique index if not exists objects_bucket_name_key on storage.objects (bucket_id, name);
  alter table storage.objects enable row level security;
  alter table storage.buckets enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant select, insert, update, delete on storage.objects, storage.buckets to anon, authenticated, service_role;
end $$;

create or replace function storage.foldername(name text) returns text[]
language sql immutable
as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create or replace function storage.filename(name text) returns text
language sql immutable
as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create or replace function storage.extension(name text) returns text
language sql immutable
as $$ select reverse(split_part(reverse(name), '.', 1)) $$;
-- Used inside storage policies, i.e. evaluated as the client role (LorzoBase revokes EXECUTE
-- from PUBLIC by default).
grant execute on function storage.foldername(text), storage.filename(text), storage.extension(text)
  to anon, authenticated, service_role;

-- Name of a bucket in Supabase-policy mode (null otherwise). SECURITY DEFINER: users need not
-- see lorz.storage_buckets for this.
create or replace function lorz.supabase_policy_bucket(bucket uuid) returns text
language sql stable security definer
set search_path = pg_catalog
as $$ select b.name from lorz.storage_buckets b where b.id = bucket and b.supabase_policies $$;
grant execute on function lorz.supabase_policy_bucket(uuid) to authenticated, anon, service_role;

-- Whether the caller may see the mirror row (storage.objects RLS applies: SECURITY INVOKER).
-- VOLATILE on purpose: it takes a fresh snapshot, so `insert … returning` sees the mirror row
-- the trigger wrote moments earlier in the same statement.
create or replace function lorz.supabase_object_visible(bucket text, object_name text) returns boolean
language plpgsql volatile
set search_path = pg_catalog
as $$
begin
  return exists (select 1 from storage.objects s where s.bucket_id = bucket and s.name = object_name);
end $$;
grant execute on function lorz.supabase_object_visible(text, text) to authenticated, anon, service_role;

do $$ begin
  if to_regclass('lorz.storage_objects') is null then return; end if;

  -- Visibility: in policy buckets exactly what storage.objects' SELECT policies allow.
  drop policy if exists supabase_policies_select on lorz.storage_objects;
  create policy supabase_policies_select on lorz.storage_objects as restrictive for select to authenticated
    using (lorz.supabase_policy_bucket(bucket_id) is null
           or lorz.supabase_object_visible(lorz.supabase_policy_bucket(storage_objects.bucket_id), storage_objects.path));
  -- Permissive counterparts: in policy buckets the Supabase policies decide (via the triggers),
  -- not LorzoBase's owner rule.
  drop policy if exists supabase_policies_all on lorz.storage_objects;
  create policy supabase_policies_all on lorz.storage_objects for all to authenticated
    using (lorz.supabase_policy_bucket(bucket_id) is not null)
    with check (lorz.supabase_policy_bucket(bucket_id) is not null);
end $$;

-- A mirror write that touched no row: refused, unless there is no mirror row at all (files from
-- before the bucket switched to policy mode) and the caller bypasses RLS (server, maintenance).
create or replace function lorz.supabase_mirror_missing_ok(bucket text, object_name text) returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
  select not exists (select 1 from storage.objects s where s.bucket_id = bucket and s.name = object_name)
     and coalesce((select r.rolbypassrls or r.rolsuper from pg_roles r where r.rolname = current_user), false)
$$;
grant execute on function lorz.supabase_mirror_missing_ok(text, text) to authenticated, anon, service_role;

-- Mirror writes run as the acting user (SECURITY INVOKER): storage.objects' RLS applies.
create or replace function lorz.supabase_storage_mirror() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
  b text;
  n integer;
begin
  if tg_op in ('INSERT', 'UPDATE') then
    b := lorz.supabase_policy_bucket(new.bucket_id);
  else
    b := lorz.supabase_policy_bucket(old.bucket_id);
  end if;
  if tg_op = 'UPDATE' and b is null then
    b := lorz.supabase_policy_bucket(old.bucket_id);
  end if;
  if b is null then
    return coalesce(new, old);
  end if;
  if tg_op = 'INSERT' then
    insert into storage.objects (bucket_id, name, owner, owner_id, metadata)
    values (b, new.path, new.owner_id, new.owner_id::text,
            jsonb_build_object('size', new.size, 'mimetype', new.mime_type))
    on conflict (bucket_id, name) do update set owner = excluded.owner, owner_id = excluded.owner_id,
      metadata = excluded.metadata, updated_at = now();
    return new;
  elsif tg_op = 'UPDATE' then
    update storage.objects set bucket_id = coalesce(lorz.supabase_policy_bucket(new.bucket_id), bucket_id),
      name = new.path, owner = new.owner_id, owner_id = new.owner_id::text,
      metadata = jsonb_build_object('size', new.size, 'mimetype', new.mime_type), updated_at = now()
    where bucket_id = lorz.supabase_policy_bucket(old.bucket_id) and name = old.path;
    get diagnostics n = row_count;
    if n = 0 and not lorz.supabase_mirror_missing_ok(lorz.supabase_policy_bucket(old.bucket_id), old.path) then
      raise exception 'new row violates row-level security policy for table "objects"' using errcode = '42501';
    end if;
    return new;
  else
    delete from storage.objects where bucket_id = b and name = old.path;
    get diagnostics n = row_count;
    if n = 0 and not lorz.supabase_mirror_missing_ok(b, old.path) then
      raise exception 'permission denied by storage policy' using errcode = '42501';
    end if;
    return old;
  end if;
end $$;

do $$ begin
  if to_regclass('lorz.storage_objects') is null then return; end if;
  drop trigger if exists supabase_storage_mirror on lorz.storage_objects;
  create trigger supabase_storage_mirror before insert or update or delete on lorz.storage_objects
    for each row execute function lorz.supabase_storage_mirror();
end $$;
