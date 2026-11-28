import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { FtpDriver, LocalDriver, S3Driver, SftpDriver, type StorageDriver } from "@lorzobase/storage";
import { AwsClient } from "aws4fetch";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Contract tests for every storage driver against real protocol servers
 * (moto for S3, pyftpdlib for FTP, asyncssh for SFTP). Skipped when the
 * Python test servers are not installed (see docs/development.md).
 */
const PY = process.env.LORZ_TEST_PYTHON ?? "/opt/lorz-testsrv/bin/python";
const available = existsSync(PY);
const procs: ChildProcess[] = [];
const dirs: string[] = [];

function start(args: string[], readyPattern: RegExp, cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(PY, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    procs.push(p);
    const timer = setTimeout(() => reject(new Error(`server did not start: ${args.join(" ")}`)), 20_000);
    const onData = (d: Buffer) => {
      if (readyPattern.test(d.toString())) {
        clearTimeout(timer);
        resolve();
      }
    };
    p.stdout?.on("data", onData);
    p.stderr?.on("data", onData);
    p.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
  });
}

const port = (base: number) => base + Math.floor(Math.random() * 500);
const drivers: Record<string, StorageDriver> = {};

beforeAll(async () => {
  const localRoot = mkdtempSync(join(tmpdir(), "lorz-local-"));
  dirs.push(localRoot);
  drivers.local = new LocalDriver(localRoot);
  if (!available) return;

  const s3Port = port(15000);
  await start(["-m", "moto.server", "-p", String(s3Port)], /Running on|Press CTRL/);
  const endpoint = `http://127.0.0.1:${s3Port}`;
  const aws = new AwsClient({
    accessKeyId: "test",
    secretAccessKey: "test",
    region: "us-east-1",
    service: "s3",
  });
  expect((await aws.fetch(`${endpoint}/lorz-test`, { method: "PUT" })).ok).toBe(true);
  drivers.s3 = new S3Driver({
    endpoint,
    region: "us-east-1",
    bucket: "lorz-test",
    accessKeyId: "test",
    secretAccessKey: "test",
    forcePathStyle: true,
    prefix: "app/",
  });

  const ftpRoot = mkdtempSync(join(tmpdir(), "lorz-ftp-"));
  dirs.push(ftpRoot);
  const ftpPort = port(16000);
  await start(
    [
      "-m",
      "pyftpdlib",
      "-p",
      String(ftpPort),
      "-i",
      "127.0.0.1",
      "-w",
      "-d",
      ftpRoot,
      "-u",
      "lorz",
      "-P",
      "secret",
    ],
    /starting FTP server|concurrency model/i,
  );
  drivers.ftp = new FtpDriver(new URL(`ftp://lorz:secret@127.0.0.1:${ftpPort}/files`));

  const sftpRoot = mkdtempSync(join(tmpdir(), "lorz-sftp-"));
  dirs.push(sftpRoot);
  const sftpPort = port(17000);
  await start(
    [join(__dirname, "../fixtures/sftp_server.py"), String(sftpPort), sftpRoot, "lorz", "secret"],
    /ready/,
  );
  drivers.sftp = new SftpDriver({ url: new URL(`sftp://lorz:secret@127.0.0.1:${sftpPort}/files`) });
}, 60_000);

afterAll(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const KEY = "docs/11111111-1111-4111-8111-111111111111/0f8fad5b-d9cb-469f-a165-70867728950e";

describe.each(["local", "s3", "ftp", "sftp"])("storage driver %s", (name) => {
  const run = name === "local" || available ? it : it.skip;
  run(
    "passes the driver contract",
    async () => {
      const d = drivers[name] as StorageDriver;
      await d.check();
      const src = join(mkdtempSync(join(tmpdir(), "lorz-src-")), "f");
      const content = "0123456789".repeat(1000);
      writeFileSync(src, content);
      await d.put(KEY, { path: src, size: content.length, contentType: "text/plain" });
      expect(await text(await d.get(KEY))).toBe(content);
      expect(await text(await d.get(KEY, { start: 10, end: 19 }))).toBe("0123456789");
      expect(await text(await d.get(KEY, { start: 9995, end: 9999 }))).toBe("56789");
      if (d.presign) {
        const url = await d.presign(KEY, 60, "f.txt");
        if (url) expect(await (await fetch(url)).text()).toBe(content);
      }
      await d.delete(KEY);
      await d.delete(KEY); // idempotent
      await expect(d.get(KEY).then((s) => text(s))).rejects.toThrow();
      // keys that could traverse are rejected before reaching the backend
      await expect(d.put("../../etc/passwd", { path: src, size: 1, contentType: "x/y" })).rejects.toThrow(
        /invalid storage key/,
      );
    },
    30_000,
  );
});
