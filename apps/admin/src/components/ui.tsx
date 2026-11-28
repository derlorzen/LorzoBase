import { AlertTriangle, Loader2 } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  type ComponentType,
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  useEffect,
  useRef,
} from "react";
import { useI18n } from "../lib/i18n";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

type Variant = "primary" | "secondary" | "ghost" | "danger" | "dangerSubtle";
const variants: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg shadow-xs hover:opacity-90",
  secondary: "bg-surface border border-border shadow-xs hover:bg-muted",
  ghost: "text-fg-muted hover:bg-muted hover:text-fg",
  danger: "bg-danger text-white shadow-xs hover:opacity-90",
  // Row-level destructive actions: quiet until hovered, confirmed in a dialog.
  dangerSubtle: "text-danger hover:bg-danger/10",
};

export function Button({
  variant = "secondary",
  size = "md",
  loading,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || loading}
      className={cx(
        "inline-flex shrink-0 items-center justify-center gap-2 rounded-lg font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50",
        size === "sm" ? "h-8 px-3 text-sm" : "h-10 px-4 text-sm",
        variants[variant],
        className,
      )}
    >
      {loading && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { label?: string }>(
  function Input({ label, className, id, ...rest }, ref) {
    const inputId = id ?? rest.name;
    const input = (
      <input
        ref={ref}
        id={inputId}
        {...rest}
        className={cx(
          "h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm placeholder:text-fg-muted focus:border-fg-muted",
          className,
        )}
      />
    );
    if (!label) return input;
    return (
      <label htmlFor={inputId} className="grid gap-1.5 text-sm font-medium">
        {label}
        {input}
      </label>
    );
  },
);

export function Card({
  title,
  description,
  actions,
  children,
  className,
  flush,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** No inner padding (tables that run edge to edge). */
  flush?: boolean;
}) {
  return (
    <section className={cx("min-w-0 rounded-xl border border-border bg-surface shadow-xs", className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{title}</h2>
            {description && <p className="mt-0.5 text-xs text-fg-muted">{description}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={flush ? "" : "p-4"}>{children}</div>
    </section>
  );
}

/** Empty state: what is missing and what to do about it. */
export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="grid justify-items-center gap-2 px-4 py-10 text-center">
      {Icon && (
        <div className="mb-1 grid size-10 place-items-center rounded-full bg-muted text-fg-muted">
          <Icon className="size-5" aria-hidden />
        </div>
      )}
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="max-w-md text-sm text-fg-muted">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/** Generic modal on the native <dialog> element (focus trap, Esc, backdrop). */
export function Modal({
  open,
  title,
  description,
  children,
  onClose,
  wide,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click only; Esc closes natively
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      aria-labelledby="modal-title"
      className={cx(
        "m-auto max-h-[90dvh] rounded-xl border border-border bg-surface p-0 text-fg shadow-xl",
        wide ? "w-[min(94vw,720px)]" : "w-[min(94vw,480px)]",
      )}
    >
      <div className="grid gap-4 p-5">
        <div>
          <h2 id="modal-title" className="text-base font-semibold">
            {title}
          </h2>
          {description && <p className="mt-1 text-sm text-fg-muted">{description}</p>}
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "ok" | "warn" | "danger";
  children: ReactNode;
}) {
  const tones = {
    neutral: "bg-muted text-fg-muted",
    ok: "bg-ok/12 text-ok",
    warn: "bg-warn/12 text-warn",
    danger: "bg-danger/12 text-danger",
  };
  return (
    <span
      className={cx("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tones[tone])}
    >
      {children}
    </span>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: "ok" | "warn" | "danger";
}) {
  return (
    <div className="rounded-xl border border-border bg-surface p-4 shadow-xs">
      <div className="text-xs font-medium text-fg-muted">{label}</div>
      <div
        className={cx(
          "mt-1 text-2xl font-semibold tabular-nums",
          tone === "danger" && "text-danger",
          tone === "warn" && "text-warn",
        )}
      >
        {value}
      </div>
      {hint && <div className="mt-1 text-xs text-fg-muted">{hint}</div>}
    </div>
  );
}

export function ErrorBanner({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-lg border border-danger/30 bg-danger/8 p-3 text-sm text-danger"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="flex-1">{msg}</div>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          {t("app.retry")}
        </Button>
      )}
    </div>
  );
}

export function Spinner() {
  const { t } = useI18n();
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-fg-muted" role="status">
      <Loader2 className="size-4 animate-spin" aria-hidden /> {t("app.loading")}
    </div>
  );
}

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  className?: string;
  /** Hidden on small screens. */
  wide?: boolean;
}

export function DataTable<T>({
  rows,
  columns,
  rowKey,
}: {
  rows: T[];
  columns: Column<T>[];
  rowKey: (r: T) => string;
}) {
  const { t } = useI18n();
  if (!rows.length) return <p className="px-4 py-10 text-center text-sm text-fg-muted">{t("app.empty")}</p>;
  return (
    <>
      {/* Phones: stacked cards instead of a wide table (no horizontal page scroll). */}
      <ul className="grid gap-2 p-3 md:hidden">
        {rows.map((r) => {
          const [first, ...rest] = columns;
          const fields = rest.filter((c) => typeof c.header === "string" && c.header !== "");
          const extra = rest.filter((c) => !(typeof c.header === "string" && c.header !== ""));
          return (
            <li key={rowKey(r)} className="grid gap-2 rounded-lg border border-border p-3 text-sm">
              {first && <div className="min-w-0">{first.cell(r)}</div>}
              {fields.length > 0 && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                  {fields.map((c) => (
                    <div key={c.key} className="contents">
                      <dt className="text-xs text-fg-muted">{c.header}</dt>
                      <dd className="min-w-0 text-right">{c.cell(r)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {extra.map((c) => (
                <div key={c.key} className="min-w-0 border-t border-border pt-2 empty:hidden">
                  {c.cell(r)}
                </div>
              ))}
            </li>
          );
        })}
      </ul>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-border text-xs text-fg-muted">
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={cx("px-4 py-2 font-medium", c.wide && "hidden lg:table-cell", c.className)}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={rowKey(r)} className="border-b border-border last:border-0 hover:bg-muted/50">
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={cx("px-4 py-2.5 align-middle", c.wide && "hidden lg:table-cell", c.className)}
                  >
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Accessible confirmation dialog based on the native <dialog> element. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="confirm-title"
      className="m-auto w-[min(92vw,440px)] rounded-xl border border-border bg-surface p-0 text-fg shadow-xl"
    >
      <form
        method="dialog"
        className="grid gap-4 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm();
        }}
      >
        <h2 id="confirm-title" className="text-base font-semibold">
          {title}
        </h2>
        {children && <div className="text-sm text-fg-muted">{children}</div>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("app.cancel")}</Button>
          <Button type="submit" variant={danger ? "danger" : "primary"} loading={busy}>
            {confirmLabel ?? t("app.confirm")}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-balance">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm text-fg-muted text-pretty">{description}</p>}
      </div>
      {actions && <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{actions}</div>}
    </div>
  );
}
