import pg from "pg";

/**
 * Connection to the Supabase source. Every session is set read-only
 * (default_transaction_read_only), so the migrator cannot modify the
 * source even by mistake.
 */
export async function connectSource(url: string): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: url,
    application_name: "lorzobase-supabase-migrator",
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  // Set after connecting: connection poolers (Supavisor) ignore startup options.
  await client.query("set default_transaction_read_only = on; set statement_timeout = 120000");
  const { rows } = await client.query<{ ro: string }>(
    "select current_setting('default_transaction_read_only') as ro",
  );
  if (rows[0]?.ro !== "on") {
    await client.end();
    throw new Error("could not enforce a read-only session on the source database");
  }
  return client;
}

export async function hasRelation(db: pg.ClientBase, qualified: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>("select to_regclass($1) is not null as ok", [qualified]);
  return Boolean(rows[0]?.ok);
}

/**
 * Connection URL whose sessions start read-only (for tools that open their own
 * connections, e.g. the schema comparison). Poolers may drop startup options, so those
 * tools must only read anyway.
 */
export function readOnlyUrl(url: string): string {
  const u = new URL(url);
  const opt = "-c default_transaction_read_only=on";
  const prev = u.searchParams.get("options");
  u.searchParams.set("options", prev ? `${prev} ${opt}` : opt);
  return u.toString();
}
