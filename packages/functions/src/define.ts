import type { Logger, Principal } from "@lorzobase/core";
import type pg from "pg";
import type { z } from "zod";

export type FunctionAuth =
  /** Anyone; principal may be anonymous. */
  | "public"
  /** Signed-in user (no tenant context). */
  | "user"
  /** Member or API key of the tenant from X-Lorz-Tenant; requires `permission` (default function.invoke). */
  | "tenant"
  /** Only platform administrators. */
  | "admin"
  /** External webhook verified by HMAC signature (see `webhook`). */
  | "webhook"
  /** Not reachable over HTTP: cron, jobs and events only. */
  | "internal";

export interface FunctionContext<I> {
  input: I;
  principal: Principal;
  tenantId: string | null;
  /** "manual": test run by a platform admin from the admin UI. */
  trigger: "http" | "webhook" | "cron" | "job" | "event" | "manual";
  /** Runs SQL with the caller's identity (RLS applies). */
  db<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  /** Privileged SQL (BYPASSRLS). Only available when the function declares `privileged: true`. */
  serviceDb<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  /** Only secrets listed in the definition can be read. Tenant secrets take precedence. */
  secret(name: string): Promise<string | null>;
  /** fetch with SSRF protection. */
  fetch(url: string | URL, init?: RequestInit): Promise<Response>;
  /** Enqueue another function as background job. */
  enqueue(name: string, input: unknown, opts?: { delaySeconds?: number }): Promise<string | null>;
  publish?(channel: string, event: string, payload: unknown): Promise<void>;
  log: Logger;
  signal: AbortSignal;
  headers: Record<string, string>;
}

export interface FunctionDefinition<S extends z.ZodType = z.ZodType, O = unknown> {
  name: string;
  description?: string;
  auth: FunctionAuth;
  /** Permission checked for auth "tenant" (default "function.invoke"). */
  permission?: string;
  methods?: ("GET" | "POST")[];
  input?: S;
  output?: z.ZodType<O>;
  timeoutMs?: number;
  /** Per principal (or IP for anonymous) and instance. */
  rateLimit?: { max: number; windowSeconds: number };
  secrets?: string[];
  privileged?: boolean;
  /** HMAC verification for auth "webhook". */
  webhook?: {
    secret: string;
    header: string;
    algorithm?: "sha256" | "sha1" | "sha512";
    encoding?: "hex" | "base64";
    prefix?: string;
  };
  /** UTC cron expression: runs the function with an empty input in service context. */
  cron?: string;
  /** In-process events that trigger the function (payload becomes the input). */
  events?: string[];
  /** Expose as background job (enqueue). Default true for cron/internal functions. */
  background?: boolean;
  handler(ctx: FunctionContext<z.output<S>>): Promise<O> | O;
}

const NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;

export function defineFunction<S extends z.ZodType, O>(
  def: FunctionDefinition<S, O>,
): FunctionDefinition<S, O> {
  if (!NAME_RE.test(def.name))
    throw new Error(`invalid function name "${def.name}" (lowercase, digits, dashes)`);
  if (def.auth === "webhook" && !def.webhook)
    throw new Error(`function "${def.name}": webhook auth requires webhook config`);
  if (def.webhook && !def.secrets?.includes(def.webhook.secret)) {
    throw new Error(`function "${def.name}": webhook secret must be listed in secrets`);
  }
  return def;
}
