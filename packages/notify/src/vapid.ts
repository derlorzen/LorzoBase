import type { Logger } from "@lorzobase/core";
import type pg from "pg";
import { checkVapidKeys, generateVapidKeys, type VapidKeys } from "./webpush";

/** Master key ring (structural: @lorzobase/secrets' KeyRing). */
export interface Sealer {
  wrap(data: Buffer, aad: string): { kekId: string; blob: Buffer };
  unwrap(w: { kekId: string; blob: Buffer }, aad: string): Buffer;
}

const AAD = "lorz:push-vapid";

/**
 * The VAPID key pair: from PUSH_VAPID_PUBLIC_KEY / PUSH_VAPID_PRIVATE_KEY, otherwise generated
 * once and stored with the private key sealed by the master key (same pair on every instance,
 * so existing browser subscriptions stay valid). Null when neither is available.
 */
export async function resolveVapidKeys(opts: {
  pool: pg.Pool;
  publicKey?: string | undefined;
  privateKey?: string | undefined;
  keyring: Sealer | null;
  logger: Logger;
}): Promise<VapidKeys | null> {
  if (opts.publicKey || opts.privateKey) {
    if (!opts.publicKey || !opts.privateKey)
      throw new Error("set both PUSH_VAPID_PUBLIC_KEY and PUSH_VAPID_PRIVATE_KEY (or neither)");
    const keys = { publicKey: opts.publicKey, privateKey: opts.privateKey };
    checkVapidKeys(keys);
    return keys;
  }
  if (!opts.keyring) {
    opts.logger.warn(
      "push: no VAPID keys – set LORZ_MASTER_KEYS (keys are then generated) or PUSH_VAPID_PUBLIC_KEY/PUSH_VAPID_PRIVATE_KEY (lorz push:keys)",
    );
    return null;
  }
  const read = async () =>
    (
      await opts.pool.query<{ public_key: string; private_key_sealed: Buffer; kek_id: string }>(
        "select public_key, private_key_sealed, kek_id from lorz.push_vapid where id",
      )
    ).rows[0];
  let row = await read();
  if (!row) {
    const k = generateVapidKeys();
    const sealed = opts.keyring.wrap(Buffer.from(k.privateKey, "base64url"), AAD);
    await opts.pool.query(
      `insert into lorz.push_vapid (public_key, private_key_sealed, kek_id) values ($1, $2, $3)
       on conflict (id) do nothing`,
      [k.publicKey, sealed.blob, sealed.kekId],
    );
    row = await read();
    if (!row) throw new Error("push: storing the VAPID keys failed");
    opts.logger.info("push: generated VAPID keys");
  }
  const keys = {
    publicKey: row.public_key,
    privateKey: opts.keyring
      .unwrap({ kekId: row.kek_id, blob: row.private_key_sealed }, AAD)
      .toString("base64url"),
  };
  checkVapidKeys(keys);
  return keys;
}

/** VAPID subject: PUSH_VAPID_SUBJECT, else mailto: with the MAIL_FROM address, else PUBLIC_URL. */
export function vapidSubject(subject: string | undefined, mailFrom: string, publicUrl: string): string {
  if (subject) return subject;
  const addr = /<([^>]+)>/.exec(mailFrom)?.[1] ?? mailFrom.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return `mailto:${addr}`;
  return publicUrl;
}
