-- Module notify: web push and app mails, sent from SQL, functions or triggers.
--
-- One outbox for both channels. Rows are written in the caller's transaction, so a rolled back
-- transaction sends nothing; the worker is woken by NOTIFY after the commit (no polling),
-- claims rows with SKIP LOCKED (each message is sent once across instances) and retries
-- failures with backoff. Scheduled messages (send_at) wait in the same table.

create table lorz.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  endpoint text not null unique check (length(endpoint) <= 2048),
  p256dh text not null check (length(p256dh) <= 128),
  auth text not null check (length(auth) <= 64),
  user_agent text check (length(user_agent) <= 300),
  created_at timestamptz not null default now(),
  last_success_at timestamptz
);
create index push_subscriptions_user_idx on lorz.push_subscriptions (user_id);
alter table lorz.push_subscriptions enable row level security;
grant select, insert, update, delete on lorz.push_subscriptions to ${role.service};

create table lorz.notify_outbox (
  id bigint generated always as identity primary key,
  channel text not null check (channel in ('push', 'mail')),
  user_id uuid references auth.users (id) on delete cascade,
  recipient text check (length(recipient) <= 320),
  payload jsonb not null,
  options jsonb not null default '{}'::jsonb,
  dedupe_key text unique check (length(dedupe_key) <= 200),
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts smallint not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,
  last_error text,
  result jsonb,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  check (user_id is not null or recipient is not null)
);
create index notify_outbox_due_idx on lorz.notify_outbox (next_attempt_at) where status = 'pending';
create index notify_outbox_sending_idx on lorz.notify_outbox (locked_until) where status = 'sending';
create index notify_outbox_finished_idx on lorz.notify_outbox (finished_at) where finished_at is not null;
create index notify_outbox_user_idx on lorz.notify_outbox (user_id) where user_id is not null;
alter table lorz.notify_outbox enable row level security;
grant select, insert, update, delete on lorz.notify_outbox to ${role.service};

-- Wakes the worker once per statement; delivered only after the commit.
create function lorz.notify_wake() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  perform pg_notify('lorz_notify', '');
  return null;
end $$;
create trigger notify_outbox_wake after insert on lorz.notify_outbox
  for each statement execute function lorz.notify_wake();

-- Push to all devices of a user. Returns the message id (also for a repeated dedupe_key).
create function lorz.send_push(
  p_user_id uuid,
  p_title text,
  p_body text default null,
  p_url text default null,
  p_data jsonb default null,
  p_tag text default null,
  p_send_at timestamptz default null,
  p_dedupe_key text default null,
  p_ttl_seconds integer default 86400,
  p_urgency text default 'normal'
) returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  v_payload jsonb;
  v_id bigint;
begin
  if p_user_id is null or p_title is null or btrim(p_title) = '' then
    raise exception 'send_push: user and title are required' using errcode = '22023';
  end if;
  if p_urgency not in ('very-low', 'low', 'normal', 'high') then
    raise exception 'send_push: urgency must be very-low, low, normal or high' using errcode = '22023';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds < 0 or p_ttl_seconds > 2419200 then
    raise exception 'send_push: ttl must be between 0 and 2419200 seconds' using errcode = '22023';
  end if;
  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'title', p_title, 'body', p_body, 'url', p_url, 'tag', p_tag, 'data', p_data));
  if octet_length(v_payload::text) > 3500 then
    raise exception 'send_push: payload too large (max 3500 bytes)' using errcode = '22023';
  end if;
  insert into lorz.notify_outbox (channel, user_id, payload, options, dedupe_key, next_attempt_at)
  values ('push', p_user_id, v_payload, jsonb_build_object('ttl', p_ttl_seconds, 'urgency', p_urgency),
          p_dedupe_key, coalesce(p_send_at, now()))
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from lorz.notify_outbox where dedupe_key = p_dedupe_key;
  end if;
  return v_id;
end $$;

-- Mail to an address, or (send_mail_to_user) to a user's current address at send time.
create function lorz._notify_mail(
  p_user_id uuid, p_to text, p_subject text, p_text text, p_html text, p_reply_to text,
  p_tag text, p_send_at timestamptz, p_dedupe_key text
) returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
declare
  v_addr constant text := '^[^\s@<>,;"()\[\]\\]{1,64}@[^\s@<>,;"()\[\]\\]{1,255}$';
  v_id bigint;
