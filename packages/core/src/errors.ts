/**
 * Stable, documented error codes. Clients may rely on `code`; `message` is for humans.
 * See docs/api/error-codes.md.
 */
export const ERROR_CODES = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  SESSION_EXPIRED: 401,
  FORBIDDEN: 403,
  ACCOUNT_LOCKED: 423,
  ACCOUNT_BANNED: 403,
  EMAIL_NOT_VERIFIED: 403,
  TENANT_REQUIRED: 400,
  TENANT_ACCESS_DENIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  ALREADY_EXISTS: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  MODULE_DISABLED: 404,
  SETUP_ALREADY_COMPLETED: 409,
  INTERNAL: 500,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export class LorzError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super(message ?? code, options);
    this.name = "LorzError";
    this.status = ERROR_CODES[code];
  }

  toJSON(): { error: { code: ErrorCode; message: string; details?: Record<string, unknown> } } {
    return {
      error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) },
    };
  }
}

export const isLorzError = (e: unknown): e is LorzError => e instanceof LorzError;

export function assert(condition: unknown, code: ErrorCode, message?: string): asserts condition {
  if (!condition) throw new LorzError(code, message);
}
