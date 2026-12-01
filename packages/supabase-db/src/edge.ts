import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { Logger } from "@lorzobase/core";

/**
 * Runs unmodified Supabase Edge Functions (Deno) – module supabase-db.
 *
 * - One Deno process per function, started on its first request and stopped after an idle
 *   period: no process, no memory while a function is not used.
 * - The function's own `Deno.serve(...)` is redirected to a random loopback port; LorzoBase
 *   proxies `/functions/v1/<name>/…` to it (streaming in both directions).
 * - Environment like Supabase: SUPABASE_URL (LorzoBase itself), SUPABASE_ANON_KEY /
 *   SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY and the variables of `<dir>/.env`.
 * - Permissions: everything a Supabase function may do, but no subprocesses and no FFI.
 */
export interface EdgeFunctionsOptions {
  /** Directory with one folder per function (Supabase layout: supabase/functions). */
  dir: string;
  denoPath: string;
  /** DENO_DIR: module cache (npm:, jsr:, https: imports), kept across restarts. */
  cacheDir: string;
  /** Base URL of LorzoBase for the functions (loopback in single-process mode). */
  selfUrl: string;
  publishableKey?: string | undefined;
  serviceRoleKey?: string | undefined;
  idleSeconds: number;
  maxProcesses: number;
  logger: Logger;
}

interface Proc {
  child: ChildProcess;
  port: Promise<number>;
  lastUsed: number;
  active: number;
}

const NAME = /^[A-Za-z0-9_-]{1,63}$/;
const SHIM = `// LorzoBase: runs a Supabase Edge Function and reports the port it listens on.
const entry = Deno.args[0];
const serve = Deno.serve.bind(Deno);
let served = false;
globalThis.EdgeRuntime ??= { waitUntil: (p) => Promise.resolve(p).catch((e) => console.error(e)) };
Deno.serve = (a, b) => {
  const handler = typeof a === "function" ? a : typeof b === "function" ? b : a?.handler;
  const opts = a && typeof a === "object" ? { ...a } : {};
  delete opts.handler;
  served = true;
  return serve({ ...opts, port: 0, hostname: "127.0.0.1",
    onListen: ({ port }) => console.log("LORZ_EDGE_PORT=" + port) }, handler);
};
await import(entry);
if (!served) { console.error("LORZ_EDGE_ERROR=the function did not call Deno.serve"); Deno.exit(1); }
`;

/** Reads `[functions.<name>] verify_jwt = false` from supabase/config.toml next to the folder. */
export function verifyJwtSettings(dir: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const file of [join(dir, "..", "config.toml"), join(dir, "config.toml")]) {
    if (!existsSync(file)) continue;
    let section: string | null = null;
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      const line = raw.trim();
      const s = /^\[functions\.([A-Za-z0-9_-]+)\]$/.exec(line);
      if (s) {
        section = s[1] ?? null;
        continue;
      }
      if (line.startsWith("[")) section = null;
      const v = /^verify_jwt\s*=\s*(true|false)/.exec(line);
      if (section && v) out.set(section, v[1] === "true");
    }
  }
  return out;
}

/** Variables of `<dir>/.env` (KEY=value lines; quotes stripped). */
function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(raw);
    if (!m || raw.trim().startsWith("#")) continue;
    out[m[1] as string] = (m[2] as string).replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

