-- Supabase Realtime "postgres_changes" compatibility.
--
-- Supabase apps list the tables clients may listen to in the publication supabase_realtime
-- (`alter publication supabase_realtime add table …` in their migrations). For exactly those
-- tables a row trigger sends operation and primary key via NOTIFY (no row data – nothing
-- bypasses RLS); the server re-reads the row per subscriber with that subscriber's RLS, like
-- Supabase Realtime. Tables outside the publication get no trigger and no overhead. The
-- publication is never read by a replication slot here, so it costs nothing either.

do $$ begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

create or replace function lorz.supabase_postgres_change() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
  rec jsonb := to_jsonb(coalesce(new, old));
  key jsonb := '{}'::jsonb;
  col text;
begin
  foreach col in array tg_argv loop
    key := key || jsonb_build_object(col, rec -> col);
  end loop;
  perform pg_notify('lorz_changes', jsonb_build_object(
    's', tg_table_schema, 't', tg_table_name, 'op', tg_op,
    'ts', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pk', key)::text);
  return null;
end $$;

-- Adds the change trigger to every table of supabase_realtime that has a primary key and
-- removes it from tables that left the publication. Called at startup and after migrations.
create or replace function lorz.supabase_sync_change_triggers() returns table (table_name text, action text)
language plpgsql
set search_path = pg_catalog
as $$
declare
  r record;
begin
  for r in
    select c.oid, format('%I.%I', n.nspname, c.relname) as q,
           (select array_agg(a.attname::text order by k.ord)
              from pg_index i
              cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
              join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
             where i.indrelid = c.oid and i.indisprimary) as pk,
           exists (select 1 from pg_trigger t where t.tgrelid = c.oid and t.tgname = 'lorz_postgres_changes') as has
    from pg_publication_tables p
    join pg_namespace n on n.nspname = p.schemaname
    join pg_class c on c.relnamespace = n.oid and c.relname = p.tablename
    where p.pubname = 'supabase_realtime'
  loop
    if r.pk is null then
      table_name := r.q; action := 'skipped (no primary key)'; return next;
    elsif not r.has then
      execute format('create trigger lorz_postgres_changes after insert or update or delete on %s for each row execute function lorz.supabase_postgres_change(%s)',
                     r.q, (select string_agg(quote_literal(x), ', ') from unnest(r.pk) x));
      table_name := r.q; action := 'added'; return next;
    end if;
  end loop;
  for r in
    select format('%I.%I', n.nspname, c.relname) as q
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where t.tgname = 'lorz_postgres_changes'
      and not exists (select 1 from pg_publication_tables p
                      where p.pubname = 'supabase_realtime' and p.schemaname = n.nspname and p.tablename = c.relname)
  loop
    execute format('drop trigger lorz_postgres_changes on %s', r.q);
    table_name := r.q; action := 'removed'; return next;
  end loop;
end $$;

revoke execute on function lorz.supabase_postgres_change(), lorz.supabase_sync_change_triggers() from public;
