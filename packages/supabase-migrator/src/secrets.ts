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
