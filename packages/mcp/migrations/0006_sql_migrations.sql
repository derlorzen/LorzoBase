-- Remote SQL runs on a separate application login. The login cannot write the ledger.
-- A server-generated, single-use 256-bit ticket binds the exact migration to that login.
create schema lorz_mcp_migration;
revoke all on schema lorz_mcp_migration from public;
create table lorz.mcp_sql_tickets (
  digest bytea primary key,
  login_role name not null,
  name text not null,
  sql text not null,
  checksum text not null,
  actor text not null,
  provenance jsonb not null,
  expires_at timestamptz not null default now() + interval '10 minutes'
);
alter table lorz.mcp_sql_tickets enable row level security;
grant select, insert, delete on lorz.mcp_sql_tickets to service_role;
create function lorz_mcp_migration.finish(ticket text)
returns void language plpgsql security definer set search_path = ''
as $$
declare t lorz.mcp_sql_tickets%rowtype;
begin
  delete from lorz.mcp_sql_tickets
  where digest = pg_catalog.sha256(pg_catalog.convert_to(ticket, 'UTF8'))
    and login_role = session_user and expires_at > pg_catalog.clock_timestamp()
  returning * into t;
  if not found then raise exception 'invalid migration ticket' using errcode = '42501'; end if;
  insert into lorz_meta.studio_migrations (name, summary, sql, created_by, mcp_provenance)
    values (t.name, 'MCP SQL migration', t.sql, t.actor, t.provenance);
  insert into lorz_meta.schema_migrations (module, name, checksum, duration_ms)
    values ('studio', t.name, t.checksum, 0);
end
$$;
revoke all on function lorz_mcp_migration.finish(text) from public, anon, authenticated, service_role;

create function lorz_mcp_migration.check_ticket(ticket text)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not exists (
    select 1 from lorz.mcp_sql_tickets
    where digest = pg_catalog.sha256(pg_catalog.convert_to(ticket, 'UTF8'))
      and login_role = session_user and expires_at > pg_catalog.clock_timestamp()
  ) then raise exception 'invalid migration ticket' using errcode = '42501'; end if;
end
$$;
revoke all on function lorz_mcp_migration.check_ticket(text) from public, anon, authenticated, service_role;
