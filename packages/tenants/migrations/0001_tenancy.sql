-- Multi-tenancy: tenants, roles, memberships, invitations and tenant-scoped API keys.
-- Authorization is enforced twice: in the service layer and by the RLS policies below.

create table lorz.tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$'),
  name text not null check (char_length(name) between 1 and 120),
  kind text not null default 'organization' check (kind ~ '^[a-z][a-z_]{1,31}$'),
  owner_user_id uuid not null references auth.users (id) on delete restrict,
  status text not null default 'active' check (status in ('active', 'suspended')),
  settings jsonb not null default '{}'::jsonb check (jsonb_typeof(settings) = 'object'),
  feature_flags jsonb not null default '{}'::jsonb check (jsonb_typeof(feature_flags) = 'object'),
  limits jsonb not null default '{}'::jsonb check (jsonb_typeof(limits) = 'object'),
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index tenants_owner_idx on lorz.tenants (owner_user_id);
create trigger tenants_touch before update on lorz.tenants for each row execute function lorz.touch_row();

create table lorz.roles (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references lorz.tenants (id) on delete cascade,
  key text not null check (key ~ '^[a-z][a-z0-9_]{1,31}$'),
  name text not null check (char_length(name) between 1 and 80),
  permissions text[] not null default '{}',
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, key),
  check (is_system = (tenant_id is null))
);
create trigger roles_touch before update on lorz.roles for each row execute function lorz.touch_row();

insert into lorz.roles (tenant_id, key, name, permissions, is_system) values
  (null, 'owner', 'Owner', array['*'], true),
  (null, 'admin', 'Admin', array['tenant.read','tenant.update','member.read','member.invite','member.manage','member.remove',
    'role.read','role.manage','api_key.read','api_key.manage','audit.read','settings.read','settings.manage','data.read','data.write'], true),
  (null, 'member', 'Member', array['tenant.read','member.read','role.read','settings.read','data.read','data.write'], true),
  (null, 'guest', 'Guest', array['tenant.read','data.read'], true);

