/** The authenticated caller of a request, derived exclusively on the server. */
export type Principal =
  | { type: "anonymous" }
  | { type: "service" }
  | {
      type: "user";
      userId: string;
      sessionId: string;
      email: string;
      emailVerified: boolean;
      platformRole: "admin" | "user";
      /** Two-factor authentication is enabled for the account. */
      mfa?: boolean;
      /** Guest account created by anonymous sign-in. */
      anonymous?: boolean;
    }
  | {
      type: "api_key";
      keyId: string;
      tenantId: string;
      kind: "server" | "device";
      permissions: readonly string[];
      /** Device keys may be bound to a device record of the application. */
      subjectId: string | null;
    };

export const ANONYMOUS: Principal = Object.freeze({ type: "anonymous" });
/**
 * The Supabase service role (module supabase-db): trusted server code holding the service key.
 * Runs with the database role service_role, which bypasses RLS – exactly like Supabase.
 */
export const SERVICE: Principal = Object.freeze({ type: "service" });

export function isUser(p: Principal): p is Extract<Principal, { type: "user" }> {
  return p.type === "user";
}
