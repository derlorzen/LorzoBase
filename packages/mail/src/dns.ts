import { promises as dns } from "node:dns";

/**
 * DNS checks for the sender domain: MX, SPF, DKIM (given selectors) and DMARC.
 * Every result carries a status and a short machine-readable hint the admin UI explains.
 */
export type CheckStatus = "ok" | "warn" | "missing" | "error";

export interface DnsCheck {
  name: "mx" | "spf" | "dkim" | "dmarc";
  status: CheckStatus;
  /** Looked-up DNS name. */
  record: string;
  values: string[];
  hint: string;
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SELECTOR_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

export function isDomain(d: string): boolean {
  return DOMAIN_RE.test(d);
}

/** Domain part of a sender like "App <no-reply@example.com>". */
export function senderDomain(from: string): string | null {
  const m = /<?([^<>\s@]+)@([^<>\s@]+)>?\s*$/.exec(from.trim());
  const d = m?.[2]?.toLowerCase() ?? null;
  return d && isDomain(d) ? d : null;
}

export async function checkMailDomain(
  domain: string,
  opts: { dkimSelectors?: string[]; resolver?: Pick<typeof dns, "resolveMx" | "resolveTxt"> } = {},
): Promise<DnsCheck[]> {
  if (!isDomain(domain)) throw new Error("invalid domain");
  const r = opts.resolver ?? dns;
  /** TXT values; [] when the name does not exist, null when the lookup failed. */
  const readTxt = async (name: string): Promise<string[] | null> => {
    try {
      return (await r.resolveTxt(name)).map((p) => p.join(""));
    } catch (err) {
      const code = (err as { code?: string }).code;
      return code === "ENOTFOUND" || code === "ENODATA" ? [] : null;
    }
  };
  const out: DnsCheck[] = [];

  // MX: without it, replies and bounces to the sender domain fail; some receivers reject.
  try {
    const mx = (await r.resolveMx(domain)).sort((a, b) => a.priority - b.priority);
    out.push({
      name: "mx",
      record: domain,
      values: mx.map((m) => `${m.priority} ${m.exchange}`),
      status: mx.length ? "ok" : "warn",
      hint: mx.length ? "mx_ok" : "mx_missing",
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    out.push({
      name: "mx",
      record: domain,
      values: [],
      status: code === "ENOTFOUND" || code === "ENODATA" ? "warn" : "error",
      hint: code === "ENOTFOUND" || code === "ENODATA" ? "mx_missing" : "lookup_failed",
    });
  }

  // SPF: exactly one v=spf1 record, ending with -all or ~all.
  const spfAll = await readTxt(domain);
  if (spfAll === null)
    out.push({ name: "spf", record: domain, values: [], status: "error", hint: "lookup_failed" });
  else {
    const spf = spfAll.filter((v) => /^v=spf1(\s|$)/i.test(v));
    let status: CheckStatus = "ok";
    let hint = "spf_ok";
    if (!spf.length) [status, hint] = ["missing", "spf_missing"];
    else if (spf.length > 1) [status, hint] = ["warn", "spf_multiple"];
    else if (/\+all\b/i.test(spf[0] as string)) [status, hint] = ["warn", "spf_plus_all"];
    else if (!/[~-]all\b/i.test(spf[0] as string)) [status, hint] = ["warn", "spf_no_all"];
    else if ((spf[0]?.match(/\b(include|a|mx|ptr|exists|redirect)[:=]?/gi)?.length ?? 0) > 10)
      [status, hint] = ["warn", "spf_too_many_lookups"];
    out.push({ name: "spf", record: domain, values: spf, status, hint });
  }

  // DKIM: only checkable with the provider's selector(s).
  const selectors = (opts.dkimSelectors ?? []).filter((s) => SELECTOR_RE.test(s)).slice(0, 5);
  if (!selectors.length) {
    out.push({
      name: "dkim",
      record: `<selector>._domainkey.${domain}`,
      values: [],
      status: "warn",
      hint: "dkim_no_selector",
    });
  }
  for (const sel of selectors) {
    const name = `${sel}._domainkey.${domain}`;
    const vals = await readTxt(name);
    const dkim = (vals ?? []).filter((v) => /(^|;)\s*(v=DKIM1|k=|p=)/i.test(v));
    out.push({
      name: "dkim",
      record: name,
      values: dkim.map((v) => (v.length > 80 ? `${v.slice(0, 77)}…` : v)),
      status:
        vals === null
          ? "error"
          : !dkim.length
            ? "missing"
            : /p=\s*(;|$)/i.test(dkim[0] as string)
              ? "warn"
              : "ok",
      hint:
        vals === null
          ? "lookup_failed"
          : !dkim.length
            ? "dkim_missing"
            : /p=\s*(;|$)/i.test(dkim[0] as string)
              ? "dkim_revoked"
              : "dkim_ok",
    });
  }

  // DMARC: policy for receivers; p=none only monitors.
  const dmarcAll = await readTxt(`_dmarc.${domain}`);
  if (dmarcAll === null)
    out.push({
      name: "dmarc",
      record: `_dmarc.${domain}`,
      values: [],
      status: "error",
      hint: "lookup_failed",
    });
  else {
    const dmarc = dmarcAll.filter((v) => /^v=DMARC1/i.test(v));
    const p = /;\s*p=(\w+)/i.exec(dmarc[0] ?? "")?.[1]?.toLowerCase();
    out.push({
      name: "dmarc",
      record: `_dmarc.${domain}`,
      values: dmarc,
      status: !dmarc.length ? "missing" : p === "none" ? "warn" : "ok",
      hint: !dmarc.length ? "dmarc_missing" : p === "none" ? "dmarc_none" : "dmarc_ok",
    });
  }
  return out;
}
