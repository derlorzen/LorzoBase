-- Persist the MCP origin alongside the immutable Studio migration.
alter table lorz_meta.studio_migrations add column if not exists mcp_provenance jsonb;
create function lorz.mcp_studio_provenance(migration_name text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select m.mcp_provenance from lorz_meta.studio_migrations m where m.name = migration_name
$$;
revoke all on function lorz.mcp_studio_provenance(text) from public, anon, authenticated;
grant execute on function lorz.mcp_studio_provenance(text) to service_role;