begin
  if p_to is not null and p_to !~ v_addr then
    raise exception 'send_mail: invalid recipient address' using errcode = '22023';
  end if;
  if p_reply_to is not null and p_reply_to !~ v_addr then
    raise exception 'send_mail: invalid reply_to address' using errcode = '22023';
  end if;
  if p_subject is null or btrim(p_subject) = '' or length(p_subject) > 300 then
    raise exception 'send_mail: subject is required (max 300 characters)' using errcode = '22023';
  end if;
  if p_text is null or octet_length(p_text) > 1048576 or octet_length(coalesce(p_html, '')) > 1048576 then
    raise exception 'send_mail: text is required (text and html max 1 MB each)' using errcode = '22023';
  end if;
  if p_tag !~ '^[a-z0-9][a-z0-9_.-]{0,39}$' then
    raise exception 'send_mail: tag must match [a-z0-9][a-z0-9_.-]{0,39}' using errcode = '22023';
  end if;
  insert into lorz.notify_outbox (channel, user_id, recipient, payload, dedupe_key, next_attempt_at)
  values ('mail', p_user_id, lower(p_to),
          jsonb_strip_nulls(jsonb_build_object(
            'subject', regexp_replace(p_subject, '[\r\n]+', ' ', 'g'), 'text', p_text, 'html', p_html,
            'reply_to', p_reply_to, 'tag', p_tag)),
          p_dedupe_key, coalesce(p_send_at, now()))
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from lorz.notify_outbox where dedupe_key = p_dedupe_key;
  end if;
  return v_id;
end $$;

create function lorz.send_mail(
  p_to text,
  p_subject text,
  p_text text,
  p_html text default null,
  p_reply_to text default null,
  p_tag text default 'app',
  p_send_at timestamptz default null,
  p_dedupe_key text default null
) returns bigint
language sql security definer
set search_path = pg_catalog, lorz
as $$ select lorz._notify_mail(null, p_to, p_subject, p_text, p_html, p_reply_to, p_tag, p_send_at, p_dedupe_key) $$;

create function lorz.send_mail_to_user(
  p_user_id uuid,
  p_subject text,
  p_text text,
  p_html text default null,
  p_reply_to text default null,
  p_tag text default 'app',
  p_send_at timestamptz default null,
  p_dedupe_key text default null
) returns bigint
language plpgsql security definer
set search_path = pg_catalog, lorz
as $$
begin
  if p_user_id is null then
    raise exception 'send_mail_to_user: user is required' using errcode = '22023';
  end if;
  return lorz._notify_mail(p_user_id, null, p_subject, p_text, p_html, p_reply_to, p_tag, p_send_at, p_dedupe_key);
end $$;

-- Only trusted server code may send: the service role (functions' serviceDb, jobs), the owner
-- (migrations, SECURITY DEFINER app functions, triggers) and Supabase's service_role.
revoke all on function lorz.send_push(uuid, text, text, text, jsonb, text, timestamptz, text, integer, text) from public;
revoke all on function lorz._notify_mail(uuid, text, text, text, text, text, text, timestamptz, text) from public;
revoke all on function lorz.send_mail(text, text, text, text, text, text, timestamptz, text) from public;
revoke all on function lorz.send_mail_to_user(uuid, text, text, text, text, text, timestamptz, text) from public;
grant execute on function lorz.send_push(uuid, text, text, text, jsonb, text, timestamptz, text, integer, text) to ${role.service}, service_role;
grant execute on function lorz.send_mail(text, text, text, text, text, text, timestamptz, text) to ${role.service}, service_role;
grant execute on function lorz.send_mail_to_user(uuid, text, text, text, text, text, timestamptz, text) to ${role.service}, service_role;

-- Generated VAPID key pair (when PUSH_VAPID_* is not set): the private key is sealed with the
-- master key (LORZ_MASTER_KEYS), which never enters the database.
create table lorz.push_vapid (
  id boolean primary key default true check (id),
  public_key text not null,
  private_key_sealed bytea not null,
  kek_id text not null,
  created_at timestamptz not null default now()
);
alter table lorz.push_vapid enable row level security;
grant select, insert on lorz.push_vapid to ${role.service};
