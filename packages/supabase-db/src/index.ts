/**
 * Database-side Supabase compatibility (module "supabase-db", opt-in).
 *
 * Only for projects migrated from Supabase: their SQL (triggers on auth.users, pg_net calls,
 * pg_cron jobs) keeps working unchanged. Nothing here is loaded, migrated or scheduled when the
 * module is off, so new installations have no overhead.
 */
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

export * from "./changes";
export * from "./cron";
export * from "./edge";
export * from "./net";
