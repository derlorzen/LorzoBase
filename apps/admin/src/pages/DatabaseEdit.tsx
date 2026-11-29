import { Download, Pencil, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, Modal, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

/** Table editor parts of the database page: schema changes with SQL preview, row editing, history. */

export const EDIT_COPY = {
  de: {
    newTable: "Neue Tabelle",
    addColumn: "Spalte hinzufügen",
    addRow: "Zeile hinzufügen",
    editRow: "Zeile bearbeiten",
    tableName: "Tabellenname",
    identHint: "Kleinbuchstaben, Ziffern und _",
    access: "Zugriff",
    accessTenant: "Mandantendaten",
    accessTenantHint: "Spalte tenant_id; Mitglieder lesen (data.read) und schreiben (data.write) per RLS",
    accessPrivate: "Nur Admins und Server",
    accessPrivateHint: "RLS an, keine Policies – für Clients unsichtbar",
    accessPublic: "Öffentlich lesbar",
    accessPublicHint: "Jeder darf lesen, Schreiben nur über Admins und Server",
    primaryKey: "Primärschlüssel",
    timestamps: "created_at und updated_at anlegen",
    comment: "Beschreibung (optional)",
    columns: "Spalten",
    name: "Name",
    type: "Typ",
    required: "Pflicht",
    unique: "eindeutig",
    default: "Standardwert",
    defNone: "keiner",
    defNow: "jetzt (now())",
    defToday: "heute",
    defUuid: "neue UUID",
    defUser: "aktueller Benutzer",
    defValue: "fester Wert …",
    value: "Wert",
    reference: "Verweis auf (Fremdschlüssel)",
    refNone: "kein Verweis",
    onDelete: "beim Löschen",
    review: "SQL prüfen",
    apply: "Ausführen",
    back: "Zurück",
    cancel: "Abbrechen",
    sqlTitle: "Diese Änderung wird ausgeführt",
    sqlHint:
      "Läuft wie eine Migration (Sperre, eine Transaktion) und wird im Verlauf gespeichert. Für mehrere Umgebungen: Verlauf als SQL herunterladen und als Migrationsdatei ins Projekt übernehmen.",
    rename: "Umbenennen",
    newName: "Neuer Name",
    dropColumn: "Spalte löschen",
    dropTable: "Tabelle löschen",
    dropTableText: "Die Tabelle und alle Daten werden gelöscht. Zum Bestätigen den Tabellennamen eingeben:",
    dropColumnText: "Die Spalte und ihre Daten werden gelöscht.",
    nullable: "NULL erlaubt",
    changeDefault: "Standardwert ändern",
    keepDefault: "unverändert",
    edit: "Ändern",
    save: "Speichern",
    deleteRow: "Zeile löschen",
    deleteRowText: "Die Zeile wird endgültig gelöscht.",
    null: "NULL",
    generated: "automatisch",
    noPk: "Zeilen lassen sich nur in Tabellen mit Primärschlüssel bearbeiten.",
    history: "Verlauf",
    historyHint: "Schemaänderungen aus dem Tabelleneditor (Modul „studio“).",
    noHistory: "Noch keine Änderungen über den Editor.",
    download: "Als SQL herunterladen",
    dataApi:
      "Neue Tabellen sind erst über die Data API erreichbar, wenn sie in data-api.json freigegeben sind.",
    jsonHint: "JSON",
    arrayHint: "{a,b,c}",
    diff: "Unterschied zu den Migrationsdateien (db diff)",
    diffHint:
      "Spielt die Migrationsdateien in eine temporäre Schattendatenbank ein und vergleicht sie mit der Live-Datenbank. Das Ergebnis ist eine fertige Migration für dein Projekt (oder per CLI: lorz db:diff --write <name>).",
    diffRun: "Unterschied berechnen",
    diffNone: "Keine Unterschiede – die Live-Datenbank entspricht den Migrationsdateien.",
  },
  en: {
    newTable: "New table",
    addColumn: "Add column",
    addRow: "Add row",
    editRow: "Edit row",
    tableName: "Table name",
    identHint: "lowercase letters, digits and _",
    access: "Access",
    accessTenant: "Tenant data",
    accessTenantHint: "tenant_id column; members read (data.read) and write (data.write) through RLS",
    accessPrivate: "Admins and server only",
    accessPrivateHint: "RLS on, no policies – invisible to clients",
    accessPublic: "Public read",
    accessPublicHint: "Everyone may read, writes only by admins and server",
    primaryKey: "Primary key",
    timestamps: "Add created_at and updated_at",
    comment: "Description (optional)",
    columns: "Columns",
    name: "Name",
    type: "Type",
    required: "Required",
    unique: "unique",
    default: "Default",
    defNone: "none",
    defNow: "now (now())",
    defToday: "today",
    defUuid: "new UUID",
    defUser: "current user",
    defValue: "fixed value …",
    value: "Value",
    reference: "References (foreign key)",
    refNone: "no reference",
    onDelete: "on delete",
    review: "Review SQL",
    apply: "Run",
    back: "Back",
    cancel: "Cancel",
    sqlTitle: "This change will run",
    sqlHint:
      "Runs like a migration (lock, one transaction) and is kept in the history. For several environments: download the history as SQL and add it to the project as a migration file.",
    rename: "Rename",
    newName: "New name",
    dropColumn: "Drop column",
    dropTable: "Delete table",
    dropTableText: "The table and all its data will be deleted. Type the table name to confirm:",
    dropColumnText: "The column and its data will be deleted.",
    nullable: "Nullable",
    changeDefault: "Change default",
    keepDefault: "unchanged",
    edit: "Edit",
    save: "Save",
    deleteRow: "Delete row",
    deleteRowText: "The row will be deleted permanently.",
    null: "NULL",
    generated: "automatic",
    noPk: "Rows can only be edited in tables with a primary key.",
    history: "History",
    historyHint: "Schema changes made in the table editor (module “studio”).",
    noHistory: "No changes through the editor yet.",
    download: "Download as SQL",
    dataApi: "New tables are reachable through the Data API once they are allowed in data-api.json.",
    jsonHint: "JSON",
    arrayHint: "{a,b,c}",
    diff: "Difference to the migration files (db diff)",
    diffHint:
      "Applies the migration files to a temporary shadow database and compares it with the live database. The result is a ready migration for your project (or via CLI: lorz db:diff --write <name>).",
    diffRun: "Compute difference",
    diffNone: "No differences – the live database matches the migration files.",
  },
};
export type EditCopy = (typeof EDIT_COPY)["de"];
export const useEditCopy = () => EDIT_COPY[useI18n().lang];

export const TYPES = [
  "text",
  "integer",
  "bigint",
  "numeric",
  "double precision",
  "boolean",
  "date",
  "timestamptz",
  "time",
  "uuid",
  "jsonb",
  "bytea",
  "text[]",
  "integer[]",
  "uuid[]",
] as const;

type DefaultKind = "none" | "now" | "today" | "uuid" | "current_user" | "value";
export interface ColumnDraft {
  name: string;
  type: (typeof TYPES)[number];
  nullable: boolean;
  unique: boolean;
  defKind: DefaultKind;
  defValue: string;
  ref: string; // "schema.table.column" or ""
  onDelete: "cascade" | "set null" | "restrict";
}
export const emptyColumn = (): ColumnDraft => ({
  name: "",
  type: "text",
  nullable: true,
  unique: false,
  defKind: "none",
  defValue: "",
  ref: "",
  onDelete: "restrict",
});
function columnSpec(c: ColumnDraft) {
  const [schema, table, column] = c.ref.split(".");
  return {
    name: c.name.trim(),
    type: c.type,
    nullable: c.nullable,
    unique: c.unique,
    default: c.defKind === "value" ? { kind: "value", value: c.defValue } : { kind: c.defKind },
    ...(c.ref ? { references: { schema, table, column, onDelete: c.onDelete } } : {}),
  };
}

const select = "h-9 rounded-lg border border-border bg-surface px-2 text-sm";

/* ------------------------------------------------------------------ change dialog */

/**
 * Two-step dialog for every schema change: the form builds an operation, "Review SQL"
 * shows the exact SQL from the server, "Run" applies it.
 */
export function ChangeDialog({
  open,
  title,
  onClose,
  onDone,
  build,
  children,
  wide,
  confirmText,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onDone: () => void;
  /** Returns the operation, or null when the form is not ready. */
  build: () => Record<string, unknown> | null;
  children: React.ReactNode;
  wide?: boolean;
  /** For destructive changes: text the user must type before running. */
  confirmText?: string;
}) {
  const c = useEditCopy();
  const [sql, setSql] = useState<string | null>(null);
  const [op, setOp] = useState<Record<string, unknown> | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!open) {
      setSql(null);
      setOp(null);
      setTyped("");
      setError(null);
    }
  }, [open]);

  async function review(e: FormEvent) {
    e.preventDefault();
    const o = build();
    if (!o) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ sql: string }>("/api/v1/admin/database/schema/preview", {
        method: "POST",
        json: { op: o },
      });
      setOp(o);
      setSql(r.sql);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await api("/api/v1/admin/database/schema/apply", { method: "POST", json: { op } });
      onDone();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title={sql ? c.sqlTitle : title} onClose={onClose} wide={wide}>
      <div className="grid gap-4">
        <ErrorBanner error={error} />
        {sql === null ? (
          <form className="grid gap-4" onSubmit={review}>
            {children}
            <div className="flex justify-end gap-2">
              <Button onClick={onClose}>{c.cancel}</Button>
              <Button type="submit" variant="primary" loading={busy}>
                {c.review}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
              {sql}
            </pre>
            <p className="text-xs text-fg-muted">{c.sqlHint}</p>
            {confirmText && (
              <Input
                label={c.dropTableText}
                name="confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={confirmText}
                autoComplete="off"
              />
            )}
            <div className="flex justify-end gap-2">
              <Button onClick={() => setSql(null)}>{c.back}</Button>
              <Button
                variant={confirmText ? "danger" : "primary"}
                onClick={() => void run()}
                loading={busy}
                disabled={Boolean(confirmText) && typed !== confirmText}
              >
                {c.apply}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ column fields */

export function ColumnFields({
  col,
  onChange,
  tables,
  compact,
}: {
  col: ColumnDraft;
  onChange: (c: ColumnDraft) => void;
  tables: string[];
  compact?: boolean;
}) {
  const c = useEditCopy();
  const set = (patch: Partial<ColumnDraft>) => onChange({ ...col, ...patch });
  return (
    <div className={`grid gap-2 ${compact ? "" : "sm:grid-cols-2"}`}>
      <Input
        label={c.name}
        name="col"
        value={col.name}
        onChange={(e) => set({ name: e.target.value.toLowerCase() })}
        pattern="[a-z_][a-z0-9_]*"
        title={c.identHint}
        required
        className="font-mono"
      />
      <label className="grid gap-1.5 text-sm font-medium">
        {c.type}
        <select
          className={select}
          value={col.type}
          onChange={(e) => set({ type: e.target.value as ColumnDraft["type"] })}
        >
          {TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </label>
      <label className="grid gap-1.5 text-sm font-medium">
        {c.default}
        <select
          className={select}
          value={col.defKind}
          onChange={(e) => set({ defKind: e.target.value as DefaultKind })}
        >
          <option value="none">{c.defNone}</option>
          {["timestamptz", "date", "time"].includes(col.type) && <option value="now">{c.defNow}</option>}
          {col.type === "date" && <option value="today">{c.defToday}</option>}
          {col.type === "uuid" && <option value="uuid">{c.defUuid}</option>}
          {col.type === "uuid" && <option value="current_user">{c.defUser}</option>}
          <option value="value">{c.defValue}</option>
        </select>
      </label>
      {col.defKind === "value" ? (
        <Input
          label={c.value}
          name="def"
          value={col.defValue}
          onChange={(e) => set({ defValue: e.target.value })}
        />
      ) : (
        <div className="hidden sm:block" />
      )}
      <label className="grid gap-1.5 text-sm font-medium">
        {c.reference}
        <select className={select} value={col.ref} onChange={(e) => set({ ref: e.target.value })}>
          <option value="">{c.refNone}</option>
          {tables.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>
      {col.ref ? (
        <label className="grid gap-1.5 text-sm font-medium">
          {c.onDelete}
          <select
            className={select}
            value={col.onDelete}
            onChange={(e) => set({ onDelete: e.target.value as ColumnDraft["onDelete"] })}
          >
            <option value="restrict">restrict</option>
            <option value="cascade">cascade</option>
            <option value="set null">set null</option>
          </select>
        </label>
      ) : (
        <div className="hidden sm:block" />
      )}
      <div className="flex flex-wrap gap-4 text-sm sm:col-span-2">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={!col.nullable}
            onChange={(e) => set({ nullable: !e.target.checked })}
            className="size-4"
          />
          {c.required}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={col.unique}
            onChange={(e) => set({ unique: e.target.checked })}
            className="size-4"
          />
          {c.unique}
        </label>
      </div>
    </div>
  );
}

/** Primary-key columns of all tables, for foreign key choices ("schema.table.column"). */
export function useRefTargets(open: boolean): string[] {
  const [targets, setTargets] = useState<string[]>([]);
  useEffect(() => {
    if (!open) return;
    api<{ items: string[] }>("/api/v1/admin/database/ref-targets")
      .then((r) => setTargets(r.items))
      .catch(() => setTargets([]));
  }, [open]);
  return targets;
}

/* ------------------------------------------------------------------ create table */

export function CreateTable({
  open,
  schema,
  onClose,
  onDone,
}: {
  open: boolean;
  schema: string;
  onClose: () => void;
  onDone: (table: string) => void;
}) {
  const c = useEditCopy();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<"tenant" | "private" | "public_read">("tenant");
  const [pk, setPk] = useState<"uuid" | "bigint">("uuid");
  const [timestamps, setTimestamps] = useState(true);
  const [comment, setComment] = useState("");
  const [cols, setCols] = useState<ColumnDraft[]>([{ ...emptyColumn(), name: "name", nullable: false }]);
  const tables = useRefTargets(open);
  useEffect(() => {
    if (open) {
      setName("");
      setCols([{ ...emptyColumn(), name: "name", nullable: false }]);
    }
  }, [open]);

  const accessOptions = [
    ["tenant", c.accessTenant, c.accessTenantHint],
    ["private", c.accessPrivate, c.accessPrivateHint],
    ["public_read", c.accessPublic, c.accessPublicHint],
  ] as const;

  return (
    <ChangeDialog
      open={open}
      title={c.newTable}
      wide
      onClose={onClose}
      onDone={() => onDone(name)}
      build={() => ({
        op: "create_table",
        schema,
        table: name.trim(),
        primaryKey: pk,
        access,
        timestamps,
        columns: cols.filter((x) => x.name.trim()).map(columnSpec),
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      })}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          label={c.tableName}
          name="table"
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase())}
          pattern="[a-z_][a-z0-9_]*"
          title={c.identHint}
          required
          className="font-mono"
        />
        <label className="grid gap-1.5 text-sm font-medium">
          {c.primaryKey}
          <select className={select} value={pk} onChange={(e) => setPk(e.target.value as "uuid" | "bigint")}>
            <option value="uuid">id uuid (gen_random_uuid())</option>
            <option value="bigint">id bigint (identity)</option>
          </select>
        </label>
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{c.access}</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {accessOptions.map(([v, label, hint]) => (
            <label
              key={v}
              className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${access === v ? "border-fg-muted" : "border-border"}`}
            >
              <input
                type="radio"
                name="access"
                checked={access === v}
                onChange={() => setAccess(v)}
                className="mt-0.5 size-4"
              />
              <span>
                <span className="font-medium">{label}</span>
                <span className="block text-xs text-fg-muted">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-2">
        <div className="text-sm font-medium">{c.columns}</div>
        {cols.map((col, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: draft rows have no identity yet
          <div key={i} className="relative rounded-lg border border-border p-3 pr-11">
            <ColumnFields
              col={col}
              tables={tables}
              onChange={(n) => setCols(cols.map((x, j) => (j === i ? n : x)))}
            />
            <Button
              size="sm"
              variant="ghost"
              className="absolute top-2 right-1"
              aria-label="remove"
              onClick={() => setCols(cols.filter((_, j) => j !== i))}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </div>
        ))}
        <div>
          <Button size="sm" onClick={() => setCols([...cols, emptyColumn()])}>
            <Plus className="size-4" aria-hidden />
            {c.addColumn}
          </Button>
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={timestamps}
          onChange={(e) => setTimestamps(e.target.checked)}
          className="size-4"
        />
        {c.timestamps}
      </label>
      <Input label={c.comment} name="comment" value={comment} onChange={(e) => setComment(e.target.value)} />
      <p className="text-xs text-fg-muted">{c.dataApi}</p>
    </ChangeDialog>
  );
}

/* ------------------------------------------------------------------ row editor */

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  identity: boolean;
  generated: boolean;
  primaryKey: boolean;
}

/** PostgreSQL array literal ({a,"b c",NULL}) for array columns; JSON text for others. */
function toText(v: unknown, type = ""): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v) && type.endsWith("[]")) {
    const el = (x: unknown): string => {
      if (x === null) return "NULL";
      if (Array.isArray(x)) return `{${x.map(el).join(",")}}`;
      const s = String(x);
      return /^[^\s{}",\\]+$/.test(s) && s.toUpperCase() !== "NULL"
        ? s
        : `"${s.replace(/[\\"]/g, (m) => `\\${m}`)}"`;
    };
    return `{${v.map(el).join(",")}}`;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Insert (row = null) or edit a row. Values are sent as text and cast by PostgreSQL. */
export function RowEditor({
  open,
  schema,
  table,
  columns,
  row,
  onClose,
  onDone,
}: {
  open: boolean;
  schema: string;
  table: string;
  columns: ColumnInfo[];
  row: Record<string, unknown> | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const c = useEditCopy();
  const [vals, setVals] = useState<Record<string, string | null>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const pks = columns.filter((x) => x.primaryKey);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setTouched(new Set());
    setConfirmDelete(false);
    setVals(
      Object.fromEntries(
        columns.map((col) => [
          col.name,
          row ? (row[col.name] === null ? null : toText(row[col.name], col.type)) : null,
        ]),
      ),
    );
  }, [open, row, columns]);

  const url = `/api/v1/admin/database/tables/${encodeURIComponent(schema)}/${encodeURIComponent(table)}/rows`;
  const key = row ? Object.fromEntries(pks.map((p) => [p.name, row[p.name] as string])) : null;
  const set = (name: string, v: string | null) => {
    setVals({ ...vals, [name]: v });
    setTouched(new Set(touched).add(name));
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const changed = Object.fromEntries([...touched].map((k) => [k, vals[k] ?? null]));
      if (row) await api(url, { method: "PATCH", json: { key, values: changed } });
      else await api(url, { method: "POST", json: { values: changed } });
      onDone();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      await api(`${url}/delete`, { method: "POST", json: { key } });
      onDone();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title={row ? c.editRow : c.addRow} onClose={onClose} wide>
      {!pks.length ? (
        <p className="text-sm text-fg-muted">{c.noPk}</p>
      ) : (
        <form className="grid gap-3" onSubmit={save}>
          <ErrorBanner error={error} />
          {columns.map((col) => {
            const auto = col.identity || col.generated;
            const v = vals[col.name] ?? null;
            const isNull = v === null;
            const hint = col.type.endsWith("[]")
              ? c.arrayHint
              : col.type.startsWith("json")
                ? c.jsonHint
                : col.type;
            return (
              <div key={col.name} className="grid gap-1.5">
                <div className="flex items-center gap-2 text-sm">
                  <span className="font-mono text-xs font-medium">{col.name}</span>
                  <span className="text-xs text-fg-muted">{hint}</span>
                  {col.primaryKey && <Badge tone="ok">PK</Badge>}
                  {col.nullable && !auto && (
                    <label className="ml-auto flex items-center gap-1 text-xs text-fg-muted">
                      <input
                        type="checkbox"
                        checked={isNull}
                        onChange={(e) => set(col.name, e.target.checked ? null : "")}
                        className="size-3.5"
                      />
                      {c.null}
                    </label>
                  )}
                </div>
                {auto || (row && col.primaryKey) ? (
                  <div className="rounded-md bg-muted px-3 py-2 font-mono text-xs text-fg-muted">
                    {row ? toText(row[col.name]) : c.generated}
                  </div>
                ) : col.type === "boolean" ? (
                  <select
                    className={select}
                    value={isNull ? "" : v}
                    onChange={(e) => set(col.name, e.target.value === "" ? null : e.target.value)}
                  >
                    {col.nullable && <option value="">NULL</option>}
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : col.type.startsWith("json") || col.type === "text" ? (
                  <textarea
                    value={v ?? ""}
                    onChange={(e) => set(col.name, e.target.value)}
                    rows={col.type === "text" ? 2 : 4}
                    placeholder={!row && col.default ? `${c.default}: ${col.default}` : isNull ? "NULL" : ""}
                    className="w-full rounded-lg border border-border bg-surface p-2 font-mono text-xs"
                  />
                ) : (
                  <input
                    value={v ?? ""}
                    onChange={(e) => set(col.name, e.target.value)}
                    placeholder={!row && col.default ? `${c.default}: ${col.default}` : isNull ? "NULL" : ""}
                    className="h-9 w-full rounded-lg border border-border bg-surface px-3 font-mono text-xs"
                  />
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap justify-end gap-2">
            {row && (
              <Button
                variant="dangerSubtle"
                className="mr-auto"
                onClick={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
                loading={busy && confirmDelete}
              >
                <Trash2 className="size-4" aria-hidden />
                {confirmDelete ? c.deleteRowText : c.deleteRow}
              </Button>
            )}
            <Button onClick={onClose}>{c.cancel}</Button>
            <Button type="submit" variant="primary" loading={busy && !confirmDelete} disabled={!touched.size}>
              {c.save}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/* ------------------------------------------------------------------ history */

function DiffCard() {
  const c = useEditCopy();
  const [sql, setSql] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      setSql((await api<{ sql: string }>("/api/v1/admin/database/diff", { method: "POST", json: {} })).sql);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  const download = () => {
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([`${sql}\n`], { type: "application/sql" }));
    a.download = `${stamp}_db_diff.sql`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Card
      title={c.diff}
      description={c.diffHint}
      actions={
        <Button size="sm" variant="primary" onClick={() => void run()} loading={busy}>
          {c.diffRun}
        </Button>
      }
    >
      <ErrorBanner error={error} />
      {sql === null ? null : sql === "" ? (
        <p className="text-sm text-ok">{c.diffNone}</p>
      ) : (
        <div className="grid gap-2">
          <pre className="max-h-96 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
            {sql}
          </pre>
          <div>
            <Button size="sm" onClick={download}>
              <Download className="size-4" aria-hidden />
              {c.download}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

export function SchemaHistory() {
  return (
    <div className="grid gap-4">
      <DiffCard />
      <HistoryList />
    </div>
  );
}

function HistoryList() {
  const c = useEditCopy();
  const { fmtDate } = useI18n();
  const [items, setItems] = useState<
    { name: string; summary: string; sql: string; createdAt: string; createdBy: string | null }[] | null
  >(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<{ items: NonNullable<typeof items> }>("/api/v1/admin/database/schema/history")
      .then((r) => setItems(r.items))
      .catch(setError);
  }, []);
  const download = () => {
    const sql = [...(items ?? [])]
      .reverse()
      .map(
        (i) =>
          `-- ${i.name} · ${i.summary} · ${i.createdAt}${i.createdBy ? ` · ${i.createdBy}` : ""}\n${i.sql}\n`,
      )
      .join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([sql], { type: "application/sql" }));
    a.download = "studio-migrations.sql";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Card
      flush
      title={c.history}
      description={c.historyHint}
      actions={
        items?.length ? (
          <Button size="sm" onClick={download}>
            <Download className="size-4" aria-hidden />
            {c.download}
          </Button>
        ) : undefined
      }
    >
      <ErrorBanner error={error} />
      {!items ? (
        !error && <Spinner />
      ) : !items.length ? (
        <EmptyState title={c.noHistory} />
      ) : (
        <ul className="divide-y divide-border">
          {items.map((i) => (
            <li key={i.name} className="grid gap-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="font-medium">{i.summary}</span>
                <span className="text-xs text-fg-muted">
                  {fmtDate(i.createdAt)}
                  {i.createdBy ? ` · ${i.createdBy}` : ""}
                </span>
              </div>
              <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                {i.sql}
              </pre>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ column actions */

export function ColumnAdd({
  schema,
  table,
  onChanged,
}: {
  schema: string;
  table: string;
  onChanged: () => void;
}) {
  const c = useEditCopy();
  const [open, setOpen] = useState(false);
  const [col, setCol] = useState<ColumnDraft>(emptyColumn());
  const tables = useRefTargets(open);
  return (
    <>
      <Button
        size="sm"
        onClick={() => {
          setCol(emptyColumn());
          setOpen(true);
        }}
      >
        <Plus className="size-4" aria-hidden />
        {c.addColumn}
      </Button>
      <ChangeDialog
        open={open}
        title={c.addColumn}
        wide
        onClose={() => setOpen(false)}
        onDone={onChanged}
        build={() => ({ op: "add_column", schema, table, column: columnSpec(col) })}
      >
        <ColumnFields col={col} onChange={setCol} tables={tables} />
      </ChangeDialog>
    </>
  );
}

export function ColumnActions({
  schema,
  table,
  col,
  onChanged,
}: {
  schema: string;
  table: string;
  col: { name: string; type: string; nullable: boolean };
  onChanged: () => void;
}) {
  const c = useEditCopy();
  const [dialog, setDialog] = useState<"rename" | "alter" | "drop" | null>(null);
  const [name, setName] = useState(col.name);
  const [nullable, setNullable] = useState(col.nullable);
  const [defKind, setDefKind] = useState<
    "keep" | "none" | "now" | "today" | "uuid" | "current_user" | "value"
  >("keep");
  const [defValue, setDefValue] = useState("");
  const base = col.type.replace(/\(.*\)/, "");
  const close = () => setDialog(null);
  return (
    <div className="flex shrink-0 gap-0.5">
      <Button
        size="sm"
        variant="ghost"
        aria-label={`${c.rename} ${col.name}`}
        onClick={() => (setName(col.name), setDialog("rename"))}
      >
        <Pencil className="size-3.5" aria-hidden />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setNullable(col.nullable);
          setDefKind("keep");
          setDialog("alter");
        }}
      >
        {c.edit}
      </Button>
      <Button
        size="sm"
        variant="dangerSubtle"
        aria-label={`${c.dropColumn} ${col.name}`}
        onClick={() => setDialog("drop")}
      >
        <Trash2 className="size-3.5" aria-hidden />
      </Button>
      <ChangeDialog
        open={dialog === "rename"}
        title={`${c.rename}: ${col.name}`}
        onClose={close}
        onDone={onChanged}
        build={() => ({ op: "rename_column", schema, table, column: col.name, to: name.trim() })}
      >
        <Input
          label={c.newName}
          name="to"
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase())}
          pattern="[a-z_][a-z0-9_]*"
          required
          className="font-mono"
        />
      </ChangeDialog>
      <ChangeDialog
        open={dialog === "alter"}
        title={`${c.edit}: ${col.name}`}
        onClose={close}
        onDone={onChanged}
        build={() => ({
          op: "alter_column",
          schema,
          table,
          column: col.name,
          ...(nullable !== col.nullable ? { nullable } : {}),
          ...(defKind !== "keep"
            ? { default: defKind === "value" ? { kind: "value", value: defValue } : { kind: defKind } }
            : {}),
        })}
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={nullable}
            onChange={(e) => setNullable(e.target.checked)}
            className="size-4"
          />
          {c.nullable}
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          {c.changeDefault}
          <select
            className={select}
            value={defKind}
            onChange={(e) => setDefKind(e.target.value as typeof defKind)}
          >
            <option value="keep">{c.keepDefault}</option>
            <option value="none">{c.defNone}</option>
            {["timestamptz", "timestamp with time zone", "date", "time without time zone"].includes(base) && (
              <option value="now">{c.defNow}</option>
            )}
            {base === "date" && <option value="today">{c.defToday}</option>}
            {base === "uuid" && <option value="uuid">{c.defUuid}</option>}
            {base === "uuid" && <option value="current_user">{c.defUser}</option>}
            <option value="value">{c.defValue}</option>
          </select>
        </label>
        {defKind === "value" && (
          <Input label={c.value} name="def" value={defValue} onChange={(e) => setDefValue(e.target.value)} />
        )}
      </ChangeDialog>
      <ChangeDialog
        open={dialog === "drop"}
        title={`${c.dropColumn}: ${col.name}`}
        onClose={close}
        onDone={onChanged}
        build={() => ({ op: "drop_column", schema, table, column: col.name })}
        confirmText={col.name}
      >
        <p className="text-sm text-fg-muted">{c.dropColumnText}</p>
      </ChangeDialog>
    </div>
  );
}
