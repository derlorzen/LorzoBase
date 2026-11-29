-- Access tokens for the MCP server (/mcp). Only a SHA-256 hash of the token is stored.
create table lorz.mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 100),
  token_hash bytea not null unique,
  -- read: inspection tools only; write: additionally actions with confirmation
  scope text not null check (scope in ('read', 'write')),
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
);
alter table lorz.mcp_tokens enable row level security;
grant select, insert, update on lorz.mcp_tokens to service_role;
