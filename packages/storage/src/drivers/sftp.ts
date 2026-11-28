import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import SftpClient from "ssh2-sftp-client";
import { assertKey, Semaphore, type StorageDriver } from "./types";

export interface SftpSettings {
  url: URL;
  privateKeyPath?: string | undefined;
  /** Expected host key fingerprint ("SHA256:…"); strongly recommended. */
  hostFingerprint?: string | undefined;
}

/** SFTP (SSH). One short-lived connection per operation, bounded concurrency. */
export class SftpDriver implements StorageDriver {
  readonly name = "sftp";
  private readonly sem: Semaphore;
  private readonly base: string;

  constructor(
    private readonly s: SftpSettings,
    maxConnections = 4,
  ) {
    if (s.url.protocol !== "sftp:") throw new Error("STORAGE_SFTP_URL must start with sftp://");
    this.sem = new Semaphore(maxConnections);
    this.base = decodeURIComponent(s.url.pathname || "/").replace(/\/+$/, "") || ".";
  }

  private async connect(): Promise<SftpClient> {
    const c = new SftpClient();
    const expected = this.s.hostFingerprint;
    await c.connect({
      host: this.s.url.hostname,
      port: Number(this.s.url.port || 22),
      username: decodeURIComponent(this.s.url.username),
      ...(this.s.url.password ? { password: decodeURIComponent(this.s.url.password) } : {}),
      ...(this.s.privateKeyPath ? { privateKey: readFileSync(this.s.privateKeyPath) } : {}),
      readyTimeout: 20_000,
      ...(expected
        ? {
            hostHash: "sha256",
            hostVerifier: (hash: string) =>
              `SHA256:${Buffer.from(hash, "hex").toString("base64").replace(/=+$/, "")}` === expected,
          }
        : {}),
    } as SftpClient.ConnectOptions);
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
        await c.mkdir(remote.slice(0, remote.lastIndexOf("/")), true);
        await c.fastPut(source.path, `${remote}.part`);
        await c.rename(`${remote}.part`, remote);
      } finally {
        await c.end();
      }
    });
  }

  async get(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const remote = this.remote(key);
    return this.sem.run(async () => {
      const c = await this.connect();
      const stream = c.createReadStream(
        remote,
        range ? { start: range.start, end: range.end } : {},
      ) as unknown as Readable;
      const close = () => void c.end().catch(() => undefined);
      stream.once("close", close);
      stream.once("error", close);
      return stream;
    });
  }

  async delete(key: string): Promise<void> {
    const remote = this.remote(key);
    await this.sem.run(async () => {
      const c = await this.connect();
      try {
        if (await c.exists(remote)) await c.delete(remote);
      } finally {
        await c.end();
      }
    });
  }

  async check(): Promise<void> {
    await this.sem.run(async () => {
      const c = await this.connect();
      try {
        await c.mkdir(this.base, true);
      } finally {
        await c.end();
      }
    });
  }
}
