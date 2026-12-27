/**
 * Seeds a LorzoBase database with a realistic multi-tenant workload table.
 *
 *   BENCH_DATABASE_URL=postgres://postgres:...@host/db BENCH_ROLE_PREFIX=lorzobase \
 *   pnpm bench:seed -- --rows 1000000 --tenants 200
 *
 * The database must already be bootstrapped and migrated (start LorzoBase once).
 * Writes benchmarks/results/keys.json (API keys, gitignored; other path: BENCH_KEYS) and benchmarks/data-api.bench.json.
 */
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";

const { values } = parseArgs({
  // `pnpm bench:seed -- --x` passes the separator on.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    rows: { type: "string", default: "100000" },
    tenants: { type: "string", default: "100" },
    batch: { type: "string", default: "250000" },
  },
});
const rows = Number(values.rows);
const tenants = Number(values.tenants);
const batch = Number(values.batch);
const url = process.env.BENCH_DATABASE_URL;
const prefix = process.env.BENCH_ROLE_PREFIX;
if (!url || !prefix) throw new Error("BENCH_DATABASE_URL and BENCH_ROLE_PREFIX are required");

const db = new pg.Client({ connectionString: url });
await db.connect();
const t0 = Date.now();
await db.query(`set role ${prefix}_owner`);
await db.query(`
  drop schema if exists bench cascade;
  create schema bench;
  grant usage on schema bench to authenticated, service_role;
  create table bench.items (
    id bigint generated always as identity,
    tenant_id uuid not null references lorz.tenants(id) on delete cascade,
    name text not null,
    status text not null check (status in ('open','done','archived')),
    qty integer not null,
    created_at timestamptz not null default now(),
    primary key (id)
  );
  alter table bench.items enable row level security;
  create policy items_tenant on bench.items for all to authenticated
    using (tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])))
    with check (tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])));
  grant select, insert, update, delete on bench.items to authenticated;
`);
await db.query("reset role");

// Fixture tenants owned by one bench user; one API key per tenant.
const owner = (
  await db.query<{ id: string }>(
    `insert into auth.users (name, email, "emailVerified") values ('bench', 'bench-' || gen_random_uuid() || '@example.com', true) returning id`,
  )
).rows[0]?.id;
const keys: { tenantId: string; key: string }[] = [];
for (let i = 0; i < tenants; i++) {
  const t = (
    await db.query<{ id: string }>(
      "insert into lorz.tenants (name, slug, owner_user_id) values ($1, $2, $3) returning id",
      [`Bench ${i}`, `bench-${i}-${randomBytes(3).toString("hex")}`, owner],
    )
  ).rows[0]?.id as string;
  const key = `lorz_sk_${randomBytes(32).toString("base64url")}`;
  await db.query(
    "insert into lorz.api_keys (tenant_id, name, prefix, key_hash, permissions) values ($1, 'bench', $2, $3, '{data.read,data.write}')",
    [t, key.slice(0, 16), createHash("sha256").update(key).digest("hex")],
  );
  keys.push({ tenantId: t, key });
}
const tenantIds = keys.map((k) => k.tenantId);

for (let done = 0; done < rows; done += batch) {
  const n = Math.min(batch, rows - done);
  // Status and qty come from a hash: derived from g directly they would depend on the tenant.
  await db.query(
    `insert into bench.items (tenant_id, name, status, qty, created_at)
     select ($1::uuid[])[1 + (g % cardinality($1::uuid[]))],
            'item ' || g,
            (array['open','done','archived'])[1 + abs(hashint8(g) % 3)],
            abs(hashint8(g + 1000000007) % 1000),
            now() - make_interval(secs => g)
     from generate_series($2::bigint, $3::bigint) g`,
    [tenantIds, done + 1, done + n],
  );
  process.stdout.write(`\rinserted ${done + n}/${rows}`);
}
console.log();
// Composite index matching the dominant access pattern (tenant + newest first).
await db.query(`set role ${prefix}_owner`);
await db.query("create index items_tenant_created_idx on bench.items (tenant_id, created_at desc, id desc)");
await db.query("create index items_tenant_status_idx on bench.items (tenant_id, status)");
await db.query("reset role");
await db.query("vacuum (analyze) bench.items");
const size = (
  await db.query<{ s: string }>("select pg_size_pretty(pg_total_relation_size('bench.items')) as s")
).rows[0]?.s;
await db.end();

const here = new URL(".", import.meta.url).pathname;
writeFileSync(process.env.BENCH_KEYS ?? join(here, "results/keys.json"), JSON.stringify(keys));
writeFileSync(
  join(here, "data-api.bench.json"),
  `${JSON.stringify({ tables: [{ schema: "bench", table: "items", name: "bench_items", operations: ["select", "insert", "update", "delete"], tenantColumn: "tenant_id", writableColumns: ["tenant_id", "name", "status", "qty"] }] }, null, 2)}\n`,
);
console.log(
  `seeded ${rows} rows across ${tenants} tenants in ${((Date.now() - t0) / 1000).toFixed(1)}s (table size ${size})`,
);
