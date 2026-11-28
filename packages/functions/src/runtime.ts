import { createHmac, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ANONYMOUS,
  type EventBus,
  isLorzError,
  type Logger,
  LorzError,
  type LorzEvents,
  type Principal,
} from "@lorzsaas/core";
import { type Pools, withContext, withServiceTransaction } from "@lorzsaas/database";
import type { Jobs } from "@lorzsaas/jobs";
import { permits } from "@lorzsaas/permissions";
import type { SecretStore } from "@lorzsaas/secrets";
import type pg from "pg";
import type { FunctionContext, FunctionDefinition } from "./define";
import { safeFetch } from "./safe-fetch";

export interface Invocation {
  trigger: FunctionContext<unknown>["trigger"];
  input: unknown;
  principal: Principal;
  tenantId: string | null;
  /** Effective tenant permissions (already verified) for HTTP calls. */
  headers?: Record<string, string>;
  rawBody?: Buffer;
}

export interface RuntimeDeps {
  pools: Pools;
  secrets: SecretStore | null;
  jobs: Jobs | null;
  events: EventBus;
  logger: Logger;
  publish?: (channel: string, event: string, payload: unknown, tenantId: string | null) => Promise<void>;
  /** Hosts that function fetch() may reach even if they resolve to private IPs. */
  fetchAllowHosts?: string[];
}

interface Bucket {
  count: number;
  resetAt: number;
}

const FORWARDED_HEADERS = ["user-agent", "content-type", "accept-language", "x-request-id"];

