-- Details for the admin invocation view: error message, captured ctx.log lines and who called.
-- Inputs and outputs are still not stored.
alter table lorz.function_invocations
  add column error_message text,
  add column logs jsonb not null default '[]'::jsonb,
  add column principal_id text,
  add column request_id text;
alter table lorz.function_invocations drop constraint function_invocations_trigger_check;
alter table lorz.function_invocations
  add constraint function_invocations_trigger_check check (trigger in ('http', 'webhook', 'cron', 'job', 'event', 'manual'));
create index function_invocations_fn_id_idx on lorz.function_invocations (function_name, id desc);
