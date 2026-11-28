import { createReadStream } from "node:fs";
import net from "node:net";

/** ClamAV clamd INSTREAM client (optional malware scan). */
export async function clamScan(
  path: string,
  host: string,
  port: number,
  timeoutMs = 30_000,
): Promise<{ clean: boolean; signature?: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let reply = "";
    const timer = setTimeout(() => socket.destroy(new Error("clamd timeout")), timeoutMs);
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("data", (d) => {
      reply += d.toString("utf8");
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const r = reply.replace(/\0/g, "").trim();
      if (/: OK$/.test(r)) resolve({ clean: true });
      else if (/FOUND$/.test(r))
        resolve({ clean: false, signature: r.replace(/^stream: /, "").replace(/ FOUND$/, "") });
      else reject(new Error(`unexpected clamd reply: ${r.slice(0, 200)}`));
    });
    socket.on("connect", async () => {
      socket.write("zINSTREAM\0");
      for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) {
        const size = Buffer.alloc(4);
        size.writeUInt32BE((chunk as Buffer).length);
        socket.write(size);
        socket.write(chunk as Buffer);
      }
      socket.end(Buffer.alloc(4));
    });
  });
}