export class EdgeFunctions {
  readonly names: Set<string>;
  private readonly verifyJwt: Map<string, boolean>;
  private readonly procs = new Map<string, Proc>();
  private readonly shim: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: EdgeFunctionsOptions) {
    const dir = resolve(opts.dir);
    this.names = new Set(
      existsSync(dir)
        ? readdirSync(dir, { withFileTypes: true })
            .filter(
              (d) =>
                d.isDirectory() && !d.name.startsWith("_") && !d.name.startsWith(".") && NAME.test(d.name),
            )
            .filter((d) => this.entry(d.name) !== null)
            .map((d) => d.name)
        : [],
    );
    this.verifyJwt = verifyJwtSettings(dir);
    mkdirSync(opts.cacheDir, { recursive: true });
    this.shim = join(opts.cacheDir, "lorzobase-edge-shim.mjs");
    writeFileSync(this.shim, SHIM);
  }

  /** Supabase default: a valid JWT (or the publishable key) is required unless verify_jwt = false. */
  requiresJwt(name: string): boolean {
    return this.verifyJwt.get(name) ?? true;
  }

  private entry(name: string): string | null {
    for (const f of ["index.ts", "index.js", "index.mjs", "index.tsx"]) {
      const p = join(resolve(this.opts.dir), name, f);
      if (existsSync(p)) return p;
    }
    return null;
  }

  start(): void {
    this.timer = setInterval(() => this.reap(), 30_000);
    this.timer.unref();
  }

  private reap(): void {
    const limit = Date.now() - this.opts.idleSeconds * 1000;
    for (const [name, p] of this.procs) if (!p.active && p.lastUsed < limit) this.kill(name);
  }

  private kill(name: string): void {
    const p = this.procs.get(name);
    this.procs.delete(name);
    p?.child.kill("SIGTERM");
  }

  /** Port of the running process for `name`, starting it if needed. */
  private launch(name: string): Proc {
    const running = this.procs.get(name);
    if (running && running.child.exitCode === null) return running;
    if (this.procs.size >= this.opts.maxProcesses) {
      const idle = [...this.procs]
        .filter(([, p]) => !p.active)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (idle) this.kill(idle[0]);
    }
    const entry = this.entry(name);
    if (!entry) throw new Error(`edge function ${name} not found`);
    const dir = resolve(this.opts.dir);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.opts.cacheDir,
      DENO_DIR: this.opts.cacheDir,
      DENO_NO_UPDATE_CHECK: "1",
      ...readEnvFile(join(dir, ".env")),
      SUPABASE_URL: this.opts.selfUrl,
      ...(this.opts.publishableKey
        ? { SUPABASE_ANON_KEY: this.opts.publishableKey, SUPABASE_PUBLISHABLE_KEY: this.opts.publishableKey }
        : {}),
      ...(this.opts.serviceRoleKey
        ? {
            SUPABASE_SERVICE_ROLE_KEY: this.opts.serviceRoleKey,
            SUPABASE_SECRET_KEY: this.opts.serviceRoleKey,
          }
        : {}),
    };
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "DENO_CERT", "SSL_CERT_FILE"])
      if (process.env[k]) env[k] = process.env[k] as string;
    const child = spawn(
      this.opts.denoPath,
      [
        "run",
        "-A",
        "--deny-run",
        "--deny-ffi",
        "--no-prompt",
        "--quiet",
        this.shim,
        pathToFileURL(entry).href,
      ],
      { cwd: join(dir, name), env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const log = this.opts.logger;
    const port = new Promise<number>((res, rej) => {
      const timeout = setTimeout(
        () => rej(new Error(`edge function ${name} did not start within 60 s`)),
        60_000,
      );
      createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
        const m = /^LORZ_EDGE_PORT=(\d+)$/.exec(line);
        if (m) {
          clearTimeout(timeout);
          res(Number(m[1]));
        } else log.info({ fn: name, out: line.slice(0, 2000) }, "edge function output");
      });
      createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) =>
        log.warn({ fn: name, err: line.slice(0, 2000) }, "edge function error output"),
      );
      child.on("exit", (code) => {
        clearTimeout(timeout);
        rej(new Error(`edge function ${name} exited (${code ?? "signal"})`));
        if (this.procs.get(name)?.child === child) this.procs.delete(name);
      });
      child.on("error", (err) => rej(new Error(`cannot start deno: ${err.message}`)));
    });
    port.catch(() => undefined);
    const p: Proc = { child, port, lastUsed: Date.now(), active: 0 };
    this.procs.set(name, p);
    return p;
  }

  /** Forwards a request to the function and returns its response (streamed). */
  async invoke(
    name: string,
    req: { method: string; path: string; headers: Headers; body: ReadableStream | null },
  ): Promise<Response> {
    if (!this.names.has(name)) throw new Error(`edge function ${name} not found`);
    const p = this.launch(name);
    p.active++;
    p.lastUsed = Date.now();
    try {
      const port = await p.port;
      return await fetch(`http://127.0.0.1:${port}/${name}${req.path}`, {
        method: req.method,
        headers: req.headers,
        ...(req.body && !["GET", "HEAD"].includes(req.method) ? { body: req.body, duplex: "half" } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(400_000),
      } as RequestInit);
    } finally {
      p.active--;
      p.lastUsed = Date.now();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const name of [...this.procs.keys()]) this.kill(name);
  }
}
