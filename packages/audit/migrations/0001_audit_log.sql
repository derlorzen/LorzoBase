-- Append-only audit log, range-partitioned by month for cheap retention (drop partition)
-- and fast time-bounded queries on large installations.
create table lorz.audit_log (
  id bigint generated always as identity,
  occurred_at timestamptz not null default now(),
  tenant_id uuid,
  actor_type text not null check (actor_type in ('user', 'api_key', 'system', 'platform_admin', 'anonymous')),
  actor_id text,
  action text not null check (action ~ '^[a-z][a-z0-9_.:-]{1,80}$'),
  target_type text,
  target_id text,
  ip_hash text,
  metadata jsonb not null default '{}'::jsonb,
  primary key (occurred_at, id)
) partition by range (occurred_at);

create table lorz.audit_log_default partition of lorz.audit_log default;
create index audit_log_tenant_time_idx on lorz.audit_log (tenant_id, occurred_at desc);
create index audit_log_actor_time_idx on lorz.audit_log (actor_id, occurred_at desc);
create index audit_log_action_time_idx on lorz.audit_log (action, occurred_at desc);

alter table lorz.audit_log enable row level security;
grant select, insert on lorz.audit_log to service_role;
grant update (actor_id, target_id, ip_hash) on lorz.audit_log to service_role; -- GDPR pseudonymization
grant select on lorz.audit_log to authenticated; -- rows filtered by tenant policies (tenants module)

-- Creates monthly partitions from the current month up to `months_ahead`.
create or replace function lorz.ensure_audit_partitions(months_ahead int default 2) returns int
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  m date := date_trunc('month', now())::date;
  created int := 0;
  part text;
begin
  for i in 0..months_ahead loop
    part := format('audit_log_%s', to_char(m, 'YYYY_MM'));
    if to_regclass('lorz.' || part) is null then
      -- Move rows that already landed in the default partition for this range.
      execute format('create table lorz.%I (like lorz.audit_log including defaults including constraints)', part);
      execute format(
        'with moved as (delete from lorz.audit_log_default where occurred_at >= %L and occurred_at < %L returning *) insert into lorz.%I select * from moved',
        m, (m + interval '1 month')::date, part);
      execute format('alter table lorz.audit_log attach partition lorz.%I for values from (%L) to (%L)',
        part, m, (m + interval '1 month')::date);
      created := created + 1;
    end if;
    m := (m + interval '1 month')::date;
  end loop;
  return created;
end $$;

-- Retention: drops whole monthly partitions older than the retention period.
create or replace function lorz.prune_audit_partitions(retention_days int) returns int
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  r record;
  dropped int := 0;
  cutoff timestamptz := now() - make_interval(days => retention_days);
begin
  for r in
    select c.relname, pg_get_expr(c.relpartbound, c.oid) as bound
    from pg_inherits i join pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'lorz.audit_log'::regclass and c.relname ~ '^audit_log_\d{4}_\d{2}$'
  loop
    if to_date(substring(r.relname from '\d{4}_\d{2}$'), 'YYYY_MM') + interval '1 month' <= cutoff then
      execute format('drop table lorz.%I', r.relname);
      dropped := dropped + 1;
    end if;
  end loop;
  delete from lorz.audit_log_default where occurred_at < cutoff;
  return dropped;
end $$;

select lorz.ensure_audit_partitions(2);

-- Writes an audit entry for the *current request identity*. The actor is derived
-- from the verified request settings, so callers cannot spoof it.
create or replace function lorz.audit(
  p_action text,
  p_target_type text default null,
  p_target_id text default null,
  p_metadata jsonb default '{}'::jsonb,
  p_tenant_id uuid default null
) returns void
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  uid uuid := lorz.current_user_id();
  kid uuid := lorz.request_api_key_id();
begin
  insert into lorz.audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id, metadata)
  values (
    coalesce(p_tenant_id, lorz.request_tenant_id()),
    case when uid is not null then 'user' when kid is not null then 'api_key' else 'anonymous' end,
    coalesce(uid::text, kid::text),
    p_action, p_target_type, p_target_id, coalesce(p_metadata, '{}'::jsonb)
  );
end $$;
revoke all on function lorz.audit(text, text, text, jsonb, uuid) from public;
grant execute on function lorz.audit(text, text, text, jsonb, uuid) to authenticated, service_role;
grant execute on function lorz.ensure_audit_partitions(int), lorz.prune_audit_partitions(int) to service_role;
