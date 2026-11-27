-- Mail delivery log. Privacy by default: only metadata, never message bodies.
create table lorz.mail_log (
  id uuid primary key default gen_random_uuid(),
  template text not null,
  locale text not null,
  recipient_hash text not null,
  recipient_domain text not null,
  status text not null check (status in ('sent', 'failed', 'suppressed')),
  attempts smallint not null default 1,
  error text,
  provider_message_id text,
  created_at timestamptz not null default now()
);
create index mail_log_recipient_recent_idx on lorz.mail_log (recipient_hash, created_at desc);
create index mail_log_created_idx on lorz.mail_log (created_at desc);
alter table lorz.mail_log enable row level security;
-- No policies: only the service role (BYPASSRLS) reads and writes this table.
grant select, insert, delete on lorz.mail_log to service_role;
