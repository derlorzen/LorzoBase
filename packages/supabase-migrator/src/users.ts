import type pg from "pg";
import { hasRelation } from "./source";

export interface UserImportResult {
  source: number;
  inserted: number;
  unchanged: number;
  conflicts: { id: string; email: string; reason: string }[];
  skipped: { id: string; reason: string }[];
  /** Imported without a usable sign-in (anonymous, or no email address): their data stays consistent. */
  withoutSignIn: { id: string; reason: string }[];
  /** Keys of custom raw_app_meta_data (values are never read into the result). */
  appMetadataKeys: string[];
  appMetadataUsers: number;
  /**
   * Whether the target has the Supabase columns of auth.users (opt-in module supabase-db):
   * raw_user_meta_data, raw_app_meta_data, email_confirmed_at, last_sign_in_at and phone
   * are then copied as well.
   */
  supabaseColumns: boolean;
  /** Application triggers on auth.users that were paused during the import (e.g. "on_auth_user_created"). */
  pausedTriggers: string[];
  identities: number;
  verified: boolean;
}

interface SrcUser {
  id: string;
  email: string | null;
  encrypted_password: string | null;
  email_confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
  meta: Record<string, unknown> | null;
  banned_until: Date | null;
  is_anonymous: boolean;
  app_keys: string[] | null;
  app_meta: Record<string, unknown> | null;
  last_sign_in_at: Date | null;
  phone: string | null;
  phone_confirmed_at: Date | null;
}

/**
 * Imports Supabase auth.users into the LorzoBase auth schema with identical ids, so
 * every foreign key to auth.users(id) in the application data stays valid. bcrypt
 * hashes are kept (LorzoBase verifies them), so users keep their passwords.
 *
 * Idempotent: users that already exist with the same id and email are left untouched.
 * The target runs in one transaction; nothing is written when a conflict is found
 * unless `allowConflicts` is set.
 */
