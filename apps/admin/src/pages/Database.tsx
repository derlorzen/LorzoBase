import {
  ArrowDown,
  ArrowUp,
  Database as DbIcon,
  Lock,
  Pencil,
  Play,
  Plus,
  Search,
  Table2,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader, Spinner } from "../components/ui";
import { ApiError, api, formatBytes } from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  ChangeDialog,
  ColumnActions,
  ColumnAdd,
  CreateTable,
  RowEditor,
  SchemaHistory,
  useEditCopy,
} from "./DatabaseEdit";

const COPY = {
  de: {
    title: "Datenbank",
    description:
      "Tabellen, Strukturen und Zugriffsregeln ansehen, lesende Abfragen ausführen und Tabellen und Daten bearbeiten. Schemaänderungen laufen als Migration und stehen im Verlauf.",
    tables: "Tabellen",
    sql: "SQL-Editor",
    schema: "Schema",
    filter: "Tabellen filtern",
    noTables: "Keine Tabellen in diesem Schema.",
    pick: "Tabelle auswählen",
    pickText: "Wähle links eine Tabelle, um Daten, Struktur und Zugriffsregeln zu sehen.",
    data: "Daten",
    structure: "Struktur",
    access: "Zugriff",
    internal: "intern",
    internalTitle: "Interne Tabelle",
    internalText:
      "Interne Schemas enthalten Sitzungen, Passwort-Hashes, Schlüsselmaterial und die Job-Warteschlange. Ihr Inhalt wird hier bewusst nicht angezeigt – nur die Struktur.",
    noAccess: "Datenansicht nicht verfügbar",
    rlsNote:
      "Die Lese-Rolle hat kein BYPASSRLS (Bootstrap lief ohne Superuser). Tabellen mit Row Level Security zeigen daher keine Zeilen.",
    rows: "Zeilen (geschätzt)",
    size: "Größe",
    prev: "Zurück",
    next: "Weiter",
    page: "Zeilen",
    columns: "Spalten",
    indexes: "Indizes",
    constraints: "Constraints",
    triggers: "Trigger",
    view: "View-Definition",
    rls: "Row Level Security",
    rlsOn: "aktiv",
    rlsOff: "aus",
    rlsForced: "auch für Eigentümer",
    rlsOffWarn: "Ohne RLS gelten nur die Grants unten – jede berechtigte Rolle sieht alle Zeilen.",
    policies: "Policies",
    noPolicies:
      "Keine Policies. Mit aktiver RLS bedeutet das: niemand außer Rollen mit BYPASSRLS sieht Zeilen.",
    grants: "Grants",
    name: "Name",
    type: "Typ",
    nullable: "NULL erlaubt",
    default: "Standard",
    none: "–",
    yes: "ja",
    no: "nein",
    run: "Ausführen",
    sqlHint: "Nur lesend · SELECT, WITH, VALUES · max. 500 Zeilen · 10 s · wird im Audit-Log protokolliert",
    shortcut: "Strg/⌘ + Enter",
    result: "Ergebnis",
    truncated: "Nur die ersten 500 Zeilen werden angezeigt.",
    rowsCount: "Zeilen",
    history: "Zuletzt",
    empty: "Keine Zeilen.",
    owner: "Eigentümer",
  },
  en: {
    title: "Database",
    description:
      "Browse tables, structure and access rules, run read-only queries and edit tables and data. Schema changes run as migrations and are kept in the history.",
    tables: "Tables",
    sql: "SQL editor",
    schema: "Schema",
    filter: "Filter tables",
    noTables: "No tables in this schema.",
    pick: "Pick a table",
    pickText: "Choose a table on the left to see its data, structure and access rules.",
    data: "Data",
    structure: "Structure",
    access: "Access",
    internal: "internal",
    internalTitle: "Internal table",
    internalText:
      "Internal schemas hold sessions, password hashes, key material and the job queue. Their content is deliberately not shown here – only the structure.",
    noAccess: "Data view unavailable",
    rlsNote:
      "The read-only role has no BYPASSRLS (bootstrap ran without superuser), so tables with row level security show no rows.",
    rows: "Rows (estimated)",
    size: "Size",
    prev: "Previous",
    next: "Next",
    page: "Rows",
    columns: "Columns",
    indexes: "Indexes",
    constraints: "Constraints",
    triggers: "Triggers",
    view: "View definition",
    rls: "Row level security",
    rlsOn: "enabled",
    rlsOff: "off",
    rlsForced: "also for the owner",
    rlsOffWarn: "Without RLS only the grants below apply – every permitted role sees all rows.",
    policies: "Policies",
    noPolicies: "No policies. With RLS enabled this means: only roles with BYPASSRLS see rows.",
    grants: "Grants",
    name: "Name",
    type: "Type",
    nullable: "Nullable",
    default: "Default",
    none: "–",
    yes: "yes",
    no: "no",
    run: "Run",
    sqlHint: "Read-only · SELECT, WITH, VALUES · max 500 rows · 10 s · recorded in the audit log",
    shortcut: "Ctrl/⌘ + Enter",
    result: "Result",
    truncated: "Only the first 500 rows are shown.",
    rowsCount: "rows",
    history: "Recent",
    empty: "No rows.",
    owner: "Owner",
  },
};
type Copy = (typeof COPY)["de"];

