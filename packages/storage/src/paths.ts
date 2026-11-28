import { LorzError } from "@lorzobase/core";

const SEGMENT = /^[\p{L}\p{N} ._()@+,=&'!~-]{1,255}$/u;

/**
 * Validates a user-visible object path. Paths are only metadata – physical keys are
 * UUIDs – but we still reject traversal, control characters and odd encodings.
 */
export function normalizeObjectPath(raw: string): string {
  let p: string;
  try {
    p = decodeURIComponent(raw);
  } catch {
    throw new LorzError("VALIDATION_FAILED", "invalid path encoding");
  }
  p = p.normalize("NFC");
  if (p.length < 1 || p.length > 1024)
    throw new LorzError("VALIDATION_FAILED", "path must be 1-1024 characters");
  if (p.startsWith("/") || p.includes("\\") || p.includes("//"))
    throw new LorzError("VALIDATION_FAILED", "invalid path");
  for (const seg of p.split("/")) {
    if (seg === "." || seg === ".." || !SEGMENT.test(seg)) {
      throw new LorzError("VALIDATION_FAILED", `invalid path segment "${seg.slice(0, 40)}"`);
    }
  }
  return p;
}

export function fileName(path: string): string {
  return (path.split("/").pop() ?? "file").replace(/[^\p{L}\p{N} ._()-]/gu, "_");
}
