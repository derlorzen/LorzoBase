import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** SSRF guard: blocks loopback, private, link-local, CGNAT, multicast and metadata addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return (
    v === "::" ||
    v === "::1" ||
    v.startsWith("fc") ||
    v.startsWith("fd") ||
    v.startsWith("fe80") ||
    v.startsWith("ff")
  );
}

export interface SafeFetchOptions {
  /** Hostnames that may resolve to private addresses (e.g. an internal API). */
  allowHosts?: readonly string[];
  timeoutMs?: number;
}

/**
 * fetch() for function code that talks to external services. Resolves the host
 * first and refuses private targets; redirects are followed manually and re-checked.
 * Note: DNS rebinding between check and connect is mitigated by short TTL usage but
 * not eliminated – do not rely on it for hard isolation of internal networks.
 */
export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  opts: SafeFetchOptions = {},
): Promise<Response> {
  let url = new URL(String(input));
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error(`blocked protocol ${url.protocol}`);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!opts.allowHosts?.includes(host)) {
      const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
      if (addrs.some((a) => isPrivateAddress(a.address)))
        throw new Error(`blocked request to private address (${host})`);
    }
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location") as string, url);
      continue;
    }
    return res;
  }
  throw new Error("too many redirects");
}
