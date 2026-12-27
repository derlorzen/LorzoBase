import { describe, expect, it } from "vitest";
import { RedirectPolicy } from "../src/redirects";

const SITE = "https://app.example.org/";
const policy = (...rules: string[]) => new RedirectPolicy(SITE, rules, ["https://admin.example.net"]);
const allowed = (p: RedirectPolicy, url: string) => p.resolve(url) !== SITE;

describe("RedirectPolicy", () => {
  it("wildcard hosts cannot be escaped with characters that browsers read differently", () => {
    const p = policy("https://*.example.com/**");
    expect(p.resolve("https://preview.example.com/auth?x=1")).toBe("https://preview.example.com/auth?x=1");
    for (const url of [
      "https://evil%2ecom?.example.com/x",
      "https://evil%2ecom#.example.com/x",
      "https://evil%2ecom\\.example.com/x",
      "https://evil。com\\.example.com/x",
      "https://evil.com/.example.com/x",
      "https://evil.com?.example.com/x",
      "https://evil.com#https://a.example.com/",
      "https://a.example.com@evil.com/x",
      "https://user:pw@a.example.com/x",
      "https://a.b.example.com/x",
      "https://evilexample.com/x",
      "https://a.example.com.evil.com/x",
      "http://a.example.com/x",
    ])
      expect(p.resolve(url), url).toBe(SITE);
  });

  it("`**` in the host spans labels but never the path", () => {
    const p = policy("https://**.example.com/**");
    expect(allowed(p, "https://a.b.example.com/x")).toBe(true);
    expect(allowed(p, "https://evil.com/?.example.com/x")).toBe(false);
    expect(allowed(p, "https://evil.com/a.example.com/x")).toBe(false);
  });

  it("paths, ports and exact entries", () => {
    const p = policy("https://shop.example.com/auth/*", "http://localhost:*/**", "https://exact.example.com");
    expect(allowed(p, "https://shop.example.com/auth/callback")).toBe(true);
    expect(allowed(p, "https://shop.example.com/auth/a/b")).toBe(false);
    expect(allowed(p, "https://shop.example.com/auth/../admin")).toBe(false);
    expect(allowed(p, "http://localhost:5173/x/y")).toBe(true);
    expect(allowed(p, "https://exact.example.com/")).toBe(true);
    expect(allowed(p, "https://exact.example.com/other")).toBe(false);
    expect(allowed(policy("https://a.example.com:443/**"), "https://a.example.com/x")).toBe(true);
  });

  it("app schemes, trusted origins and the Site URL's host", () => {
    const p = policy("com.example.app://**");
    expect(p.resolve("com.example.app://reset")).toMatch(/^com\.example\.app:\/\/reset/);
    expect(allowed(p, "com.evil.app://reset")).toBe(false);
    expect(allowed(p, "https://admin.example.net/x")).toBe(true);
    expect(allowed(p, "https://app.example.org/deep")).toBe(true);
    expect(allowed(p, "http://app.example.org/deep")).toBe(false); // no downgrade to plain http
    for (const url of ["javascript:alert(1)", "data:text/html,x", "nonsense", ""])
      expect(policy("**").resolve(url)).toBe(SITE);
    expect(allowed(policy("**"), "https://anything.example/x")).toBe(true);
  });
});
