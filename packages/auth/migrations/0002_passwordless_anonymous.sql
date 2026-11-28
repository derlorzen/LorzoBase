-- Anonymous users (Better Auth anonymous plugin). Magic link and email OTP use auth.verifications.
alter table auth.users add column if not exists "isAnonymous" boolean default false;
