/**
 * Where mail links (sign-up confirmation, password recovery, email change) send the browser
 * after verification – the `redirectTo` / `emailRedirectTo` of supabase-js.
 *
 * Same rules as GoTrue: a requested URL is used if its host is the Site URL's host or it matches
 * an entry of the allow list (globs: `*` stays within one path or host segment, `**` matches
 * anything); otherwise the Site URL is used. LorzoBase additionally allows the origins it
 * already trusts (PUBLIC_URL, CORS_ORIGINS), so a typical app needs no extra setting.
 */
export class RedirectPolicy {
  private readonly site: URL;
  private readonly patterns: RegExp[];
  private readonly origins: Set<string>;

  constructor(siteUrl: string, allowList: readonly string[] = [], trustedOrigins: readonly string[] = []) {
    this.site = new URL(siteUrl);
    this.patterns = allowList.filter((p) => p.trim()).map((p) => globToRegExp(p.trim()));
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
    const web = url.protocol === "https:" || url.protocol === "http:";
    if (web && (url.hostname === this.site.hostname || this.origins.has(url.origin))) return url.toString();
    if (this.patterns.some((p) => p.test(requested))) return url.toString();
    return this.siteUrl;
  }
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
      } else out += "[^./]*";
    } else if (c === "?") out += "[^./]";
    else out += c.replace(/[\\^$+.()|[\]{}]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
