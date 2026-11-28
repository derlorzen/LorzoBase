import { createReadStream } from "node:fs";
import { PassThrough, type Readable } from "node:stream";
import { Client } from "basic-ftp";
import { assertKey, Semaphore, type StorageDriver } from "./types";

/** FTP / FTPS (explicit TLS via ftps://). One short-lived connection per operation. */
export class FtpDriver implements StorageDriver {
  readonly name = "ftp";
  private readonly sem: Semaphore;
  private readonly base: string;

  constructor(
    private readonly url: URL,
    maxConnections = 4,
  ) {
    if (url.protocol !== "ftp:" && url.protocol !== "ftps:")
      throw new Error("STORAGE_FTP_URL must start with ftp:// or ftps://");
    this.sem = new Semaphore(maxConnections);
    this.base = decodeURIComponent(url.pathname || "/").replace(/\/+$/, "") || "";
  }

  private async connect(): Promise<Client> {
    const c = new Client(30_000);
    await c.access({
      host: this.url.hostname,
      port: Number(this.url.port || 21),
      user: decodeURIComponent(this.url.username || "anonymous"),
      password: decodeURIComponent(this.url.password || ""),
      secure: this.url.protocol === "ftps:",
      secureOptions: { rejectUnauthorized: this.url.searchParams.get("insecure") !== "1" },
    });
    return c;
  }

  private remote(key: string): string {
    assertKey(key);
    return `${this.base}/${key}`;
  }

  async put(key: string, source: { path: string }): Promise<void> {
    const remote = this.remote(key);
    await this.sem.run(async () => {
      const c = await this.connect();
      try {
        await c.ensureDir(remote.slice(0, remote.lastIndexOf("/")));
        await c.uploadFrom(createReadStream(source.path), `${remote}.part`);
        await c.rename(`${remote}.part`, remote);
      } finally {
        c.close();
      }
    });
  }

  async get(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const remote = this.remote(key);
    const out = new PassThrough();
    // Streams the download; the connection is released when the transfer ends.
    void this.sem
      .run(async () => {
        const c = await this.connect();
        try {
          if (range) {
            const limited = new PassThrough();
            let sent = 0;
            const want = range.end - range.start + 1;
            limited.on("data", (chunk: Buffer) => {
              if (sent >= want) return;
              const part = chunk.subarray(0, want - sent);
              sent += part.length;
              out.write(part);
              if (sent >= want) out.end();
            });
            await c.downloadTo(limited, remote, range.start).catch((err) => {
              if (sent < want) throw err;
            });
            if (!out.writableEnded) out.end();
          } else {
            await c.downloadTo(out, remote);
          }
        } finally {
          c.close();
        }
      })
      .catch((err) => out.destroy(err));
    return out;
  }

  async delete(key: string): Promise<void> {
    const remote = this.remote(key);
    await this.sem.run(async () => {
      const c = await this.connect();
      try {
        await c.remove(remote, true);
      } finally {
        c.close();
      }
    });
  }

  async check(): Promise<void> {
    await this.sem.run(async () => {
      const c = await this.connect();
      try {
        await c.ensureDir(this.base || "/");
      } finally {
        c.close();
      }
    });
  }
}
