-- OAuth is opt-in. Registered clients have exact callback URIs and an explicit scope ceiling.
create table lorz.mcp_oauth_clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  redirect_uri text not null,
  secret_hash bytea,
  permissions text[] not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create table lorz.mcp_oauth_consents (
  digest bytea primary key,
  client_id uuid not null references lorz.mcp_oauth_clients(id),
  admin_id text not null,
  challenge text not null,
  redirect_uri text not null,
  permissions text[] not null,
  state text not null,
  resource text not null,
  expires_at timestamptz not null
);
create table lorz.mcp_oauth_codes (
  digest bytea primary key,
  client_id uuid not null references lorz.mcp_oauth_clients(id),
  admin_id text not null,
  challenge text not null,
  redirect_uri text not null,
  permissions text[] not null,
  resource text not null,
  expires_at timestamptz not null
);
create table lorz.mcp_oauth_grants (
  token_id uuid primary key references lorz.mcp_tokens(id) on delete cascade,
  client_id uuid not null references lorz.mcp_oauth_clients(id),
  access_hash bytea not null unique,
  refresh_hash bytea not null unique,
  resource text not null,
  access_expires_at timestamptz not null,
  refresh_expires_at timestamptz not null
);
create table lorz.mcp_oauth_used_refresh (
  digest bytea primary key,
  token_id uuid not null references lorz.mcp_oauth_grants(token_id) on delete cascade
);
alter table lorz.mcp_oauth_clients enable row level security;
alter table lorz.mcp_oauth_consents enable row level security;
alter table lorz.mcp_oauth_codes enable row level security;
alter table lorz.mcp_oauth_grants enable row level security;
alter table lorz.mcp_oauth_used_refresh enable row level security;
grant select,insert,update on lorz.mcp_oauth_clients to service_role;
grant select,insert,delete on lorz.mcp_oauth_consents,lorz.mcp_oauth_codes to service_role;
grant select,insert,update,delete on lorz.mcp_oauth_grants to service_role;
grant select,insert,delete on lorz.mcp_oauth_used_refresh to service_role;