create table lorz.memberships (
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role_id uuid not null references lorz.roles (id),
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index memberships_user_idx on lorz.memberships (user_id, tenant_id) where status = 'active';
create index memberships_role_idx on lorz.memberships (role_id);
create trigger memberships_touch before update on lorz.memberships for each row execute function lorz.touch_row();

create table lorz.invitations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  email text not null check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+$'),
  role_id uuid not null references lorz.roles (id),
  token_hash text not null unique,
  invited_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid references auth.users (id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index invitations_tenant_idx on lorz.invitations (tenant_id, created_at desc);
create index invitations_role_idx on lorz.invitations (role_id);
create index invitations_invited_by_idx on lorz.invitations (invited_by);
create index invitations_accepted_by_idx on lorz.invitations (accepted_by);

create table lorz.api_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  kind text not null default 'server' check (kind in ('server', 'device')),
  prefix text not null,
  key_hash text not null unique,
  permissions text[] not null default '{}',
  subject_id text,
  created_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index api_keys_tenant_idx on lorz.api_keys (tenant_id, created_at desc);
create index api_keys_created_by_idx on lorz.api_keys (created_by);

-- ---------------------------------------------------------------------------
-- Authorization helpers (SECURITY DEFINER: read memberships without RLS recursion)
-- ---------------------------------------------------------------------------

create or replace function lorz.permission_matches(grants text[], required text) returns boolean
language sql immutable parallel safe
as $$
  select exists (
    select 1 from unnest(grants) g
    where g = '*' or g = required or (right(g, 2) = '.*' and left(required, length(g) - 1) = left(g, length(g) - 1))
  )
$$;

create or replace function lorz.permissions_subset(candidate text[], actor text[]) returns boolean
language sql immutable parallel safe
as $$
  select '*' = any(actor) or (
    not ('*' = any(candidate)) and
    not exists (select 1 from unnest(candidate) c where not lorz.permission_matches(actor, replace(c, '.*', '.__any__')))
  )
$$;

-- Effective permissions of the current request identity inside a tenant.
create or replace function lorz.tenant_permissions(p_tenant uuid) returns text[]
language plpgsql stable security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  kid uuid := lorz.request_api_key_id();
  perms text[];
begin
  if p_tenant is null then return '{}'; end if;
  if uid is not null then
    select r.permissions into perms
    from lorz.memberships m
    join lorz.roles r on r.id = m.role_id
    join lorz.tenants t on t.id = m.tenant_id
    where m.tenant_id = p_tenant and m.user_id = uid and m.status = 'active' and t.status = 'active';
    return coalesce(perms, '{}');
  elsif kid is not null then
    select k.permissions into perms
    from lorz.api_keys k join lorz.tenants t on t.id = k.tenant_id
    where k.id = kid and k.tenant_id = p_tenant and k.revoked_at is null
      and (k.expires_at is null or k.expires_at > now()) and t.status = 'active';
    return coalesce(perms, '{}');
  end if;
  return '{}';
end $$;

create or replace function lorz.is_member(p_tenant uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, lorz
as $$ select cardinality(lorz.tenant_permissions(p_tenant)) > 0 $$;

create or replace function lorz.has_permission(p_tenant uuid, p_permission text) returns boolean
language sql stable security definer
set search_path = pg_catalog, lorz
as $$ select lorz.permission_matches(lorz.tenant_permissions(p_tenant), p_permission) $$;

-- All tenants the current identity can access. Use as `tenant_id = any(coalesce((select lorz.my_tenant_ids()), '{}'))`
-- in policies: the sub-select is evaluated once per statement (initplan), not per row.
create or replace function lorz.my_tenant_ids() returns uuid[]
language plpgsql stable security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  kid uuid := lorz.request_api_key_id();
  ids uuid[];
begin
  if uid is not null then
    select coalesce(array_agg(m.tenant_id), '{}') into ids
    from lorz.memberships m join lorz.tenants t on t.id = m.tenant_id
    where m.user_id = uid and m.status = 'active' and t.status = 'active';
  elsif kid is not null then
    select coalesce(array_agg(k.tenant_id), '{}') into ids
    from lorz.api_keys k join lorz.tenants t on t.id = k.tenant_id
    where k.id = kid and k.revoked_at is null and (k.expires_at is null or k.expires_at > now()) and t.status = 'active';
  end if;
  return coalesce(ids, '{}');
end $$;

-- ---------------------------------------------------------------------------
-- Guards against privilege escalation (apply to every write path)
-- ---------------------------------------------------------------------------

create or replace function lorz.guard_membership() returns trigger
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  owner_id uuid;
  owner_role uuid;
  new_perms text[];
  actor_perms text[];
begin
  if current_setting('lorz.ownership_transfer', true) = 'on' then
    return coalesce(new, old);
  end if;
  select owner_user_id into owner_id from lorz.tenants where id = coalesce(new.tenant_id, old.tenant_id);
  select id into owner_role from lorz.roles where tenant_id is null and key = 'owner';

  if tg_op in ('UPDATE', 'DELETE') and old.user_id = owner_id then
    raise exception 'the tenant owner cannot be changed or removed; transfer ownership first' using errcode = 'P0001';
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    if new.role_id = owner_role then
      raise exception 'the owner role can only be assigned by transferring ownership' using errcode = 'P0001';
    end if;
    if not exists (select 1 from lorz.roles r where r.id = new.role_id and (r.tenant_id is null or r.tenant_id = new.tenant_id)) then
      raise exception 'role does not belong to this tenant' using errcode = 'P0001';
    end if;
    if lorz.current_user_id() is not null then
      select permissions into new_perms from lorz.roles where id = new.role_id;
      actor_perms := lorz.tenant_permissions(new.tenant_id);
      if not lorz.permissions_subset(new_perms, actor_perms) then
        raise exception 'cannot assign a role with more permissions than your own' using errcode = '42501';
      end if;
    end if;
  end if;
  if tg_op = 'UPDATE' and (new.tenant_id <> old.tenant_id or new.user_id <> old.user_id) then
    raise exception 'membership identity is immutable' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
create trigger memberships_guard before insert or update or delete on lorz.memberships
  for each row execute function lorz.guard_membership();

create or replace function lorz.guard_grants() returns trigger
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  perms text[];
begin
  if lorz.current_user_id() is null then return new; end if;
  if tg_table_name = 'invitations' then
    select permissions into perms from lorz.roles where id = new.role_id
      and (tenant_id is null or tenant_id = new.tenant_id) and key <> 'owner';
    if perms is null then raise exception 'invalid role for invitation' using errcode = 'P0001'; end if;
  elsif tg_table_name = 'roles' then
    perms := new.permissions;
  else
    perms := new.permissions;
  end if;
  if not lorz.permissions_subset(perms, lorz.tenant_permissions(new.tenant_id)) then
    raise exception 'cannot grant more permissions than your own' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger invitations_guard before insert or update on lorz.invitations for each row execute function lorz.guard_grants();
create trigger roles_guard before insert or update on lorz.roles for each row when (new.tenant_id is not null)
  execute function lorz.guard_grants();
create trigger api_keys_guard before insert or update on lorz.api_keys for each row execute function lorz.guard_grants();

-- Tenant rows: owner/status are not editable through plain updates.
create or replace function lorz.guard_tenant() returns trigger
language plpgsql
as $$
begin
  if current_setting('lorz.ownership_transfer', true) = 'on' then return new; end if;
  if new.owner_user_id <> old.owner_user_id then
    raise exception 'use lorz.transfer_ownership()' using errcode = 'P0001';
  end if;
  if new.status <> old.status and lorz.current_user_id() is not null then
    raise exception 'tenant status is managed by platform administrators' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger tenants_guard before update on lorz.tenants for each row execute function lorz.guard_tenant();

-- ---------------------------------------------------------------------------
-- Privileged multi-step operations
-- ---------------------------------------------------------------------------

create or replace function lorz.create_tenant(p_name text, p_slug text, p_kind text default 'organization')
returns lorz.tenants
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  t lorz.tenants;
begin
  if uid is null then raise exception 'authentication required' using errcode = '42501'; end if;
  insert into lorz.tenants (name, slug, kind, owner_user_id) values (p_name, p_slug, coalesce(p_kind, 'organization'), uid)
  returning * into t;
  perform set_config('lorz.ownership_transfer', 'on', true);
  insert into lorz.memberships (tenant_id, user_id, role_id)
  values (t.id, uid, (select id from lorz.roles where tenant_id is null and key = 'owner'));
  perform set_config('lorz.ownership_transfer', 'off', true);
  perform lorz.audit('tenant.created', 'tenant', t.id::text, jsonb_build_object('slug', t.slug), t.id);
  return t;
end $$;

create or replace function lorz.accept_invitation(p_token_hash text) returns uuid
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  inv lorz.invitations;
  user_email text;
  verified boolean;
begin
  if uid is null then raise exception 'authentication required' using errcode = '42501'; end if;
  select * into inv from lorz.invitations where token_hash = p_token_hash for update;
  if inv.id is null or inv.revoked_at is not null or inv.accepted_at is not null or inv.expires_at < now() then
    raise exception 'invitation is invalid or expired' using errcode = 'P0001';
  end if;
  select lower(u.email), u."emailVerified" into user_email, verified from auth.users u where u.id = uid;
  if user_email is distinct from inv.email then
    raise exception 'invitation was issued for a different email address' using errcode = '42501';
  end if;
  if not verified then
    raise exception 'email address must be verified first' using errcode = '42501';
  end if;
  -- Accepting cannot escalate: existing memberships keep their role.
  perform set_config('lorz.ownership_transfer', 'on', true);
  insert into lorz.memberships (tenant_id, user_id, role_id) values (inv.tenant_id, uid, inv.role_id)
  on conflict (tenant_id, user_id) do nothing;
  perform set_config('lorz.ownership_transfer', 'off', true);
  update lorz.invitations set accepted_at = now(), accepted_by = uid where id = inv.id;
  perform lorz.audit('tenant.invitation.accepted', 'invitation', inv.id::text, '{}'::jsonb, inv.tenant_id);
  return inv.tenant_id;
end $$;

create or replace function lorz.transfer_ownership(p_tenant uuid, p_new_owner uuid) returns void
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  t lorz.tenants;
begin
  select * into t from lorz.tenants where id = p_tenant for update;
  if t.id is null or t.owner_user_id is distinct from uid then
    raise exception 'only the current owner can transfer ownership' using errcode = '42501';
  end if;
  if p_new_owner = uid then return; end if;
  if not exists (select 1 from lorz.memberships where tenant_id = p_tenant and user_id = p_new_owner and status = 'active') then
    raise exception 'new owner must be an active member' using errcode = 'P0001';
  end if;
  perform set_config('lorz.ownership_transfer', 'on', true);
  update lorz.memberships set role_id = (select id from lorz.roles where tenant_id is null and key = 'owner')
    where tenant_id = p_tenant and user_id = p_new_owner;
  update lorz.memberships set role_id = (select id from lorz.roles where tenant_id is null and key = 'admin')
    where tenant_id = p_tenant and user_id = uid;
  update lorz.tenants set owner_user_id = p_new_owner where id = p_tenant;
  perform set_config('lorz.ownership_transfer', 'off', true);
  perform lorz.audit('tenant.ownership.transferred', 'tenant', p_tenant::text,
    jsonb_build_object('from', uid, 'to', p_new_owner), p_tenant);
end $$;

-- Looks up an API key by hash. Callable before authentication (the hash is only
-- derivable from the secret key itself).
create or replace function lorz.authenticate_api_key(p_key_hash text)
returns table (id uuid, tenant_id uuid, kind text, permissions text[], subject_id text)
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
begin
  return query
    update lorz.api_keys k set last_used_at = now()
    from lorz.tenants t
    where k.key_hash = p_key_hash and t.id = k.tenant_id and t.status = 'active'
      and k.revoked_at is null and (k.expires_at is null or k.expires_at > now())
    returning k.id, k.tenant_id, k.kind, k.permissions, k.subject_id;
end $$;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table lorz.tenants enable row level security;
alter table lorz.roles enable row level security;
alter table lorz.memberships enable row level security;
alter table lorz.invitations enable row level security;
alter table lorz.api_keys enable row level security;

create policy tenants_select on lorz.tenants for select to authenticated
  using (id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])));
