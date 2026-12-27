import type { Principal } from "@lorzobase/core";
import type pg from "pg";

/** The user columns behind GoTrue's user JSON. */
export interface UserRow {
  user_id: string;
  email: string;
  email_verified: boolean;
  role: string | null;
  banned: boolean | null;
  mfa: boolean | null;
  is_anonymous: boolean | null;
  ban_expires: string | null;
  created_at: string;
  updated_at: string;
  /** Supabase metadata (columns added by the module supabase-db). */
  user_metadata?: Record<string, unknown> | null;
  app_metadata?: Record<string, unknown> | null;
  email_confirmed_at?: string | null;
  last_sign_in_at?: string | null;
}

export interface SessionRow extends UserRow {
  session_id: string;
  token: string;
}

const USER_COLS = `u.id as user_id, u.email, u."emailVerified" as email_verified, u.role, u.banned,
  u."twoFactorEnabled" as mfa, u."isAnonymous" as is_anonymous, u."banExpires" as ban_expires,
  u."createdAt" as created_at, u."updatedAt" as updated_at`;

const COLS = `s.id as session_id, s.token, ${USER_COLS}`;
/** Only with the opt-in module "supabase-db", which adds these columns. */
const META_COLS = `, u.raw_user_meta_data as user_metadata, u.raw_app_meta_data as app_metadata,
  u.email_confirmed_at, u.last_sign_in_at`;

/** Direct, indexed session lookups on the auth pool (immediate revocation semantics). */
export class SessionStore {
  private readonly cols: string;
  private readonly userCols: string;

  /**
   * @param supabaseColumns whether auth.users has the Supabase columns (module "supabase-db"):
   *   then user_metadata/app_metadata come from the database and sign-up data is stored.
   */
  constructor(
    private readonly authPool: pg.Pool,
    readonly supabaseColumns = false,
  ) {
    this.cols = supabaseColumns ? COLS + META_COLS : COLS;
    this.userCols = supabaseColumns ? USER_COLS + META_COLS : USER_COLS;
  }

  async byToken(token: string): Promise<SessionRow | null> {
    const { rows } = await this.authPool.query<SessionRow>(
      `select ${this.cols} from auth.sessions s join auth.users u on u.id = s."userId"
       where s.token = $1 and s."expiresAt" > now() and coalesce(u.banned, false) = false`,
      [token],
    );
    return rows[0] ?? null;
  }

  async byId(id: string): Promise<SessionRow | null> {
    const { rows } = await this.authPool.query<SessionRow>(
      `select ${this.cols} from auth.sessions s join auth.users u on u.id = s."userId"
       where s.id = $1 and s."expiresAt" > now() and coalesce(u.banned, false) = false`,
      [id],
    );
    return rows[0] ?? null;
  }

  /**
   * Hands supabase-js sign-up data (signUp({ options: { data } })) to the database: the
   * auth.users insert trigger moves it into raw_user_meta_data before application triggers run.
   * Stored under the id the new user will get, never under the (attacker-chosen) email.
   */
  async stashSignupMetadata(userId: string, data: Record<string, unknown>): Promise<void> {
    if (!this.supabaseColumns) return;
    await this.authPool.query(
      `insert into auth.signup_metadata (user_id, data) values ($1, $2)
       on conflict (user_id) do nothing`,
      [userId, JSON.stringify(data)],
    );
  }

  async revoke(id: string): Promise<void> {
    await this.authPool.query("delete from auth.sessions where id = $1", [id]);
  }

  /** Ends every other session of the user (after a password change). */
  async revokeOthers(userId: string, keepSessionId: string): Promise<void> {
    await this.authPool.query(`delete from auth.sessions where "userId" = $1 and id <> $2`, [
      userId,
      keepSessionId,
    ]);
  }

  async user(id: string): Promise<UserRow | null> {
    const { rows } = await this.authPool.query<UserRow>(
      `select ${this.userCols} from auth.users u where u.id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async userByEmail(email: string): Promise<UserRow | null> {
    const { rows } = await this.authPool.query<UserRow>(
      `select ${this.userCols} from auth.users u where lower(u.email) = lower($1)`,
      [email],
    );
    return rows[0] ?? null;
  }

  /** One page of users, oldest first (GoTrue's admin listUsers order). */
  async users(page: number, perPage: number): Promise<{ rows: UserRow[]; total: number }> {
    const [list, count] = await Promise.all([
      this.authPool.query<UserRow>(
        `select ${this.userCols} from auth.users u order by u."createdAt", u.id limit $1 offset $2`,
        [perPage, (page - 1) * perPage],
      ),
      this.authPool.query<{ n: number }>("select count(*)::int as n from auth.users"),
    ]);
    return { rows: list.rows, total: count.rows[0]?.n ?? 0 };
  }

  /**
   * Merges supabase-js user metadata like GoTrue: top-level keys are replaced, keys set to null
   * are removed. Only with the Supabase columns (module supabase-db).
   */
  async mergeMetadata(userId: string, column: "user" | "app", data: Record<string, unknown>): Promise<void> {
    if (!this.supabaseColumns) return;
    const col = column === "user" ? "raw_user_meta_data" : "raw_app_meta_data";
    const removed = Object.keys(data).filter((k) => data[k] === null);
    const kept = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== null));
    await this.authPool.query(
      `update auth.users set ${col} = (coalesce(${col}, '{}'::jsonb) || $2::jsonb) - $3::text[], "updatedAt" = now()
       where id = $1`,
      [userId, JSON.stringify(kept), removed],
    );
  }
}

export function principalFromSession(s: SessionRow): Principal {
  return {
    type: "user",
    userId: s.user_id,
    sessionId: s.session_id,
    email: s.email,
    emailVerified: s.email_verified,
    platformRole: s.role === "admin" ? "admin" : "user",
    mfa: Boolean(s.mfa),
    anonymous: Boolean(s.is_anonymous),
  };
}
