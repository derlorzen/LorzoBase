-- Member listing with profile fields. auth.users is not readable by `authenticated`,
-- so this definer function returns only co-members of a tenant the caller may read.
create or replace function lorz.tenant_members(
  p_tenant uuid,
  p_search text default null,
  p_after_created timestamptz default null,
  p_after_user uuid default null,
  p_limit int default 51
) returns table (user_id uuid, email text, name text, role_key text, status text, created_at timestamptz)
language plpgsql stable security definer
set search_path = pg_catalog, lorz
as $$
begin
  if not lorz.has_permission(p_tenant, 'member.read') then
    raise exception 'missing permission member.read' using errcode = '42501';
  end if;
  return query
    select m.user_id, u.email, u.name, r.key, m.status, m.created_at
    from lorz.memberships m
    join auth.users u on u.id = m.user_id
    join lorz.roles r on r.id = m.role_id
    where m.tenant_id = p_tenant
      and (p_search is null or u.email ilike p_search or u.name ilike p_search)
      and (p_after_created is null or (m.created_at, m.user_id) > (p_after_created, p_after_user))
    order by m.created_at, m.user_id
    limit least(greatest(p_limit, 1), 201);
end $$;
create index memberships_tenant_created_idx on lorz.memberships (tenant_id, created_at, user_id);
grant execute on function lorz.tenant_members(uuid, text, timestamptz, uuid, int) to authenticated;
