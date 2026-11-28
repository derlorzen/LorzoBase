import { LorzError } from "@lorzobase/core";
import { withContext } from "@lorzobase/database";
import { requireAuthenticated, requirePlatformAdmin, typed } from "@lorzobase/http";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RealtimeEvent, RealtimeHub } from "./hub";

/**
 * Server-Sent Events: GET /api/v1/realtime/stream?channel=tenant:<id>:inventory&channel=user:<id>:jobs
 * Resume with the Last-Event-ID header (or ?lastEventId=). Heartbeat every 25 s.
 */
export function registerRealtimeRoutes(appRaw: FastifyInstance, hub: RealtimeHub): void {
  const app = typed(appRaw);
  app.get(
    "/api/v1/realtime/stream",
    {
      schema: {
        tags: ["realtime"],
        summary: "Subscribe to channels via Server-Sent Events",
        querystring: z.object({
          channel: z.union([z.string(), z.array(z.string())]).transform((v) => (Array.isArray(v) ? v : [v])),
          lastEventId: z
            .string()
            .regex(/^\d{1,19}$/)
            .optional(),
        }),
      },
    },
    async (req, reply) => {
      const principal = req.query.channel.every((c) => c.startsWith("public:"))
        ? req.principal
        : requireAuthenticated(req);
      const channels = [...new Set(req.query.channel)].slice(0, 50);
      const denied = await hub.authorize(principal, channels);
      if (denied.length) throw new LorzError("FORBIDDEN", "not allowed to subscribe", { channels: denied });
      const lastHeader = req.headers["last-event-id"];
      const last =
        typeof lastHeader === "string" && /^\d{1,19}$/.test(lastHeader) ? lastHeader : req.query.lastEventId;

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(": connected\nretry: 3000\n\n");
      const send = (e: RealtimeEvent) => {
        res.write(
          `id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify({ channel: e.channel, payload: e.payload, createdAt: e.createdAt })}\n\n`,
        );
      };
      let closed = false;
      const close = (reason: string) => {
        if (closed) return;
        closed = true;
        res.write(`event: close\ndata: ${JSON.stringify({ reason })}\n\n`);
        res.end();
      };
      let sub: ReturnType<RealtimeHub["add"]>;
      try {
        sub = hub.add(principal, channels, send, close, last ? BigInt(last) : null);
      } catch (err) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: (err as Error).message })}\n\n`);
        res.end();
        return;
      }
      if (last) await hub.replay(sub);
      const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.raw.on("close", () => {
        closed = true;
        clearInterval(heartbeat);
        hub.remove(sub);
      });
    },
  );

  app.post(
    "/api/v1/realtime/publish",
    {
      schema: {
        tags: ["realtime"],
        summary: "Publish to a tenant channel (data.write) or your own user channel",
        body: z.object({
          channel: z.string().max(200),
          event: z.string().regex(/^[a-z0-9_.:-]{1,80}$/),
          payload: z.unknown().optional(),
        }),
      },
    },
    async (req, reply) => {
      const principal = requireAuthenticated(req);
      const id = await withContext(hub.apiPool, { principal }, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          "select lorz.realtime_publish_checked($1, $2, $3::jsonb) as id",
          [req.body.channel, req.body.event, JSON.stringify(req.body.payload ?? {})],
        );
        return rows[0]?.id;
      }).catch((err: { code?: string; message?: string }) => {
        if (err.code === "42501") throw new LorzError("FORBIDDEN", err.message ?? "forbidden");
        if (err.code === "23514" || err.code === "22P02")
          throw new LorzError("VALIDATION_FAILED", "invalid channel");
        throw err;
      });
      return reply.status(201).send({ id });
    },
  );

  app.get("/api/v1/admin/realtime", { schema: { tags: ["realtime"] } }, async (req) => {
    requirePlatformAdmin(req);
    return { connections: hub.connections };
  });
}
