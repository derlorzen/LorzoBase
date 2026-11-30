-- pg_cron compatibility: cron.schedule / cron.unschedule / cron.alter_job and the tables
-- cron.job and cron.job_run_details, like Supabase's pg_cron. Jobs are executed by the
-- LorzoBase worker in UTC (pg_cron's default) with the owner role – the counterpart of
-- "postgres" in Supabase. Each run is claimed with a unique (jobid, scheduled_at) row, so a
-- run happens once across instances; a job never overlaps with its own previous run.

create schema if not exists cron;
-- Marker: the Supabase migrator's schema export leaves this schema alone (no stubs).
comment on schema cron is 'lorzobase:supabase-db';

create table if not exists cron.job (
  jobid bigserial primary key,
  schedule text not null,
  command text not null,
  nodename text not null default 'localhost',
  nodeport integer not null default 5432,
  database text not null default current_database(),
  username text not null default current_user,
  active boolean not null default true,
  jobname text
);
create unique index if not exists job_jobname_key on cron.job (jobname) where jobname is not null;

create table if not exists cron.job_run_details (
  jobid bigint,
  runid bigserial primary key,
  job_pid integer,
  database text,
  username text,
  command text,
  status text,
  return_message text,
  start_time timestamptz,
  end_time timestamptz,
  scheduled_at timestamptz
);
create unique index if not exists job_run_details_slot_key on cron.job_run_details (jobid, scheduled_at);
create index if not exists job_run_details_start_idx on cron.job_run_details (start_time);

-- pg_cron accepts 5-field cron expressions, '@hourly'-style macros and 'N seconds' (1–59).
create or replace function cron._lorz_check_schedule(schedule text) returns void
language plpgsql immutable
set search_path = pg_catalog
as $$
begin
  if schedule is null or not (
       btrim(schedule) ~ '^[1-5]?[0-9] seconds?$'
       or btrim(schedule) ~ '^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$'
       or array_length(regexp_split_to_array(btrim(schedule), '\s+'), 1) = 5) then
    raise exception 'invalid schedule: %', schedule using errcode = '22023';
  end if;
end $$;

create or replace function cron.schedule(job_name text, schedule text, command text) returns bigint
language plpgsql
set search_path = pg_catalog, cron
as $$
declare
  id bigint;
begin
  perform cron._lorz_check_schedule(schedule);
  update cron.job set schedule = $2, command = $3, active = true where jobname = job_name returning jobid into id;
  if id is null then
    insert into cron.job (jobname, schedule, command) values (job_name, $2, $3) returning jobid into id;
  end if;
  return id;
end $$;

create or replace function cron.schedule(schedule text, command text) returns bigint
language plpgsql
set search_path = pg_catalog, cron
as $$
declare
  id bigint;
begin
  perform cron._lorz_check_schedule(schedule);
  insert into cron.job (schedule, command) values ($1, $2) returning jobid into id;
  return id;
end $$;

create or replace function cron.schedule_in_database(
  job_name text, schedule text, command text, database text, username text default null, active boolean default true
) returns bigint
language plpgsql
set search_path = pg_catalog, cron
as $$
declare
  id bigint;
begin
  if database <> current_database() then
    raise exception 'LorzoBase runs cron jobs only in its own database (%)', current_database() using errcode = '0A000';
  end if;
  id := cron.schedule(job_name, schedule, command);
  update cron.job set active = schedule_in_database.active where jobid = id;
  return id;
end $$;

create or replace function cron.unschedule(job_id bigint) returns boolean
language plpgsql
set search_path = pg_catalog, cron
as $$
begin
  delete from cron.job where jobid = job_id;
  if not found then
    raise exception 'could not find valid entry for job %', job_id;
  end if;
  return true;
end $$;

create or replace function cron.unschedule(job_name text) returns boolean
language plpgsql
set search_path = pg_catalog, cron
as $$
begin
  delete from cron.job where jobname = job_name;
  if not found then
    raise exception 'could not find valid entry for job ''%''', job_name;
  end if;
  return true;
end $$;

create or replace function cron.alter_job(
  job_id bigint, schedule text default null, command text default null,
  database text default null, username text default null, active boolean default null
) returns void
language plpgsql
set search_path = pg_catalog, cron
as $$
begin
  if schedule is not null then
    perform cron._lorz_check_schedule(schedule);
  end if;
  update cron.job j set
    schedule = coalesce(alter_job.schedule, j.schedule),
    command = coalesce(alter_job.command, j.command),
    active = coalesce(alter_job.active, j.active)
  where j.jobid = job_id;
  if not found then
    raise exception 'could not find valid entry for job %', job_id;
  end if;
end $$;

-- Wake the scheduler when jobs change (delivered on commit).
create or replace function cron._lorz_wake() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  perform pg_notify('lorz_cron', '');
  return null;
end $$;

drop trigger if exists lorz_wake on cron.job;
create trigger lorz_wake after insert or update or delete or truncate on cron.job
  for each statement execute function cron._lorz_wake();

-- Only privileged code manages jobs, as in Supabase (postgres / service role).
revoke all on schema cron from public;
revoke execute on all functions in schema cron from public;
grant usage on schema cron to service_role, ${role.service};
grant execute on all functions in schema cron to service_role;
grant select on cron.job, cron.job_run_details to service_role, ${role.service};
