import { LorzError } from "./errors";

/**
 * Opaque keyset cursor: base64url(JSON([sortValue, id])).
 * Keyset pagination keeps queries O(log n) regardless of page depth.
 */
export function encodeCursor(values: readonly (string | number | null)[]): string {
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

export function decodeCursor(cursor: string, arity: number): (string | number | null)[] {
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (
      !Array.isArray(v) ||
      v.length !== arity ||
      !v.every((x) => x === null || typeof x === "string" || typeof x === "number")
    ) {
      throw new Error("shape");
    }
    return v as (string | number | null)[];
  } catch {
    throw new LorzError("BAD_REQUEST", "invalid cursor");
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function clampLimit(limit: number | undefined, def = 50, max = 200): number {
  if (limit === undefined || Number.isNaN(limit)) return def;
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

/** Normalises Date | string timestamps from pg to ISO-8601 strings. */
export function iso(v: Date | string): string;
export function iso(v: Date | string | null | undefined): string | null;
export function iso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}
