/**
 * Content sniffing for common upload types (magic bytes). The sniffed type wins
 * over the client-declared Content-Type whenever a signature is recognised.
 */
const SIGNATURES: { mime: string; offset?: number; bytes: number[] }[] = [
  { mime: "image/png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: "image/jpeg", bytes: [0xff, 0xd8, 0xff] },
  { mime: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38] },
  { mime: "application/pdf", bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { mime: "application/zip", bytes: [0x50, 0x4b, 0x03, 0x04] },
  { mime: "application/gzip", bytes: [0x1f, 0x8b] },
  { mime: "application/x-msdownload", bytes: [0x4d, 0x5a] },
  { mime: "application/x-elf", bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { mime: "application/x-mach-binary", bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { mime: "audio/mpeg", bytes: [0x49, 0x44, 0x33] },
  { mime: "audio/ogg", bytes: [0x4f, 0x67, 0x67, 0x53] },
];

export function sniffMime(head: Buffer): string | null {
  for (const s of SIGNATURES) {
    const o = s.offset ?? 0;
    if (head.length >= o + s.bytes.length && s.bytes.every((b, i) => head[o + i] === b)) return s.mime;
  }
  const ascii = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return "image/heic";
    if (/^avi[fs]$/.test(brand)) return "image/avif";
    if (brand.startsWith("qt")) return "video/quicktime";
    return "video/mp4";
  }
  if (ascii(0, 4) === "\x1aE\xdf\xa3") return "video/webm";
  if (head.subarray(0, 2).toString("latin1") === "#!") return "text/x-shellscript";
  const text = head.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"))) return "image/svg+xml";
  if (text.startsWith("<!doctype html") || text.startsWith("<html") || text.startsWith("<script"))
    return "text/html";
  return null;
}

/** Types that can execute code in a browser or on a system. Blocked unless a bucket allows them explicitly. */
export const DANGEROUS_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-msdownload",
  "application/x-elf",
  "application/x-mach-binary",
  "text/x-shellscript",
  "application/x-sh",
]);

/** Types rendered inline by the download endpoint; everything else is forced to download. */
const INLINE =
  /^(image\/(png|jpeg|gif|webp|avif|heic)|video\/(mp4|webm|quicktime)|audio\/(mpeg|ogg|wav)|application\/pdf|text\/plain)$/;

export function isInlineSafe(mime: string): boolean {
  return INLINE.test(mime);
}

export function mimeAllowed(mime: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return !DANGEROUS_TYPES.has(mime);
  return allowed.some((p) => p === mime || (p.endsWith("/*") && mime.startsWith(p.slice(0, -1))));
}

const DECLARED = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** Final type: sniffed signature, else a syntactically valid declared type, else octet-stream. */
export function resolveMime(sniffed: string | null, declared: string | undefined): string {
  if (sniffed) return sniffed;
  const d = (declared ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (DECLARED.test(d) && !DANGEROUS_TYPES.has(d) && !d.startsWith("image/") && !d.startsWith("video/"))
    return d;
  if (d === "text/plain" || d === "application/json" || d === "text/csv") return d;
  return "application/octet-stream";
}