interface SchemaInfo {
  name: string;
  internal: boolean;
  tables: number;
  views: number;
}
interface DataAccess {
  available: boolean;
  bypassRls: boolean;
  reason?: string;
}
interface TableItem {
  name: string;
  kind: string;
  rowEstimate: number;
  sizeBytes: number;
  rlsEnabled: boolean;
  policies: number;
  comment: string | null;
}
interface TableDetail {
  schema: string;
  name: string;
  kind: string;
  internal: boolean;
  owner: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  rowEstimate: number;
  sizeBytes: number;
  comment: string | null;
  viewDefinition: string | null;
  columns: {
    name: string;
    type: string;
    nullable: boolean;
    default: string | null;
    identity: boolean;
    generated: boolean;
    primaryKey: boolean;
    comment: string | null;
  }[];
  indexes: { name: string; definition: string; unique: boolean; primary: boolean; sizeBytes: number }[];
  constraints: { name: string; type: string; definition: string }[];
  triggers: { name: string; definition: string; enabled: boolean }[];
  policies: {
    name: string;
    command: string;
    permissive: boolean;
    roles: string[];
    using: string | null;
    withCheck: string | null;
  }[];
  grants: { grantee: string; privileges: string[] }[];
}
interface Grid {
  columns: { name: string; type: string }[];
  rows: unknown[][];
}

/* ------------------------------------------------------------------ helpers */

function Cell({ v }: { v: unknown }) {
  if (v === null) return <span className="text-fg-muted/70 italic">NULL</span>;
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return (
    <span className="block max-w-[28ch] truncate" title={s.length > 40 ? s : undefined}>
      {s}
    </span>
  );
}

