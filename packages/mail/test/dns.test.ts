import { describe, expect, it } from "vitest";
import { checkMailDomain, senderDomain } from "../src/dns";

const notFound = () => Object.assign(new Error("not found"), { code: "ENOTFOUND" });
function resolver(records: Record<string, string[]>, mx: { exchange: string; priority: number }[] = []) {
  return {
    resolveMx: async () => {
      if (!mx.length) throw notFound();
      return mx;
    },
    resolveTxt: async (name: string) => {
      const v = records[name];
      if (!v) throw notFound();
      return v.map((x) => [x]);
    },
  };
}

describe("mail DNS check", () => {
  it("extracts the sender domain", () => {
    expect(senderDomain("App <no-reply@Mail.Example.com>")).toBe("mail.example.com");
    expect(senderDomain("bad")).toBeNull();
  });

  it("reports a well configured domain as ok", async () => {
    const r = resolver(
      {
        "example.com": ["v=spf1 include:spf.brevo.com -all", "google-site-verification=x"],
        "brevo1._domainkey.example.com": ["k=rsa; p=MIGfMA0GCSq"],
        "_dmarc.example.com": ["v=DMARC1; p=quarantine; rua=mailto:d@example.com"],
      },
      [{ exchange: "mx.example.com", priority: 10 }],
    );
    const checks = await checkMailDomain("example.com", { dkimSelectors: ["brevo1"], resolver: r as never });
    expect(checks.map((c) => [c.name, c.status, c.hint])).toEqual([
      ["mx", "ok", "mx_ok"],
      ["spf", "ok", "spf_ok"],
      ["dkim", "ok", "dkim_ok"],
      ["dmarc", "ok", "dmarc_ok"],
    ]);
  });

  it("explains missing and weak records", async () => {
    const r = resolver({
      "example.org": ["v=spf1 include:a.com +all", "v=spf1 -all"],
      "_dmarc.example.org": ["v=DMARC1; p=none"],
      "s1._domainkey.example.org": ["v=DKIM1; p="],
    });
    const checks = await checkMailDomain("example.org", {
      dkimSelectors: ["s1", "../bad"],
      resolver: r as never,
    });
    expect(checks.map((c) => [c.name, c.status, c.hint])).toEqual([
      ["mx", "warn", "mx_missing"],
      ["spf", "warn", "spf_multiple"],
      ["dkim", "warn", "dkim_revoked"],
      ["dmarc", "warn", "dmarc_none"],
    ]);
    const none = await checkMailDomain("example.net", { resolver: resolver({}) as never });
    expect(none.map((c) => c.hint)).toEqual([
      "mx_missing",
      "spf_missing",
      "dkim_no_selector",
      "dmarc_missing",
    ]);
    await expect(checkMailDomain("not a domain")).rejects.toThrow("invalid domain");
  });
});
