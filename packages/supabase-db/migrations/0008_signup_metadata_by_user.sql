-- Sign-up metadata belongs to the user row it was sent with, not to an email address.
--
-- Until 0.7.1 it was looked up by email. A failed sign-up left it behind for ten minutes, so
-- anyone could choose the metadata (and through app triggers the profile) of whoever registered
-- that address next. The server now picks the id of the new user first and stores the data under
-- it; nobody else can know or reuse that id.

delete from auth.signup_metadata;
alter table auth.signup_metadata drop column email;
alter table auth.signup_metadata add column user_id uuid primary key;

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
    delete from auth.signup_metadata m
     where m.user_id = new.id and m.created_at > now() - interval '10 minutes'
    returning m.data into pending;
    delete from auth.signup_metadata where created_at <= now() - interval '10 minutes';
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
