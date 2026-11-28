-- Storage metadata. Blobs live in a driver (local, S3, FTP, SFTP); this schema is the source of truth.
create table lorz.storage_buckets (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (name ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  driver text not null default 'local' check (driver ~ '^[a-z0-9]{2,16}$'),
  public boolean not null default false,
  tenant_scoped boolean not null default true,
  encrypted boolean not null default false,
  max_file_size bigint not null default 52428800 check (max_file_size > 0),
  allowed_mime_types text[] not null default '{}',
  retention_days integer check (retention_days is null or retention_days > 0),
  created_at timestamptz not null default now()
);

create table lorz.storage_objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id uuid not null references lorz.storage_buckets (id) on delete restrict,
  tenant_id uuid references lorz.tenants (id) on delete cascade,
  owner_id uuid references auth.users (id) on delete set null,
  path text not null check (char_length(path) between 1 and 1024 and path !~ '(^/|//|\.\./|/\.\.$|^\.\.$|\\)'),
  storage_key text not null unique,
  driver text not null,
  size bigint not null check (size >= 0),
  mime_type text not null,
  checksum_sha256 text not null check (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  encryption jsonb,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index storage_objects_path_idx on lorz.storage_objects (bucket_id, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), path);
create index storage_objects_tenant_idx on lorz.storage_objects (tenant_id, bucket_id) include (size);
create index storage_objects_owner_idx on lorz.storage_objects (owner_id);
create index storage_objects_expires_idx on lorz.storage_objects (expires_at) where expires_at is not null;

-- Blob garbage collection queue: rows are added in the same transaction as metadata deletes
-- (including tenant deletion cascades), so blobs are removed reliably and asynchronously.
create table lorz.storage_gc (
  id bigint generated always as identity primary key,
  driver text not null,
  storage_key text not null,
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now()
);

create or replace function lorz.storage_enqueue_gc() returns trigger
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
begin
  insert into lorz.storage_gc (driver, storage_key) values (old.driver, old.storage_key);
  return old;
end $$;
create trigger storage_objects_gc after delete on lorz.storage_objects for each row execute function lorz.storage_enqueue_gc();

alter table lorz.storage_buckets enable row level security;
alter table lorz.storage_objects enable row level security;
alter table lorz.storage_gc enable row level security;

create policy buckets_read on lorz.storage_buckets for select to authenticated using (true);

create policy objects_select on lorz.storage_objects for select to authenticated using (
  (tenant_id is null and owner_id = lorz.current_user_id())
  or (tenant_id is not null and tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[]))
      and lorz.has_permission(tenant_id, 'storage.read'))
);
create policy objects_insert on lorz.storage_objects for insert to authenticated with check (
  (tenant_id is null and owner_id = lorz.current_user_id())
  or (tenant_id is not null and lorz.has_permission(tenant_id, 'storage.write'))
);
create policy objects_update on lorz.storage_objects for update to authenticated
  using ((tenant_id is null and owner_id = lorz.current_user_id()) or (tenant_id is not null and lorz.has_permission(tenant_id, 'storage.write')))
  with check ((tenant_id is null and owner_id = lorz.current_user_id()) or (tenant_id is not null and lorz.has_permission(tenant_id, 'storage.write')));
create policy objects_delete on lorz.storage_objects for delete to authenticated using (
  (tenant_id is null and owner_id = lorz.current_user_id())
  or (tenant_id is not null and lorz.has_permission(tenant_id, 'storage.write'))
);

grant select on lorz.storage_buckets to authenticated;
grant select, insert, update, delete on lorz.storage_objects to authenticated;
grant select, insert, update, delete on lorz.storage_buckets, lorz.storage_objects, lorz.storage_gc to service_role;

-- Per-tenant usage, serialised per tenant to make quota checks race-free.
create or replace function lorz.storage_reserve(p_tenant uuid, p_bytes bigint, p_quota bigint) returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  used bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('lorz.storage:' || p_tenant::text, 0));
  select coalesce(sum(size), 0) into used from lorz.storage_objects where tenant_id = p_tenant;
  if p_quota > 0 and used + p_bytes > p_quota then
    raise exception 'storage quota exceeded' using errcode = 'P0001', hint = 'quota_exceeded';
  end if;
  return used;
end $$;
grant execute on function lorz.storage_reserve(uuid, bigint, bigint) to authenticated, service_role;
