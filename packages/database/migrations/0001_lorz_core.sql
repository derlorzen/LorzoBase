-- LorzoBase core schema: request identity helpers used by RLS policies.
-- Settings are always applied transaction-locally by the server (see packages/database/src/context.ts).

create schema if not exists lorz;
revoke all on schema lorz from public;
grant usage on schema lorz to anon, authenticated, service_role;

-- Current user id from the verified request claims (null for anonymous/API keys).
create or replace function lorz.current_user_id() returns uuid
language sql stable parallel safe
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

-- Tenant id the server has verified for this request (membership or API key).
create or replace function lorz.request_tenant_id() returns uuid
language sql stable parallel safe
as $$ select nullif(current_setting('lorz.tenant_id', true), '')::uuid $$;

create or replace function lorz.request_api_key_id() returns uuid
language sql stable parallel safe
as $$ select nullif(current_setting('lorz.api_key_id', true), '')::uuid $$;

create or replace function lorz.claims() returns jsonb
language sql stable parallel safe
as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;

grant execute on function lorz.current_user_id(), lorz.request_tenant_id(), lorz.request_api_key_id(), lorz.claims()
  to anon, authenticated, service_role;

-- Generic updated_at / optimistic locking trigger.
create or replace function lorz.touch_row() returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' and to_jsonb(new) ? 'version' then
    new.version := old.version + 1;
  end if;
  return new;
end $$;
