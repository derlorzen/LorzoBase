-- Better Auth storage (generated with packages/auth/scripts/generate-schema.ts, reviewed by hand).
-- The auth schema is only reachable by the dedicated auth login role and the owner.
create schema if not exists auth;
revoke all on schema auth from public;

create table auth.users (
  "id" uuid default gen_random_uuid() not null primary key,
  "name" text not null,
  "email" text not null unique,
  "emailVerified" boolean not null,
  "image" text,
  "createdAt" timestamptz default current_timestamp not null,
  "updatedAt" timestamptz default current_timestamp not null,
  "twoFactorEnabled" boolean,
  "role" text,
  "banned" boolean,
  "banReason" text,
  "banExpires" timestamptz
);

create table auth.sessions (
  "id" uuid default gen_random_uuid() not null primary key,
  "expiresAt" timestamptz not null,
  "token" text not null unique,
  "createdAt" timestamptz default current_timestamp not null,
  "updatedAt" timestamptz not null,
  "ipAddress" text,
  "userAgent" text,
  "userId" uuid not null references auth.users ("id") on delete cascade,
  "impersonatedBy" text
);

create table auth.accounts (
  "id" uuid default gen_random_uuid() not null primary key,
  "accountId" text not null,
  "providerId" text not null,
  "userId" uuid not null references auth.users ("id") on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz default current_timestamp not null,
  "updatedAt" timestamptz not null
);

create table auth.verifications (
  "id" uuid default gen_random_uuid() not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expiresAt" timestamptz not null,
  "createdAt" timestamptz default current_timestamp not null,
  "updatedAt" timestamptz default current_timestamp not null
);

create table auth.two_factors (
  "id" uuid default gen_random_uuid() not null primary key,
  "secret" text not null,
  "backupCodes" text not null,
  "userId" uuid not null references auth.users ("id") on delete cascade,
  "verified" boolean,
  "failedVerificationCount" integer,
  "lockedUntil" timestamptz
);

create table auth.passkeys (
  "id" uuid default gen_random_uuid() not null primary key,
  "name" text,
  "publicKey" text not null,
  "userId" uuid not null references auth.users ("id") on delete cascade,
  "credentialID" text not null,
  "counter" integer not null,
  "deviceType" text not null,
  "backedUp" boolean not null,
  "transports" text,
  "createdAt" timestamptz,
  "aaguid" text
);

create table auth.rate_limits (
  "id" uuid default gen_random_uuid() not null primary key,
  "key" text not null unique,
  "count" integer not null,
  "lastRequest" bigint not null
);

create index "sessions_userId_idx" on auth.sessions ("userId");
create index "sessions_expiresAt_idx" on auth.sessions ("expiresAt");
create index "accounts_userId_idx" on auth.accounts ("userId");
create unique index "accounts_provider_account_idx" on auth.accounts ("providerId", "accountId");
create index "verifications_identifier_idx" on auth.verifications ("identifier");
create index "verifications_expiresAt_idx" on auth.verifications ("expiresAt");
create index "two_factors_secret_idx" on auth.two_factors ("secret");
create index "two_factors_userId_idx" on auth.two_factors ("userId");
create index "passkeys_userId_idx" on auth.passkeys ("userId");
create index "passkeys_credentialID_idx" on auth.passkeys ("credentialID");

-- Per-account brute-force protection (packages/auth/src/lockout.ts).
create table auth.login_failures (
  key text primary key,
  failures integer not null,
  last_failure_at timestamptz not null,
  locked_until timestamptz
);

grant usage on schema auth to ${role.auth}, service_role;
grant select, insert, update, delete on all tables in schema auth to ${role.auth};
grant select, update, delete on auth.users, auth.sessions to service_role;
grant select on auth.accounts, auth.two_factors, auth.passkeys to service_role;
