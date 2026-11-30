import type { Principal } from "@lorzobase/core";
import type pg from "pg";

export interface SessionRow {
  session_id: string;
  token: string;
  user_id: string;
  email: string;
  email_verified: boolean;
  role: string | null;
  banned: boolean | null;
  mfa: boolean | null;
  is_anonymous: boolean | null;
  created_at: string;
  updated_at: string;
  /** Supabase metadata (columns added by the supabase-compat migration). */
  user_metadata?: Record<string, unknown> | null;
  app_metadata?: Record<string, unknown> | null;
}

const COLS = `s.id as session_id, s.token, s."userId" as user_id, u.email, u."emailVerified" as email_verified,
  u.role, u.banned, u."twoFactorEnabled" as mfa, u."isAnonymous" as is_anonymous, u."createdAt" as created_at, u."updatedAt" as updated_at`;
/** Only with the opt-in module "supabase-db", which adds these columns. */
const META_COLS = `, u.raw_user_meta_data as user_metadata, u.raw_app_meta_data as app_metadata`;

/** Direct, indexed session lookups on the auth pool (immediate revocation semantics). */
export class SessionStore {
  private readonly cols: string;

  /**
   * @param supabaseColumns whether auth.users has the Supabase columns (module "supabase-db"):
   *   then user_metadata/app_metadata come from the database and sign-up data is stored.
   */
  constructor(
    private readonly authPool: pg.Pool,
    readonly supabaseColumns = false,
  ) {
    this.cols = supabaseColumns ? COLS + META_COLS : COLS;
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
   */
  async stashSignupMetadata(email: string, data: Record<string, unknown>): Promise<void> {
    if (!this.supabaseColumns) return;
    await this.authPool.query(
      `insert into auth.signup_metadata (email, data) values ($1, $2)
       on conflict (email) do update set data = excluded.data, created_at = now()`,
      [email, JSON.stringify(data)],
    );
  }

  async revoke(id: string): Promise<void> {
    await this.authPool.query("delete from auth.sessions where id = $1", [id]);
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
