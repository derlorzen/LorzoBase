import { type Logger, type LoggerOptions, pino } from "pino";

export type { Logger };

/** Paths that must never reach log output. */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.apikey",
  "req.headers['x-api-key']",
  "res.headers['set-cookie']",
  "*.password",
  "*.newPassword",
  "*.currentPassword",
  "*.token",
  "*.secret",
  "*.accessToken",
  "*.refreshToken",
  "*.access_token",
  "*.refresh_token",
  "*.apiKey",
  "*.key",
  "*.connectionString",
];

export function createLogger(options: { level?: string; name?: string; pretty?: boolean } = {}): Logger {
  const opts: LoggerOptions = {
    level: options.level ?? "info",
    name: options.name ?? "lorzobase",
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  };
  return pino(opts);
}

/** Removes credentials from a postgres connection string for logging. */
export function maskConnectionString(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return "[unparseable connection string]";
  }
}
