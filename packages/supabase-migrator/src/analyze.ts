import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type pg from "pg";
import { hasRelation } from "./source";

export type Category = "auto" | "adapter" | "manual" | "unsupported";

export interface Finding {
  area: string;
  item: string;
  category: Category;
  detail: string;
}

export interface AnalysisReport {
  generatedAt: string;
  source: { version: string; database: string; sizeBytes: number };
  findings: Finding[];
  summary: Record<Category, number>;
}

const EXTENSIONS: Record<string, [Category, string]> = {
  plpgsql: ["auto", "built-in"],
  pgcrypto: ["auto", "available in LorzoBase"],
  "uuid-ossp": ["auto", "available in LorzoBase"],
  pg_stat_statements: ["auto", "optional, monitoring only"],
  pg_trgm: ["auto", "standard contrib extension"],
  citext: ["auto", "standard contrib extension"],
  vector: ["manual", "install pgvector on the target PostgreSQL"],
  pg_cron: [
    "adapter",
    "module supabase-db: cron.schedule & jobs run unchanged (supabase:cron copies the jobs)",
  ],
  pg_net: ["adapter", "module supabase-db: net.http_* runs unchanged (sent by the LorzoBase worker)"],
  supabase_vault: [
    "adapter",
    "module supabase-db: vault.secrets / decrypted_secrets with the same ids (supabase:secrets)",
  ],
  pgsodium: ["adapter", "replaced by LorzoBase secrets"],
  pg_graphql: ["unsupported", "no GraphQL endpoint in LorzoBase"],
  pg_jsonschema: ["manual", "install on target or replace with CHECK constraints"],
  postgis: ["manual", "install PostGIS on the target PostgreSQL"],
  wrappers: ["unsupported", "foreign data wrappers are not provided"],
};

/** Columns of Supabase's auth.users that LorzoBase provides (module supabase-db, migration 0001). */
const SUPABASE_USER_COLUMNS = new Set([
  "id",
  "email",
  "phone",
  "raw_user_meta_data",
  "raw_app_meta_data",
  "created_at",
  "updated_at",
  "email_confirmed_at",
  "phone_confirmed_at",
  "confirmed_at",
  "last_sign_in_at",
  "banned_until",
  "deleted_at",
  "is_anonymous",
  "is_sso_user",
  "aud",
]);

const SUPABASE_SCHEMAS = new Set([
  "auth",
  "storage",
  "realtime",
  "supabase_functions",
  "supabase_migrations",
  "extensions",
  "graphql",
  "graphql_public",
  "vault",
  "pgsodium",
  "pgsodium_masks",
  "net",
  "cron",
  "pgbouncer",
  "_realtime",
  "_analytics",
  "information_schema",
  "pg_catalog",
  "pg_toast",
]);

/** Schemas created by the application (everything Supabase or PostgreSQL does not provide). */
export async function applicationSchemas(db: pg.ClientBase): Promise<string[]> {
  const { rows } = await db.query<{ s: string }>(
    `select n.nspname as s from pg_namespace n
     where n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'
       and not exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass and d.objid = n.oid and d.deptype = 'e')
     order by 1`,
  );
  return rows.map((r) => r.s).filter((s) => !SUPABASE_SCHEMAS.has(s));
}

export interface AnalyzeOptions {
  /** Frontend sources to scan for supabase-js usage. */
  srcDir?: string;
  /** supabase/functions directory (edge functions). */
  functionsDir?: string;
}

