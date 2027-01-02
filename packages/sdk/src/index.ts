import { Http, LorzClientError, memoryStore, type TokenStore } from "./http.js";
import { QueryBuilder } from "./query.js";
import { type RealtimeMessage, type Subscription, subscribe } from "./realtime.js";
import { type Channel, type ChannelOptions, type PresenceState, RealtimeSocket } from "./socket.js";

export {
  type Channel,
  type ChannelOptions,
  LorzClientError,
  memoryStore,
  type PresenceState,
  QueryBuilder,
  type RealtimeMessage,
  type Subscription,
  type TokenStore,
};

export interface StoredObject {
  id: string;
  path: string;
  tenantId: string | null;
  size: number;
  mimeType: string;
  checksumSha256: string;
  metadata: Record<string, unknown>;
  encrypted: boolean;
  createdAt: string;
  updatedAt: string;
}

const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Image transformation (only for JPEG, PNG, WebP, AVIF and GIF objects). */
export interface ImageTransform {
  width?: number;
  height?: number;
  /** cover (default): fill the box and crop; contain: fit inside; fill: stretch. */
  resize?: "cover" | "contain" | "fill";
  /** 20–100, default 80. */
  quality?: number;
  /** Default: WebP if the client accepts it, otherwise the source format. */
  format?: "origin" | "webp" | "avif" | "jpeg" | "png";
}
const transformQuery = (t?: ImageTransform) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(t ?? {})) if (v !== undefined) q.set(k, String(v));
  return q.toString();
};

export interface ClientOptions {
  url: string;
  /** "cookie" for browser apps served from the same site; "token" for native/mobile/server clients. */
  authMode?: "cookie" | "token";
  /** Server-to-server: tenant API key (lorz_sk_…). Never ship this to browsers. */
  apiKey?: string;
  tokenStore?: TokenStore;
  fetch?: typeof fetch;
}

