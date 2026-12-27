import { describe, expect, it } from "vitest";
import { isPrivateAddress, safeFetch } from "../src/safe-fetch";

describe("SSRF guard", () => {
  it("refuses private IPv4 addresses, also when they are carried in IPv6", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "100.64.0.1",
      "169.254.169.254",
      "172.31.0.1",
      "192.168.1.1",
      "198.19.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "0.0.0.0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::FFFF:A9FE:A9FE",
      "0:0:0:0:0:ffff:0a00:0001",
      "::127.0.0.1",
      "::ffff:0:10.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::1",
      "2002:7f00:1::",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "febf::1",
      "fec0::1",
      "ff02::1",
      "2001:db8::1",
      "not-an-ip",
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
  });

  it("allows public addresses", () => {
    for (const ip of [
      "1.1.1.1",
      "100.63.255.255",
      "172.32.0.1",
      "192.0.78.9",
      "223.255.255.255",
      "2606:4700:4700::1111",
      "::ffff:1.1.1.1",
      "64:ff9b::101:101",
      "2a00:1450:4001:80b::200e",
    ])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("applies to literal addresses in URLs in every notation", async () => {
    for (const host of [
      "[::ffff:127.0.0.1]",
      "[::ffff:169.254.169.254]",
      "[::1]",
      "2130706433",
      "0x7f.1",
      "0177.0.0.1",
    ])
      await expect(safeFetch(`http://${host}/`), host).rejects.toThrow(/blocked request/);
  });
});