export async function analyze(db: pg.ClientBase, opts: AnalyzeOptions = {}): Promise<AnalysisReport> {
  const f: Finding[] = [];
  const add = (area: string, item: string, category: Category, detail: string) =>
    f.push({ area, item, category, detail });
  const q = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await db.query<T>(sql, params)).rows;

  const meta = (
    await q<{ v: string; d: string; s: string }>(
      "select current_setting('server_version') as v, current_database() as d, pg_database_size(current_database())::text as s",
    )
  )[0] as { v: string; d: string; s: string };

  // --- application schemas & tables ---------------------------------------------
  const schemas = await applicationSchemas(db);
  const tables = await q<{
    schema: string;
    name: string;
    rows: string;
    rls: boolean;
    policies: number;
    kind: string;
  }>(
    `select n.nspname as schema, c.relname as name, greatest(c.reltuples, 0)::bigint::text as rows, c.relrowsecurity as rls,
            (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies, c.relkind::text as kind
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = any($1) and c.relkind in ('r','p','v','m') order by 1, 2`,
    [schemas],
  );
  const base = tables.filter((t) => t.kind === "r" || t.kind === "p");
  const noRls = base.filter((t) => !t.rls);
  add(
    "schema",
    `${base.length} tables in ${schemas.join(", ")}`,
    "auto",
    "migrated as project migrations (owner role)",
  );
  for (const t of noRls) {
    const grants = await q<{ g: boolean }>(
      "select has_table_privilege('anon', $1, 'select') or has_table_privilege('authenticated', $1, 'select') as g",
      [`"${t.schema}"."${t.name}"`],
    );
    add(
      "security",
      `${t.schema}.${t.name} without RLS`,
      grants[0]?.g ? "manual" : "auto",
      grants[0]?.g
        ? "readable by anon/authenticated without RLS – review before exposing"
        : "no client grants, only server-side access",
    );
  }
  const views = tables.filter((t) => t.kind === "v" || t.kind === "m");
  if (views.length)
    add("schema", `${views.length} views / materialized views`, "auto", "recreated by the schema migration");

  // --- functions ---------------------------------------------------------------------
  const fns = await q<{
    total: number;
    definer: number;
    no_path: number;
    exec_auth: number;
    exec_anon: number;
  }>(
    `select count(*)::int as total, count(*) filter (where p.prosecdef)::int as definer,
            count(*) filter (where p.prosecdef and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%'))::int as no_path,
            count(*) filter (where has_function_privilege('authenticated', p.oid, 'execute'))::int as exec_auth,
            count(*) filter (where has_function_privilege('anon', p.oid, 'execute'))::int as exec_anon
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any($1) and p.prokind in ('f','p')
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
    [schemas],
  );
  const fn = fns[0] as {
    total: number;
    definer: number;
    no_path: number;
    exec_auth: number;
    exec_anon: number;
  };
  add(
    "functions",
    `${fn.total} functions (${fn.definer} SECURITY DEFINER)`,
    "auto",
    "recreated by the schema migration",
  );
  add(
    "security",
    `${fn.exec_auth} functions executable by authenticated, ${fn.exec_anon} by anon`,
    "adapter",
    "LorzoBase grants nothing by default: supabase:grants generates explicit grants; expose RPCs via data-api.json",
  );
  if (fn.no_path > 0) {
    add(
      "security",
      `${fn.no_path} SECURITY DEFINER functions without fixed search_path`,
      "manual",
      "set search_path before migrating (privilege escalation risk)",
    );
  }
  const deps = await q<{ dep: string; n: number; names: string }>(
    `select d.dep, count(*)::int as n, string_agg(format('%I.%I', n.nspname, p.proname), ', ' order by n.nspname, p.proname) as names
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
       lateral (select unnest(array['auth.uid','auth.jwt','auth.users','storage.','vault.','net.http','cron.','realtime.']) as dep) d
     where n.nspname = any($1) and not exists (select 1 from pg_depend x where x.objid = p.oid and x.deptype = 'e') and p.prosrc like '%' || d.dep || '%' group by d.dep order by 1`,
    [schemas],
  );
  const depCat: Record<string, [Category, string]> = {
    "auth.uid": ["auto", "provided by LorzoBase (supabase-compat)"],
    "auth.jwt": [
      "auto",
      "provided; claims contain sub, role, email, session_id, is_anonymous (no app_metadata)",
    ],
    "auth.users": [
      "auto",
      "auth.users exists with the same ids; the opt-in module supabase-db adds the Supabase columns (raw_user_meta_data, raw_app_meta_data, email_confirmed_at, last_sign_in_at, phone, …)",
    ],
    "storage.": [
      "manual",
      "SQL that reads or writes storage.objects directly sees only the mirror rows of policy buckets (module supabase-db) – check these functions",
    ],
    "vault.": [
      "adapter",
      "module supabase-db: Vault SQL runs unchanged (without the module: stubs that raise until ported)",
    ],
    "net.http": [
      "adapter",
      "module supabase-db: net.http_* runs unchanged (without the module: stubs that raise until ported)",
    ],
    "cron.": [
      "adapter",
      "module supabase-db: cron.schedule runs unchanged (without the module: jobs are only recorded)",
    ],
    "realtime.": [
      "manual",
      "Supabase's realtime schema (e.g. realtime.messages policies) is not replicated – check these functions",
    ],
  };
  for (const d of deps) {
    const [cat, detail] = depCat[d.dep] ?? ["manual", ""];
    const list = cat === "auto" ? "" : ` – ${d.names.length > 400 ? `${d.names.slice(0, 400)}…` : d.names}`;
    add("functions", `${d.n} functions reference ${d.dep}`, cat, `${detail}${list}`);
  }

  // Columns holding vault secret ids point to nothing after the move (secrets get names in LorzoBase).
  for (const c of await q<{ col: string }>(
    `select format('%I.%I.%I', n.nspname, c.relname, a.attname) as col
     from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = any($1) and c.relkind in ('r','p') and a.attnum > 0 and not a.attisdropped
       and a.atttypid = 'uuid'::regtype and a.attname ~ '(^|_)(vault_)?secret(_id)?$' order by 1`,
    [schemas],
  ))
    add(
      "secrets",
      `${c.col} holds vault secret ids`,
      "adapter",
      "module supabase-db: supabase:secrets keeps the Vault ids (without the module: reference LorzoBase secrets by name)",
    );

  // Rows the source user cannot see are neither copied nor verified.
  const hidden = await q<{ n: number }>(
    `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = any($1) and c.relkind in ('r','p') and c.relrowsecurity
       and not ((select rolsuper or rolbypassrls from pg_roles where rolname = current_user)
                or (pg_has_role(current_user, c.relowner, 'USAGE') and not c.relforcerowsecurity))`,
    [schemas],
  );
  if (hidden[0]?.n)
    add(
      "source",
      `${hidden[0].n} tables with RLS are not fully visible to this connection`,
      "manual",
      "connect as postgres (or a role with BYPASSRLS) – supabase:data refuses these tables",
    );

  // --- triggers / extensions ----------------------------------------------------------------
  const trg = await q<{ n: number }>(
    `select count(*)::int as n from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal and n.nspname = any($1)`,
    [schemas],
  );
  add("schema", `${trg[0]?.n ?? 0} triggers`, "auto", "recreated by the schema migration");
  for (const e of await q<{ name: string; version: string }>(
    "select extname as name, extversion as version from pg_extension order by 1",
  )) {
    const [cat, detail] = EXTENSIONS[e.name] ?? ["manual", "check availability on the target"];
    add("extensions", `${e.name} ${e.version}`, cat, detail);
  }

  // --- cron -------------------------------------------------------------------------------------
  if (await hasRelation(db, "cron.job")) {
    for (const j of await q<{ jobname: string; schedule: string; command: string }>(
      "select jobname, schedule, command from cron.job order by jobname",
    )) {
      const usesNet = /net\.http/.test(j.command);
      add(
        "cron",
        `${j.jobname} (${j.schedule})`,
        "adapter",
        usesNet
          ? "module supabase-db: runs unchanged; calls to the former project URL go to LorzoBase (SUPABASE_PROJECT_URL)"
          : `module supabase-db: runs unchanged: ${j.command.replace(/\s+/g, " ").slice(0, 100)}`,
      );
    }
  }

  // --- vault -------------------------------------------------------------------------------------
  if (await hasRelation(db, "vault.secrets")) {
    const n = (await q<{ n: number }>("select count(*)::int as n from vault.secrets"))[0]?.n ?? 0;
    if (n)
      add(
        "secrets",
        `${n} vault secrets`,
        "adapter",
        "re-create in LorzoBase secrets (values are not read by the analysis)",
      );
  }

  // --- auth ---------------------------------------------------------------------------------------
  if (await hasRelation(db, "auth.users")) {
    const u = (
      await q<{ total: number; bcrypt: number; unconfirmed: number; anon: number }>(
        `select count(*) filter (where not a)::int as total, count(*) filter (where not a and encrypted_password like '$2%')::int as bcrypt,
              count(*) filter (where not a and email_confirmed_at is null)::int as unconfirmed,
              count(*) filter (where a)::int as anon
       from (select u.*, coalesce((to_jsonb(u) ->> 'is_anonymous')::boolean, false) as a from auth.users u
             where (to_jsonb(u) ->> 'deleted_at') is null) u`,
      )
    )[0] as { total: number; bcrypt: number; unconfirmed: number; anon: number };
    add(
      "auth",
      `${u.total} users (${u.bcrypt} with bcrypt password, ${u.unconfirmed} unconfirmed)`,
      "auto",
      "supabase:users imports ids and password hashes – no password reset needed",
    );
    if (u.anon)
      add(
        "auth",
        `${u.anon} anonymous users`,
        "adapter",
        "imported as anonymous users so their rows stay valid (they cannot resume the old session); AUTH_ANONYMOUS=true for new guests",
      );
    const meta = (
      await q<{ n: number; keys: string | null }>(
        `select count(distinct u.id)::int as n, string_agg(distinct k, ', ') as keys
         from auth.users u, lateral jsonb_object_keys(coalesce(to_jsonb(u) -> 'raw_app_meta_data', '{}'::jsonb)) k
         where k not in ('provider', 'providers')`,
      )
    )[0];
    if (meta?.n)
      add(
        "auth",
        `${meta.n} users with custom app_metadata (${meta.keys})`,
        "adapter",
        "copied to auth.users.raw_app_meta_data by supabase:users (readable in SQL); not part of auth.jwt() claims – code that reads auth.jwt()->'app_metadata' must read the column instead",
      );
    // Supabase apps hook into sign-ups with triggers on auth.users. They keep working when every
    // column they read is one of the Supabase columns the module supabase-db provides.
    const triggers = await q<{ name: string; fn: string; cols: string[] | null; blocks: boolean }>(
      `select t.tgname as name, format('%I.%I', p.pronamespace::regnamespace, p.proname) as fn,
              p.prosrc ~* 'raise\\s+exception' and p.prosrc !~* '(new|old)\\.' as blocks,
              (select array_agg(distinct lower(m[2]) order by lower(m[2]))
                 from regexp_matches(p.prosrc, '(new|old)\\.("?[a-z_]+"?)', 'gi') m) as cols
       from pg_trigger t join pg_proc p on p.oid = t.tgfoid
       where t.tgrelid = 'auth.users'::regclass and not t.tgisinternal order by 1`,
    );
    for (const t of triggers) {
      if (t.blocks) {
        add(
          "auth",
          `trigger ${t.name} on auth.users (${t.fn})`,
          "manual",
          "raises an exception for every write (a write stop?) – make sure it is not part of the migrated schema, otherwise no one can sign up",
        );
        continue;
      }
      const unsupported = (t.cols ?? [])
        .map((c) => c.replace(/"/g, ""))
        .filter((c) => !SUPABASE_USER_COLUMNS.has(c));
      add(
        "auth",
        `trigger ${t.name} on auth.users (${t.fn})`,
        unsupported.length ? "manual" : "auto",
        unsupported.length
          ? `reads columns LorzoBase does not provide (${unsupported.join(", ")}) – adapt the function, otherwise sign-ups fail`
          : "recreated by the schema migration; fires on LorzoBase sign-ups (Supabase columns via module supabase-db; supabase:users pauses it during the import)",
      );
    }
    if (await hasRelation(db, "auth.identities")) {
      for (const p of await q<{ provider: string; n: number }>(
        "select provider, count(*)::int as n from auth.identities where provider <> 'email' group by 1 order by 1",
      )) {
        add(
          "auth",
          `${p.n} ${p.provider} identities`,
          "adapter",
          p.provider === "google"
            ? "configure GOOGLE_CLIENT_ID/SECRET; accounts are imported"
            : `add an AUTH_OIDC_PROVIDERS entry with id "${p.provider}"; accounts are imported with that provider id`,
        );
      }
    }
    if (await hasRelation(db, "auth.mfa_factors")) {
      const m = (await q<{ n: number }>("select count(*)::int as n from auth.mfa_factors"))[0]?.n ?? 0;
      if (m) add("auth", `${m} MFA factors`, "manual", "users must re-enroll two-factor authentication");
    }
  }

  // --- storage -------------------------------------------------------------------------------------
  if (await hasRelation(db, "storage.buckets")) {
    for (const b of await q<{
      id: string;
      public: boolean;
      limit: string | null;
      mime: string[] | null;
      objects: number;
      bytes: string;
    }>(
      `select b.id, b.public, b.file_size_limit::text as limit, b.allowed_mime_types as mime,
              (select count(*)::int from storage.objects o where o.bucket_id = b.id) as objects,
              (select coalesce(sum((o.metadata->>'size')::bigint),0)::text from storage.objects o where o.bucket_id = b.id) as bytes
       from storage.buckets b order by b.id`,
    )) {
      add(
        "storage",
        `bucket ${b.id} (${b.public ? "public" : "private"}, ${b.objects} objects, ${b.bytes} bytes)`,
        "adapter",
        `create bucket in LorzoBase (maxFileSize ${b.limit ?? "default"}, mime ${(b.mime ?? []).join(",") || "any"})${b.objects ? "; copy objects" : ""}`,
      );
    }
    const pol =
      (
        await q<{ n: number }>(
          "select count(*)::int as n from pg_policy where polrelid = 'storage.objects'::regclass",
        )
      )[0]?.n ?? 0;
    if (pol)
      add(
        "storage",
        `${pol} policies on storage.objects`,
        "adapter",
        "module supabase-db: the policies keep deciding access (supabase:storage sets the buckets to supabase_policies)",
      );
  }

  // --- realtime publication -----------------------------------------------------------------------
  const pub = await q<{ t: string }>(
    "select schemaname || '.' || tablename as t from pg_publication_tables where pubname = 'supabase_realtime' order by 1",
  );
  if (pub.length)
    add(
      "realtime",
      `${pub.length} tables in supabase_realtime publication`,
      "adapter",
      "module supabase-db: postgres_changes for supabase-js, rows re-read with each subscriber's RLS",
    );

  // --- migrations history -------------------------------------------------------------------------
  if (await hasRelation(db, "supabase_migrations.schema_migrations")) {
    const m = (
      await q<{ n: number; latest: string; without: number }>(
        `select count(*)::int as n, max(version) as latest,
                count(*) filter (where jsonb_typeof(to_jsonb(m) -> 'statements') is distinct from 'array'
                                     or jsonb_array_length(to_jsonb(m) -> 'statements') = 0)::int as without
         from supabase_migrations.schema_migrations m`,
      )
    )[0];
    if (m)
      add(
        "schema",
        `${m.n} Supabase migrations (latest ${m.latest})${m.without ? `, ${m.without} without recorded SQL` : ""}`,
        m.without ? "manual" : "auto",
        m.without
          ? "supabase:schema exports the recorded SQL; add the missing migrations from your repository, then verify with supabase:verify-schema"
          : "supabase:schema exports exactly the SQL that ran (repositories often differ); supabase:verify-schema compares the result",
      );
  }

  // --- edge functions & frontend -----------------------------------------------------------------
  if (opts.functionsDir) {
    for (const name of readdirSync(opts.functionsDir).filter(
      (d) => !d.startsWith("_") && !d.startsWith("."),
    )) {
      if (!statSync(join(opts.functionsDir, name)).isDirectory()) continue;
      add(
        "functions",
        `edge function ${name}`,
        "adapter",
        "module supabase-db: runs unchanged in Deno (LORZ_EDGE_FUNCTIONS_DIR); secret values go into the folder's .env (Supabase does not reveal them)",
      );
    }
  }
  if (opts.srcDir) {
    const counts = scanSources(opts.srcDir);
    const map: [string, Category, string][] = [
      ["from", "auto", "data API (expose tables in data-api.json)"],
      ["rpc", "auto", "RPC (expose functions in data-api.json)"],
      ["storage", "auto", "storage API compatible"],
      ["functions.invoke", "auto", "functions API compatible"],
      ["auth.password", "auto", "password auth compatible"],
      ["auth.otp", "adapter", "email codes with AUTH_EMAIL_OTP=true (6 digits; no phone OTP)"],
      [
        "auth.account",
        "auto",
        "updateUser, password recovery, resend and PKCE work like GoTrue; take Site URL and Redirect URLs over (COMPAT_SITE_URL, COMPAT_REDIRECT_URLS)",
      ],
      [
        "auth.admin",
        "adapter",
        "auth.admin.* with the service key (module supabase-db, COMPAT_SERVICE_ROLE_KEYS)",
      ],
      [
        "auth.admin.links",
        "manual",
        "generateLink, inviteUserByEmail, SSO and ID-token sign-in are not replicated",
      ],
      ["auth.oauth", "adapter", "OAuth via /api/auth (Google, OIDC providers)"],
      ["auth.mfa", "manual", "MFA via /api/auth/two-factor"],
      ["realtime", "auto", "broadcast and presence unchanged; postgres_changes with the module supabase-db"],
      ["raw-rest", "auto", "direct /rest/v1, /auth/v1, /storage/v1, /functions/v1 calls are compatible"],
    ];
    for (const [key, cat, detail] of map) {
      const n = counts[key] ?? 0;
      if (n) add("frontend", `${n}× ${key}`, cat, detail);
    }
  }

  const summary = { auto: 0, adapter: 0, manual: 0, unsupported: 0 } as Record<Category, number>;
  for (const x of f) summary[x.category]++;
  return {
    generatedAt: new Date().toISOString(),
    source: { version: meta.v, database: meta.d, sizeBytes: Number(meta.s) },
    findings: f,
    summary,
  };
}

const PATTERNS: Record<string, RegExp> = {
  from: /\.from\(\s*["'`][\w.]+["'`]\s*\)/g,
  rpc: /\.rpc\(\s*["'`]/g,
  storage: /\.storage\s*\.\s*from\(|\/storage\/v1\//g,
  "functions.invoke": /functions\.invoke\(|\/functions\/v1\//g,
  "auth.password": /signInWithPassword\(|signUp\(|grant_type=password/g,
  "auth.otp": /signInWithOtp\(|verifyOtp\(/g,
  "auth.oauth": /signInWithOAuth\(/g,
  "auth.mfa": /auth\.mfa\./g,
  "auth.account": /updateUser\(|resetPasswordForEmail\(|auth\.resend\(|exchangeCodeForSession\(/g,
  "auth.admin": /auth\.admin\.(listUsers|getUserById|createUser|updateUserById|deleteUser)\(/g,
  "auth.admin.links": /auth\.admin\.(generateLink|inviteUserByEmail)\(|signInWithSSO\(|signInWithIdToken\(/g,
  realtime: /\.channel\(|postgres_changes|\/realtime\/v1/g,
  "raw-rest": /\/(rest|auth)\/v1\//g,
};

export function scanSources(dir: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".") || e.name === "dist") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|jsx|mjs|vue|svelte)$/.test(e.name)) {
        const text = readFileSync(p, "utf8");
        for (const [k, re] of Object.entries(PATTERNS))
          counts[k] = (counts[k] ?? 0) + (text.match(re)?.length ?? 0);
      }
    }
  };
  walk(dir);
  return counts;
}

const LABEL: Record<Category, string> = {
  auto: "Automatisch migrierbar",
  adapter: "Mit Adapter migrierbar",
  manual: "Manuelle Anpassung notwendig",
  unsupported: "Nicht unterstützt",
};

export function renderReport(r: AnalysisReport, root?: string): string {
  const lines = [
    `# Supabase → LorzoBase: Kompatibilitätsbericht`,
    "",
    `Erstellt: ${r.generatedAt} · Quelle: ${r.source.database} (PostgreSQL ${r.source.version}, ${(r.source.sizeBytes / 1048576).toFixed(1)} MB) · Analyse ausschließlich lesend`,
    "",
    "| Kategorie | Anzahl |",
    "|---|---|",
    ...(Object.keys(LABEL) as Category[]).map((c) => `| ${LABEL[c]} | ${r.summary[c]} |`),
    "",
  ];
  for (const c of Object.keys(LABEL) as Category[]) {
    const items = r.findings.filter((x) => x.category === c);
    if (!items.length) continue;
    lines.push(`## ${LABEL[c]}`, "", "| Bereich | Element | Hinweis |", "|---|---|---|");
    for (const x of items)
      lines.push(`| ${x.area} | ${x.item.replace(/\|/g, "\\|")} | ${x.detail.replace(/\|/g, "\\|")} |`);
    lines.push("");
  }
  if (root) lines.push(`_Quellcode-Scan relativ zu ${relative(process.cwd(), root) || "."}_`, "");
  return lines.join("\n");
}