export async function importUsers(
  source: pg.ClientBase,
  target: pg.ClientBase,
  opts: { dryRun?: boolean; allowConflicts?: boolean } = {},
): Promise<UserImportResult> {
  const users = (
    await source.query<SrcUser>(
      `select id::text, lower(email) as email, encrypted_password, email_confirmed_at, created_at, updated_at,
              raw_user_meta_data as meta, banned_until,
              coalesce((to_jsonb(u) ->> 'is_anonymous')::boolean, false) as is_anonymous,
              (select array_agg(k order by k) from jsonb_object_keys(coalesce(to_jsonb(u) -> 'raw_app_meta_data', '{}'::jsonb)) k
                where k not in ('provider', 'providers')) as app_keys,
              to_jsonb(u) -> 'raw_app_meta_data' as app_meta, (to_jsonb(u) ->> 'last_sign_in_at')::timestamptz as last_sign_in_at,
              nullif(to_jsonb(u) ->> 'phone', '') as phone, (to_jsonb(u) ->> 'phone_confirmed_at')::timestamptz as phone_confirmed_at
       from auth.users u where (to_jsonb(u) ->> 'deleted_at') is null order by created_at, id`,
    )
  ).rows;
  const identities = (await hasRelation(source, "auth.identities"))
    ? (
        await source.query<{ user_id: string; provider: string; provider_id: string }>(
          `select user_id::text, provider, coalesce(to_jsonb(i) ->> 'provider_id', to_jsonb(i) ->> 'id') as provider_id
           from auth.identities i where provider not in ('email', 'phone') order by user_id, provider`,
        )
      ).rows
    : [];

  const res: UserImportResult = {
    source: users.length,
    inserted: 0,
    unchanged: 0,
    conflicts: [],
    skipped: [],
    withoutSignIn: [],
    appMetadataKeys: [...new Set(users.flatMap((u) => u.app_keys ?? []))].sort(),
    appMetadataUsers: users.filter((u) => u.app_keys?.length).length,
    identities: 0,
    verified: false,
    supabaseColumns: false,
    pausedTriggers: [],
  };

  await target.query("begin");
  try {
    res.supabaseColumns =
      (
        await target.query<{ n: number }>(
          `select count(*)::int as n from information_schema.columns
           where table_schema = 'auth' and table_name = 'users' and column_name in ('raw_user_meta_data', 'raw_app_meta_data')`,
        )
      ).rows[0]?.n === 2;
    // Application triggers on auth.users (Supabase "on_auth_user_created" & co.) would create
    // profiles etc. for every imported user; those rows come with the data copy instead.
    // ALTER TABLE is transactional: a rollback restores the triggers as well.
    res.pausedTriggers = (
      await target.query<{ name: string }>(
        `select tgname as name from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal
           and tgenabled <> 'D' and tgname not like '00\\_lorz%' order by 1`,
      )
    ).rows.map((r) => r.name);
    for (const name of res.pausedTriggers)
      await target.query(`alter table auth.users disable trigger "${name.replace(/"/g, '""')}"`);
    for (const u of users) {
      // Anonymous and email-less users (e.g. phone sign-in) are imported with a placeholder address
      // so that rows referencing them stay valid; they cannot sign in to LorzoBase.
      if (u.is_anonymous || !u.email) {
        res.withoutSignIn.push({ id: u.id, reason: u.is_anonymous ? "anonymous user" : "no email address" });
        u.email = `${u.is_anonymous ? "anon" : "user"}-${u.id}@${u.is_anonymous ? "anonymous" : "no-email"}.invalid`;
        u.encrypted_password = null;
      }
      const existing = (
        await target.query<{ id: string; email: string }>(
          `select id::text, email from auth.users where id = $1 or lower(email) = $2`,
          [u.id, u.email],
        )
      ).rows;
      if (existing.length) {
        if (
          existing.length === 1 &&
          existing[0]?.id === u.id &&
          existing[0]?.email.toLowerCase() === u.email
        ) {
          res.unchanged++;
          continue;
        }
        res.conflicts.push({
          id: u.id,
          email: u.email,
          reason: "email or id already used by another account",
        });
        continue;
      }
      const meta = u.meta ?? {};
      const name = u.is_anonymous
        ? "Anonymous"
        : String(meta.full_name ?? meta.name ?? meta.display_name ?? u.email.split("@")[0]);
      const image = typeof meta.avatar_url === "string" ? meta.avatar_url : null;
      const banned = u.banned_until !== null && u.banned_until.getTime() > Date.now();
      await target.query(
        `insert into auth.users (id, name, email, "emailVerified", image, "createdAt", "updatedAt", role, banned, "banExpires", "isAnonymous")
         values ($1, $2, $3, $4, $5, $6, $7, 'user', $8, $9, $10)`,
        [
          u.id,
          name,
          u.email,
          u.email_confirmed_at !== null,
          image,
          u.created_at,
          u.updated_at ?? u.created_at,
          banned,
          banned ? u.banned_until : null,
          u.is_anonymous,
        ],
      );
      if (res.supabaseColumns)
        await target.query(
          `update auth.users set raw_user_meta_data = $2, raw_app_meta_data = $3, email_confirmed_at = $4,
                  last_sign_in_at = $5, phone = $6, phone_confirmed_at = $7, created_at = $8
           where id = $1`,
          [
            u.id,
            JSON.stringify(u.meta ?? {}),
            JSON.stringify(u.app_meta ?? {}),
            u.email_confirmed_at,
            u.last_sign_in_at,
            u.phone,
            u.phone_confirmed_at,
            u.created_at,
          ],
        );
      if (u.encrypted_password) {
        await target.query(
          `insert into auth.accounts ("accountId", "providerId", "userId", password, "createdAt", "updatedAt")
           values ($1, 'credential', $2::uuid, $3, $4, now())`,
          [u.id, u.id, u.encrypted_password, u.created_at],
        );
      }
      for (const i of identities.filter((x) => x.user_id === u.id)) {
        await target.query(
          `insert into auth.accounts ("accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, $3, now(), now())`,
          [i.provider_id, i.provider, u.id],
        );
        res.identities++;
      }
      res.inserted++;
    }

    // Verification: every imported user exists with the same id, email and password hash.
    const expected = users.filter((u) => u.email && !res.conflicts.some((c) => c.id === u.id));
    const check = (
      await target.query<{ id: string; email: string; password: string | null }>(
        `select u.id::text, u.email, a.password from auth.users u
         left join auth.accounts a on a."userId" = u.id and a."providerId" = 'credential'
         where u.id = any($1::uuid[])`,
        [expected.map((u) => u.id)],
      )
    ).rows;
    const byId = new Map(check.map((r) => [r.id, r]));
    res.verified = expected.every((u) => {
      const t = byId.get(u.id);
      return (
        t !== undefined &&
        t.email.toLowerCase() === u.email &&
        (u.encrypted_password ? t.password === u.encrypted_password : true)
      );
    });

    if (opts.dryRun || !res.verified || (res.conflicts.length && !opts.allowConflicts))
      await target.query("rollback");
    else {
      for (const name of res.pausedTriggers)
        await target.query(`alter table auth.users enable trigger "${name.replace(/"/g, '""')}"`);
      await target.query("commit");
    }
  } catch (e) {
    await target.query("rollback");
    throw e;
  }
  return res;
}
