-- Supabase-compatible columns on auth.users.
--
-- Supabase apps typically run triggers on auth.users (e.g. "on_auth_user_created" creating a
-- profile from new.raw_user_meta_data) and read columns like email_confirmed_at or
-- last_sign_in_at in functions and policies. LorzoBase's user table (Better Auth) has different
-- columns; without these, such a trigger fails and every sign-up is rolled back.
--
-- The columns are kept in sync by a BEFORE trigger that runs before any application trigger
-- ("00_" sorts first). They are compatibility views of LorzoBase's own columns – LorzoBase
-- itself never reads them – except raw_user_meta_data / raw_app_meta_data, which hold the
-- Supabase metadata (sign-up data, imported users).

alter table auth.users
  add column if not exists raw_user_meta_data jsonb not null default '{}'::jsonb,
  add column if not exists raw_app_meta_data jsonb not null default '{}'::jsonb,
  add column if not exists created_at timestamptz,
  add column if not exists updated_at timestamptz,
  add column if not exists email_confirmed_at timestamptz,
  add column if not exists confirmed_at timestamptz,
  add column if not exists last_sign_in_at timestamptz,
  add column if not exists phone text,
  add column if not exists phone_confirmed_at timestamptz,
  add column if not exists banned_until timestamptz,
  add column if not exists deleted_at timestamptz,
  add column if not exists is_anonymous boolean not null default false,
  add column if not exists is_sso_user boolean not null default false,
  add column if not exists aud varchar(255) not null default 'authenticated';

-- Sign-up metadata handed over by /auth/v1/signup (supabase-js signUp({ options: { data } }))
-- right before the user row is inserted. Rows older than 10 minutes are ignored and pruned.
create table if not exists auth.signup_metadata (
  email text primary key,
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  created_at timestamptz not null default now()
);
alter table auth.signup_metadata enable row level security;
grant select, insert, update, delete on auth.signup_metadata to ${role.auth};
create policy signup_metadata_auth on auth.signup_metadata to ${role.auth} using (true) with check (true);

create or replace function auth.lorz_supabase_user_columns() returns trigger
language plpgsql security definer
set search_path = pg_catalog, auth
as $$
declare
  pending jsonb;
begin
  new.created_at := new."createdAt";
  new.updated_at := new."updatedAt";
  if coalesce(new."emailVerified", false) then
    new.email_confirmed_at := coalesce(
      new.email_confirmed_at,
      case when tg_op = 'UPDATE' then old.email_confirmed_at end,
      new."updatedAt",
      now());
  else
    new.email_confirmed_at := null;
  end if;
  new.confirmed_at := least(new.email_confirmed_at, new.phone_confirmed_at);
  new.is_anonymous := coalesce(new."isAnonymous", false);
  new.banned_until := case when coalesce(new.banned, false) then coalesce(new."banExpires", 'infinity'::timestamptz) end;

  if tg_op = 'INSERT' then
    if new.email is not null then
      delete from auth.signup_metadata m
       where m.email = lower(new.email) and m.created_at > now() - interval '10 minutes'
      returning m.data into pending;
      delete from auth.signup_metadata where created_at <= now() - interval '10 minutes';
    end if;
    -- Same keys GoTrue fills in; explicit values (sign-up data, imports) win.
    new.raw_user_meta_data :=
      jsonb_strip_nulls(jsonb_build_object(
        'sub', new.id::text,
        'email', new.email,
        'email_verified', coalesce(new."emailVerified", false),
        'phone_verified', false,
        'name', nullif(new.name, ''),
        'full_name', nullif(new.name, ''),
        'avatar_url', new.image))
      || coalesce(pending, '{}'::jsonb)
      || coalesce(new.raw_user_meta_data, '{}'::jsonb);
    new.raw_app_meta_data :=
      (case when coalesce(new."isAnonymous", false) then '{}'::jsonb
            else '{"provider": "email", "providers": ["email"]}'::jsonb end)
      || coalesce(new.raw_app_meta_data, '{}'::jsonb);
  end if;
  return new;
end $$;

drop trigger if exists "00_lorz_supabase_user_columns" on auth.users;
create trigger "00_lorz_supabase_user_columns"
  before insert or update on auth.users
  for each row execute function auth.lorz_supabase_user_columns();

-- last_sign_in_at follows new sessions (like GoTrue). The update fires application
-- UPDATE triggers on auth.users, as a sign-in does in Supabase.
create or replace function auth.lorz_supabase_last_sign_in() returns trigger
language plpgsql security definer
set search_path = pg_catalog, auth
as $$
begin
  update auth.users set last_sign_in_at = new."createdAt" where id = new."userId";
  return null;
end $$;

drop trigger if exists lorz_supabase_last_sign_in on auth.sessions;
create trigger lorz_supabase_last_sign_in
  after insert on auth.sessions
  for each row execute function auth.lorz_supabase_last_sign_in();

-- Existing users (module enabled later).
update auth.users u set
  created_at = u."createdAt",
  updated_at = u."updatedAt",
  email_confirmed_at = case when u."emailVerified" then u."updatedAt" end,
  confirmed_at = case when u."emailVerified" then u."updatedAt" end,
  is_anonymous = coalesce(u."isAnonymous", false),
  banned_until = case when coalesce(u.banned, false) then coalesce(u."banExpires", 'infinity'::timestamptz) end,
  last_sign_in_at = (select max(s."createdAt") from auth.sessions s where s."userId" = u.id),
  raw_user_meta_data = jsonb_strip_nulls(jsonb_build_object(
    'sub', u.id::text, 'email', u.email, 'email_verified', coalesce(u."emailVerified", false),
    'phone_verified', false, 'name', nullif(u.name, ''), 'full_name', nullif(u.name, ''), 'avatar_url', u.image))
    || u.raw_user_meta_data,
  raw_app_meta_data = (case when coalesce(u."isAnonymous", false) then '{}'::jsonb
                            else '{"provider": "email", "providers": ["email"]}'::jsonb end) || u.raw_app_meta_data
where u.created_at is null;

