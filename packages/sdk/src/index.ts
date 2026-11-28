import { Http, LorzClientError, memoryStore, type TokenStore } from "./http";
import { QueryBuilder } from "./query";

export { LorzClientError, memoryStore, QueryBuilder, type TokenStore };

export interface ClientOptions {
  url: string;
  /** "cookie" for browser apps served from the same site; "token" for native/mobile/server clients. */
  authMode?: "cookie" | "token";
  /** Server-to-server: tenant API key (lorz_sk_…). Never ship this to browsers. */
  apiKey?: string;
  tokenStore?: TokenStore;
  fetch?: typeof fetch;
}

export interface User {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  twoFactorEnabled?: boolean | null;
}
export interface Tenant {
  id: string;
  slug: string;
  name: string;
  kind: string;
  role?: string;
  version: number;
  settings: Record<string, unknown>;
}

export function createClient(options: ClientOptions) {
  if (options.apiKey && "document" in globalThis) {
    throw new Error("@lorzsaas/sdk: API keys are server-side credentials and must not be used in a browser");
  }
  let activeTenant: string | null = null;
  const tokens = options.tokenStore ?? memoryStore();
  const http = new Http({
    url: options.url,
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    authMode: options.authMode ?? ("document" in globalThis ? "cookie" : "token"),
    tokens,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    tenantId: () => activeTenant,
  });
  const get = <T>(p: string, query?: Record<string, string | number | undefined>) =>
    http.request<T>("GET", p, query ? { query } : {}).then((r) => r.data);
  const send = <T>(m: string, p: string, body?: unknown) =>
    http.request<T>(m, p, body === undefined ? {} : { body }).then((r) => r.data);

  const auth = {
    async signUp(input: { email: string; password: string; name?: string }) {
      const r = await send<{ token: string | null; user: User }>("POST", "/api/auth/sign-up/email", {
        name: "",
        ...input,
      });
      if (r.token) tokens.set(r.token);
      return r;
    },
    async signIn(input: { email: string; password: string }) {
      const r = await send<{ token?: string; user?: User; twoFactorRedirect?: boolean }>(
        "POST",
        "/api/auth/sign-in/email",
        input,
      );
      if (r.token) tokens.set(r.token);
      return r;
    },
    verifyTotp: (code: string) =>
      send<{ token?: string }>("POST", "/api/auth/two-factor/verify-totp", { code }),
    async signOut() {
      await send("POST", "/api/auth/sign-out", {});
      tokens.set(null);
    },
    getSession: () =>
      get<{ user: User; session: { id: string; expiresAt: string } } | null>("/api/auth/get-session"),
    listSessions: () =>
      get<{ id: string; token: string; createdAt: string; ipAddress?: string; userAgent?: string }[]>(
        "/api/auth/list-sessions",
      ),
    revokeSession: (token: string) => send("POST", "/api/auth/revoke-session", { token }),
    requestPasswordReset: (email: string, redirectTo: string) =>
      send("POST", "/api/auth/request-password-reset", { email, redirectTo }),
    resetPassword: (token: string, newPassword: string) =>
      send("POST", "/api/auth/reset-password", { token, newPassword }),
    me: () => get<Record<string, unknown>>("/api/v1/me"),
    exportData: () => get<Record<string, unknown>>("/api/v1/me/export"),
    deleteAccount: () => send("DELETE", "/api/v1/me", { confirm: "DELETE" }),
  };

  const tenants = {
    list: () => get<{ items: Tenant[] }>("/api/v1/tenants").then((r) => r.items),
    create: (input: { name: string; slug: string; kind?: string }) =>
      send<Tenant>("POST", "/api/v1/tenants", input),
    get: (id: string) => get<Tenant & { permissions: string[] }>(`/api/v1/tenants/${id}`),
    update: (id: string, input: { version: number; name?: string; settings?: Record<string, unknown> }) =>
      send<Tenant>("PATCH", `/api/v1/tenants/${id}`, input),
    /** Sets the tenant sent with data API requests; the server verifies membership on every request. */
    switch(id: string | null) {
      activeTenant = id;
    },
    get active() {
      return activeTenant;
    },
    members: (id: string, opts: { q?: string; cursor?: string; limit?: number } = {}) =>
      get<{
        items: { userId: string; email: string; name: string; role: string }[];
        nextCursor: string | null;
      }>(`/api/v1/tenants/${id}/members`, opts),
    updateMember: (id: string, userId: string, input: { role?: string; status?: "active" | "suspended" }) =>
      send("PATCH", `/api/v1/tenants/${id}/members/${userId}`, input),
    removeMember: (id: string, userId: string) => send("DELETE", `/api/v1/tenants/${id}/members/${userId}`),
    invite: (id: string, input: { email: string; role?: string; locale?: "de" | "en" }) =>
      send<{ id: string; expiresAt: string; inviteUrl: string }>(
        "POST",
        `/api/v1/tenants/${id}/invitations`,
        input,
      ),
    acceptInvitation: (token: string) =>
      send<{ tenantId: string }>("POST", "/api/v1/invitations/accept", { token }),
    transferOwnership: (id: string, userId: string) =>
      send("POST", `/api/v1/tenants/${id}/transfer-ownership`, { userId }),
    roles: (id: string) =>
      get<{ items: { key: string; name: string; permissions: string[] }[]; catalog: string[] }>(
        `/api/v1/tenants/${id}/roles`,
      ),
    createApiKey: (
      id: string,
      input: {
        name: string;
        permissions: string[];
        kind?: "server" | "device";
        subjectId?: string;
        expiresInDays?: number;
      },
    ) => send<{ id: string; key: string }>("POST", `/api/v1/tenants/${id}/api-keys`, input),
    revokeApiKey: (id: string, keyId: string) => send("DELETE", `/api/v1/tenants/${id}/api-keys/${keyId}`),
    audit: (id: string, opts: { cursor?: string; limit?: number; action?: string } = {}) =>
      get<{ items: Record<string, unknown>[]; nextCursor: string | null }>(
        `/api/v1/tenants/${id}/audit`,
        opts,
      ),
  };

  const database = {
    from: <Row = Record<string, unknown>>(resource: string) => new QueryBuilder<Row>(http, resource),
    rpc: <T = unknown>(fn: string, args: Record<string, unknown> = {}) =>
      send<T>("POST", `/api/v1/rpc/${encodeURIComponent(fn)}`, args),
  };

  return { auth, tenants, database, from: database.from, rpc: database.rpc };
}

export type LorzClient = ReturnType<typeof createClient>;
