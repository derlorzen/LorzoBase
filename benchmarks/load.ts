/**
 * Load test against a running LorzoBase instance (started with
 * LORZ_DATA_API_CONFIG=benchmarks/data-api.bench.json after `bench:seed`).
 *
 *   BENCH_URL=http://localhost:3000 BENCH_PID=<server pid> BENCH_DATABASE_URL=... \
 *   pnpm bench:load -- --connections 10,100,1000 --duration 8 --repeat 3 --label "1M rows"
 *
 * Every request uses another tenant's API key. Each cell is measured `--repeat` times after a
 * short warm-up; the table shows the run with the median throughput and the range of all runs.
 * Rows written by the insert scenario stay in the table: run it separately, after the reads.
 * Before measuring, one response per scenario is checked, so an empty or wrong result cannot
 * produce a good number.
 */
import { appendFileSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import autocannon from "autocannon";
import pg from "pg";

const { values } = parseArgs({
  // `pnpm bench:load -- --x` passes the separator on.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    connections: { type: "string", default: "10,100" },
    duration: { type: "string", default: "8" },
    warmup: { type: "string", default: "2" },
    repeat: { type: "string", default: "3" },
    scenarios: { type: "string", default: "" },
    label: { type: "string", default: "" },
    json: { type: "string", default: "" },
  },
});
const base = process.env.BENCH_URL ?? "http://localhost:3000";
const pid = process.env.BENCH_PID;
const here = new URL(".", import.meta.url).pathname;
const keysFile = process.env.BENCH_KEYS ?? join(here, "results/keys.json");
const keys = JSON.parse(readFileSync(keysFile, "utf8")) as { tenantId: string; key: string }[];
const db = process.env.BENCH_DATABASE_URL
  ? new pg.Client({ connectionString: process.env.BENCH_DATABASE_URL })
  : null;
await db?.connect();

const ready = await fetch(`${base}/health/ready`).catch(() => null);
if (!ready?.ok) throw new Error(`server at ${base} is not ready`);

const ITEMS = "/api/v1/data/bench_items";
const LIST = `${ITEMS}?select=id,name,status,qty,created_at&order=created_at.desc&limit=50`;
const auth = (key: string) => ({ authorization: `Bearer ${key}` });

// Real cursors and ids: walk several pages per tenant, so paging starts at different depths.
const pages: { key: string; cursor: string; id: number }[] = [];
const sample = keys.filter((_, i) => i % Math.ceil(keys.length / 200) === 0);
for (let i = 0; i < sample.length; i += 10) {
  await Promise.all(
    sample.slice(i, i + 10).map(async ({ key }) => {
      let cursor = "";
      for (let page = 0; page < 5; page++) {
        const res = await fetch(`${base}${LIST}&cursor=${encodeURIComponent(cursor)}`, {
          headers: auth(key),
        });
        const rows = (await res.json()) as { id: number }[];
        const next = res.headers.get("x-next-cursor");
        if (!res.ok || !next || !rows[0]) throw new Error(`cannot walk pages: HTTP ${res.status}`);
        cursor = next;
        pages.push({ key, cursor, id: rows[0].id });
      }
    }),
  );
}
// Mix tenants: consecutive requests must not hit the same tenant.
pages.sort((a, b) => (a.id % 9973) - (b.id % 9973));

type Request = { key: string; path: string; method?: "POST"; body?: string };
const at = <T>(list: T[], n: number) => list[n % list.length] as T;
const all = [
  { name: "newest 50", rows: 50, request: (n: number): Request => ({ key: at(keys, n).key, path: LIST }) },
  {
    name: "next page (cursor)",
    rows: 50,
    request: (n: number): Request => {
      const p = at(pages, n);
      return { key: p.key, path: `${LIST}&cursor=${encodeURIComponent(p.cursor)}` };
    },
  },
  {
    name: "one row by id",
    rows: 1,
    request: (n: number): Request => {
      const p = at(pages, n);
      return { key: p.key, path: `${ITEMS}?select=id,name,status,qty,created_at&id=eq.${p.id}` };
    },
  },
  {
    name: "filtered, no range index",
    rows: 20,
    request: (n: number): Request => ({
      key: at(keys, n).key,
      path: `${ITEMS}?select=id,qty&status=eq.open&qty=gt.900&order=created_at.desc&limit=20`,
    }),
  },
  {
    name: "insert one row",
    rows: null,
    request: (n: number): Request => ({
      key: at(keys, n).key,
      path: ITEMS,
      method: "POST",
      body: JSON.stringify({ tenant_id: at(keys, n).tenantId, name: "bench", status: "open", qty: n % 1000 }),
    }),
  },
  { name: "health (baseline)", rows: null, request: (): Request => ({ key: "", path: "/health/live" }) },
];
const wanted = values.scenarios ? values.scenarios.split(",") : null;
const scenarios = all.filter((s) =>
  wanted ? wanted.some((w) => s.name.startsWith(w)) : !s.name.startsWith("insert"),
);
if (scenarios.length === 0) throw new Error("no scenario selected");

