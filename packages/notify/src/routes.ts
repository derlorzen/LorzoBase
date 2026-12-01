import { LorzError } from "@lorzobase/core";
import { requireUser, typed } from "@lorzobase/http";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { allowedEndpoint, invalidKeys } from "./webpush";

export interface PushRouteDeps {
  /** Service pool (subscriptions are written server-side for the signed-in user). */
  pool: pg.Pool;
  publicKey: () => string | null;
  pushHosts: readonly string[];
  /** Subscriptions kept per user; the oldest are dropped beyond it. */
  maxPerUser?: number;
}

const subscription = z.object({
  endpoint: z.string().max(2048),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: z.string().max(128), auth: z.string().max(64) }),
});

/** Browser side of web push: VAPID public key and the signed-in user's subscriptions. */
export function registerPushRoutes(appRaw: FastifyInstance, deps: PushRouteDeps): void {
  const app = typed(appRaw);
  const tags = ["push"];

  app.get(
    "/api/v1/push/public-key",
    { schema: { tags, summary: "VAPID public key (applicationServerKey for pushManager.subscribe)" } },
    async () => {
      const key = deps.publicKey();
      if (!key) throw new LorzError("SERVICE_UNAVAILABLE", "push is not configured");
      return { publicKey: key };
    },
  );

  app.get(
    "/api/v1/push/subscriptions",
    { schema: { tags, summary: "The signed-in user's push subscriptions" } },
    async (req) => {
      const u = requireUser(req);
      const { rows } = await deps.pool.query<{ endpoint: string }>(
        `select id, endpoint, user_agent, created_at, last_success_at from lorz.push_subscriptions
         where user_id = $1 order by created_at desc`,
        [u.userId],
      );
      // The endpoint is a capability URL of the push service: only its host is shown.
      return {
        items: rows.map(({ endpoint, ...r }) => ({ ...r, service: new URL(endpoint).host })),
      };
    },
  );

  app.post(
    "/api/v1/push/subscriptions",
    {
      schema: {
        tags,
        summary: "Store a PushSubscription (JSON of pushManager.subscribe())",
        body: subscription,
      },
    },
    async (req, reply) => {
      const u = requireUser(req);
      const { endpoint, keys } = req.body;
      if (!allowedEndpoint(endpoint, deps.pushHosts))
        throw new LorzError("VALIDATION_FAILED", "endpoint is not an https URL of a known push service");
      const bad = invalidKeys(keys.p256dh, keys.auth);
      if (bad) throw new LorzError("VALIDATION_FAILED", bad);
      const ua =
        typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 300) : null;
      // An endpoint belongs to one browser profile: whoever subscribes it last receives its pushes.
      await deps.pool.query(
        `insert into lorz.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
         values ($1, $2, $3, $4, $5)
         on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh,
           auth = excluded.auth, user_agent = excluded.user_agent, created_at = now()`,
        [u.userId, endpoint, keys.p256dh, keys.auth, ua],
      );
      await deps.pool.query(
        `delete from lorz.push_subscriptions where user_id = $1 and id not in (
           select id from lorz.push_subscriptions where user_id = $1 order by created_at desc limit $2)`,
        [u.userId, deps.maxPerUser ?? 20],
      );
      return reply.status(201).send({ ok: true });
    },
  );

  app.delete(
    "/api/v1/push/subscriptions",
    {
      schema: {
        tags,
        summary: "Remove a subscription of the signed-in user (after pushManager unsubscribe)",
        body: z.object({ endpoint: z.string().max(2048) }),
      },
    },
    async (req, reply) => {
      const u = requireUser(req);
      await deps.pool.query("delete from lorz.push_subscriptions where user_id = $1 and endpoint = $2", [
        u.userId,
        req.body.endpoint,
      ]);
      return reply.status(204).send();
    },
  );
}
