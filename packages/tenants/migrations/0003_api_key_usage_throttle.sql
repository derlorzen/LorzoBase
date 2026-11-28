-- Performance: API key authentication no longer writes on every request.
-- last_used_at is refreshed at most once per minute per key (avoids a write + row bloat per call).
create or replace function lorz.authenticate_api_key(p_key_hash text)
returns table (id uuid, tenant_id uuid, kind text, permissions text[], subject_id text)
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  k lorz.api_keys;
begin
  select a.* into k
  from lorz.api_keys a join lorz.tenants t on t.id = a.tenant_id
  where a.key_hash = p_key_hash and t.status = 'active'
    and a.revoked_at is null and (a.expires_at is null or a.expires_at > now());
  if k.id is null then return; end if;
  if k.last_used_at is null or k.last_used_at < now() - interval '1 minute' then
    update lorz.api_keys set last_used_at = now() where api_keys.id = k.id;
  end if;
  return query select k.id, k.tenant_id, k.kind, k.permissions, k.subject_id;
end $$;
