import { isInternalSchema } from "@lorzobase/database";
import { requirePlatformAdmin, typed } from "@lorzobase/http";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type DatabaseInspector, MAX_ROWS } from "./db-inspector";

/** Admin API of the read-only database browser (see DatabaseInspector for the security model). */
const tags = ["platform-admin"];
const IDENT = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[A-Za-z_][A-Za-z0-9_$]*$/);

export function registerDatabaseRoutes(appRaw: FastifyInstance, db: DatabaseInspector): void {
  const app = typed(appRaw);

  app.get("/api/v1/admin/database/schemas", { schema: { tags } }, async (req) => {
    requirePlatformAdmin(req);
    const [schemas, dataAccess] = await Promise.all([db.schemas(), db.dataAccess()]);
    return { dataAccess, schemas };
  });

  app.get(
    "/api/v1/admin/database/schemas/:schema/tables",
    { schema: { tags, params: z.object({ schema: IDENT }) } },
    async (req) => {
      requirePlatformAdmin(req);
      return {
        schema: req.params.schema,
        internal: isInternalSchema(req.params.schema),
        items: await db.tables(req.params.schema),
      };
    },
  );

  const tableParams = z.object({ schema: IDENT, table: IDENT });

  app.get(
    "/api/v1/admin/database/tables/:schema/:table",
    { schema: { tags, params: tableParams } },
    async (req) => {
      requirePlatformAdmin(req);
      return db.table(req.params.schema, req.params.table);
    },
  );

  app.get(
    "/api/v1/admin/database/tables/:schema/:table/rows",
    {
      schema: {
        tags,
        params: tableParams,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(MAX_ROWS).default(50),
          offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
          order: IDENT.optional(),
          dir: z.enum(["asc", "desc"]).default("asc"),
        }),
      },
    },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      return db.rows(admin.userId, req.params.schema, req.params.table, req.query);
    },
  );

  app.post(
    "/api/v1/admin/database/query",
    {
      schema: { tags, body: z.object({ sql: z.string().min(1).max(20_000) }) },
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (req) => {
      const admin = requirePlatformAdmin(req);
      return db.query(admin.userId, req.body.sql);
    },
  );
}
