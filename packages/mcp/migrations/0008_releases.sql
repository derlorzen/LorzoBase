-- Release journal and registry linkage permit safe restart after a partially applied release.
create table lorz.mcp_releases (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  target text not null,
  version text not null,
  token_id uuid not null references lorz.mcp_tokens(id),
  created_by text not null,
  plan jsonb not null,
  backup_id uuid not null,
  status text not null default 'pending' check(status in ('pending','applying','failed','complete')),
  registry_revision integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table lorz.mcp_releases enable row level security;
grant select,insert,update on lorz.mcp_releases to service_role;
alter table lorz.mcp_api_registry add column release_id text unique references lorz.mcp_releases(id);
