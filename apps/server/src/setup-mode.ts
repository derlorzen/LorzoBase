import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ConfigIssue, configPresence, type LorzConfig } from "@lorzobase/config";
import type { Logger } from "@lorzobase/core";
import Fastify, { type FastifyInstance } from "fastify";
import { type SetupCheck, setupChecks } from "./setup-checks";

export interface SetupDiagnostics {
  config: { ok: boolean; issues: ConfigIssue[]; present: Record<string, boolean>; production: boolean };
  database: { ok: boolean | null; stage?: "connect" | "bootstrap" | "migrate"; error?: string };
  checks: SetupCheck[];
  modules: string[];
}

/** pg / network errors without connection strings. */
export function safeDbError(err: unknown): string {
  const e = err as { code?: string; message?: string };
  const msg =
    (e.message ?? String(err)).replace(/postgres(ql)?:\/\/\S+/g, "postgres://***").split("\n")[0] ?? "";
  return `${e.code ? `${e.code}: ` : ""}${msg}`.slice(0, 300);
}

/**
 * Minimal server used while LorzoBase cannot start (invalid configuration or database
 * not reachable). It serves the admin UI and GET /api/v1/setup/status so the setup
 * assistant can show what is missing. Nothing else is reachable; no database access.
 */
export async function startSetupServer(opts: {
  env: NodeJS.ProcessEnv;
  logger: Logger;
  diagnostics: () => SetupDiagnostics;
  host?: string;
  port?: number;
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const adminDir = resolve(opts.env.LORZ_ADMIN_DIR ?? join(process.cwd(), "apps/admin/dist"));
  app.addHook("onSend", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
  });
  app.get("/api/v1/setup/status", async () => ({
    mode: "setup",
    required: true,
    adminRequire2fa: false,
    diagnostics: opts.diagnostics(),
  }));
  app.get("/health/live", async () => ({ status: "setup" }));
  app.get("/health/ready", async (_req, reply) => reply.status(503).send({ status: "setup required" }));
  if (existsSync(join(adminDir, "index.html"))) {
    await app.register(import("@fastify/static"), { root: adminDir, prefix: "/admin/", wildcard: false });
    const index = async (_req: unknown, reply: { sendFile: (f: string) => unknown }) =>
      reply.sendFile("index.html");
    app.get("/admin", index as never);
    app.get("/admin/*", async (req, reply) => {
      const path = (req.params as { "*": string })["*"];
      if (path.startsWith("assets/")) return reply.sendFile(path);
      return reply.sendFile("index.html");
    });
    app.get("/", async (_req, reply) => reply.redirect("/admin/setup"));
  }
  app.setNotFoundHandler(async (_req, reply) =>
    reply.status(503).send({
      error: { code: "SETUP_REQUIRED", message: "LorzoBase is not configured yet – open /admin/setup" },
    }),
  );
  const port = opts.port ?? Number(opts.env.PORT ?? 3000);
  const host = opts.host ?? opts.env.HOST ?? "0.0.0.0";
  await app.listen({ port, host });
  opts.logger.warn(
    { url: `http://${host === "0.0.0.0" ? "localhost" : host}:${port}/admin/setup` },
    "setup mode",
  );
  return app;
}

export function configDiagnostics(env: NodeJS.ProcessEnv, issues: ConfigIssue[]): SetupDiagnostics["config"] {
  return {
    ok: issues.length === 0,
    issues,
    present: configPresence(env),
    production: (env.NODE_ENV ?? "production") === "production",
  };
}

export function diagnosticsFor(
  cfg: LorzConfig | null,
  env: NodeJS.ProcessEnv,
  extra: Partial<SetupDiagnostics>,
): SetupDiagnostics {
  return {
    config: extra.config ?? configDiagnostics(env, []),
    database: extra.database ?? { ok: null },
    checks: cfg ? setupChecks(cfg) : [],
    modules: cfg ? [...cfg.modules] : [],
  };
}