function ResultGrid({
  grid,
  sort,
  onSort,
  onRow,
  c,
}: {
  grid: Grid;
  sort?: { col: string; dir: "asc" | "desc" } | null;
  onSort?: (col: string) => void;
  onRow?: (index: number) => void;
  c: Copy;
}) {
  if (!grid.rows.length && !grid.columns.length)
    return <p className="p-6 text-sm text-fg-muted">{c.empty}</p>;
  return (
    // Wide results scroll inside the card, never the page.
    <div className="overflow-x-auto">
      <table className="w-full border-collapse font-mono text-xs">
        <thead className="sticky top-0 bg-surface">
          <tr className="border-b border-border text-left">
            {grid.columns.map((col) => (
              <th key={col.name} scope="col" className="px-3 py-2 align-bottom font-medium whitespace-nowrap">
                {onSort ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 hover:text-fg"
                    onClick={() => onSort(col.name)}
                  >
                    {col.name}
                    {sort?.col === col.name &&
                      (sort.dir === "asc" ? (
                        <ArrowUp className="size-3" aria-label="asc" />
                      ) : (
                        <ArrowDown className="size-3" aria-label="desc" />
                      ))}
                  </button>
                ) : (
                  col.name
                )}
                <div className="font-sans text-[10px] font-normal text-fg-muted">{col.type}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.rows.map((r, i) => (
            <tr
              // biome-ignore lint/suspicious/noArrayIndexKey: result rows have no identity
              key={i}
              className={`border-b border-border/60 last:border-0 hover:bg-muted/40 ${onRow ? "cursor-pointer" : ""}`}
              onClick={onRow ? () => onRow(i) : undefined}
            >
              {r.map((v, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: columns can repeat names
                <td key={j} className="px-3 py-1.5 align-top">
                  <Cell v={v} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!grid.rows.length && <p className="p-6 text-center text-sm text-fg-muted">{c.empty}</p>}
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="block overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words">
      {children}
    </code>
  );
}

function Tabs<T extends string>({
  value,
  onChange,
  items,
}: {
  value: T;
  onChange: (v: T) => void;
  items: [T, string][];
}) {
  return (
    <div role="tablist" className="inline-flex rounded-lg border border-border bg-surface p-0.5">
      {items.map(([k, label]) => (
        <button
          key={k}
          type="button"
          role="tab"
          aria-selected={value === k}
          onClick={() => onChange(k)}
          className={`rounded-md px-3 py-1.5 text-sm transition-colors ${value === k ? "bg-muted font-medium text-fg" : "text-fg-muted hover:text-fg"}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ page */

export function Database() {
  const { lang } = useI18n();
  const c = COPY[lang];
  const e = useEditCopy();
  const [mode, setMode] = useState<"tables" | "sql" | "history">("tables");
  const [editable, setEditable] = useState(false);
  const [schemas, setSchemas] = useState<SchemaInfo[] | null>(null);
  const [access, setAccess] = useState<DataAccess | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await api<{ schemas: SchemaInfo[]; dataAccess: DataAccess; editable?: boolean }>(
        "/api/v1/admin/database/schemas",
      );
      setSchemas(r.schemas);
      setEditable(Boolean(r.editable));
      setAccess(r.dataAccess);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <PageHeader
        title={c.title}
        description={c.description}
        actions={
          <Tabs
            value={mode}
            onChange={setMode}
            items={[
              ["tables", c.tables],
              ["sql", c.sql],
              ...(editable ? ([["history", e.history]] as ["history", string][]) : []),
            ]}
          />
        }
      />
      <ErrorBanner error={error} onRetry={() => void load()} />
      {access && !access.available && (
        <div role="status" className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
          <strong>{c.noAccess}:</strong> {access.reason}
        </div>
      )}
      {access?.available && !access.bypassRls && (
        <div role="status" className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
          {c.rlsNote}
        </div>
      )}
      {!schemas ? (
        !error && <Spinner />
      ) : mode === "tables" ? (
        <TablesView schemas={schemas} c={c} editable={editable} onSchemaChanged={() => void load()} />
      ) : mode === "history" ? (
        <SchemaHistory />
      ) : (
        <SqlEditor c={c} />
      )}
    </>
  );
}

function TablesView({
  schemas,
  c,
  editable,
  onSchemaChanged,
}: {
  schemas: SchemaInfo[];
  c: Copy;
  editable: boolean;
  onSchemaChanged: () => void;
}) {
  const { fmtNumber } = useI18n();
  const e = useEditCopy();
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const [schema, setSchema] = useState(() =>
    schemas.some((s) => s.name === "public") ? "public" : (schemas[0]?.name ?? ""),
  );
  const [items, setItems] = useState<TableItem[] | null>(null);
  const [filter, setFilter] = useState("");
  const [table, setTable] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` forces a reload after changes
  useEffect(() => {
    setItems(null);
    setError(null);
    api<{ items: TableItem[] }>(`/api/v1/admin/database/schemas/${encodeURIComponent(schema)}/tables`)
      .then((r) => setItems(r.items))
      .catch(setError);
  }, [schema, version]);
  const reload = (select?: string | null) => {
    if (select !== undefined) setTable(select);
    setVersion((v) => v + 1);
    onSchemaChanged();
  };

  const shown = useMemo(
    () => (items ?? []).filter((i) => i.name.toLowerCase().includes(filter.toLowerCase())),
    [items, filter],
  );
  const internal = schemas.find((s) => s.name === schema)?.internal ?? false;

  return (
    <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
      <Card flush className="self-start">
        <div className="grid gap-2 border-b border-border p-3">
          <label className="grid gap-1 text-xs font-medium text-fg-muted">
            {c.schema}
            <select
              value={schema}
              onChange={(ev) => {
                setTable(null);
                setSchema(ev.target.value);
              }}
              className="h-9 rounded-lg border border-border bg-surface px-2 text-sm text-fg"
            >
              {schemas.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name} ({s.tables + s.views}){s.internal ? ` · ${c.internal}` : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-fg-muted"
              aria-hidden
            />
            <input
              type="search"
              value={filter}
              onChange={(ev) => setFilter(ev.target.value)}
              placeholder={c.filter}
              aria-label={c.filter}
              className="h-9 w-full rounded-lg border border-border bg-surface pr-2 pl-8 text-sm"
            />
          </div>
          {editable && !internal && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus className="size-4" aria-hidden />
              {e.newTable}
            </Button>
          )}
        </div>
        <ErrorBanner error={error} />
        {!items ? (
          !error && <Spinner />
        ) : !shown.length ? (
          <p className="p-4 text-sm text-fg-muted">{c.noTables}</p>
        ) : (
          <ul className="max-h-[60vh] overflow-y-auto p-1.5 text-sm lg:max-h-[calc(100dvh-16rem)]">
            {shown.map((i) => (
              <li key={i.name}>
                <button
                  type="button"
                  onClick={() => setTable(i.name)}
                  aria-current={table === i.name ? "true" : undefined}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left ${table === i.name ? "bg-muted font-medium" : "hover:bg-muted/60"}`}
                >
                  <Table2 className="size-3.5 shrink-0 text-fg-muted" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{i.name}</span>
                  {i.kind !== "table" && <span className="text-[10px] text-fg-muted">view</span>}
                  {i.kind === "table" && !i.rlsEnabled && !internal && (
                    <span className="text-[10px] font-medium text-warn" title={c.rlsOffWarn}>
                      RLS {c.rlsOff}
                    </span>
                  )}
                  <span className="text-[10px] text-fg-muted tabular-nums">{fmtNumber(i.rowEstimate)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {table ? (
        <TableView
          key={`${schema}.${table}.${version}`}
          schema={schema}
          table={table}
          c={c}
          editable={editable && !internal}
          onChanged={reload}
        />
      ) : (
        <Card>
          <EmptyState icon={DbIcon} title={c.pick}>
            {c.pickText}
          </EmptyState>
        </Card>
      )}
      <CreateTable
        open={creating}
        schema={schema}
        onClose={() => setCreating(false)}
        onDone={(t) => reload(t)}
      />
    </div>
  );
}

function TableView({
  schema,
  table,
  c,
  editable,
  onChanged,
}: {
  schema: string;
  table: string;
  c: Copy;
  editable: boolean;
  /** After a schema change: reload the list (and select a renamed/dropped table). */
  onChanged: (select?: string | null) => void;
}) {
  const { fmtNumber } = useI18n();
  const e = useEditCopy();
  const [dialog, setDialog] = useState<"rename" | "drop" | null>(null);
  const [newName, setNewName] = useState("");
  const [tab, setTab] = useState<"data" | "structure" | "access">("data");
  const [d, setD] = useState<TableDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<TableDetail>(
      `/api/v1/admin/database/tables/${encodeURIComponent(schema)}/${encodeURIComponent(table)}`,
    )
      .then(setD)
      .catch(setError);
  }, [schema, table]);

  if (error) return <ErrorBanner error={error} />;
  if (!d) return <Spinner />;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="min-w-0 truncate font-mono text-base font-semibold">
          <span className="text-fg-muted">{schema}.</span>
          {table}
        </h2>
        <div className="flex flex-wrap gap-1">
          {d.kind !== "table" && <Badge>{d.kind}</Badge>}
          {d.internal && <Badge tone="warn">{c.internal}</Badge>}
          {d.kind === "table" && (
            <Badge tone={d.rlsEnabled ? "ok" : "warn"}>RLS {d.rlsEnabled ? c.rlsOn : c.rlsOff}</Badge>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2 text-xs text-fg-muted tabular-nums">
          ~{fmtNumber(d.rowEstimate)} {c.rowsCount} · {formatBytes(d.sizeBytes)}
          {editable && d.kind === "table" && (
            <>
              <Button size="sm" variant="ghost" onClick={() => (setNewName(table), setDialog("rename"))}>
                <Pencil className="size-3.5" aria-hidden />
                <span className="sr-only sm:not-sr-only">{e.rename}</span>
              </Button>
              <Button size="sm" variant="dangerSubtle" onClick={() => setDialog("drop")}>
                <Trash2 className="size-3.5" aria-hidden />
                <span className="sr-only sm:not-sr-only">{e.dropTable}</span>
              </Button>
            </>
          )}
        </div>
      </div>
      <ChangeDialog
        open={dialog === "rename"}
        title={`${e.rename}: ${table}`}
        onClose={() => setDialog(null)}
        onDone={() => onChanged(newName)}
        build={() => ({ op: "rename_table", schema, table, to: newName.trim() })}
      >
        <Input
          label={e.newName}
          name="to"
          value={newName}
          onChange={(ev) => setNewName(ev.target.value.toLowerCase())}
          pattern="[a-z_][a-z0-9_]*"
          required
          className="font-mono"
        />
      </ChangeDialog>
      <ChangeDialog
        open={dialog === "drop"}
        title={`${e.dropTable}: ${table}`}
        onClose={() => setDialog(null)}
        onDone={() => onChanged(null)}
        build={() => ({ op: "drop_table", schema, table })}
        confirmText={table}
      >
        <p className="text-sm text-fg-muted">{e.dropTableText.split(".")[0]}.</p>
      </ChangeDialog>
      {d.comment && <p className="-mt-2 text-sm text-fg-muted">{d.comment}</p>}
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ["data", c.data],
          ["structure", c.structure],
          ["access", c.access],
        ]}
      />
      {tab === "data" &&
        (d.internal ? (
          <Card>
            <EmptyState icon={Lock} title={c.internalTitle}>
              {c.internalText}
            </EmptyState>
          </Card>
        ) : (
          <RowsView schema={schema} table={table} c={c} editable={editable} columns={d.columns} />
        ))}
      {tab === "structure" && (
        <StructureView d={d} c={c} editable={editable && d.kind === "table"} onChanged={() => onChanged()} />
      )}
      {tab === "access" && <AccessView d={d} c={c} />}
    </div>
  );
}

function RowsView({
  schema,
  table,
  c,
  editable,
  columns,
}: {
  schema: string;
  table: string;
  c: Copy;
  editable: boolean;
  columns: TableDetail["columns"];
}) {
  const PAGE = 50;
  const e = useEditCopy();
  const [editing, setEditing] = useState<Record<string, unknown> | "new" | null>(null);
  const [version, setVersion] = useState(0);
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<{ col: string; dir: "asc" | "desc" } | null>(null);
  const [grid, setGrid] = useState<(Grid & { hasMore: boolean }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` forces a reload after edits
  useEffect(() => {
    setLoading(true);
    setError(null);
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (sort) {
      q.set("order", sort.col);
      q.set("dir", sort.dir);
    }
    api<Grid & { hasMore: boolean }>(
      `/api/v1/admin/database/tables/${encodeURIComponent(schema)}/${encodeURIComponent(table)}/rows?${q}`,
    )
      .then(setGrid)
      .catch(setError)
      .finally(() => setLoading(false));
  }, [schema, table, offset, sort, version]);
  const rowObject = (i: number) =>
    Object.fromEntries((grid?.columns ?? []).map((col, j) => [col.name, grid?.rows[i]?.[j] ?? null]));

  const onSort = (col: string) => {
    setOffset(0);
    setSort((s) => (s?.col === col ? { col, dir: s.dir === "asc" ? "desc" : "asc" } : { col, dir: "asc" }));
  };

  return (
    <Card flush>
      <ErrorBanner error={error} />
      {!grid ? (
        loading && <Spinner />
      ) : (
        <div className={loading ? "opacity-60 transition-opacity" : ""}>
          <ResultGrid
            grid={grid}
            sort={sort}
            onSort={onSort}
            onRow={editable ? (i) => setEditing(rowObject(i)) : undefined}
            c={c}
          />
        </div>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-fg-muted">
        {editable && (
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus className="size-4" aria-hidden />
            {e.addRow}
          </Button>
        )}
        <span className="mr-auto tabular-nums">
          {c.page} {grid?.rows.length ? `${offset + 1}–${offset + grid.rows.length}` : "0"}
        </span>
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE))}
          >
            {c.prev}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!grid?.hasMore}
            onClick={() => setOffset(offset + PAGE)}
          >
            {c.next}
          </Button>
        </div>
      </div>
      {editable && (
        <RowEditor
          open={editing !== null}
          schema={schema}
          table={table}
          columns={columns}
          row={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onDone={() => setVersion((v) => v + 1)}
        />
      )}
    </Card>
  );
}

function Section({
  title,
  count,
  children,
  actions,
}: {
  title: string;
  count?: number;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Card
      flush
      actions={actions}
      title={
        <span>
          {title}
          {count !== undefined && <span className="ml-1.5 font-normal text-fg-muted">{count}</span>}
        </span>
      }
    >
      {children}
    </Card>
  );
}

function StructureView({
  d,
  c,
  editable,
  onChanged,
}: {
  d: TableDetail;
  c: Copy;
  editable: boolean;
  onChanged: () => void;
}) {
  return (
    <div className="grid gap-4">
      <Section
        title={c.columns}
        count={d.columns.length}
        actions={editable ? <ColumnAdd schema={d.schema} table={d.name} onChanged={onChanged} /> : undefined}
      >
        <ul className="divide-y divide-border text-sm">
          {d.columns.map((col) => (
            <li
              key={col.name}
              className="grid items-center gap-1 px-4 py-2.5 sm:grid-cols-[minmax(0,14rem)_minmax(0,12rem)_1fr_auto]"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-xs font-medium">{col.name}</span>
                {col.primaryKey && <Badge tone="ok">PK</Badge>}
              </div>
              <div className="font-mono text-xs text-fg-muted">
                {col.type}
                {!col.nullable && " · NOT NULL"}
              </div>
              <div
                className="min-w-0 truncate font-mono text-xs text-fg-muted"
                title={col.default ?? undefined}
              >
                {col.identity ? "identity" : col.generated ? "generated" : (col.default ?? "")}
                {col.comment && <span className="ml-2 font-sans">— {col.comment}</span>}
              </div>
              {editable && !col.primaryKey && !col.identity && (
                <ColumnActions schema={d.schema} table={d.name} col={col} onChanged={onChanged} />
              )}
            </li>
          ))}
        </ul>
      </Section>
      {d.viewDefinition && (
        <Section title={c.view}>
          <div className="p-4">
            <Code>{d.viewDefinition}</Code>
          </div>
        </Section>
      )}
      {d.indexes.length > 0 && (
        <Section title={c.indexes} count={d.indexes.length}>
          <ul className="grid gap-3 p-4">
            {d.indexes.map((i) => (
              <li key={i.name} className="grid gap-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono text-xs font-medium">{i.name}</span>
                  {i.primary ? <Badge tone="ok">primary</Badge> : i.unique ? <Badge>unique</Badge> : null}
                  <span className="text-xs text-fg-muted">{formatBytes(i.sizeBytes)}</span>
                </div>
                <Code>{i.definition}</Code>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {d.constraints.length > 0 && (
        <Section title={c.constraints} count={d.constraints.length}>
          <ul className="grid gap-3 p-4">
            {d.constraints.map((k) => (
              <li key={k.name} className="grid gap-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium">{k.name}</span>
                  <Badge>{k.type}</Badge>
                </div>
                <Code>{k.definition}</Code>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {d.triggers.length > 0 && (
        <Section title={c.triggers} count={d.triggers.length}>
          <ul className="grid gap-3 p-4">
            {d.triggers.map((tr) => (
              <li key={tr.name} className="grid gap-1">
                <span className="font-mono text-xs font-medium">{tr.name}</span>
                <Code>{tr.definition}</Code>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

function AccessView({ d, c }: { d: TableDetail; c: Copy }) {
  return (
    <div className="grid gap-4">
      <Card title={c.rls}>
        <div className="grid gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={d.rlsEnabled ? "ok" : "warn"}>{d.rlsEnabled ? c.rlsOn : c.rlsOff}</Badge>
            {d.rlsForced && <Badge>{c.rlsForced}</Badge>}
            <span className="text-xs text-fg-muted">
              {c.owner}: <span className="font-mono">{d.owner}</span>
            </span>
          </div>
          {!d.rlsEnabled && d.kind === "table" && <p className="text-xs text-warn">{c.rlsOffWarn}</p>}
        </div>
      </Card>
      <Section title={c.policies} count={d.policies.length}>
        {!d.policies.length ? (
          <p className="p-4 text-sm text-fg-muted">{d.rlsEnabled ? c.noPolicies : c.none}</p>
        ) : (
          <ul className="divide-y divide-border">
            {d.policies.map((p) => (
              <li key={p.name} className="grid gap-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-medium">{p.name}</span>
                  <Badge>{p.command}</Badge>
                  {!p.permissive && <Badge tone="warn">restrictive</Badge>}
                  <span className="text-xs text-fg-muted">→ {p.roles.join(", ")}</span>
                </div>
                {p.using && (
                  <div className="grid gap-1">
                    <span className="text-[11px] font-medium text-fg-muted uppercase">using</span>
                    <Code>{p.using}</Code>
                  </div>
                )}
                {p.withCheck && (
                  <div className="grid gap-1">
                    <span className="text-[11px] font-medium text-fg-muted uppercase">with check</span>
                    <Code>{p.withCheck}</Code>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title={c.grants} count={d.grants.length}>
        <ul className="divide-y divide-border text-sm">
          {d.grants.map((g) => (
            <li key={g.grantee} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
              <span className="min-w-[10rem] font-mono text-xs font-medium">{g.grantee}</span>
              <span className="flex flex-wrap gap-1">
                {g.privileges.map((p) => (
                  <Badge key={p}>{p}</Badge>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

/* ------------------------------------------------------------------ SQL editor */

const HISTORY_KEY = "lorz.sqlHistory";
function readHistory(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}

function SqlEditor({ c }: { c: Copy }) {
  const { fmtNumber } = useI18n();
  const [sql, setSql] = useState(
    () =>
      readHistory()[0] ??
      "select table_schema, table_name\nfrom information_schema.tables\nwhere table_schema = 'public'\norder by 1, 2",
  );
  const [history, setHistory] = useState(readHistory);
  const [result, setResult] = useState<(Grid & { truncated: boolean; durationMs: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run() {
    if (!sql.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<Grid & { truncated: boolean; durationMs: number }>("/api/v1/admin/database/query", {
        method: "POST",
        json: { sql },
      });
      setResult(r);
      const next = [sql, ...history.filter((h) => h !== sql)].slice(0, 8);
      setHistory(next);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
      } catch {
        /* private mode: history is a convenience only */
      }
    } catch (e) {
      setResult(null);
      setError(e instanceof ApiError || e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void run();
    }
  };

  return (
    <div className="grid gap-4">
      <Card flush>
        <textarea
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
          aria-label={c.sql}
          rows={8}
          className="block min-h-40 w-full resize-y rounded-t-xl bg-transparent p-4 font-mono text-sm leading-relaxed focus:outline-none"
        />
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2">
          <Button variant="primary" size="sm" onClick={() => void run()} loading={busy}>
            {!busy && <Play className="size-3.5" aria-hidden />}
            {c.run}
          </Button>
          <span className="hidden text-xs text-fg-muted sm:inline">{c.shortcut}</span>
          <span className="ml-auto text-xs text-fg-muted">{c.sqlHint}</span>
        </div>
      </Card>
      {history.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-fg-muted">{c.history}:</span>
          {history.slice(0, 6).map((h) => (
            <button
              key={h}
              type="button"
              onClick={() => setSql(h)}
              className="max-w-[18rem] truncate rounded-md bg-muted px-2 py-1 font-mono text-fg-muted hover:text-fg"
              title={h}
            >
              {h.replace(/\s+/g, " ")}
            </button>
          ))}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger/30 bg-danger/8 p-3 font-mono text-xs text-danger"
        >
          {error}
        </div>
      )}
      {result && (
        <Card
          flush
          title={c.result}
          actions={
            <span className="text-xs text-fg-muted tabular-nums">
              {fmtNumber(result.rows.length)} {c.rowsCount} · {result.durationMs} ms
            </span>
          }
        >
          {result.truncated && (
            <p className="border-b border-border px-4 py-2 text-xs text-warn">{c.truncated}</p>
          )}
          <ResultGrid grid={result} c={c} />
        </Card>
      )}
    </div>
  );
}
