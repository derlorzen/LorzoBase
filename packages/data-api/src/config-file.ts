import { readFileSync } from "node:fs";
import { z } from "zod";
import type { DataApiConfig } from "./types";

const ident = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
export const tableExposureSchema = z.object({
  name: ident.optional(),
  schema: ident.optional(),
  table: ident,
  operations: z.array(z.enum(["select", "insert", "update", "delete"])).min(1),
  columns: z.array(ident).optional(),
  writableColumns: z.array(ident).optional(),
  maxRows: z.number().int().min(1).max(10_000).optional(),
  anonymous: z.boolean().optional(),
  allowUnfilteredWrites: z.boolean().optional(),
  allowCount: z.boolean().optional(),
  tenantColumn: ident.optional(),
});
export const rpcExposureSchema = z.object({
  name: ident,
  schema: ident.optional(),
  anonymous: z.boolean().optional(),
  allowGet: z.boolean().optional(),
  maxRows: z.number().int().min(1).max(100_000).optional(),
  serviceRoleOnly: z.boolean().optional(),
  argumentTypes: z.array(z.string().min(1).max(256)).max(100).optional(),
});
const schema = z.object({
  tables: z.array(tableExposureSchema).optional(),
  rpc: z.array(rpcExposureSchema).optional(),
});

export function parseDataApiConfig(value: unknown): DataApiConfig {
  return schema.parse(value) as DataApiConfig;
}

/** Loads and validates a data API exposure file (JSON). */
export function loadDataApiConfig(path: string): DataApiConfig {
  const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new Error(
      `invalid data api config ${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data as DataApiConfig;
}

export function mergeConfigs(...configs: DataApiConfig[]): DataApiConfig {
  return { tables: configs.flatMap((c) => c.tables ?? []), rpc: configs.flatMap((c) => c.rpc ?? []) };
}
