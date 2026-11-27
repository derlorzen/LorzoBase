import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";

/**
 * Wraps a context-bound client (from `withContext`) in a Drizzle instance so that
 * application modules can use typed queries while RLS and request claims still apply.
 */
export function drizzleFor<TSchema extends Record<string, unknown>>(client: pg.PoolClient, schema?: TSchema) {
  return schema ? drizzle(client, { schema }) : drizzle(client);
}