export class FunctionRuntime {
  private readonly defs = new Map<string, FunctionDefinition>();
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly deps: RuntimeDeps) {}

  register(...defs: FunctionDefinition[]): void {
    for (const d of defs) {
      if (this.defs.has(d.name)) throw new Error(`function "${d.name}" is registered twice`);
      this.defs.set(d.name, d);
    }
  }

  /** Loads trusted, pre-built modules (default export: definition or array) from a directory. */
  async loadDirectory(dir: string): Promise<number> {
    const files = (await readdir(dir)).filter((f) => /\.(mjs|js)$/.test(f)).sort();
    let n = 0;
    for (const f of files) {
      const mod = (await import(pathToFileURL(join(dir, f)).href)) as {
        default?: FunctionDefinition | FunctionDefinition[];
      };
      const list = Array.isArray(mod.default) ? mod.default : mod.default ? [mod.default] : [];
      for (const d of list) {
        if (typeof d?.handler !== "function" || typeof d.name !== "string")
          throw new Error(`${f}: default export is not a function definition`);
        this.register(d);
        n++;
      }
    }
    return n;
  }

  list(): FunctionDefinition[] {
    return [...this.defs.values()];
  }

  get(name: string): FunctionDefinition | undefined {
    return this.defs.get(name);
  }

  /** Registers cron/background jobs and event subscriptions. Call before jobs.start(). */
  wire(): void {
    for (const d of this.defs.values()) {
      const background = d.background ?? (d.cron !== undefined || d.auth === "internal");
      if ((d.cron || background) && this.deps.jobs) {
        this.deps.jobs.define<{ input?: unknown; tenantId?: string | null; principal?: Principal }>({
          name: `fn.${d.name}`,
          ...(d.cron ? { cron: d.cron, cronData: {} } : {}),
          options: {
            concurrency: 1,
            retryLimit: 2,
            expireInSeconds: Math.ceil((d.timeoutMs ?? 30_000) / 1000) + 30,
          },
          handler: async (data) => {
            await this.run(d, {
              trigger: d.cron && data.input === undefined ? "cron" : "job",
              input: data.input ?? {},
              principal: data.principal ?? ANONYMOUS,
              tenantId: data.tenantId ?? null,
            });
          },
        });
      } else if (d.cron && !this.deps.jobs) {
        this.deps.logger.warn({ fn: d.name }, "cron function ignored: jobs module disabled");
      }
      for (const ev of d.events ?? []) {
        this.deps.events.on(ev as keyof LorzEvents, async (payload) => {
          await this.run(d, { trigger: "event", input: payload, principal: ANONYMOUS, tenantId: null }).catch(
            (err) => this.deps.logger.error({ err, fn: d.name, event: ev }, "event function failed"),
          );
        });
      }
    }
  }

  async enqueue(
    name: string,
    input: unknown,
    opts: { delaySeconds?: number; tenantId?: string | null; principal?: Principal } = {},
  ) {
    const d = this.defs.get(name);
    if (!d) throw new LorzError("NOT_FOUND", `function "${name}" not found`);
    if (!this.deps.jobs) throw new LorzError("MODULE_DISABLED", "jobs module is disabled");
    return this.deps.jobs.send(
      `fn.${name}`,
      { input, tenantId: opts.tenantId ?? null, principal: opts.principal ?? ANONYMOUS },
      opts.delaySeconds ? { startAfterSeconds: opts.delaySeconds } : {},
    );
  }

  private rateLimit(d: FunctionDefinition, key: string): void {
    if (!d.rateLimit) return;
    const now = Date.now();
    if (this.buckets.size > 50_000)
      for (const [k, b] of this.buckets) if (b.resetAt < now) this.buckets.delete(k);
    const id = `${d.name}:${key}`;
    let b = this.buckets.get(id);
    if (!b || b.resetAt < now) {
      b = { count: 0, resetAt: now + d.rateLimit.windowSeconds * 1000 };
      this.buckets.set(id, b);
    }
    if (++b.count > d.rateLimit.max) throw new LorzError("RATE_LIMITED", "function rate limit exceeded");
  }

  /** Authorization for HTTP triggers. Returns the verified tenant (if any). */
  async authorize(d: FunctionDefinition, inv: Invocation): Promise<void> {
    const p = inv.principal;
    switch (d.auth) {
      case "public":
        return;
      case "internal":
        throw new LorzError("NOT_FOUND", `function "${d.name}" not found`);
      case "user":
        if (p.type !== "user") throw new LorzError("UNAUTHENTICATED", "authentication required");
        return;
      case "admin":
        if (p.type !== "user" || p.platformRole !== "admin")
          throw new LorzError("FORBIDDEN", "platform administrator required");
        return;
      case "tenant": {
        if (p.type === "anonymous") throw new LorzError("UNAUTHENTICATED", "authentication required");
        if (!inv.tenantId) throw new LorzError("TENANT_REQUIRED", "send X-Lorz-Tenant");
        const perms = await withContext(
          this.deps.pools.get("api"),
          { principal: p, tenantId: inv.tenantId },
          async (db) => {
            const { rows } = await db.query<{ p: string[] }>(
              "select lorz.tenant_permissions($1::uuid) as p",
              [inv.tenantId],
            );
            return rows[0]?.p ?? [];
          },
        );
        if (!perms.length) throw new LorzError("TENANT_ACCESS_DENIED", "no access to this tenant");
        if (!permits(perms, d.permission ?? "function.invoke")) {
          throw new LorzError("FORBIDDEN", `missing permission "${d.permission ?? "function.invoke"}"`);
        }
        return;
      }
      case "webhook": {
        const w = d.webhook as NonNullable<FunctionDefinition["webhook"]>;
        const secret = await this.deps.secrets?.get({ name: w.secret, tenantId: null });
        if (!secret) throw new LorzError("SERVICE_UNAVAILABLE", "webhook secret not configured");
        const given = (inv.headers?.[w.header.toLowerCase()] ?? "").replace(w.prefix ?? "", "");
        const expected = createHmac(w.algorithm ?? "sha256", secret)
          .update(inv.rawBody ?? Buffer.alloc(0))
          .digest(w.encoding ?? "hex");
        const a = Buffer.from(given);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !timingSafeEqual(a, b))
          throw new LorzError("UNAUTHENTICATED", "invalid webhook signature");
        return;
      }
    }
  }

  async run(d: FunctionDefinition, inv: Invocation): Promise<unknown> {
    const started = Date.now();
    let status: "ok" | "error" | "timeout" | "rejected" = "ok";
    let errorCode: string | null = null;
    const controller = new AbortController();
    const timeoutMs = d.timeoutMs ?? 30_000;
    const log = this.deps.logger.child({ fn: d.name, trigger: inv.trigger });
    try {
      const rateKey =
        inv.principal.type === "user"
          ? inv.principal.userId
          : inv.principal.type === "api_key"
            ? inv.principal.keyId
            : (inv.headers?.["x-lorz-client-ip"] ?? "anon");
      this.rateLimit(d, rateKey);
      let input = inv.input;
      if (d.input) {
        const parsed = d.input.safeParse(input ?? {});
        if (!parsed.success) {
          status = "rejected";
          throw new LorzError("VALIDATION_FAILED", "invalid function input", {
            issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
          });
        }
        input = parsed.data;
      }
      const allowedSecrets = new Set(d.secrets ?? []);
      const ctx: FunctionContext<unknown> = {
        input,
        principal: inv.principal,
        tenantId: inv.tenantId,
        trigger: inv.trigger,
        db: (fn) =>
          withContext(this.deps.pools.get("api"), { principal: inv.principal, tenantId: inv.tenantId }, fn),
        serviceDb: <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
          if (!d.privileged) throw new LorzError("FORBIDDEN", `function "${d.name}" is not privileged`);
          return withServiceTransaction(this.deps.pools.get("service"), fn);
        },
        secret: async (name) => {
          if (!allowedSecrets.has(name))
            throw new LorzError("FORBIDDEN", `secret "${name}" is not declared by function "${d.name}"`);
          if (!this.deps.secrets) throw new LorzError("MODULE_DISABLED", "secrets module is disabled");
          return this.deps.secrets.get({ name, tenantId: inv.tenantId });
        },
        fetch: (url, init) =>
          safeFetch(
            url,
            { ...init, signal: init?.signal ?? controller.signal },
            { allowHosts: this.deps.fetchAllowHosts ?? [] },
          ),
        enqueue: (name, input2, o) =>
          this.enqueue(name, input2, { ...o, tenantId: inv.tenantId, principal: inv.principal }),
        ...(this.deps.publish
          ? {
              publish: (channel: string, event: string, payload: unknown) =>
                (this.deps.publish as NonNullable<RuntimeDeps["publish"]>)(
                  channel,
                  event,
                  payload,
                  inv.tenantId,
                ),
            }
          : {}),
        log,
        signal: controller.signal,
        headers: Object.fromEntries(
          FORWARDED_HEADERS.filter((h) => inv.headers?.[h]).map((h) => [h, inv.headers?.[h] as string]),
        ),
      };
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("function timeout"));
          reject(
            new LorzError("SERVICE_UNAVAILABLE", `function timed out after ${timeoutMs} ms`, {
              code: "function_timeout",
            }),
          );
        }, timeoutMs);
      });
      try {
        const out = await Promise.race([Promise.resolve(d.handler(ctx as never)), timeout]);
        if (d.output) {
          const v = d.output.safeParse(out);
          if (!v.success) {
            log.error({ issues: v.error.issues }, "function output failed validation");
            throw new LorzError("INTERNAL", "function returned an invalid result");
          }
          return v.data;
        }
        return out;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (status === "ok") status = controller.signal.aborted ? "timeout" : "error";
      errorCode = isLorzError(err) ? err.code : "INTERNAL";
      if (!isLorzError(err)) log.error({ err }, "function failed");
      throw isLorzError(err) ? err : new LorzError("INTERNAL", "function failed");
    } finally {
      const duration = Date.now() - started;
      this.deps.pools
        .get("service")
        .query(
          `insert into lorz.function_invocations (function_name, trigger, status, duration_ms, error_code, tenant_id, principal_type)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [d.name, inv.trigger, status, duration, errorCode, inv.tenantId, inv.principal.type],
        )
        .catch((err) => log.error({ err }, "failed to log invocation"));
    }
  }

  async stats(hours = 24) {
    const { rows } = await this.deps.pools
      .get("service")
      .query<{
        function_name: string;
        calls: string;
        errors: string;
        p50: number;
        p95: number;
        last: Date | null;
      }>(
        `select function_name, count(*) as calls, count(*) filter (where status <> 'ok') as errors,
              percentile_cont(0.5) within group (order by duration_ms) as p50,
              percentile_cont(0.95) within group (order by duration_ms) as p95, max(created_at) as last
       from lorz.function_invocations where created_at > now() - make_interval(hours => $1) group by function_name`,
        [hours],
      );
    return new Map(rows.map((r) => [r.function_name, r]));
  }

  async prune(days = 30): Promise<number> {
    const r = await this.deps.pools
      .get("service")
      .query("delete from lorz.function_invocations where created_at < now() - make_interval(days => $1)", [
        days,
      ]);
    return r.rowCount ?? 0;
  }
}
