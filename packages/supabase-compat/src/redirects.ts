/**
 * Where mail links (sign-up confirmation, password recovery, email change) send the browser
 * after verification – the `redirectTo` / `emailRedirectTo` of supabase-js.
 *
 * Same rules as GoTrue: a requested URL is used if its host is the Site URL's host or it matches
 * an entry of the allow list (globs: `*` stays within one path or host segment, `**` matches
 * anything); otherwise the Site URL is used. LorzoBase additionally allows the origins it
 * already trusts (PUBLIC_URL, CORS_ORIGINS), so a typical app needs no extra setting.
 *
 * Only the *parsed* URL is compared, and for web addresses scheme, host and path separately.
 * Comparing the text as sent would accept `https://evil%2ecom?.example.com/` for the entry
 * `https://*.example.com/**`, although browsers open evil.com – and the target gets a session.
 */
export class RedirectPolicy {
  private readonly site: URL;
  private readonly rules: ((url: URL) => boolean)[];
  private readonly origins: Set<string>;

  constructor(siteUrl: string, allowList: readonly string[] = [], trustedOrigins: readonly string[] = []) {
    this.site = new URL(siteUrl);
    this.rules = allowList.filter((p) => p.trim()).map((p) => compileRule(p.trim()));
    this.origins = new Set(
      trustedOrigins.flatMap((o) => {
        try {
          return [new URL(o).origin];
        } catch {
          return [];
        }
      }),
    );
  }

  get siteUrl(): string {
    return this.site.toString();
  }

  /** The URL to redirect to: the requested one if allowed, else the Site URL. */
  resolve(requested: unknown): string {
    if (typeof requested !== "string" || requested === "" || requested.length > 2048) return this.siteUrl;
    let url: URL;
    try {
      url = new URL(requested);
    } catch {
      return this.siteUrl;
    }
    // Never hand tokens to script or data URLs, whatever the allow list says.
    if (["javascript:", "data:", "vbscript:", "file:", "blob:"].includes(url.protocol)) return this.siteUrl;
    if (isWeb(url)) {
      if (url.username || url.password) return this.siteUrl;
      // Same host, any port – but never from an https site to plain http.
      const downgrade = this.site.protocol === "https:" && url.protocol === "http:";
      if (url.hostname === this.site.hostname && !downgrade) return url.toString();
      if (this.origins.has(url.origin)) return url.toString();
    }
    return this.rules.some((matches) => matches(url)) ? url.toString() : this.siteUrl;
  }
}

const isWeb = (url: URL) => url.protocol === "https:" || url.protocol === "http:";

function compileRule(pattern: string): (url: URL) => boolean {
  const whole = glob(pattern, "[^./]");
  const parts = /^([^:/]+):\/\/([^/]*)(\/.*)?$/.exec(pattern);
  // Without a scheme there is no host to compare: only the literal "**" (everything) applies to the web.
  if (!parts) return (url) => (isWeb(url) ? pattern === "**" : whole.test(url.toString()));
  const [, scheme = "", authority = "", path] = parts;
  const schemeRe = glob(scheme.toLowerCase(), "[^./]");
  // `*` stays within one host label; the port is compared as part of the authority.
  const hostRe = glob(authority.toLowerCase(), "[^.:]");
  const pathRe = path === undefined ? null : glob(path, "[^./]");
  return (url) => {
    if (!isWeb(url)) return whole.test(url.toString());
    if (!schemeRe.test(url.protocol.slice(0, -1))) return false;
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    if (!hostRe.test(url.host) && !hostRe.test(`${url.hostname}:${port}`)) return false;
    const target = url.pathname + url.search + url.hash;
    return pathRe ? pathRe.test(target) : authority.endsWith("**") || target === "/";
  };
}

/** `**` matches anything, `*` any run and `?` one character of `segment`. */
function glob(pattern: string, segment: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++;
      } else out += `${segment}*`;
    } else if (c === "?") out += segment;
    else out += c.replace(/[\\^$+.()|[\]{}]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