create policy tenants_update on lorz.tenants for update to authenticated
  using (lorz.has_permission(id, 'tenant.update')) with check (lorz.has_permission(id, 'tenant.update'));
create policy tenants_delete on lorz.tenants for delete to authenticated
  using (lorz.has_permission(id, 'tenant.delete'));

create policy roles_select on lorz.roles for select to authenticated
  using (tenant_id is null or tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])));
create policy roles_write on lorz.roles for all to authenticated
  using (tenant_id is not null and lorz.has_permission(tenant_id, 'role.manage'))
  with check (tenant_id is not null and not is_system and lorz.has_permission(tenant_id, 'role.manage'));

create policy memberships_select on lorz.memberships for select to authenticated
  using (tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])));
create policy memberships_update on lorz.memberships for update to authenticated
  using (lorz.has_permission(tenant_id, 'member.manage')) with check (lorz.has_permission(tenant_id, 'member.manage'));
create policy memberships_delete on lorz.memberships for delete to authenticated
  using (user_id = lorz.current_user_id() or lorz.has_permission(tenant_id, 'member.remove'));

create policy invitations_select on lorz.invitations for select to authenticated
  using (lorz.has_permission(tenant_id, 'member.invite'));
create policy invitations_insert on lorz.invitations for insert to authenticated
  with check (lorz.has_permission(tenant_id, 'member.invite') and invited_by = lorz.current_user_id());
