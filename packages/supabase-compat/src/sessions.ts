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
}

const COLS = `s.id as session_id, s.token, s."userId" as user_id, u.email, u."emailVerified" as email_verified,
  u.role, u.banned, u."twoFactorEnabled" as mfa, u."isAnonymous" as is_anonymous, u."createdAt" as created_at, u."updatedAt" as updated_at`;

/** Direct, indexed session lookups on the auth pool (immediate revocation semantics). */
export class SessionStore {
  constructor(private readonly authPool: pg.Pool) {}

  async byToken(token: string): Promise<SessionRow | null> {
    const { rows } = await this.authPool.query<SessionRow>(
      `select ${COLS} from auth.sessions s join auth.users u on u.id = s."userId"
       where s.token = $1 and s."expiresAt" > now() and coalesce(u.banned, false) = false`,
      [token],
    );
    return rows[0] ?? null;
  }

  async byId(id: string): Promise<SessionRow | null> {
    const { rows } = await this.authPool.query<SessionRow>(
      `select ${COLS} from auth.sessions s join auth.users u on u.id = s."userId"
       where s.id = $1 and s."expiresAt" > now() and coalesce(u.banned, false) = false`,
      [id],
    );
    return rows[0] ?? null;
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
