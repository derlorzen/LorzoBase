import type { Readable } from "node:stream";
import { LorzError } from "@lorzobase/core";
import { z } from "zod";

/**
 * On-the-fly image transformations (resize, format, quality) with libvips via `sharp`.
 *
 * Safety: only raster images (no SVG), bounded source size and pixel count, bounded output
 * size, at most `concurrency` transformations at a time with one libvips thread each,
 * metadata (EXIF, GPS) stripped, orientation applied. Results are kept in a small in-memory
 * LRU keyed by object id, checksum and parameters.
 */

export const SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
const FORMATS = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
};
type Format = keyof typeof FORMATS;

/** Query parameters (Supabase-compatible names). */
export const transformQuery = z.object({
  width: z.coerce.number().int().min(1).max(2500).optional(),
  height: z.coerce.number().int().min(1).max(2500).optional(),
  resize: z.enum(["cover", "contain", "fill"]).optional(),
  quality: z.coerce.number().int().min(20).max(100).optional(),
  format: z.enum(["origin", "webp", "avif", "jpeg", "png"]).optional(),
});
export type TransformParams = z.infer<typeof transformQuery>;

export function hasTransform(t: TransformParams): boolean {
  return t.width !== undefined || t.height !== undefined || (t.format !== undefined && t.format !== "origin");
}

/** Compact, order-stable form used for cache keys and signed tokens. */
export function encodeTransform(t: TransformParams): string {
  const parts: string[] = [];
  if (t.width) parts.push(`w${t.width}`);
  if (t.height) parts.push(`h${t.height}`);
  if (t.resize) parts.push(`r${t.resize}`);
  if (t.quality) parts.push(`q${t.quality}`);
  if (t.format) parts.push(`f${t.format}`);
  return parts.join("_");
}

export function decodeTransform(s: string): TransformParams {
  const raw: Record<string, string> = {};
  const keys: Record<string, string> = { w: "width", h: "height", r: "resize", q: "quality", f: "format" };
  for (const p of s.split("_")) {
    const k = keys[p[0] ?? ""];
    if (k) raw[k] = p.slice(1);
  }
  return transformQuery.parse(raw);
}

export interface TransformSettings {
  maxSourceBytes: number;
  maxPixels: number;
  concurrency: number;
  cacheBytes: number;
}

type Sharp = typeof import("sharp").default;

export class ImageTransformer {
  private sharp: Promise<Sharp | null> | null = null;
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly cache = new Map<string, { body: Buffer; mime: string }>();
  private cacheSize = 0;

  constructor(private readonly s: TransformSettings) {}

  /** Loads sharp lazily; null if it is not installed (the feature then answers 501). */
  private load(): Promise<Sharp | null> {
    this.sharp ??= import("sharp")
      .then((m) => {
        const sharp = (m as unknown as { default: Sharp }).default ?? (m as unknown as Sharp);
        sharp.cache(false); // our own result cache only; libvips' operation cache would grow memory
        sharp.concurrency(1);
        return sharp;
      })
      .catch(() => null);
    return this.sharp;
  }

  async available(): Promise<boolean> {
    return (await this.load()) !== null;
  }

  private async slot(): Promise<() => void> {
    if (this.running >= this.s.concurrency) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    return () => {
      this.running--;
      this.waiting.shift()?.();
    };
  }

  /**
   * @param accept the request's Accept header: without an explicit format, WebP is chosen
   *   when the client accepts it (like Supabase), otherwise the source format is kept.
   */
  async render(
    key: string,
    source: { mime: string; size: number; open: () => Promise<Readable> },
    t: TransformParams,
    accept: string | undefined,
  ): Promise<{ body: Buffer; mime: string }> {
    if (!SOURCE_TYPES.has(source.mime))
      throw new LorzError("BAD_REQUEST", `images of type ${source.mime} cannot be transformed`);
    if (source.size > this.s.maxSourceBytes)
      throw new LorzError("PAYLOAD_TOO_LARGE", "image too large to transform");
    const sharp = await this.load();
    if (!sharp) throw new LorzError("SERVICE_UNAVAILABLE", "image transformation is not installed");

    const target: Format =
      t.format && t.format !== "origin"
        ? t.format
        : !t.format && accept?.includes("image/webp")
          ? "webp"
          : ((Object.entries(FORMATS).find(([, m]) => m === source.mime)?.[0] as Format) ?? "webp");
    const cacheKey = `${key}|${encodeTransform(t)}|${target}`;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      this.cache.delete(cacheKey); // refresh LRU position
      this.cache.set(cacheKey, hit);
      return hit;
    }

    const release = await this.slot();
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const c of await source.open()) {
        total += (c as Buffer).length;
        if (total > this.s.maxSourceBytes)
          throw new LorzError("PAYLOAD_TOO_LARGE", "image too large to transform");
        chunks.push(c as Buffer);
      }
      const quality = t.quality ?? 80;
      let img = sharp(Buffer.concat(chunks), {
        limitInputPixels: this.s.maxPixels,
        failOn: "error",
        animated: false,
      }).rotate();
      if (t.width || t.height) {
        img = img.resize({
          width: t.width,
          height: t.height,
          fit: t.resize === "contain" ? "inside" : t.resize === "fill" ? "fill" : "cover",
          withoutEnlargement: true,
        });
      }
      img =
        target === "webp"
          ? img.webp({ quality })
          : target === "avif"
            ? img.avif({ quality: Math.max(20, quality - 20), effort: 2 })
            : target === "jpeg"
              ? img.jpeg({ quality, mozjpeg: true })
              : target === "png"
                ? img.png({ compressionLevel: 8 })
                : img.gif();
      let body: Buffer;
      try {
        body = await img.toBuffer();
      } catch (err) {
        throw new LorzError("BAD_REQUEST", "image could not be processed", {
          reason: (err as Error).message.slice(0, 200),
        });
      }
      const out = { body, mime: FORMATS[target] };
      if (body.length <= this.s.cacheBytes / 4) {
        this.cache.set(cacheKey, out);
        this.cacheSize += body.length;
        for (const [k, v] of this.cache) {
          if (this.cacheSize <= this.s.cacheBytes) break;
          this.cache.delete(k);
          this.cacheSize -= v.body.length;
        }
      }
      return out;
    } finally {
      release();
    }
  }
}
