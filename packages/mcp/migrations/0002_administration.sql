-- Existing tokens retain precisely their legacy tool access (NULL permissions).
alter table lorz.mcp_tokens add column permissions text[];

create table lorz.mcp_confirmations (
  code_hash bytea primary key,
  token_id uuid not null references lorz.mcp_tokens(id) on delete cascade,
  arguments_hash bytea not null,
  expires_at timestamptz not null
);
create index mcp_confirmations_expiry on lorz.mcp_confirmations(expires_at);
alter table lorz.mcp_confirmations enable row level security;
grant select, insert, delete on lorz.mcp_confirmations to service_role;

-- Immutable snapshots of the API registry, validated before they become visible.
create table lorz.mcp_api_registry (
  revision integer generated always as identity primary key,
  base_checksum text not null,
  config jsonb not null,
  created_by text not null,
  token_id uuid not null references lorz.mcp_tokens(id),
  created_at timestamptz not null default now()
);
alter table lorz.mcp_api_registry enable row level security;
grant select, insert on lorz.mcp_api_registry to service_role;
grant usage on sequence lorz.mcp_api_registry_revision_seq to service_role;

-- Expose migration metadata only, not owner credentials, SQL bodies or internal tables.
create function lorz.mcp_migration_history()
returns table(module text, name text, checksum text, applied_at timestamptz, duration_ms integer)
language sql stable security definer set search_path = ''
as $$
  select m.module, m.name, m.checksum, m.applied_at, m.duration_ms
  from lorz_meta.schema_migrations m
  order by m.applied_at, m.module, m.name
$$;
revoke all on function lorz.mcp_migration_history() from public, anon, authenticated;
grant execute on function lorz.mcp_migration_history() to service_role;
