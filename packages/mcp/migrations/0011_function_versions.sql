create table lorz.mcp_function_versions (
  name text not null,
  version integer not null check (version > 0),
  spec jsonb not null,
  checksum text not null check (checksum ~ '^[0-9a-f]{64}$'),
  created_by text not null,
  token_id uuid not null references lorz.mcp_tokens(id),
  created_at timestamptz not null default now(),
  primary key(name,version)
);
create table lorz.mcp_function_active (
  name text primary key,
  version integer not null,
  enabled boolean not null,
  updated_at timestamptz not null default now(),
  foreign key(name,version) references lorz.mcp_function_versions(name,version)
);
create table lorz.mcp_function_runs (
  id bigint generated always as identity primary key,
  name text not null,
  version integer not null,
  status text not null check(status in ('ok','error')),
  duration_ms integer not null,
  created_at timestamptz not null default now()
);
create index mcp_function_runs_name_idx on lorz.mcp_function_runs(name,created_at desc);
alter table lorz.mcp_function_versions enable row level security;
alter table lorz.mcp_function_active enable row level security;
alter table lorz.mcp_function_runs enable row level security;
grant select,insert on lorz.mcp_function_versions to service_role;
grant select,insert,update on lorz.mcp_function_active to service_role;
grant select,insert,delete on lorz.mcp_function_runs to service_role;
grant usage on sequence lorz.mcp_function_runs_id_seq to service_role;
