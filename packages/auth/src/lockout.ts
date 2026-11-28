import { sha256Hex } from "@lorzobase/core";
import type pg from "pg";

/**
 * Per-account brute-force protection (in addition to per-IP rate limiting).
 * After `threshold` consecutive failures the account is locked for `lockSeconds`.
 * Accounts are keyed by a hash of the normalized email, so unknown emails are
 * tracked identically (no user enumeration through lockout behaviour).
 */
export class LoginLockout {
  constructor(
    private readonly pool: pg.Pool,
    private readonly threshold: number,
    private readonly lockSeconds: number,
  ) {}

  key(email: string): string {
    return sha256Hex(`login:${email.trim().toLowerCase()}`);
  }

  async lockedUntil(email: string): Promise<Date | null> {
    const { rows } = await this.pool.query<{ locked_until: string | null }>(
      "select locked_until from auth.login_failures where key = $1 and locked_until > now()",
      [this.key(email)],
    );
    return rows[0]?.locked_until ? new Date(rows[0].locked_until) : null;
  }

  /** Records a failure; returns true when this failure triggered a new lock. */
  async recordFailure(email: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ locked: boolean }>(
      `insert into auth.login_failures as f (key, failures, last_failure_at)
         values ($1, 1, now())
       on conflict (key) do update set
         failures = case when f.last_failure_at < now() - make_interval(secs => $3) then 1 else f.failures + 1 end,
         last_failure_at = now(),
         locked_until = case
           when (case when f.last_failure_at < now() - make_interval(secs => $3) then 1 else f.failures + 1 end) >= $2
           then now() + make_interval(secs => $3) else f.locked_until end
       returning (locked_until is not null and locked_until > now() and failures = $2) as locked`,
      [this.key(email), this.threshold, this.lockSeconds],
    );
    return rows[0]?.locked ?? false;
  }

  async reset(email: string): Promise<void> {
    await this.pool.query("delete from auth.login_failures where key = $1", [this.key(email)]);
  }
}
