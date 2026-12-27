import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CLIENT_IP_HEADER, type LorzAuth, SIGNUP_USER_ID_HEADER } from "./auth";

/** Converts a Fastify request into a WHATWG Request for Better Auth. */
export function toWebRequest(req: FastifyRequest, publicUrl: string): Request {
  const url = new URL(req.url, publicUrl);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || k === CLIENT_IP_HEADER || k === SIGNUP_USER_ID_HEADER) continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else headers.set(k, String(v));
  }
  headers.set(CLIENT_IP_HEADER, req.ip);
  let body: string | undefined;
  if (req.method !== "GET" && req.method !== "HEAD" && req.body !== undefined && req.body !== null) {
    body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  }
  return new Request(url, { method: req.method, headers, ...(body !== undefined ? { body } : {}) });
}

export async function sendWebResponse(reply: FastifyReply, res: Response): Promise<FastifyReply> {
  reply.status(res.status);
  res.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") reply.header(key, value);
  });
  const cookies = res.headers.getSetCookie();
  if (cookies.length) reply.header("set-cookie", cookies);
  reply.header("cache-control", "no-store");
  const text = await res.text();
  return reply.send(text.length ? text : undefined);
}

/** Mounts Better Auth under /api/auth/*. */
export function registerAuthRoutes(app: FastifyInstance, auth: LorzAuth, publicUrl: string): void {
  app.register(async (scope) => {
    if (!scope.hasContentTypeParser("application/x-www-form-urlencoded")) {
      scope.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string" },
        (_r, body, done) => done(null, body),
      );
    }
    scope.route({
      method: ["GET", "POST"],
      url: "/api/auth/*",
      handler: async (req, reply) => sendWebResponse(reply, await auth.handler(toWebRequest(req, publicUrl))),
    });
  });
}
