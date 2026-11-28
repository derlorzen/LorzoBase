-- Realtime outbox: durable source of truth. NOTIFY only wakes listeners up (it carries the id),
-- so missed notifications are recovered from this table (replay via Last-Event-ID).
create table lorz.realtime_events (
  id bigint generated always as identity primary key,
  channel text not null check (channel ~ '^(tenant:[0-9a-f-]{36}|user:[0-9a-f-]{36}|public):[a-z0-9_.:-]{1,120}$'),
  event text not null check (event ~ '^[a-z0-9_.:-]{1,80}$'),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index realtime_events_channel_idx on lorz.realtime_events (channel, id);
create index realtime_events_created_idx on lorz.realtime_events (created_at);
alter table lorz.realtime_events enable row level security;
grant select, insert, delete on lorz.realtime_events to service_role;

create or replace function lorz.realtime_publish(p_channel text, p_event text, p_payload jsonb default '{}'::jsonb)
returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  new_id bigint;
begin
  if octet_length(p_payload::text) > 32768 then
    raise exception 'realtime payload too large (max 32 KB)' using errcode = 'P0001';
  end if;
  insert into lorz.realtime_events (channel, event, payload) values (p_channel, p_event, coalesce(p_payload, '{}'::jsonb))
  returning id into new_id;
  perform pg_notify('lorz_realtime', new_id::text);
  return new_id;
end $$;
grant execute on function lorz.realtime_publish(text, text, jsonb) to service_role;

-- Authenticated callers may publish only to tenants they can write to, or to themselves.
create or replace function lorz.realtime_publish_checked(p_channel text, p_event text, p_payload jsonb default '{}'::jsonb)
returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  t uuid;
begin
  if p_channel like 'tenant:%' then
    t := substring(p_channel from 8 for 36)::uuid;
    if not lorz.has_permission(t, 'data.write') then
      raise exception 'not allowed to publish to this tenant' using errcode = '42501';
    end if;
  elsif p_channel like 'user:%' then
    if substring(p_channel from 6 for 36)::uuid is distinct from lorz.current_user_id() then
      raise exception 'not allowed to publish to another user' using errcode = '42501';
    end if;
  else
    raise exception 'public channels are server-only' using errcode = '42501';
  end if;
  return lorz.realtime_publish(p_channel, p_event, p_payload);
end $$;
grant execute on function lorz.realtime_publish_checked(text, text, jsonb) to authenticated;

-- Trigger for record-change events. Publishes only operation + primary key to
-- "tenant:<tenant column>:table.<table>" – clients re-fetch through the data API,
-- so row contents never bypass RLS.
-- Usage: create trigger x after insert or update or delete on t
--          for each row execute function lorz.realtime_row_change('tenant_id', 'id');
create or replace function lorz.realtime_row_change() returns trigger
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  tenant_col text := tg_argv[0];
  pk_col text := coalesce(tg_argv[1], 'id');
  rec jsonb := to_jsonb(coalesce(new, old));
  tenant text := rec ->> tenant_col;
begin
  if tenant is null then return null; end if;
  perform lorz.realtime_publish(
    'tenant:' || tenant || ':table.' || tg_table_name,
    lower(tg_op),
    jsonb_build_object('table', tg_table_name, 'id', rec -> pk_col)
  );
  return null;
end $$;