const headersOf = (r: Request) => ({
  ...(r.key ? auth(r.key) : {}),
  ...(r.body ? { "content-type": "application/json" } : {}),
});
for (const s of scenarios) {
  const r = s.request(0);
  const res = await fetch(base + r.path, {
    method: r.method ?? "GET",
    headers: headersOf(r),
    ...(r.body ? { body: r.body } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${s.name}: HTTP ${res.status} ${text.slice(0, 200)}`);
  const count = s.rows === null ? null : (JSON.parse(text) as unknown[]).length;
  if (count !== s.rows) throw new Error(`${s.name}: expected ${s.rows} rows, got ${count}`);
}

// CPU is computed from /proc deltas (ps %cpu is a lifetime average and would hide load peaks).
const CLK_TCK = 100;
function sampleProcess(): { rssMb: number; ticks: number; at: number } | null {
  if (!pid) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ") ?? [];
    const rssKb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
    return { rssMb: Math.round(rssKb / 1024), ticks: Number(stat[11]) + Number(stat[12]), at: Date.now() };
  } catch {
    return null;
  }
}

let counter = 0;
async function run(s: (typeof scenarios)[number], connections: number, duration: number) {
  let rssMb = 0;
  const first = sampleProcess();
  const timer = setInterval(() => {
    rssMb = Math.max(rssMb, sampleProcess()?.rssMb ?? 0);
  }, 500);
  const result = await autocannon({
    url: base,
    connections,
    duration,
    requests: [
      {
        setupRequest: (req) => {
          const r = s.request(counter++);
          return {
            ...req,
            method: r.method ?? "GET",
            path: r.path,
            headers: { ...(req.headers ?? {}), ...headersOf(r) },
            ...(r.body ? { body: r.body } : {}),
          };
        },
      },
    ],
  });
  clearInterval(timer);
  const last = sampleProcess();
  return {
    rps: Math.round(result.requests.average),
    p50: result.latency.p50,
    p99: result.latency.p99,
    errors: result.errors + result.timeouts,
    non2xx: result.non2xx,
    rssMb,
    cpu:
      first && last
        ? Math.round(((last.ticks - first.ticks) / CLK_TCK / ((last.at - first.at) / 1000)) * 100)
        : 0,
  };
}

const lines: string[] = [];
const print = (line: string) => {
  console.log(line);
  lines.push(line);
};
const pgVersion = db
  ? (await db.query<{ v: string }>("select current_setting('server_version') as v")).rows[0]?.v
  : "?";
print(
  `\n## ${new Date().toISOString()} ${values.label}\n\nHost: ${os.cpus().length} vCPU (${os.cpus()[0]?.model ?? "?"}), ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()}/${os.arch()}, Node ${process.version}, PostgreSQL ${pgVersion}. ${values.repeat} × ${values.duration} s per cell, median run.\n\nRSS before load: ${sampleProcess()?.rssMb ?? "–"} MB\n\n| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |\n|---|---|---|---|---|---|---|---|---|---|`,
);
const results: unknown[] = [];
for (const c of values.connections.split(",").map(Number)) {
  // Rounds alternate between the scenarios, so drift of a shared machine does not hit only one.
  const measured = scenarios.map((s) => ({ s, runs: [] as Awaited<ReturnType<typeof run>>[] }));
  for (const { s } of measured) await run(s, c, Number(values.warmup));
  for (let i = 0; i < Number(values.repeat); i++) {
    for (const m of measured) m.runs.push(await run(m.s, c, Number(values.duration)));
  }
  for (const { s, runs } of measured) {
    runs.sort((a, b) => a.rps - b.rps);
    const m = runs[Math.floor(runs.length / 2)] as (typeof runs)[number];
    // Errors of all runs count, not only those of the median run.
    const errors = runs.reduce((a, r) => a + r.errors, 0);
    const non2xx = runs.reduce((a, r) => a + r.non2xx, 0);
    const rss = Math.max(...runs.map((r) => r.rssMb));
    print(
      `| ${s.name} | ${c} | ${m.rps} | ${runs[0]?.rps}–${runs.at(-1)?.rps} | ${m.p50} | ${m.p99} | ${errors} | ${non2xx} | ${rss || "–"} | ${m.cpu || "–"} |`,
    );
    results.push({
      label: values.label,
      scenario: s.name,
      connections: c,
      ...m,
      errors,
      non2xx,
      rssMb: rss,
      runs,
    });
  }
}
await db?.end();
appendFileSync(join(here, "results/RESULTS.md"), `${lines.join("\n")}\n`);
if (values.json) appendFileSync(values.json, `${results.map((r) => JSON.stringify(r)).join("\n")}\n`);
