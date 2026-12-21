export type Operation = "select" | "insert" | "update" | "delete";

/** Explicit exposure of a table or view. Nothing is reachable without one. */
export interface TableExposure {
  /** Public resource name (defaults to `table`). */
  name?: string;
  schema?: string;
  table: string;
  operations: Operation[];
  /** Readable columns (default: all). */
  columns?: string[];
  /** Columns accepted in insert/update bodies (default: readable columns). */
  writableColumns?: string[];
  /** Upper bound for returned rows per request (default 1000). */
  maxRows?: number;
  /** Allow requests without authentication (role `anon`). Default false. */
  anonymous?: boolean;
  /** Allow update/delete without any filter. Default false (protects against accidental full-table writes). */
  allowUnfilteredWrites?: boolean;
  /** Allow `Prefer: count=exact`. Default true. */
  allowCount?: boolean;
  /**
   * Column holding the tenant id. When the request carries a verified tenant (API key or
   * X-Lorz-Tenant), an explicit `column = tenant` predicate is added. RLS still applies; the
   * predicate lets PostgreSQL use composite (tenant, …) indexes for sorting – ~50x faster on large tables.
   */
  tenantColumn?: string;
}

export interface RpcExposure {
  name: string;
  /** Explicit input argument types (PostgreSQL format_type); overloaded RPCs remain unsupported. */
  argumentTypes?: string[];
  /** Only a verified service-role principal may invoke this RPC. Requires POST and restrictive SQL grants. */
  serviceRoleOnly?: boolean;
  schema?: string;
  anonymous?: boolean;
  /** Allow GET for STABLE/IMMUTABLE functions (default true). */
  allowGet?: boolean;
  maxRows?: number;
}

export interface DataApiConfig {
  tables?: TableExposure[];
  rpc?: RpcExposure[];
}

export interface ColumnInfo {
  name: string;
  type: string;
}

export interface ForeignKey {
  constraint: string;
  from: string; // resource name
  fromColumns: string[];
  to: string; // resource name
  toColumns: string[];
}

export interface TableInfo {
  resource: string;
  schema: string;
  table: string;
  columns: Map<string, ColumnInfo>;
  readable: Set<string>;
  writable: Set<string>;
  primaryKey: string[];
  exposure: TableExposure;
}

export interface RpcArg {
  name: string;
  type: string;
  hasDefault: boolean;
}

export interface RpcInfo {
  name: string;
  schema: string;
  args: RpcArg[];
  returnsSet: boolean;
  returnKind: "scalar" | "composite" | "void";
  volatility: "immutable" | "stable" | "volatile";
  exposure: RpcExposure;
}

export class DataApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: string | null = null,
    readonly hint: string | null = null,
  ) {
    super(message);
    this.name = "DataApiError";
  }
}
