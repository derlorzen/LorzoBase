import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** IPv4 ranges that never belong to a public service: [network, prefix length]. */
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3], // multicast, reserved, broadcast
];
const v4Number = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const privateV4 = (n: number) =>
  V4_BLOCKED.some(([net, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) === Math.floor(v4Number(net) / size);
  });

/** The eight 16-bit groups of an IPv6 address (any notation isIP accepts). */
function v6Groups(ip: string): number[] {
  let s = ip.split("%")[0] as string;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)?.[1];
  if (dotted) {
    const n = v4Number(dotted);
    s = `${s.slice(0, -dotted.length)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const [head = "", tail] = s.split("::");
  const parse = (part: string) => (part ? part.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * SSRF guard: true for loopback, private, link-local, CGNAT, multicast, metadata and reserved
 * addresses. IPv6 addresses that carry an IPv4 address (::ffff:127.0.0.1, NAT64, 6to4) are judged
 * by that address – the operating system connects to it. Anything that is not an IP is refused.
 */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return privateV4(v4Number(ip));
  if (kind !== 6) return true;
  const g = v6Groups(ip) as [number, number, number, number, number, number, number, number];
  const embedded = (hi: number, lo: number) => privateV4(hi * 65536 + lo);
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // ::, ::1, IPv4-compatible (::a.b.c.d), IPv4-mapped (::ffff:a.b.c.d) and ::ffff:0:a.b.c.d
  if (zero(0, 6)) return true;
  if (zero(0, 5) && g[5] === 0xffff) return embedded(g[6], g[7]);
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b) return zero(2, 6) ? embedded(g[6], g[7]) : true; // NAT64
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo, documentation
  if (g[0] === 0x100 && zero(1, 4)) return true; // discard-only
  return (
    (g[0] & 0xfe00) === 0xfc00 || // unique local
    (g[0] & 0xff80) === 0xfe80 || // link-local and (deprecated) site-local
    (g[0] & 0xff00) === 0xff00 // multicast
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
