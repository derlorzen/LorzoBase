/**
 * Load test against a running LorzoBase instance (started with
 * LORZ_DATA_API_CONFIG=benchmarks/data-api.bench.json after `bench:seed`).
 *
 *   BENCH_URL=http://localhost:3000 BENCH_PID=<server pid> BENCH_DATABASE_URL=... \
 *   pnpm bench:load -- --connections 10,100,1000 --duration 20 --label "1M rows"
 *
 * Records latency percentiles, throughput, error rate, server RSS/CPU and database activity.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import autocannon from "autocannon";
import pg from "pg";

const { values } = parseArgs({
  options: {
    connections: { type: "string", default: "10,100" },
    duration: { type: "string", default: "20" },
    label: { type: "string", default: "" },
  },
});
const base = process.env.BENCH_URL ?? "http://localhost:3000";
const pid = process.env.BENCH_PID;
const here = new URL(".", import.meta.url).pathname;
const keys = JSON.parse(readFileSync(join(here, "results/keys.json"), "utf8")) as {
  tenantId: string;
  key: string;
}[];
const db = process.env.BENCH_DATABASE_URL
  ? new pg.Client({ connectionString: process.env.BENCH_DATABASE_URL })
  : null;
await db?.connect();

const scenarios = [
  {
    name: "list newest 50 (RLS, index)",
    path: "/api/v1/data/bench_items?select=id,name,status,qty,created_at&order=created_at.desc&limit=50",
  },
  {
    name: "filtered (status+qty)",
    path: "/api/v1/data/bench_items?select=id,qty&status=eq.open&qty=gt.900&order=created_at.desc&limit=20",
  },
  {
    name: "keyset page 2",
    path: "/api/v1/data/bench_items?select=id&order=created_at.desc&limit=100&cursor=",
  },
  { name: "health (baseline)", path: "/health/live" },
];

// CPU is computed from /proc deltas (ps %cpu is a lifetime average and would hide load peaks).
const CLK_TCK = 100;
let lastCpu: { ticks: number; at: number } | null = null;
function sampleProcess(): { rssMb: number; cpu: number } | null {
  if (!pid) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ") ?? [];
    const ticks = Number(stat[11]) + Number(stat[12]);
    const rssKb = Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString().trim());
    const now = Date.now();
    const cpu = lastCpu ? ((ticks - lastCpu.ticks) / CLK_TCK / ((now - lastCpu.at) / 1000)) * 100 : 0;
    lastCpu = { ticks, at: now };
    return { rssMb: Math.round(rssKb / 1024), cpu: Math.round(cpu) };
  } catch {
    return null;
  }
}
async function dbStats() {
  if (!db) return null;
  const { rows } = await db.query<{ xact: string; backends: number; blks_hit: string; blks_read: string }>(
    "select xact_commit + xact_rollback as xact, numbackends as backends, blks_hit, blks_read from pg_stat_database where datname = current_database()",
  );
  return rows[0] ?? null;
}

const ready = await fetch(`${base}/health/ready`).catch(() => null);
if (!ready?.ok) throw new Error(`server at ${base} is not ready`);

const lines: string[] = [];
const header = `\n## ${new Date().toISOString()} ${values.label}\n\nHost: ${os.cpus().length} vCPU (${os.cpus()[0]?.model ?? "?"}), ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()}/${os.arch()}, Node ${process.version}\n\nIdle before load: ${JSON.stringify(sampleProcess())}\n\n| Scenario | Conn. | Req/s | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | Avg CPU % | DB xact/s | DB backends |\n|---|---|---|---|---|---|---|---|---|---|---|`;
console.log(header);
lines.push(header);

for (const c of values.connections.split(",").map(Number)) {
  for (const s of scenarios) {
    let rr = 0;
    const samples: { rssMb: number; cpu: number }[] = [];
    const timer = setInterval(() => {
      const p = sampleProcess();
      if (p) samples.push(p);
    }, 1000);
    const before = await dbStats();
    const started = Date.now();
    const result = await autocannon({
      url: base + s.path,
      connections: c,
      duration: Number(values.duration),
      requests: [
        {
          setupRequest: (req) => {
            const k = keys[rr++ % keys.length] as { key: string };
            return { ...req, headers: { ...(req.headers ?? {}), authorization: `Bearer ${k.key}` } };
          },
        },
      ],
    });
    clearInterval(timer);
    const after = await dbStats();
    const secs = (Date.now() - started) / 1000;
    const row = `| ${s.name} | ${c} | ${Math.round(result.requests.average)} | ${result.latency.p50} | ${result.latency.p99} | ${result.errors + result.timeouts} | ${result.non2xx} | ${samples.length ? Math.max(...samples.map((x) => x.rssMb)) : "–"} | ${samples.length ? (samples.reduce((a, x) => a + x.cpu, 0) / samples.length).toFixed(0) : "–"} | ${before && after ? Math.round((Number(after.xact) - Number(before.xact)) / secs) : "–"} | ${after?.backends ?? "–"} |`;
    console.log(row);
    lines.push(row);
  }
}
await db?.end();
appendFileSync(join(here, "results/RESULTS.md"), `${lines.join("\n")}\n`);
