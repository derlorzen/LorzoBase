import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { AwsClient } from "aws4fetch";
import { assertKey, type StorageDriver } from "./types";

export interface S3Settings {
  /** e.g. https://s3.eu-central-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, https://s3.<region>.backblazeb2.com, http://minio:9000 */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style URLs (MinIO, most self-hosted S3). Virtual-hosted style otherwise. */
  forcePathStyle: boolean;
  prefix?: string;
}

/** S3-compatible object storage via SigV4 (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi …). */
export class S3Driver implements StorageDriver {
  readonly name = "s3";
  private readonly client: AwsClient;
  constructor(private readonly s: S3Settings) {
    this.client = new AwsClient({
      accessKeyId: s.accessKeyId,
      secretAccessKey: s.secretAccessKey,
      region: s.region,
      service: "s3",
      retries: 2,
    });
  }

  private url(key?: string): string {
    const base = new URL(this.s.endpoint);
    const objectPath = key ? `/${encodeURI(`${this.s.prefix ?? ""}${key}`)}` : "";
    if (this.s.forcePathStyle) return `${base.origin}/${this.s.bucket}${objectPath}`;
    return `${base.protocol}//${this.s.bucket}.${base.host}${objectPath || "/"}`;
  }

  private async ok(res: Response, op: string): Promise<Response> {
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`s3 ${op} failed: ${res.status} ${body.replace(/\s+/g, " ")}`);
    }
    return res;
  }

  async put(key: string, source: { path: string; size: number; contentType: string }): Promise<void> {
    assertKey(key);
    const body = Readable.toWeb(createReadStream(source.path)) as ReadableStream;
    const res = await this.client.fetch(this.url(key), {
      method: "PUT",
      body,
      headers: {
        "content-type": source.contentType,
        "content-length": String(source.size),
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      },
      // Required by Node's fetch for streaming request bodies.
      duplex: "half",
    } as RequestInit);
    await this.ok(res, "put");
  }

  async get(key: string, range?: { start: number; end: number }): Promise<Readable> {
    assertKey(key);
    const res = await this.ok(
      await this.client.fetch(this.url(key), {
        method: "GET",
        headers: range ? { range: `bytes=${range.start}-${range.end}` } : {},
      }),
      "get",
    );
    if (!res.body) throw new Error("s3 get returned no body");
    return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    const res = await this.client.fetch(this.url(key), { method: "DELETE" });
    if (res.status !== 404) await this.ok(res, "delete");
  }

  async presign(key: string, expiresInSeconds: number, filename: string): Promise<string> {
    assertKey(key);
    const u = new URL(this.url(key));
    u.searchParams.set("X-Amz-Expires", String(Math.min(expiresInSeconds, 604_800)));
    u.searchParams.set(
      "response-content-disposition",
      `attachment; filename="${filename.replace(/["\\\r\n]/g, "_")}"`,
    );
    const signed = await this.client.sign(u.toString(), { method: "GET", aws: { signQuery: true } });
    return signed.url;
  }

  async check(): Promise<void> {
    const res = await this.client.fetch(this.url(), { method: "HEAD" });
    if (!res.ok) throw new Error(`s3 bucket "${this.s.bucket}" not reachable: ${res.status}`);
  }
}
