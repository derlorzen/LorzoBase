import { sha256Hex } from "@lorzobase/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let admin: string;

const call = (method: "GET" | "POST", url: string, payload?: unknown, cookie = admin) =>
  t.lorz.app.inject({
    method,
    url,
    headers: { cookie, ...ORIGIN },
    ...(payload ? { payload: payload as object } : {}),
  });

beforeAll(async () => {
  t = await createTestApp();
  admin = await createAdmin(t);
});
afterAll(async () => {
  await t?.close();
});

describe("admin mail area", () => {
  it("is for platform admins only", async () => {
    const user = (await signUpVerified(t, "mail-user@example.com")).cookie;
    expect((await call("GET", "/api/v1/admin/mail/overview", undefined, user)).statusCode).toBe(403);
    expect((await call("POST", "/api/v1/admin/mail/test", { to: "x@example.com" }, user)).statusCode).toBe(
      403,
    );
  });

  it("shows transport, sender and statistics without credentials", async () => {
    const r = (await call("GET", "/api/v1/admin/mail/overview")).json();
    expect(r).toMatchObject({ transport: "log", smtp: null });
    expect(r.stats.sent_24h).toBeGreaterThanOrEqual(1); // verification mails of the sign-ups
    expect(JSON.stringify(r)).not.toMatch(/password/i);
  });

  it("sends a test mail and finds it in the log by address", async () => {
    const r = await call("POST", "/api/v1/admin/mail/test", { to: "Probe@Example.com", locale: "en" });
    expect(r.json()).toMatchObject({ status: "sent", transport: "log" });
    expect(t.outbox.at(-1)).toMatchObject({
      to: "probe@example.com",
      subject: expect.stringContaining("Test email"),
    });
    const log = (await call("GET", "/api/v1/admin/mail/log?email=probe%40example.com")).json();
    expect(log.items).toHaveLength(1);
    expect(log.items[0]).toMatchObject({ template: "test", recipientDomain: "example.com", status: "sent" });
    // addresses are never stored or returned
    expect(JSON.stringify(log)).not.toContain("probe@");
    const { rows } = await t.admin.query(
      "select count(*)::int as n from lorz.audit_log where action = 'mail.test_sent'",
    );
    expect(rows[0].n).toBe(1);
  });

  it("tests SMTP settings without storing them and without echoing credentials", async () => {
    expect((await call("POST", "/api/v1/admin/mail/verify", {})).json()).toMatchObject({ ok: false });
    const bad = await call("POST", "/api/v1/admin/mail/verify", {
      smtpUrl: "smtp://user:s3cret@127.0.0.1:2525",
    });
    expect(bad.statusCode).toBe(200);
    expect(bad.json()).toMatchObject({ ok: false, host: "127.0.0.1" });
    expect(bad.body).not.toContain("s3cret");
    expect(
      (await call("POST", "/api/v1/admin/mail/verify", { smtpUrl: "smtp://127.0.0.1:5432" })).statusCode,
    ).toBe(400);
    expect((await call("POST", "/api/v1/admin/mail/verify", { smtpUrl: "nonsense" })).statusCode).toBe(400);
  });

  it("lifts the suppression of a recipient", async () => {
    const hash = sha256Hex("bounce@example.com");
    await t.admin.query(
      "insert into lorz.mail_log (template, locale, recipient_hash, recipient_domain, status, error) select 'test', 'de', $1, 'example.com', 'failed', '550 no such user' from generate_series(1, 5)",
      [hash],
    );
    expect((await call("POST", "/api/v1/admin/mail/test", { to: "bounce@example.com" })).json().status).toBe(
      "suppressed",
    );
    expect(
      (await call("POST", "/api/v1/admin/mail/unsuppress", { email: "bounce@example.com" })).json(),
    ).toEqual({
      removed: 5,
    });
    expect((await call("POST", "/api/v1/admin/mail/test", { to: "bounce@example.com" })).json().status).toBe(
      "sent",
    );
    const failed = (await call("GET", "/api/v1/admin/mail/log?status=suppressed")).json();
    expect(failed.items[0].recipientDomain).toBe("example.com");
  });

  it("validates the DNS check input", async () => {
    expect((await call("GET", "/api/v1/admin/mail/dns?domain=not%20a%20domain")).statusCode).toBe(400);
    // MAIL_FROM of the tests uses localhost: no default domain
    expect((await call("GET", "/api/v1/admin/mail/dns")).statusCode).toBe(400);
  });
});
