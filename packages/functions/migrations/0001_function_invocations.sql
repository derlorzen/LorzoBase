-- Function invocation log (metadata only – no inputs/outputs are stored).
create table lorz.function_invocations (
  id bigint generated always as identity primary key,
  function_name text not null,
  trigger text not null check (trigger in ('http', 'webhook', 'cron', 'job', 'event')),
  status text not null check (status in ('ok', 'error', 'timeout', 'rejected')),
  duration_ms integer not null,
  error_code text,
  tenant_id uuid,
  principal_type text,
  created_at timestamptz not null default now()
);
create index function_invocations_fn_time_idx on lorz.function_invocations (function_name, created_at desc);
create index function_invocations_time_idx on lorz.function_invocations (created_at);
alter table lorz.function_invocations enable row level security;
grant select, insert, delete on lorz.function_invocations to service_role;
