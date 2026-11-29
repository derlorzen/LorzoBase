-- Consistency mark, file backups and restore tests.
--  stats:        exact row counts per table, taken in the same snapshot as pg_dump
--  files:        summary of the file backup (objects, bytes, copied, reused, missing)
--  restore_test: result of the last test restore into a throw-away database
alter table lorz.backups
  add column snapshot_at timestamptz,
  add column stats jsonb,
  add column files jsonb,
  add column restore_test jsonb,
  add column restore_tested_at timestamptz;

-- Storage objects that belong to a backup (manifest, taken in the backup's snapshot).
create table lorz.backup_objects (
  backup_id uuid not null references lorz.backups (id) on delete cascade,
  driver text not null,
  storage_key text not null,
  size bigint not null,
  checksum_sha256 text not null,
  encrypted boolean not null default false,
  primary key (backup_id, driver, storage_key)
);
create index backup_objects_key_idx on lorz.backup_objects (driver, storage_key);

-- Blobs copied to the backup store. Storage keys are immutable (every upload writes a new
-- key), so each blob is copied once and shared by all backups that list it.
create table lorz.backup_blobs (
  driver text not null,
  storage_key text not null,
  backup_driver text not null,
  backup_key text not null,
  size bigint not null,
  copied_at timestamptz not null default now(),
  primary key (driver, storage_key)
);

alter table lorz.backup_objects enable row level security;
alter table lorz.backup_blobs enable row level security;
revoke all on lorz.backup_objects, lorz.backup_blobs from public;
grant select, insert, update, delete on lorz.backup_objects, lorz.backup_blobs to service_role;
