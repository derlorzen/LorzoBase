import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, signUpVerified, type TestContext } from "../helpers/harness";

/**
 * GoTrue flows used by migrated apps: password recovery (PASSWORD_RECOVERY + updateUser),
 * sign-up confirmation with emailRedirectTo, email change, resend, PKCE and auth.admin.*.
 */
const KEY = "sb_publishable_test_key_123456";
const SERVICE_KEY = "test-service-role-key-0123456789abcdefghij";
const APP = "http://localhost:5173";
const PW = "Sup3r-Secret-Pw!";
let t: TestContext;
let base: string;

const anon = (extra: Record<string, unknown> = {}) =>
  createClient(base, KEY, { auth: { persistSession: false, autoRefreshToken: false, ...extra } });

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

/** Newest link mailed to `to` (optionally after `since` mails). */
function lastLink(to: string, since = 0): string {
  const mail = t.outbox
    .slice(since)
    .reverse()
    .find((m) => m.to === to && /https?:\/\//.test(m.text));
  const link = mail?.text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error(`no link mailed to ${to}`);
  return link;
}

/**
 * Opens a mail link like a browser: follows redirects on LorzoBase (PUBLIC_URL is mapped to
 * the test server), keeps cookies, and returns the first URL outside LorzoBase.
 */
async function openLink(link: string): Promise<URL> {
  const jar = new Map<string, string>();
  let url = link;
  for (let i = 0; i < 6; i++) {
    const target = url.replace("http://localhost:3000", base);
    const res = await fetch(target, {
      redirect: "manual",
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [k, ...v] = (pair as string).split("=");
      if (v.join("=") === "") jar.delete(k as string);
      else jar.set(k as string, v.join("="));
    }
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`no redirect from ${target}: ${res.status} ${await res.text()}`);
    url = new URL(loc, target).toString();
    if (!url.startsWith("http://localhost:3000") && !url.startsWith(base)) {
      expect([...jar.keys()].filter((k) => k.includes("session_token"))).toEqual([]);
      return new URL(url);
    }
  }
  throw new Error("too many redirects");
}

const fragment = (u: URL) => Object.fromEntries(new URLSearchParams(u.hash.slice(1)));

beforeAll(async () => {
  t = await createTestApp({
    env: {
      LORZ_MODULES: "auth,data-api,mail,supabase-compat,supabase-db",
      COMPAT_SERVICE_ROLE_KEYS: SERVICE_KEY,
      CORS_ORIGINS: APP,
      COMPAT_REDIRECT_URLS: "com.example.app://**",
    },
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await t?.close();
});

describe("GoTrue mail links", () => {
  it("password recovery: link signs in, redirects with type=recovery, updateUser sets the password", async () => {
    await signUpVerified(t, "reset@example.com");
    const other = anon();
    await other.auth.signInWithPassword({ email: "reset@example.com", password: PW });

    const sb = anon();
    const since = t.outbox.length;
    const { error } = await sb.auth.resetPasswordForEmail("reset@example.com", {
      redirectTo: `${APP}/reset`,
    });
    expect(error).toBeNull();
    const link = lastLink("reset@example.com", since);
    const landed = await openLink(link);
    expect(landed.origin + landed.pathname).toBe(`${APP}/reset`);
    const f = fragment(landed);
    expect(f.type).toBe("recovery");
    expect(f.token_type).toBe("bearer");

    const set = await sb.auth.setSession({
      access_token: f.access_token as string,
      refresh_token: f.refresh_token as string,
    });
    expect(set.error).toBeNull();
    const same = await sb.auth.updateUser({ password: PW });
    expect(same.error?.code).toBe("same_password");
    const weak = await sb.auth.updateUser({ password: "short" });
    expect(weak.error?.code).toBe("weak_password");
    const upd = await sb.auth.updateUser({ password: "N3w-Secret-Pw!" });
    expect(upd.error).toBeNull();

    // Other sessions end; the new password works, the old one does not.
    expect((await other.auth.refreshSession()).error).not.toBeNull();
    expect(
      (await anon().auth.signInWithPassword({ email: "reset@example.com", password: PW })).error,
    ).not.toBeNull();
    expect(
      (await anon().auth.signInWithPassword({ email: "reset@example.com", password: "N3w-Secret-Pw!" }))
        .error,
    ).toBeNull();

    // The link is single use.
    const again = await openLink(link);
    expect(fragment(again)).toMatchObject({ error: "access_denied", error_code: "otp_expired" });
  });

  it("redirectTo outside the allow list falls back to the Site URL; allow-listed app schemes work", async () => {
    await signUpVerified(t, "site@example.com");
    let since = t.outbox.length;
    await anon().auth.resetPasswordForEmail("site@example.com", { redirectTo: "https://evil.example/steal" });
    const landed = await openLink(lastLink("site@example.com", since));
    expect(landed.origin).toBe(APP);
    expect(fragment(landed).access_token).toBeTruthy();

    since = t.outbox.length;
    await anon().auth.resetPasswordForEmail("site@example.com", { redirectTo: "com.example.app://reset" });
    const link = lastLink("site@example.com", since);
    const res = await fetch(link.replace("http://localhost:3000", base), { redirect: "manual" });
    const verify = (res.headers.get("location") as string).replace("http://localhost:3000", base);
    const next = await fetch(verify, { redirect: "manual" });
    expect(next.headers.get("location")).toMatch(/^com\.example\.app:\/\/reset#access_token=/);
  });

  it("PKCE: the link returns ?code=, exchangeCodeForSession reports PASSWORD_RECOVERY", async () => {
    await signUpVerified(t, "pkce@example.com");
    const sb = anon({
      flowType: "pkce",
      storage: memoryStorage(),
      persistSession: true,
      detectSessionInUrl: false,
    });
    const since = t.outbox.length;
    expect(
      (await sb.auth.resetPasswordForEmail("pkce@example.com", { redirectTo: `${APP}/reset` })).error,
    ).toBeNull();
    const landed = await openLink(lastLink("pkce@example.com", since));
    const code = landed.searchParams.get("code");
    expect(code).toBeTruthy();
    expect(landed.hash).toBe("");
    const events: string[] = [];
    sb.auth.onAuthStateChange((event) => void events.push(event));
    const { data, error } = await sb.auth.exchangeCodeForSession(code as string);
    expect(error).toBeNull();
    expect(data.user?.email).toBe("pkce@example.com");
    expect((data as { redirectType?: string }).redirectType).toBe("recovery");
    expect(events).toContain("PASSWORD_RECOVERY");
    // A code is single use.
    const other = anon({ flowType: "pkce", storage: memoryStorage(), persistSession: true });
    expect((await other.auth.exchangeCodeForSession(code as string)).error).not.toBeNull();
  });

  it("sign-up confirmation goes through emailRedirectTo with a session; resend sends a new link", async () => {
    const sb = anon();
    const since = t.outbox.length;
    const { error } = await sb.auth.signUp({
      email: "new@example.com",
      password: PW,
      options: { emailRedirectTo: `${APP}/auth`, data: { display_name: "Neu" } },
    });
    expect(error).toBeNull();
    const first = lastLink("new@example.com", since);
    const mails = () => t.outbox.filter((m) => m.to === "new@example.com").length;
    const before = mails();
    expect(
      (
        await sb.auth.resend({
          type: "signup",
          email: "new@example.com",
          options: { emailRedirectTo: `${APP}/auth` },
        })
      ).error,
    ).toBeNull();
    expect(mails()).toBe(before + 1);
    const second = lastLink("new@example.com", since);

    const landed = await openLink(second);
    expect(landed.origin + landed.pathname).toBe(`${APP}/auth`);
    const f = fragment(landed);
    expect(f.type).toBe("signup");
    const { data } = await anon().auth.getUser(f.access_token);
    expect(data.user?.email).toBe("new@example.com");
    expect(data.user?.email_confirmed_at).toBeTruthy();
    expect(data.user?.user_metadata.display_name).toBe("Neu");
    // Already confirmed: a second click fails like in GoTrue.
    expect(fragment(await openLink(first))).toMatchObject({ error: "access_denied" });
  });
});

describe("updateUser", () => {
  let sb: SupabaseClient;
  beforeAll(async () => {
    await signUpVerified(t, "upd@example.com");
    sb = anon();
    await sb.auth.signInWithPassword({ email: "upd@example.com", password: PW });
  });

  it("merges user metadata (null removes a key) and updates the name", async () => {
    let r = await sb.auth.updateUser({ data: { team: "A-Jugend", full_name: "Uta Upd", tmp: 1 } });
    expect(r.error).toBeNull();
    expect(r.data.user?.user_metadata).toMatchObject({ team: "A-Jugend", full_name: "Uta Upd", tmp: 1 });
    r = await sb.auth.updateUser({ data: { tmp: null } });
    expect(r.data.user?.user_metadata.tmp).toBeUndefined();
    expect(r.data.user?.user_metadata.team).toBe("A-Jugend");
    const row = await t.admin.query(
      `select name, raw_user_meta_data->>'team' as team from auth.users where email = 'upd@example.com'`,
    );
    expect(row.rows[0]).toEqual({ name: "Uta Upd", team: "A-Jugend" });
  });

  it("email change: confirmation to the new address, applied only after the link", async () => {
    const since = t.outbox.length;
    const r = await sb.auth.updateUser(
      { email: "upd-new@example.com" },
      { emailRedirectTo: `${APP}/profile` },
    );
    expect(r.error).toBeNull();
    expect(r.data.user?.email).toBe("upd@example.com");
    expect(r.data.user?.new_email).toBe("upd-new@example.com");
    const taken = await sb.auth.updateUser({ email: "reset@example.com" });
    expect(taken.error?.code).toBe("email_exists");

    const landed = await openLink(lastLink("upd-new@example.com", since));
    expect(landed.origin + landed.pathname).toBe(`${APP}/profile`);
    const f = fragment(landed);
    expect(f.type).toBe("email_change");
    const { data } = await anon().auth.getUser(f.access_token);
    expect(data.user?.email).toBe("upd-new@example.com");
    expect(
      (await anon().auth.signInWithPassword({ email: "upd-new@example.com", password: PW })).error,
    ).toBeNull();
  });
});

describe("auth.admin (service key)", () => {
  const admin = () =>
    createClient(base, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  it("is refused for the publishable key and for users", async () => {
    const r = await anon().auth.admin.listUsers();
    expect(r.error?.status).toBe(403);
  });

  it("createUser, listUsers, getUserById, updateUserById (ban, password), deleteUser", async () => {
    const c = await admin().auth.admin.createUser({
      email: "coach@example.com",
      password: "C0ach-Secret-Pw!",
      email_confirm: true,
      user_metadata: { name: "Coach" },
      app_metadata: { club: "HSG" },
    });
    expect(c.error).toBeNull();
    const id = c.data.user?.id as string;
    expect(c.data.user?.email_confirmed_at).toBeTruthy();
    expect(c.data.user?.user_metadata.name).toBe("Coach");
    expect(c.data.user?.app_metadata.club).toBe("HSG");
    expect(
      (await admin().auth.admin.createUser({ email: "coach@example.com", password: "x" })).error?.code,
    ).toBe("email_exists");

    const list = await admin().auth.admin.listUsers({ page: 1, perPage: 2 });
    expect(list.error).toBeNull();
    expect(list.data.users).toHaveLength(2);
    expect((list.data as { total: number }).total).toBeGreaterThan(2);
    expect((list.data as { nextPage: number | null }).nextPage).toBe(2);

    const got = await admin().auth.admin.getUserById(id);
    expect(got.data.user?.email).toBe("coach@example.com");

    expect(
      (await anon().auth.signInWithPassword({ email: "coach@example.com", password: "C0ach-Secret-Pw!" }))
        .error,
    ).toBeNull();
    const banned = await admin().auth.admin.updateUserById(id, { ban_duration: "24h" });
    expect(banned.error).toBeNull();
    expect(banned.data.user?.banned_until).toBeTruthy();
    expect(
      (await anon().auth.signInWithPassword({ email: "coach@example.com", password: "C0ach-Secret-Pw!" }))
        .error,
    ).not.toBeNull();

    const unbanned = await admin().auth.admin.updateUserById(id, {
      ban_duration: "none",
      password: "N3w-C0ach-Pw!",
      user_metadata: { team: "B" },
    });
    expect(unbanned.error).toBeNull();
    expect(unbanned.data.user?.user_metadata).toMatchObject({ name: "Coach", team: "B" });
    expect(
      (await anon().auth.signInWithPassword({ email: "coach@example.com", password: "N3w-C0ach-Pw!" })).error,
    ).toBeNull();

    expect((await admin().auth.admin.deleteUser(id)).error).toBeNull();
    expect((await admin().auth.admin.getUserById(id)).error?.status).toBe(404);
  });
});
