export class LorzClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "LorzClientError";
  }
}

export interface TokenStore {
  get(): string | null;
  set(token: string | null): void;
}

export function memoryStore(): TokenStore {
  let v: string | null = null;
  return { get: () => v, set: (t) => (v = t) };
}

export interface HttpOptions {
  url: string;
  fetch: typeof fetch;
  /** "cookie" (browser, same-site) or "token" (bearer; native apps, servers). */
  authMode: "cookie" | "token";
  tokens: TokenStore;
  apiKey?: string;
  tenantId: () => string | null;
}

export class Http {
  constructor(readonly o: HttpOptions) {}

  /** Low-level request returning the raw Response (uploads, downloads, streams). */
  async raw(
    method: string,
    path: string,
    init: { body?: RequestInit["body"]; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const url = new URL(path, this.o.url);
    const headers = new Headers(init.headers);
    const bearer = this.o.apiKey ?? (this.o.authMode === "token" ? this.o.tokens.get() : null);
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    const tenant = this.o.tenantId();
    if (tenant) headers.set("x-lorz-tenant", tenant);
    const res = await this.o.fetch(url, {
      method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      credentials: this.o.authMode === "cookie" ? "include" : "omit",
    });
    if (!res.ok) {
      let e: { error?: { code?: string; message?: string; details?: unknown } } = {};
      try {
        e = (await res.json()) as typeof e;
      } catch {
        // non-JSON error body
      }
      throw new LorzClientError(
        res.status,
        e.error?.code ?? `HTTP_${res.status}`,
        e.error?.message ?? res.statusText,
        e.error?.details,
      );
    }
    return res;
  }

  async request<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      headers?: Record<string, string>;
      raw?: boolean;
    } = {},
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const url = new URL(path, this.o.url);
    for (const [k, v] of Object.entries(opts.query ?? {}))
      if (v !== undefined) url.searchParams.append(k, String(v));
    const headers = new Headers(opts.headers);
    headers.set("accept", "application/json");
    if (opts.body !== undefined) headers.set("content-type", "application/json");
    const bearer = this.o.apiKey ?? (this.o.authMode === "token" ? this.o.tokens.get() : null);
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    const tenant = this.o.tenantId();
    if (tenant) headers.set("x-lorz-tenant", tenant);
    const res = await this.o.fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: this.o.authMode === "cookie" ? "include" : "omit",
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const e = (data ?? {}) as {
        error?: { code?: string; message?: string; details?: unknown };
        code?: string;
        message?: string;
      };
      throw new LorzClientError(
        res.status,
        e.error?.code ?? e.code ?? `HTTP_${res.status}`,
        e.error?.message ?? e.message ?? res.statusText,
        e.error?.details,
      );
    }
    return { data: data as T, headers: res.headers, status: res.status };
  }
}
