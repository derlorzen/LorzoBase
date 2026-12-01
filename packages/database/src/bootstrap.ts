import type { Logger } from "@lorzobase/core";
import pg from "pg";
import { deriveRolePassword, GROUP_ROLES, quoteIdent, quoteLiteral, roleNames } from "./roles";

export interface BootstrapOptions {
  /** Connection with CREATEROLE (or superuser) on the target database. */
  adminUrl: string;
  prefix: string;
  roleSecret: string;
  logger?: Logger;
  /**
   * Lets the API login switch to service_role (requests made with the Supabase service key,
   * module supabase-db). Off by default: new installations keep the API role minimal.
   */
  apiMayActAsService?: boolean;
}

/**
 * Idempotently creates the role model and locks down default privileges.
 * Safe to run repeatedly (also rotates role passwords when the secret changes).
 */
export async function bootstrapDatabase(opts: BootstrapOptions): Promise<void> {
  const names = roleNames(opts.prefix);
  const client = new pg.Client({ connectionString: opts.adminUrl, application_name: "lorzobase-bootstrap" });
  await client.connect();
  try {
    const { rows } = await client.query<{ db: string; me: string; superuser: boolean }>(
      "select current_database() as db, current_user as me, (select rolsuper from pg_roles where rolname = current_user) as superuser",
    );
    const { db, me, superuser } = rows[0] as { db: string; me: string; superuser: boolean };
    const q = async (sql: string) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.query(sql);
        } catch (err) {
          // Concurrent bootstraps of other databases may touch the shared catalog at the same time.
          if ((err as { code?: string }).code === "XX000" && attempt < 5) {
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
    };
    const roleExists = async (r: string) =>
      (await client.query("select 1 from pg_roles where rolname = $1", [r])).rowCount === 1;

    const ensureRole = async (role: string, attrs: string, password?: string) => {
      const pw = password ? ` PASSWORD ${quoteLiteral(password)}` : "";
      if (await roleExists(role)) {
        await q(`ALTER ROLE ${quoteIdent(role)} WITH ${attrs}${pw}`);
      } else {
        await q(`CREATE ROLE ${quoteIdent(role)} WITH ${attrs}${pw}`);
      }
    };

    // Group roles are shared by all databases of the cluster (shared-infrastructure mode),
    // so they are only created when missing – never altered – and concurrent creation is tolerated.
    const ensureGroupRole = async (role: string, attrs: string) => {
      if (await roleExists(role)) return;
      try {
        await q(`CREATE ROLE ${quoteIdent(role)} WITH ${attrs}`);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "42710" && code !== "23505" && code !== "XX000") throw err;
      }
    };
    await ensureGroupRole(GROUP_ROLES.anon, "NOLOGIN NOINHERIT");
    await ensureGroupRole(GROUP_ROLES.authenticated, "NOLOGIN NOINHERIT");
    await ensureGroupRole(
      GROUP_ROLES.service,
      superuser ? "NOLOGIN NOINHERIT BYPASSRLS" : "NOLOGIN NOINHERIT",
    );
    // The Supabase service key (module supabase-db) must bypass RLS like in Supabase. A
    // service_role that already existed without BYPASSRLS would make it silently respect RLS.
    if (opts.apiMayActAsService) {
      const r = await client.query<{ bypass: boolean }>(
        "select rolbypassrls as bypass from pg_roles where rolname = $1",
        [GROUP_ROLES.service],
      );
      if (r.rows[0] && !r.rows[0].bypass) {
        if (superuser) await q(`ALTER ROLE ${quoteIdent(GROUP_ROLES.service)} BYPASSRLS`);
        else
          opts.logger?.error(
            `role ${GROUP_ROLES.service} lacks BYPASSRLS: requests with the Supabase service key respect RLS instead of bypassing it. Run as superuser: ALTER ROLE ${GROUP_ROLES.service} BYPASSRLS`,
          );
      }
    }

    await ensureRole(names.owner, "NOLOGIN");
    await ensureRole(names.api, "LOGIN NOINHERIT", deriveRolePassword(opts.roleSecret, names.api));
    await ensureRole(names.auth, "LOGIN NOINHERIT", deriveRolePassword(opts.roleSecret, names.auth));
    const servicePw = deriveRolePassword(opts.roleSecret, names.service);
    if (superuser) await ensureRole(names.service, "LOGIN INHERIT BYPASSRLS", servicePw);
    else {
      await ensureRole(names.service, "LOGIN INHERIT", servicePw);
      opts.logger?.warn(
        "bootstrap is not running as superuser: service role created without BYPASSRLS. Background jobs touching RLS tables need explicit policies.",
      );
    }

    // Read-only role for the admin database browser. BYPASSRLS so the platform admin sees all
    // rows of application tables; it only gets SELECT on application schemas (see syncInspectGrants).
    await ensureRole(
      names.inspect,
      superuser ? "LOGIN NOINHERIT BYPASSRLS" : "LOGIN NOINHERIT",
      deriveRolePassword(opts.roleSecret, names.inspect),
    );

    // Memberships. The api login can only *switch* to anon/authenticated (NOINHERIT).
    await q(
      `GRANT ${quoteIdent(GROUP_ROLES.anon)}, ${quoteIdent(GROUP_ROLES.authenticated)} TO ${quoteIdent(names.api)}`,
    );
    await q(`GRANT ${quoteIdent(GROUP_ROLES.service)} TO ${quoteIdent(names.service)}`);
    await q(
      `${opts.apiMayActAsService ? "GRANT" : "REVOKE"} ${quoteIdent(GROUP_ROLES.service)} ${opts.apiMayActAsService ? "TO" : "FROM"} ${quoteIdent(names.api)}`,
    );
    if (me !== names.owner) await q(`GRANT ${quoteIdent(names.owner)} TO ${quoteIdent(me)}`);

    // Database-level isolation: only our own login roles may connect.
    const dbi = quoteIdent(db);
    await q(`REVOKE ALL ON DATABASE ${dbi} FROM PUBLIC`);
    await q(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${dbi} TO ${quoteIdent(names.api)}, ${quoteIdent(names.auth)}, ${quoteIdent(names.service)}`,
    );
    await q(`GRANT CONNECT ON DATABASE ${dbi} TO ${quoteIdent(names.inspect)}`);
    await q(`GRANT CONNECT, CREATE ON DATABASE ${dbi} TO ${quoteIdent(names.owner)}`);
    await q(`ALTER DATABASE ${dbi} OWNER TO ${quoteIdent(names.owner)}`).catch((err: Error) => {
      opts.logger?.warn(
        { err: err.message },
        "could not transfer database ownership (requires superuser or current owner)",
      );
    });

    // Schemas.
    await q(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await q(`ALTER SCHEMA public OWNER TO ${quoteIdent(names.owner)}`).catch(() => undefined);
    await q(`CREATE SCHEMA IF NOT EXISTS lorz_meta AUTHORIZATION ${quoteIdent(names.owner)}`);
    await q(`CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION ${quoteIdent(names.service)}`);

    // Functions are executable by PUBLIC by default in PostgreSQL. We revoke that so
    // nothing is callable unless a migration grants it explicitly.
    await q(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(names.owner)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`,
    );

    // Runtime safety defaults for the login roles.
    for (const r of [names.api, names.auth]) {
      await q(`ALTER ROLE ${quoteIdent(r)} SET statement_timeout = '15s'`);
      await q(`ALTER ROLE ${quoteIdent(r)} SET idle_in_transaction_session_timeout = '30s'`);
    }
    await q(`ALTER ROLE ${quoteIdent(names.auth)} SET search_path = auth`);
    await q(`ALTER ROLE ${quoteIdent(names.inspect)} SET default_transaction_read_only = on`);
    await q(`ALTER ROLE ${quoteIdent(names.inspect)} SET statement_timeout = '10s'`);
    await q(`ALTER ROLE ${quoteIdent(names.inspect)} SET idle_in_transaction_session_timeout = '15s'`);
    await q(`ALTER ROLE ${quoteIdent(names.inspect)} SET work_mem = '16MB'`);
    opts.logger?.info({ prefix: opts.prefix, database: db }, "database bootstrap complete");
  } finally {
    await client.end();
  }
}