create policy invitations_update on lorz.invitations for update to authenticated
  using (lorz.has_permission(tenant_id, 'member.invite')) with check (lorz.has_permission(tenant_id, 'member.invite'));

create policy api_keys_select on lorz.api_keys for select to authenticated
  using (lorz.has_permission(tenant_id, 'api_key.read'));
create policy api_keys_insert on lorz.api_keys for insert to authenticated
  with check (lorz.has_permission(tenant_id, 'api_key.manage') and created_by = lorz.current_user_id());
create policy api_keys_update on lorz.api_keys for update to authenticated
  using (lorz.has_permission(tenant_id, 'api_key.manage')) with check (lorz.has_permission(tenant_id, 'api_key.manage'));

create policy audit_select_tenant on lorz.audit_log for select to authenticated
  using (tenant_id is not null and lorz.has_permission(tenant_id, 'audit.read'));

grant select, update, delete on lorz.tenants to authenticated;
grant select, insert, update, delete on lorz.roles to authenticated;
grant select, update, delete on lorz.memberships to authenticated;
grant select, insert, update on lorz.invitations to authenticated;
grant select (id, tenant_id, name, kind, prefix, permissions, subject_id, created_by, expires_at, last_used_at, revoked_at, created_at),
  insert, update (name, revoked_at, permissions, expires_at) on lorz.api_keys to authenticated;
grant select, insert, update, delete on lorz.tenants, lorz.roles, lorz.memberships, lorz.invitations, lorz.api_keys to service_role;

grant execute on function lorz.permission_matches(text[], text), lorz.permissions_subset(text[], text[]),
  lorz.tenant_permissions(uuid), lorz.is_member(uuid), lorz.has_permission(uuid, text), lorz.my_tenant_ids(),
  lorz.create_tenant(text, text, text), lorz.accept_invitation(text), lorz.transfer_ownership(uuid, uuid)
  to authenticated, service_role;
grant execute on function lorz.authenticate_api_key(text) to anon, authenticated, service_role;
