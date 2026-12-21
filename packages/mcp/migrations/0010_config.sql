create table lorz.mcp_config_revisions (
  revision integer generated always as identity primary key,
  settings jsonb not null,
  created_by text not null,
  token_id uuid not null references lorz.mcp_tokens(id),
  created_at timestamptz not null default now()
);
alter table lorz.mcp_config_revisions enable row level security;
grant select,insert on lorz.mcp_config_revisions to service_role;
grant usage on sequence lorz.mcp_config_revisions_revision_seq to service_role;
