import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LorzError, sha256Hex } from "@lorzobase/core";
import { type Pools, withServiceTransaction } from "@lorzobase/database";
import { defineFunction, type FunctionDefinition } from "@lorzobase/functions";
import { z } from "zod";

export const managedFunctionName = z.string().regex(/^[a-z][a-z0-9-]{1,50}$/);
const event = z.enum([
  "user.created",
  "user.deleted",
  "tenant.created",
  "tenant.member.added",
  "tenant.member.removed",
  "tenant.ownership.transferred",
]);
const cron = z.string().refine((value) => {
  const bounds = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  const fields = value.trim().split(/\s+/);
  return (
    fields.length === 5 &&
    fields.every((field, i) => {
      const [min, max] = bounds[i] ?? [0, 0];
      return (
        field === "*" ||
        (/^\d{1,2}$/.test(field) && Number(field) >= min && Number(field) <= max) ||
        (/^\*\/\d{1,2}$/.test(field) && Number(field.slice(2)) >= 1 && Number(field.slice(2)) <= max)
      );
    })
  );
}, "use five UTC cron fields containing *, */n or one number");
const common = {
  name: managedFunctionName,
  source: z.string().min(1).max(65536),
  description: z.string().max(500).default(""),
  timeoutMs: z.number().int().min(1000).max(10000).default(5000),
};
export const managedFunctionSpec = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("native"),
    auth: z.enum(["user", "tenant", "admin", "internal", "public", "webhook"]),
    methods: z
      .array(z.enum(["GET", "POST"]))
      .min(1)
      .max(2)
      .default(["POST"]),
    cron: cron.optional(),
    events: z.array(event).max(6).default([]),
    webhook: z
      .strictObject({
        secret: z.string().regex(/^[A-Z][A-Z0-9_]{0,62}$/),
        header: z.string().regex(/^[a-z0-9-]{1,80}$/),
      })
      .optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("edge"), verifyJwt: z.boolean().default(true) }),
]);
export type ManagedFunctionSpec = z.infer<typeof managedFunctionSpec>;
type Version = { name: string; version: number; checksum: string; spec: ManagedFunctionSpec };
const MAX = 262144;

// The initial Deno module graph contains ONLY this fixed runner. Reviewed source is
// passed over stdin at runtime, not imported as a module or interpolated in this file.
// Deno's default permission boundary applies to runtime evaluation. It is not an OS
// sandbox; operators must not enable this feature for adversarial multi-tenant code.
const RUNNER = [
  "const job=JSON.parse(await new Response(Deno.stdin.readable).text());",
  "const emit=(value)=>console.log(JSON.stringify(value));",
  'if(job.kind==="native"){',
  ' const compile=new Function("return ("+job.source+"\\n);");',
  ' if(job.mode==="check"){emit({ok:true});Deno.exit(0);}',
  ' const handler=compile();if(typeof handler!=="function")throw Error("handler required");',
  " emit({output:await handler(job.input)??null});",
  "}else{",
  ' const compile=new Function("Deno",job.source);',
  ' if(job.mode==="check"){emit({ok:true});Deno.exit(0);}',
  ' let handler;const facade=Object.freeze({serve:(a,b)=>{if(handler)throw Error("one handler");handler=typeof a==="function"?a:typeof b==="function"?b:a?.handler;}});',
  ' compile(facade);if(typeof handler!=="function")throw Error("Deno.serve handler required");',
  ' const r=job.input;const request=new Request(r.url,{method:r.method,headers:r.headers,...(["GET","HEAD"].includes(r.method)?{}:{body:r.body})});',
  ' const response=await handler(request);if(!(response instanceof Response))throw Error("Response required");',
  ' emit({status:response.status,contentType:response.headers.get("content-type")??"text/plain",body:await response.text()});',
  "}",
].join("\n");

export class ManagedFunctions {
  private running = 0;
  private reserved = new Set<string>();
  constructor(
    private readonly pools: Pools,
    private readonly denoPath: string,
    private readonly hasJobs: boolean,
    private readonly nativeEnabled: boolean,
    private readonly edgeEnabled: boolean,
  ) {}

  reserve(names: Iterable<string>) {
    for (const name of names) this.reserved.add(name);
  }

