import type { Http } from "./http.js";

export interface RealtimeMessage<T = unknown> {
  id: string;
  event: string;
  channel: string;
  payload: T;
  createdAt: string;
}

export interface Subscription {
  close(): void;
}

/**
 * Subscribes to Server-Sent Events over fetch (works in browsers and Node and,
 * unlike EventSource, supports Authorization headers). Reconnects with backoff
 * and resumes from the last received event id.
 */
export function subscribe(
  http: Http,
  channels: string[],
  onMessage: (m: RealtimeMessage) => void,
  opts: { lastEventId?: string; onError?: (err: unknown) => void; maxBackoffMs?: number } = {},
): Subscription {
  let closed = false;
  let lastId = opts.lastEventId ?? null;
  let ctrl = new AbortController();
  let attempt = 0;

  const run = async () => {
    while (!closed) {
      try {
        const qs = new URLSearchParams(channels.map((c): [string, string] => ["channel", c]));
        const res = await http.raw("GET", `/api/v1/realtime/stream?${qs}`, {
          headers: { accept: "text/event-stream", ...(lastId ? { "last-event-id": lastId } : {}) },
          signal: ctrl.signal,
        });
        attempt = 0;
        if (!res.body) throw new Error("stream without body");
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let i = buf.indexOf("\n\n");
          while (i !== -1) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let id: string | undefined;
            let event: string | undefined;
            let data: string | undefined;
            for (const line of block.split("\n")) {
              if (line.startsWith("id: ")) id = line.slice(4);
              else if (line.startsWith("event: ")) event = line.slice(7);
              else if (line.startsWith("data: ")) data = line.slice(6);
            }
            if (event === "close") {
              closed = true;
              opts.onError?.(new Error(`stream closed by server: ${data ?? ""}`));
              return;
            }
            if (id && event && data) {
              lastId = id;
              const d = JSON.parse(data) as { channel: string; payload: unknown; createdAt: string };
              onMessage({ id, event, channel: d.channel, payload: d.payload, createdAt: d.createdAt });
            }
            i = buf.indexOf("\n\n");
          }
        }
      } catch (err) {
        if (closed) return;
        const status = (err as { status?: number }).status;
        if (status === 401 || status === 403) {
          closed = true;
          opts.onError?.(err);
          return;
        }
        opts.onError?.(err);
      }
      if (closed) return;
      const delay = Math.min(opts.maxBackoffMs ?? 30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2);
      await new Promise((r) => setTimeout(r, delay));
      ctrl = new AbortController();
    }
  };
  void run();
  return {
    close() {
      closed = true;
      ctrl.abort();
    },
  };
}
