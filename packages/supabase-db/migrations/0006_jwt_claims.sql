-- auth.jwt() with the claims of a Supabase access token: iss, aud, app_metadata and
-- user_metadata in addition to LorzoBase's request claims (sub, role, email, session_id …).
-- Migrated SQL like `auth.jwt() ->> 'iss'` or `auth.jwt() -> 'user_metadata' ->> 'club'`
-- keeps working. The enrichment is computed only when auth.jwt() is called and cached per
-- transaction (policies evaluating it per row read auth.users once).

create table if not exists lorz.supabase_settings (
  key text primary key,
  value text
);
revoke all on lorz.supabase_settings from public;

create or replace function lorz.supabase_jwt() returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog
as $$
declare
  base jsonb := coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
  cached text := nullif(current_setting('lorz.jwt_enriched', true), '');
  sub uuid;
  u record;
  out jsonb;
begin
  -- Cache per transaction and claim set (the claims are transaction-local as well).
  if cached is not null and (cached::jsonb -> 'k') = base then
    return cached::jsonb -> 'v';
  end if;
  out := jsonb_build_object(
           'iss', (select value from lorz.supabase_settings where key = 'jwt_issuer'),
           'aud', 'authenticated')
         || base;
  begin
    sub := nullif(base ->> 'sub', '')::uuid;
  exception when others then
    sub := null;
  end;
  if sub is not null then
    select raw_app_meta_data, raw_user_meta_data, is_anonymous, phone into u from auth.users where id = sub;
    if found then
      out := out || jsonb_build_object(
        'app_metadata', coalesce(u.raw_app_meta_data, '{}'::jsonb) || coalesce(base -> 'app_metadata', '{}'::jsonb),
        'user_metadata', coalesce(u.raw_user_meta_data, '{}'::jsonb),
        'is_anonymous', coalesce(u.is_anonymous, false),
        'phone', coalesce(u.phone, ''));
    end if;
  end if;
  perform set_config('lorz.jwt_enriched', jsonb_build_object('k', base, 'v', out)::text, true);
  return out;
end $$;

create or replace function auth.jwt() returns jsonb
language sql stable
as $$ select lorz.supabase_jwt() $$;

grant execute on function lorz.supabase_jwt() to anon, authenticated, service_role;
grant usage on schema lorz to anon, authenticated, service_role;
