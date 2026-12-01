import { deriveKey } from "@lorzobase/core";
import { jwtVerify, SignJWT } from "jose";

export interface AccessClaims {
  sub: string;
  email: string;
  session_id: string;
  role: "authenticated";
  aud: "authenticated";
  aal: "aal1" | "aal2";
  is_anonymous: boolean;
}

/** HS256 access tokens shaped like Supabase/GoTrue tokens. The key is derived from AUTH_SECRET. */
export class AccessTokens {
  private readonly key: Uint8Array;
  readonly issuer: string;

  /**
   * @param issuer `iss` of issued tokens; default `<PUBLIC_URL>/auth/v1`. Migrated projects can
   *   keep their former Supabase issuer (COMPAT_JWT_ISSUER) when their SQL checks it.
   */
  constructor(
    secret: string,
    publicUrl: string,
    readonly ttlSeconds: number,
    issuer?: string,
  ) {
    this.key = new Uint8Array(deriveKey(secret, "compat-jwt"));
    this.issuer = issuer ?? new URL("/auth/v1", publicUrl).toString();
  }

  async issue(c: {
    userId: string;
    email: string;
    sessionId: string;
    anonymous?: boolean;
  }): Promise<{ token: string; expiresAt: number }> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + this.ttlSeconds;
    const token = await new SignJWT({
      email: c.email,
      session_id: c.sessionId,
      role: "authenticated",
      aal: "aal1",
      is_anonymous: Boolean(c.anonymous),
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(c.userId)
      .setIssuer(this.issuer)
      .setAudience("authenticated")
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(this.key);
    return { token, expiresAt };
  }

  async verify(token: string): Promise<AccessClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ["HS256"],
        issuer: this.issuer,
        audience: "authenticated",
        clockTolerance: 5,
      });
      if (typeof payload.sub !== "string" || typeof payload.session_id !== "string") return null;
      return payload as unknown as AccessClaims;
    } catch {
      return null;
    }
  }
}

export const looksLikeJwt = (t: string) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t);
