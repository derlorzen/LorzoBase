import type pg from "pg";
import { hasRelation } from "./source";

/** The subset of the LorzoBase SecretStore the import needs. */
export interface SecretTarget {
  get(ref: { name: string; tenantId: string | null }): Promise<string | null>;
  set(
    ref: { name: string; tenantId: string | null },
    value: string,
    actor: { type: "system"; id: null },
    description?: string,
  ): Promise<number>;
}

export interface SecretImportResult {
  secrets: {
    /** Vault id: the value columns like `*_secret_id` hold; map them to `target`. */
    id: string;
    source: string;
    target: string;
    status: "imported" | "unchanged" | "failed";
    detail?: string;
  }[];
  ok: boolean;
}

/** Vault names are free text; LorzoBase uses UPPER_SNAKE_CASE. */
export function secretName(vaultName: string): string {
  let n = vaultName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!/^[A-Z]/.test(n)) n = `S_${n}`;
  return n.slice(0, 64);
}

/**
 * Imports Supabase Vault secrets as global LorzoBase secrets (newly encrypted with the
 * LorzoBase master key). Reads `vault.decrypted_secrets`, so the source user needs
 * access to it. Values never appear in the result, logs or errors.
 */
export async function importSecrets(
  source: pg.ClientBase,
  target: SecretTarget,
): Promise<SecretImportResult> {
  const res: SecretImportResult = { secrets: [], ok: true };
  if (!(await hasRelation(source, "vault.decrypted_secrets"))) return res;
  const rows = (
    await source.query<{
      name: string | null;
      id: string;
      secret: string | null;
      description: string | null;
    }>(
      "select id::text, name, decrypted_secret as secret, description from vault.decrypted_secrets order by name, id",
    )
  ).rows;
  const seen = new Set<string>();
  for (const r of rows) {
    const src = r.name ?? r.id;
    const name = secretName(src);
    const push = (status: "imported" | "unchanged" | "failed", detail?: string) => {
      res.secrets.push({ id: r.id, source: src, target: name, status, ...(detail ? { detail } : {}) });
      if (status === "failed") res.ok = false;
    };
    if (seen.has(name)) {
      push("failed", "name collides with another vault secret after normalization");
      continue;
    }
    seen.add(name);
    if (!r.secret) {
      push("failed", "secret could not be decrypted on the source");
      continue;
    }
    try {
      const ref = { name, tenantId: null };
      if ((await target.get(ref)) === r.secret) {
        push("unchanged");
        continue;
      }
      await target.set(
        ref,
        r.secret,
        { type: "system", id: null },
        r.description ?? `imported from Supabase Vault (${src})`,
      );
      push((await target.get(ref)) === r.secret ? "imported" : "failed", undefined);
    } catch (e) {
      push("failed", (e as Error).message.replace(r.secret, "***"));
    }
  }
  return res;
}

/** Whether the target runs the Vault compatibility of the module supabase-db. */
export async function targetHasVault(target: pg.ClientBase): Promise<boolean> {
  const { rows } = await target.query<{ ok: boolean }>(
    `select coalesce(obj_description(to_regnamespace('vault'), 'pg_namespace'), '') = 'lorzobase:supabase-db'
            and to_regprocedure('vault._lorz_import(uuid,text,text,text)') is not null as ok`,
  );
  return Boolean(rows[0]?.ok);
}

/**
 * Imports Supabase Vault secrets into the Vault compatibility of the module supabase-db, with
 * the same ids, names and descriptions – SQL reading vault.decrypted_secrets and ids stored in
 * application tables keep working. Every value is verified by decrypting it on the target.
 * Values never appear in the result, logs or errors.
 */
export async function importVault(source: pg.ClientBase, target: pg.ClientBase): Promise<SecretImportResult> {
  const res: SecretImportResult = { secrets: [], ok: true };
  if (!(await hasRelation(source, "vault.decrypted_secrets"))) return res;
  const rows = (
    await source.query<{
      name: string | null;
      id: string;
      secret: string | null;
      description: string | null;
    }>(
      "select id::text, name, decrypted_secret as secret, description from vault.decrypted_secrets order by name, id",
    )
  ).rows;
  for (const r of rows) {
    const src = r.name ?? r.id;
    const push = (status: "imported" | "unchanged" | "failed", detail?: string) => {
      res.secrets.push({
        id: r.id,
        source: src,
        target: `vault ${r.id}`,
        status,
        ...(detail ? { detail } : {}),
      });
      if (status === "failed") res.ok = false;
    };
    if (r.secret === null) {
      push("failed", "secret could not be decrypted on the source");
      continue;
    }
    try {
      const current = (
        await target.query<{ v: string }>(
          "select decrypted_secret as v from vault.decrypted_secrets where id = $1",
          [r.id],
        )
      ).rows[0];
      if (current?.v === r.secret) {
        push("unchanged");
        continue;
      }
      await target.query("select vault._lorz_import($1, $2, $3, $4)", [
        r.id,
        r.name,
        r.description,
        r.secret,
      ]);
      const check = (
        await target.query<{ ok: boolean }>(
          "select decrypted_secret = $2 and name is not distinct from $3 as ok from vault.decrypted_secrets where id = $1",
          [r.id, r.secret, r.name],
        )
      ).rows[0];
      push(check?.ok ? "imported" : "failed", check?.ok ? undefined : "verification after import failed");
    } catch (e) {
      push("failed", (e as Error).message.split(r.secret).join("***"));
    }
  }
  return res;
}