export type AuthEvent = "SIGNED_IN" | "SIGNED_OUT";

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
    throw new Error("@lorzobase/sdk: API keys are server-side credentials and must not be used in a browser");
  }
  let activeTenant: string | null = null;
  const tokens = options.tokenStore ?? memoryStore();
  // Listeners for UI bindings (e.g. @lorzobase/react): sign-in/out and tenant switches.
  const authListeners = new Set<(event: AuthEvent) => void>();
  const tenantListeners = new Set<(tenantId: string | null) => void>();
  const emitAuth = (event: AuthEvent) => {
    for (const l of authListeners) l(event);
  };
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
      emitAuth("SIGNED_IN");
      return r;
    },
    async signIn(input: { email: string; password: string }) {
      const r = await send<{ token?: string; user?: User; twoFactorRedirect?: boolean }>(
        "POST",
        "/api/auth/sign-in/email",
        input,
      );
      if (r.token) tokens.set(r.token);
      if (!r.twoFactorRedirect) emitAuth("SIGNED_IN");
      return r;
    },
    async verifyTotp(code: string) {
      const r = await send<{ token?: string }>("POST", "/api/auth/two-factor/verify-totp", { code });
      if (r.token) tokens.set(r.token);
      emitAuth("SIGNED_IN");
      return r;
    },
    async signOut() {
      try {
        await send("POST", "/api/auth/sign-out", {});
      } finally {
        tokens.set(null);
        emitAuth("SIGNED_OUT");
      }
    },
    /** Called after sign-in, sign-out and account deletion. Returns an unsubscribe function. */
    onChange(listener: (event: AuthEvent) => void): () => void {
      authListeners.add(listener);
      return () => authListeners.delete(listener);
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
    async deleteAccount() {
      await send("DELETE", "/api/v1/me", { confirm: "DELETE" });
      tokens.set(null);
      emitAuth("SIGNED_OUT");
    },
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
      if (id === activeTenant) return;
      activeTenant = id;
      for (const l of tenantListeners) l(id);
    },
    /** Called whenever switch() changes the active tenant. Returns an unsubscribe function. */
    onSwitch(listener: (tenantId: string | null) => void): () => void {
      tenantListeners.add(listener);
      return () => tenantListeners.delete(listener);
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

  const storage = {
    async upload(
      bucket: string,
      path: string,
      body: Blob | ArrayBuffer | Uint8Array | string,
      opts: { contentType?: string; upsert?: boolean } = {},
    ): Promise<StoredObject> {
      const res = await http.raw(
        "PUT",
        `/api/v1/storage/${bucket}/object/${encPath(path)}${opts.upsert ? "?upsert=true" : ""}`,
        {
          body: body as RequestInit["body"],
          headers: {
            "content-type":
              opts.contentType ??
              (typeof Blob !== "undefined" && body instanceof Blob && body.type
                ? body.type
                : "application/octet-stream"),
          },
        },
      );
      return (await res.json()) as StoredObject;
    },
    /** Returns the raw Response (stream it, or call .blob()/.arrayBuffer()). */
    download: (
      bucket: string,
      path: string,
      opts: { range?: [number, number]; transform?: ImageTransform } = {},
    ) => {
      const q = transformQuery(opts.transform);
      return http.raw(
        "GET",
        `/api/v1/storage/${bucket}/object/${encPath(path)}${q ? `?${q}` : ""}`,
        opts.range ? { headers: { range: `bytes=${opts.range[0]}-${opts.range[1]}` } } : {},
      );
    },
    remove: (bucket: string, path: string) =>
      http.raw("DELETE", `/api/v1/storage/${bucket}/object/${encPath(path)}`).then(() => undefined),
    list: (bucket: string, opts: { prefix?: string; cursor?: string; limit?: number } = {}) =>
      get<{ items: StoredObject[]; nextCursor: string | null }>(`/api/v1/storage/${bucket}/list`, opts),
    async createSignedUrl(
      bucket: string,
      path: string,
      expiresIn = 3600,
      download = false,
      transform?: ImageTransform,
    ): Promise<string> {
      const r = await send<{ url: string }>("POST", `/api/v1/storage/${bucket}/sign`, {
        path,
        expiresIn,
        download,
        ...(transform ? { transform } : {}),
      });
      return new URL(r.url, options.url).toString();
    },
    /** URL of an object in a public bucket (tenantId null for non-tenant buckets). */
    publicUrl: (bucket: string, path: string, tenantId: string | null = null, transform?: ImageTransform) => {
      const q = transformQuery(transform);
      return new URL(
        `/api/v1/storage/public/${bucket}/${tenantId ?? "_"}/${encPath(path)}${q ? `?${q}` : ""}`,
        options.url,
      ).toString();
    },
    usage: (tenantId: string) =>
      get<{ bytes: number; objects: number; quota: number }>(`/api/v1/tenants/${tenantId}/storage/usage`),
  };

  const functions = {
    invoke: <T = unknown>(name: string, input: unknown = {}, opts: { method?: "GET" | "POST" } = {}) =>
      opts.method === "GET"
        ? get<T>(`/api/v1/functions/${encodeURIComponent(name)}`, input as Record<string, string>)
        : send<T>("POST", `/api/v1/functions/${encodeURIComponent(name)}`, input),
    /** Runs the function as background job (if the function allows it); returns the job id. */
    invokeAsync: (name: string, input: unknown = {}) =>
      http
        .request<{ jobId: string }>("POST", `/api/v1/functions/${encodeURIComponent(name)}`, {
          body: input,
          headers: { prefer: "respond-async" },
        })
        .then((r) => r.data),
  };

  let socket: RealtimeSocket | null = null;
  const realtime = {
    /**
     * WebSocket channel: stored events (tenant:/user:/public:), broadcast and presence.
     * Free names (e.g. "lobby") are open rooms for broadcast/presence.
     */
    channel: (name: string, opts?: ChannelOptions): Channel => {
      socket ??= new RealtimeSocket(http);
      return socket.channel(name, opts);
    },
    /** Closes the WebSocket connection (channels stop receiving). */
    disconnect: () => {
      socket?.disconnect();
      socket = null;
    },
    /** Server-Sent Events (no WebSocket needed): stored events only. */
    subscribe: (
      channels: string[],
      onMessage: (m: RealtimeMessage) => void,
      opts?: Parameters<typeof subscribe>[3],
    ) => subscribe(http, channels, onMessage, opts),
    publish: (channel: string, event: string, payload?: unknown) =>
      send<{ id: string }>("POST", "/api/v1/realtime/publish", { channel, event, payload }),
    tenantChannel: (tenantId: string, topic: string) => `tenant:${tenantId}:${topic}`,
    userChannel: (userId: string, topic: string) => `user:${userId}:${topic}`,
  };

  /** Web push (module notify). Call from the page; the service worker shows the messages. */
  const g = globalThis as unknown as {
    navigator?: object;
    PushManager?: unknown;
    Notification?: { requestPermission(): Promise<string> };
  };
  const push = {
    /** Whether this browser supports web push at all. */
    supported: () =>
      Boolean(g.navigator && "serviceWorker" in g.navigator && g.PushManager !== undefined && g.Notification),
    /**
     * Asks for permission (call from a click handler), subscribes this browser and stores the
     * subscription for the signed-in user. Returns false if the user declined.
     */
    subscribe: async (registration: PushRegistration): Promise<boolean> => {
      if ((await g.Notification?.requestPermission()) !== "granted") return false;
      const { publicKey } = await get<{ publicKey: string }>("/api/v1/push/public-key");
      const raw = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/"));
      const key = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const sub =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      await send("POST", "/api/v1/push/subscriptions", sub.toJSON());
      return true;
    },
    /** Unsubscribes this browser and removes it on the server. */
    unsubscribe: async (registration: PushRegistration): Promise<void> => {
      const sub = await registration.pushManager.getSubscription();
      if (!sub) return;
      await send("DELETE", "/api/v1/push/subscriptions", { endpoint: sub.endpoint });
      await sub.unsubscribe();
    },
    /** The signed-in user's devices (push service host, created, last delivery). */
    devices: () =>
      get<{
        items: {
          id: string;
          service: string;
          user_agent: string | null;
          created_at: string;
          last_success_at: string | null;
        }[];
      }>("/api/v1/push/subscriptions"),
  };

  return {
    auth,
    tenants,
    database,
    storage,
    functions,
    realtime,
    push,
    from: database.from,
    rpc: database.rpc,
  };
}

export type LorzClient = ReturnType<typeof createClient>;

/** The parts of a browser ServiceWorkerRegistration the push helpers use. */
export interface PushRegistration {
  pushManager: {
    getSubscription(): Promise<BrowserPushSubscription | null>;
    subscribe(o: {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array;
    }): Promise<BrowserPushSubscription>;
  };
}
export interface BrowserPushSubscription {
  endpoint: string;
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
}
