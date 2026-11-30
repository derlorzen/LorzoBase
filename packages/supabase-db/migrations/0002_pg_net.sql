-- pg_net compatibility: net.http_get / net.http_post / net.http_delete with the signatures of
-- Supabase's pg_net. Requests are queued in the calling transaction (nothing is sent when it
-- rolls back) and sent by the LorzoBase worker after commit; responses land in
-- net._http_response for 6 hours, like pg_net.
--
-- The worker is woken by NOTIFY (no polling) and claims requests with FOR UPDATE SKIP LOCKED,
-- so each request is sent exactly once across instances.

create schema if not exists net;
-- Marker: the Supabase migrator's schema export leaves this schema alone (no stubs).
comment on schema net is 'lorzobase:supabase-db';

create table if not exists net.http_request_queue (
  id bigserial primary key,
  method text not null check (method in ('GET', 'POST', 'DELETE')),
  url text not null,
  headers jsonb not null default '{}'::jsonb,
  body bytea,
  timeout_milliseconds integer not null default 5000
);

create unlogged table if not exists net._http_response (
  id bigint,
  status_code integer,
  content_type text,
  headers jsonb,
  content text,
  timed_out boolean,
  error_msg text,
  created timestamptz not null default now()
);
create index if not exists _http_response_created_idx on net._http_response (created);
create index if not exists _http_response_id_idx on net._http_response (id);

create or replace function net._lorz_url(url text, params jsonb) returns text
language sql immutable
set search_path = pg_catalog
as $$
  select case
    when params is null or params = '{}'::jsonb then url
    else url || case when position('?' in url) > 0 then '&' else '?' end ||
      (select string_agg(format('%s=%s', replace(replace(k, '&', '%26'), '=', '%3D'),
                                replace(replace(replace(v, '%', '%25'), '&', '%26'), ' ', '%20')), '&' order by k)
         from jsonb_each_text(params) as p(k, v))
  end
$$;

create or replace function net.http_get(
  url text,
  params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb,
  timeout_milliseconds integer default 5000
) returns bigint
language sql volatile security definer
set search_path = pg_catalog, net
as $$
  insert into net.http_request_queue (method, url, headers, timeout_milliseconds)
  values ('GET', net._lorz_url(url, params), coalesce(headers, '{}'::jsonb), timeout_milliseconds)
  returning id
$$;

create or replace function net.http_post(
  url text,
  body jsonb default '{}'::jsonb,
  params jsonb default '{}'::jsonb,
  headers jsonb default '{"Content-Type": "application/json"}'::jsonb,
  timeout_milliseconds integer default 5000
) returns bigint
language sql volatile security definer
set search_path = pg_catalog, net
as $$
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('POST', net._lorz_url(url, params), coalesce(headers, '{}'::jsonb),
          convert_to(coalesce(body, 'null'::jsonb)::text, 'utf8'), timeout_milliseconds)
  returning id
$$;

create or replace function net.http_delete(
  url text,
  params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb,
  timeout_milliseconds integer default 5000,
  body jsonb default null
) returns bigint
language sql volatile security definer
set search_path = pg_catalog, net
as $$
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('DELETE', net._lorz_url(url, params), coalesce(headers, '{}'::jsonb),
          case when body is null then null else convert_to(body::text, 'utf8') end, timeout_milliseconds)
  returning id
$$;

create or replace function net._lorz_wake() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  perform pg_notify('lorz_net', '');
  return null;
end $$;

drop trigger if exists lorz_wake on net.http_request_queue;
create trigger lorz_wake after insert on net.http_request_queue
  for each statement execute function net._lorz_wake();

-- Like Supabase: only privileged code (SECURITY DEFINER functions, cron jobs, the service role)
-- may send requests; clients cannot reach the network through SQL.
revoke all on schema net from public;
revoke execute on all functions in schema net from public;
grant usage on schema net to service_role, ${role.service};
grant execute on function net.http_get(text, jsonb, jsonb, integer),
                          net.http_post(text, jsonb, jsonb, jsonb, integer),
                          net.http_delete(text, jsonb, jsonb, integer, jsonb) to service_role, ${role.service};
grant select on net._http_response to service_role;
-- The worker (LorzoBase service role) claims requests and stores responses.
grant select, update, delete on net.http_request_queue to ${role.service};
grant select, insert, delete on net._http_response to ${role.service};
