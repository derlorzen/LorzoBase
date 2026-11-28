-- Encrypted secret storage (alternative to Supabase Vault).
-- Envelope encryption: each version has its own data key (DEK), wrapped by a master key
-- (KEK) that lives only in the environment. Only the service role can read these tables.
create table lorz.secrets (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('global', 'tenant')),
  tenant_id uuid references lorz.tenants (id) on delete cascade,
  name text not null check (name ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  description text check (char_length(description) <= 500),
  current_version integer not null default 0,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, name),
  check ((scope = 'global') = (tenant_id is null))
);
create index secrets_created_by_idx on lorz.secrets (created_by);

create table lorz.secret_versions (
  secret_id uuid not null references lorz.secrets (id) on delete cascade,
  version integer not null,
  kek_id text not null,
  wrapped_dek bytea not null,
  ciphertext bytea not null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (secret_id, version)
);
create index secret_versions_kek_idx on lorz.secret_versions (kek_id);
create index secret_versions_created_by_idx on lorz.secret_versions (created_by);

alter table lorz.secrets enable row level security;
alter table lorz.secret_versions enable row level security;
-- No policies and no grants for anon/authenticated: values never leave the server.
grant select, insert, update, delete on lorz.secrets, lorz.secret_versions to service_role;