  private async run(spec: ManagedFunctionSpec, mode: "check" | "invoke", input: unknown) {
    if (this.running >= 2) throw new LorzError("RATE_LIMITED", "managed function capacity exhausted");
    const payload = JSON.stringify({ kind: spec.kind, source: spec.source, mode, input });
    if (Buffer.byteLength(payload) > MAX)
      throw new LorzError("PAYLOAD_TOO_LARGE", "managed function input too large");
    this.running++;
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), "lorz-managed-"));
      const file = join(dir, "runner.js");
      await writeFile(file, RUNNER, { mode: 0o600 });
      const result = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          this.denoPath,
          [
            "run",
            "--no-config",
            "--no-lock",
            "--no-remote",
            "--no-npm",
            "--no-prompt",
            "--deny-read",
            "--deny-write",
            "--deny-net",
            "--deny-env",
            "--deny-run",
            "--deny-ffi",
            "--deny-sys",
            "--deny-import",
            "--v8-flags=--max-old-space-size=64",
            file,
          ],
          {
            cwd: dir,
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              HOME: dir,
              DENO_DIR: dir,
              DENO_NO_UPDATE_CHECK: "1",
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let output = "",
          size = 0;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, spec.timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX) child.kill("SIGKILL");
          else output += chunk.toString("utf8");
        });
        child.stderr.resume(); // Never return arbitrary source output or secret-containing stderr.
        child.stdin.on("error", () => undefined);
        child.on("error", () => {
          clearTimeout(timer);
          reject(new LorzError("SERVICE_UNAVAILABLE", "managed function runner unavailable"));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code !== 0 || size > MAX)
            reject(new LorzError("BAD_REQUEST", "managed function failed or exceeded its limits"));
          else resolve(output);
        });
        child.stdin.end(payload);
      });
      try {
        return JSON.parse(result) as unknown;
      } catch {
        throw new LorzError("BAD_REQUEST", "managed function must return one JSON result");
      }
    } finally {
      this.running--;
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }

  private normalize(raw: unknown) {
    const s = managedFunctionSpec.parse(raw);
    if (this.reserved.has(s.name)) throw new LorzError("CONFLICT", "name reserved by a trusted function");
    if (s.kind === "native") {
      if (!this.nativeEnabled) throw new LorzError("MODULE_DISABLED", "functions module disabled");
      if (s.cron && !this.hasJobs) throw new LorzError("MODULE_DISABLED", "cron requires jobs module");
      if ((s.auth === "webhook") !== Boolean(s.webhook))
        throw new LorzError("VALIDATION_FAILED", "webhook configuration required only for webhook auth");
    } else if (!this.edgeEnabled) throw new LorzError("MODULE_DISABLED", "supabase-db module disabled");
    return s;
  }

  async list() {
    return (
      await this.pools
        .get("service")
        .query(
          "select v.name,v.version,v.checksum,v.spec-'source' as config,v.created_at,a.enabled and a.version=v.version as active from lorz.mcp_function_versions v left join lorz.mcp_function_active a on a.name=v.name order by v.name,v.version desc limit 200",
        )
    ).rows;
  }

  async get(name: string, version: number): Promise<Version> {
    const row = (
      await this.pools
        .get("service")
        .query<Version>(
          "select name,version,checksum,spec from lorz.mcp_function_versions where name=$1 and version=$2",
          [name, version],
        )
    ).rows[0];
    if (!row) throw new LorzError("NOT_FOUND", "function version not found");
    return { ...row, spec: managedFunctionSpec.parse(row.spec) };
  }

  async stage(raw: unknown, actor: string, token: string) {
    const spec = this.normalize(raw);
    const checked = z.object({ ok: z.literal(true) }).parse(await this.run(spec, "check", null));
    if (!checked.ok) throw new LorzError("VALIDATION_FAILED", "invalid source");
    const checksum = sha256Hex(JSON.stringify(spec));
    return withServiceTransaction(this.pools.get("service"), async (db) => {
      await db.query("select pg_advisory_xact_lock($1)", [0x4c6f727d]);
      const prev = (
        await db.query<{ version: number; checksum: string; kind: string }>(
          "select version,checksum,spec->>'kind' as kind from lorz.mcp_function_versions where name=$1 order by version desc limit 1",
          [spec.name],
        )
      ).rows[0];
      if (prev && prev.kind !== spec.kind) throw new LorzError("CONFLICT", "function kind cannot change");
      if (prev?.checksum === checksum)
        return { name: spec.name, version: prev.version, checksum, staged: true };
      const version = (prev?.version ?? 0) + 1;
      await db.query(
        "insert into lorz.mcp_function_versions(name,version,spec,checksum,created_by,token_id) values($1,$2,$3,$4,$5,$6)",
        [spec.name, version, JSON.stringify(spec), checksum, actor, token],
      );
      return { name: spec.name, version, checksum, staged: true };
    });
  }

  async activate(
    name: string,
    version: number,
    checksum: string,
    expectedActiveVersion: number,
    enabled: boolean,
  ) {
    const row = await this.get(name, version);
    const spec = this.normalize(row.spec);
    if (row.checksum !== checksum || sha256Hex(JSON.stringify(spec)) !== checksum)
      throw new LorzError("CONFLICT", "function checksum mismatch");
    return withServiceTransaction(this.pools.get("service"), async (db) => {
      await db.query("select pg_advisory_xact_lock($1)", [0x4c6f727d]);
      const active = (
        await db.query<{ version: number }>("select version from lorz.mcp_function_active where name=$1", [
          name,
        ])
      ).rows[0];
      if ((active?.version ?? 0) !== expectedActiveVersion)
        throw new LorzError("CONFLICT", "active function version changed");
      await db.query(
        "insert into lorz.mcp_function_active(name,version,enabled) values($1,$2,$3) on conflict(name) do update set version=excluded.version,enabled=excluded.enabled,updated_at=now()",
        [name, version, enabled],
      );
      return { name, version, enabled, restartRequired: spec.kind === "native" };
    });
  }

  async active(name: string) {
    const row = (
      await this.pools
        .get("service")
        .query<Version & { enabled: boolean }>(
          "select v.name,v.version,v.spec,v.checksum,a.enabled from lorz.mcp_function_active a join lorz.mcp_function_versions v on v.name=a.name and v.version=a.version where a.name=$1",
          [name],
        )
    ).rows[0];
    return row ? { ...row, spec: managedFunctionSpec.parse(row.spec) } : null;
  }

  async nativeDefinitions(): Promise<FunctionDefinition[]> {
    const rows = (
      await this.pools
        .get("service")
        .query<{ name: string }>("select name from lorz.mcp_function_active where enabled order by name")
    ).rows;
    const definitions: FunctionDefinition[] = [];
    for (const { name } of rows) {
      const row = await this.active(name);
      if (!row?.enabled || row.spec.kind !== "native") continue;
      const s = this.normalize(row.spec);
      if (s.kind !== "native") continue;
      const d = defineFunction({
        name,
        description: s.description,
        auth: s.auth,
        methods: s.methods,
        timeoutMs: s.timeoutMs + 1000,
        ...(s.cron ? { cron: s.cron } : {}),
        events: s.events,
        ...(s.webhook ? { webhook: s.webhook, secrets: [s.webhook.secret] } : {}),
        handler: async (ctx) => {
          const current = await this.active(name);
          if (!current?.enabled || current.version !== row.version)
            throw new LorzError("SERVICE_UNAVAILABLE", "managed native version changed; restart required");
          const result = z
            .object({ output: z.unknown() })
            .parse(
              await this.invoke(row, {
                input: ctx.input,
                tenantId: ctx.tenantId,
                trigger: ctx.trigger,
                principalType: ctx.principal.type,
              }),
            );
          return result.output;
        },
      });
      definitions.push(d);
    }
    return definitions;
  }

  async invoke(row: Version, input: unknown) {
    const started = Date.now();
    let status: "ok" | "error" = "error";
    try {
      const result = await this.run(row.spec, "invoke", input);
      status = "ok";
      return result;
    } finally {
      await this.pools
        .get("service")
        .query("insert into lorz.mcp_function_runs(name,version,status,duration_ms) values($1,$2,$3,$4)", [
          row.name,
          row.version,
          status,
          Date.now() - started,
        ])
        .catch(() => undefined);
    }
  }

  async logs(name: string) {
    return (
      await this.pools
        .get("service")
        .query(
          "select name,version,status,duration_ms,created_at from lorz.mcp_function_runs where name=$1 order by id desc limit 100",
          [name],
        )
    ).rows;
  }

  async edgeResponse(row: Version, input: unknown) {
    if (row.spec.kind !== "edge") throw new LorzError("BAD_REQUEST", "not an edge function");
    const response = z
      .object({
        status: z.number().int().min(200).max(599),
        contentType: z.string().max(200),
        body: z.string().max(MAX),
      })
      .parse(await this.invoke(row, input));
    const contentType = /^application\/(?:[a-z0-9.+-]+\+)?json(?:;|$)/i.test(response.contentType)
      ? "application/json"
      : "text/plain; charset=utf-8";
    return { ...response, contentType };
  }
}
