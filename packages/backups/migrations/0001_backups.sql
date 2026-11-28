-- Database backup catalogue. Only the service role reads and writes it (no client grants).
create table lorz.backups (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'running' check (status in ('running', 'ok', 'failed')),
  trigger text not null default 'manual' check (trigger in ('manual', 'schedule', 'cli')),
  driver text not null,
  storage_key text,
  size bigint,
  checksum_sha256 text,
  encryption jsonb,
  pg_version text,
  entries integer,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  verified_at timestamptz
);
create index backups_started_idx on lorz.backups (started_at desc);
alter table lorz.backups enable row level security;
revoke all on lorz.backups from public;
grant select, insert, update, delete on lorz.backups to service_role;
