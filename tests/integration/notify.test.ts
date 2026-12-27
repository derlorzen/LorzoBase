import { createDecipheriv, createECDH, createHmac } from "node:crypto";
import { createLogger } from "@lorzobase/core";
import { NotifyWorker, resolveVapidKeys } from "@lorzobase/notify";
import { createClient } from "@lorzobase/sdk";
import { KeyRing } from "@lorzobase/secrets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, ORIGIN, signUpVerified, TEST_MASTER_KEY, type TestContext } from "../helpers/harness";

/** Module notify: web push and app mails from SQL, with the browser side of push simulated. */
let t: TestContext;
let alice: { userId: string; cookie: string };
const logger = createLogger({ level: "silent" });

/** A browser profile: key pair + auth secret, decrypts what the push service delivers. */
function browser(endpoint: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.from("browser-auth-sec");
  return {
    json: {
      endpoint,
      expirationTime: null,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
    decrypt(body: Buffer) {
      const salt = body.subarray(0, 16);
      const asPublic = body.subarray(21, 21 + body.readUInt8(20));
      const h = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
      const ikm = h(
        h(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic, Buffer.from([1])]),
      );
      const prk = h(salt, ikm);
      const cek = h(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
      const nonce = h(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
      const ct = body.subarray(21 + asPublic.length);
      const d = createDecipheriv("aes-128-gcm", cek, nonce);
      d.setAuthTag(ct.subarray(-16));
      const plain = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
      return JSON.parse(plain.subarray(0, -1).toString());
    },
  };
}

beforeAll(async () => {
  t = await createTestApp({
    env: { LORZ_MODULES: "auth,data-api,mail,notify", MAIL_FROM: "Verein <info@verein.example>" },
    start: true,
  });
  alice = await signUpVerified(t, "alice@example.com");
});
afterAll(async () => {
  await t?.close();
});

const outbox = async (id: string | number) =>
  (await t.admin.query("select * from lorz.notify_outbox where id = $1", [id])).rows[0];

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("app mails", () => {
  it("send_mail from SQL is delivered after the commit, in the platform layout", async () => {
    const before = t.outbox.length;
    const { rows } = await t.admin.query(
      "select lorz.send_mail('bob@example.com', 'Neue Nachricht', 'Hallo Bob,\n\ndu hast <eine> Nachricht.', p_tag => 'chat') as id",
    );
    const row = await until(
      () => outbox(rows[0].id),
      (r) => r.status === "sent",
    );
    expect(row.status).toBe("sent");
    const mail = t.outbox.slice(before).find((m) => m.to === "bob@example.com");
    expect(mail?.subject).toBe("Neue Nachricht");
    expect(mail?.html).toContain("&lt;eine&gt;");
    expect(row.payload).toEqual({ subject: "Neue Nachricht", tag: "chat" }); // content removed once sent
    const log = await t.admin.query("select template, status from lorz.mail_log where template = 'app:chat'");
    expect(log.rows).toEqual([{ template: "app:chat", status: "sent" }]);
  });

  it("send_mail_to_user uses the current address; rollback sends nothing; dedupe_key sends once", async () => {
    const before = t.outbox.length;
    const c = await t.admin.connect();
    await c.query("begin");
    await c.query("select lorz.send_mail('rolled@example.com', 'x', 'y')");
    await c.query("rollback");
    c.release();
    const a = await t.admin.query(
      "select lorz.send_mail_to_user($1, 'Erinnerung', 'Training heute', p_dedupe_key => 'reminder:1') as id",
      [alice.userId],
    );
    const b = await t.admin.query(
      "select lorz.send_mail_to_user($1, 'Erinnerung', 'Training heute', p_dedupe_key => 'reminder:1') as id",
      [alice.userId],
    );
    expect(b.rows[0].id).toBe(a.rows[0].id);
    await until(
      () => outbox(a.rows[0].id),
      (r) => r.status === "sent",
    );
    const sent = t.outbox.slice(before);
    expect(sent.filter((m) => m.to === "alice@example.com" && m.subject === "Erinnerung")).toHaveLength(1);
    expect(sent.some((m) => m.to === "rolled@example.com")).toBe(false);
  });

  it("scheduled mails wait for send_at", async () => {
    const { rows } = await t.admin.query(
      "select lorz.send_mail('later@example.com', 'Später', 'Text', p_send_at => now() + interval '1 second') as id",
    );
    await new Promise((r) => setTimeout(r, 300));
    expect((await outbox(rows[0].id)).status).toBe("pending");
    const row = await until(
      () => outbox(rows[0].id),
      (r) => r.status === "sent",
      4000,
    );
    expect(row.status).toBe("sent");
  });

  it("a delivery slower than the lease is not repeated by another instance", async () => {
    await t.lorz.notify?.stop();
    const sent: string[] = [];
    const make = (delayMs: number) =>
      new NotifyWorker({
        pool: t.lorz.pools.get("service"),
        listenUrl: t.databaseUrl,
        logger,
        vapid: null,
        pushHosts: [],
        concurrency: 2,
        leaseSeconds: 1,
        mailer: {
          sendMessage: async (m) => {
            await new Promise((r) => setTimeout(r, delayMs));
            sent.push(m.to);
            return { status: "sent" as const };
          },
        },
      });
    for (let i = 0; i < 4; i++)
      await t.admin.query("select lorz.send_mail($1, 'Langsam', 'Text')", [`slow${i}@example.com`]);
    const slow = make(2500).drain();
    // Claimed are only the messages being delivered; the other instance takes the rest once.
    await new Promise((r) => setTimeout(r, 200));
    const claimed = await t.admin.query(
      "select count(*)::int as n from lorz.notify_outbox where recipient like 'slow%' and status = 'sending'",
    );
    expect(claimed.rows[0].n).toBe(2);
    await make(1).drain();
    await new Promise((r) => setTimeout(r, 1600)); // longer than the lease
    await make(1).drain();
    await slow;
    expect(sent.sort()).toEqual([0, 1, 2, 3].map((i) => `slow${i}@example.com`));
    const { rows } = await t.admin.query(
      "select distinct status, attempts from lorz.notify_outbox where recipient like 'slow%'",
    );
    expect(rows).toEqual([{ status: "sent", attempts: 1 }]);
    await t.lorz.notify?.start();
  });

  it("only trusted roles may send; bad input is rejected", async () => {
    const api = `${t.prefix}_api`;
    await expect(
      t.admin.query(`set role ${api}; select lorz.send_mail('x@example.com', 's', 't');`),
    ).rejects.toThrow(/permission denied/);
    await t.admin.query("reset role");
    await expect(t.admin.query("select lorz.send_mail('not an address', 's', 't')")).rejects.toThrow(
      /invalid recipient/,
    );
    await expect(t.admin.query("select lorz.send_mail('a@example.com', '', 't')")).rejects.toThrow(/subject/);
    const svc = `${t.prefix}_service`;
    await t.admin.query(`set role ${svc}`);
    await t.admin.query("select lorz.send_mail('svc@example.com', 'ok', 'from the service role')");
    await t.admin.query("reset role");
  });
});

describe("web push", () => {
  it("routes: public key, subscribe (validated), list, unsubscribe", async () => {
    const key = await t.lorz.app.inject({ method: "GET", url: "/api/v1/push/public-key" });
    expect(key.statusCode).toBe(200);
    expect(Buffer.from(key.json().publicKey, "base64url")).toHaveLength(65);

    const anon = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/push/subscriptions",
      payload: browser("https://fcm.googleapis.com/fcm/send/anon").json,
    });
    expect(anon.statusCode).toBe(401);
    const evil = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/push/subscriptions",
      headers: { cookie: alice.cookie, ...ORIGIN },
      payload: browser("https://169.254.169.254/latest/meta-data").json,
    });
    expect(evil.statusCode).toBe(400);
    const ok = await t.lorz.app.inject({
      method: "POST",
      url: "/api/v1/push/subscriptions",
      headers: { cookie: alice.cookie, ...ORIGIN },
      payload: browser("https://fcm.googleapis.com/fcm/send/route-test").json,
    });
    expect(ok.statusCode).toBe(201);
    const list = await t.lorz.app.inject({
      method: "GET",
      url: "/api/v1/push/subscriptions",
      headers: { cookie: alice.cookie },
    });
    expect(list.json().items).toEqual([expect.objectContaining({ service: "fcm.googleapis.com" })]);
    expect(JSON.stringify(list.json())).not.toContain("route-test");
    const del = await t.lorz.app.inject({
      method: "DELETE",
      url: "/api/v1/push/subscriptions",
      headers: { cookie: alice.cookie, ...ORIGIN },
      payload: { endpoint: "https://fcm.googleapis.com/fcm/send/route-test" },
    });
    expect(del.statusCode).toBe(204);
  });

  it("encrypts per device, signs with VAPID, removes expired subscriptions and retries on 5xx", async () => {
    // The server's worker would contact the real push services; this worker talks to a fake one.
    await t.lorz.notify?.stop();
    const phone = browser("https://fcm.googleapis.com/fcm/send/phone");
    const laptop = browser("https://updates.push.services.mozilla.com/wpush/v2/laptop");
    const old = browser("https://web.push.apple.com/old-device");
    for (const b of [phone, laptop, old])
      await t.lorz.app.inject({
        method: "POST",
        url: "/api/v1/push/subscriptions",
        headers: { cookie: alice.cookie, ...ORIGIN },
        payload: b.json,
      });
    const vapid = await resolveVapidKeys({
      pool: t.lorz.pools.get("service"),
      keyring: new KeyRing(TEST_MASTER_KEY),
      logger,
    });
    const received: { url: string; headers: Headers; payload: unknown }[] = [];
    let laptopDown = true;
    const worker = new NotifyWorker({
      pool: t.lorz.pools.get("service"),
      listenUrl: t.databaseUrl,
      logger,
      mailer: t.lorz.mailer,
      vapid: vapid ? { ...vapid, subject: "mailto:info@verein.example" } : null,
      pushHosts: ["fcm.googleapis.com", "*.push.services.mozilla.com", "web.push.apple.com"],
      fetchImpl: async (url, init) => {
        const headers = new Headers(init.headers);
        if (url.includes("old-device")) return new Response(null, { status: 410 });
        if (url.includes("laptop") && laptopDown) return new Response(null, { status: 503 });
        const b = url.includes("phone") ? phone : laptop;
        received.push({ url, headers, payload: b.decrypt(Buffer.from(init.body as Uint8Array)) });
        return new Response(null, { status: 201 });
      },
    });
    const { rows } = await t.admin.query(
      `select lorz.send_push($1, 'Training fällt aus', p_body => 'Halle gesperrt', p_url => '/termine/42',
              p_tag => 'training-42', p_urgency => 'high') as id`,
      [alice.userId],
    );
    await worker.drain();
    let row = await outbox(rows[0].id);
    expect(row.status).toBe("sent");
    expect(row.result).toEqual({ devices: 3, delivered: 1, gone: 1, rejected: 0 });
    expect(received).toHaveLength(1);
    expect(received[0]?.payload).toEqual({
      title: "Training fällt aus",
      body: "Halle gesperrt",
      url: "/termine/42",
      tag: "training-42",
    });
    const h = received[0]?.headers as Headers;
    expect(h.get("content-encoding")).toBe("aes128gcm");
    expect(h.get("urgency")).toBe("high");
    expect(h.get("ttl")).toBe("86400");
    expect(h.get("authorization")).toMatch(
      new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${vapid?.publicKey}$`),
    );
    const subs = await t.admin.query(
      "select endpoint from lorz.push_subscriptions where user_id = $1 order by endpoint",
      [alice.userId],
    );
    expect(subs.rows.map((r) => r.endpoint)).not.toContain(old.json.endpoint);

    // Only the laptop left, its push service is down: retried later, then delivered.
    await t.admin.query("delete from lorz.push_subscriptions where endpoint = $1", [phone.json.endpoint]);
    const second = await t.admin.query("select lorz.send_push($1, 'Zweite') as id", [alice.userId]);
    await worker.drain();
    row = await outbox(second.rows[0].id);
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("503");
    laptopDown = false;
    await t.admin.query("update lorz.notify_outbox set next_attempt_at = now() where id = $1", [
      second.rows[0].id,
    ]);
    await worker.drain();
    expect((await outbox(second.rows[0].id)).status).toBe("sent");
    expect(received.at(-1)?.payload).toEqual({ title: "Zweite" });

    // Users without devices: skipped, not retried.
    const bob = await signUpVerified(t, "bob-push@example.com");
    const none = await t.admin.query("select lorz.send_push($1, 'Niemand') as id", [bob.userId]);
    await worker.drain();
    expect((await outbox(none.rows[0].id)).status).toBe("skipped");
    await worker.stop();
  });

  it("sdk: push.subscribe asks for permission, subscribes with the server key and stores it", async () => {
    await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
    const client = createClient({ url: base, authMode: "token" });
    await client.auth.signIn({ email: "alice@example.com", password: "Sup3r-Secret-Pw!" });
    const g = globalThis as unknown as { Notification?: unknown };
    let permission = "denied";
    g.Notification = { requestPermission: async () => permission };
    const b = browser("https://fcm.googleapis.com/fcm/send/sdk-device");
    let usedKey: Uint8Array | null = null;
    let current: { endpoint: string; toJSON(): unknown; unsubscribe(): Promise<boolean> } | null = null;
    const registration = {
      pushManager: {
        getSubscription: async () => current,
        subscribe: async (o: { applicationServerKey: Uint8Array }) => {
          usedKey = o.applicationServerKey;
          current = { endpoint: b.json.endpoint, toJSON: () => b.json, unsubscribe: async () => true };
          return current;
        },
      },
    };
    try {
      expect(await client.push.subscribe(registration)).toBe(false);
      permission = "granted";
      expect(await client.push.subscribe(registration)).toBe(true);
      const { publicKey } = (
        await t.lorz.app.inject({ method: "GET", url: "/api/v1/push/public-key" })
      ).json();
      expect(Buffer.from(usedKey as unknown as Uint8Array).toString("base64url")).toBe(publicKey);
      expect((await client.push.devices()).items.some((d) => d.service === "fcm.googleapis.com")).toBe(true);
      await client.push.unsubscribe(registration);
      const left = await t.admin.query("select 1 from lorz.push_subscriptions where endpoint = $1", [
        b.json.endpoint,
      ]);
      expect(left.rowCount).toBe(0);
    } finally {
      delete g.Notification;
    }
  });

  it("the VAPID key pair is generated once and stays the same", async () => {
    const a = await resolveVapidKeys({
      pool: t.lorz.pools.get("service"),
      keyring: new KeyRing(TEST_MASTER_KEY),
      logger,
    });
    const b = await resolveVapidKeys({
      pool: t.lorz.pools.get("service"),
      keyring: new KeyRing(TEST_MASTER_KEY),
      logger,
    });
    expect(a?.publicKey).toBe(b?.publicKey);
    const stored = await t.admin.query(
      "select encode(private_key_sealed, 'base64') as s from lorz.push_vapid",
    );
    expect(stored.rows[0].s).not.toContain(a?.privateKey);
  });
});
