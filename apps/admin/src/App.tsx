import {
  ArrowRightLeft,
  Bot,
  Building2,
  Database as DatabaseIcon,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Mail as MailIcon,
  Menu,
  Monitor,
  Moon,
  ScrollText,
  Settings2,
  ShieldCheck,
  SquareFunction,
  Sun,
  Users as UsersIcon,
  X,
} from "lucide-react";
import { type ComponentType, useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner } from "./components/ui";
import { api } from "./lib/api";
import { saveTheme, storedTheme, type Theme, useI18n } from "./lib/i18n";
import { Dashboard } from "./pages/Dashboard";
import { Database } from "./pages/Database";
import { Audit, Jobs, Tenants, Users } from "./pages/Lists";
import { Login } from "./pages/Login";
import { Mail } from "./pages/Mail";
import { Mcp } from "./pages/Mcp";
import { Migration } from "./pages/Migration";
import { Functions, Secrets, Storage } from "./pages/Platform";
import { Security, System } from "./pages/Security";
import { SetupWizard } from "./pages/Setup";

interface SessionInfo {
  user: { id: string; email: string; name: string; role?: string | null; twoFactorEnabled?: boolean | null };
  session: { id: string };
}

type Route =
  | "dashboard"
  | "users"
  | "tenants"
  | "database"
  | "storage"
  | "functions"
  | "secrets"
  | "jobs"
  | "audit"
  | "security"
  | "system"
  | "migration"
  | "mcp"
  | "mail";
type Label = Parameters<ReturnType<typeof useI18n>["t"]>[0];
interface NavItem {
  route: Route;
  icon: ComponentType<{ className?: string }>;
  label: Label;
  module?: string;
}
const NAV_GROUPS: { label: Label | null; items: NavItem[] }[] = [
  { label: null, items: [{ route: "dashboard", icon: LayoutDashboard, label: "nav.dashboard" }] },
  {
    label: "nav.groupIdentity",
    items: [
      { route: "users", icon: UsersIcon, label: "nav.users" },
      { route: "tenants", icon: Building2, label: "nav.tenants" },
    ],
  },
  {
    label: "nav.groupPlatform",
    items: [
      { route: "database", icon: DatabaseIcon, label: "nav.database" },
      { route: "storage", icon: HardDrive, label: "nav.storage" },
      { route: "functions", icon: SquareFunction, label: "nav.functions" },
      { route: "secrets", icon: KeyRound, label: "nav.secrets" },
      { route: "jobs", icon: ListChecks, label: "nav.jobs" },
    ],
  },
  {
    label: "nav.groupOperations",
    items: [
      { route: "audit", icon: ScrollText, label: "nav.audit" },
      { route: "mail", icon: MailIcon, label: "nav.mail" },
      { route: "system", icon: Settings2, label: "nav.system" },
      { route: "migration", icon: ArrowRightLeft, label: "nav.migration", module: "migration" },
      { route: "mcp", icon: Bot, label: "nav.mcp", module: "mcp" },
    ],
  },
  { label: "nav.groupAccount", items: [{ route: "security", icon: ShieldCheck, label: "nav.security" }] },
];
const NAV = NAV_GROUPS.flatMap((g) => g.items);

function routeFromPath(): Route | "setup" {
  const seg = location.pathname.replace(/^\/admin\/?/, "").split("/")[0] ?? "";
  if (seg === "setup") return "setup";
  return (NAV.find((n) => n.route === seg)?.route ?? "dashboard") as Route;
}

export function App() {
  const { t, lang, setLang } = useI18n();
  const [route, setRoute] = useState<Route | "setup">(routeFromPath);
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [setupRequired, setSetupRequired] = useState(false);
  const [require2fa, setRequire2fa] = useState(false);
  const [modules, setModules] = useState<string[]>([]);
  const [drawer, setDrawer] = useState(false);
  const drawerRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = drawerRef.current;
    if (!d) return;
    if (drawer && !d.open) d.showModal();
    if (!drawer && d.open) d.close();
  }, [drawer]);
  const [theme, setTheme] = useState<Theme>(storedTheme);

  const navigate = (r: Route) => {
    history.pushState(null, "", `/admin/${r === "dashboard" ? "" : r}`);
    setRoute(r);
  };
  useEffect(() => {
    const onPop = () => setRoute(routeFromPath());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const status = await api<{ required: boolean; adminRequire2fa?: boolean }>("/api/v1/setup/status");
      setSetupRequired(status.required);
      setRequire2fa(Boolean(status.adminRequire2fa));
      const s = await api<SessionInfo | null>("/api/auth/get-session");
      setSession(s);
      const oauthReturn = new URLSearchParams(location.search).get("oauth_return");
      if (
        s?.user.role === "admin" &&
        s.user.twoFactorEnabled &&
        oauthReturn?.startsWith("/oauth/mcp/authorize?")
      ) {
        location.assign(oauthReturn);
        return;
      }
      if (s?.user.role === "admin") {
        api<{ modules: string[] }>("/api/v1/admin/overview")
          .then((o) => setModules(o.modules))
          .catch(() => setModules([]));
      }
    } catch {
      setSession(null);
    }
  }, []);
  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  if (session === undefined) return <Spinner />;
  if (setupRequired || route === "setup") {
    if (setupRequired)
      return (
        <SetupWizard
          onDone={(target) => {
            const next: Route = target === "migration" ? "migration" : "dashboard";
            history.replaceState(null, "", `/admin/${next === "dashboard" ? "" : next}`);
            setRoute(next);
            void loadSession();
          }}
        />
      );
  }
  if (!session) return <Login onSignedIn={() => void loadSession()} />;
  if (session.user.role !== "admin") {
    return (
      <main className="grid min-h-dvh place-items-center px-4 text-center">
        <div className="grid gap-4">
          <p>{t("login.notAdmin")}</p>
          <Button
            onClick={() => void api("/api/auth/sign-out", { method: "POST", json: {} }).then(loadSession)}
          >
            {t("app.signOut")}
          </Button>
        </div>
      </main>
    );
  }

  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const cycleTheme = () => {
    const next: Theme = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
    saveTheme(next);
    setTheme(next);
  };
  // With AUTH_ADMIN_REQUIRE_2FA the server rejects admin API calls until 2FA is on: only the security page works.
  const locked = require2fa && !session.user.twoFactorEnabled;
  const page: Route = locked ? "security" : route === "setup" ? "dashboard" : route;
  const visible = (n: NavItem) =>
    (!locked || n.route === "security") && (!n.module || modules.includes(n.module));
  const signOut = () => void api("/api/auth/sign-out", { method: "POST", json: {} }).then(loadSession);
  const current = NAV.find((n) => n.route === page);

  const nav = (onPick?: () => void) => (
    <nav aria-label={t("nav.main")} className="grid gap-5">
      {NAV_GROUPS.map((g) => {
        const items = g.items.filter(visible);
        if (!items.length) return null;
        return (
          <div key={g.label ?? "main"} className="grid gap-0.5">
            {g.label && (
              <div className="px-3 pb-1 text-[11px] font-medium tracking-wide text-fg-muted uppercase">
                {t(g.label)}
              </div>
            )}
            {items.map(({ route: r, icon: Icon, label }) => (
              <a
                key={r}
                href={`/admin/${r === "dashboard" ? "" : r}`}
                aria-current={page === r ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(r);
                  onPick?.();
                }}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${page === r ? "bg-muted font-medium text-fg" : "text-fg-muted hover:bg-muted/70 hover:text-fg"}`}
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                {t(label)}
              </a>
            ))}
          </div>
        );
      })}
    </nav>
  );

  const account = (
    <div className="grid gap-2 border-t border-border p-3">
      <div className="truncate px-1 text-xs text-fg-muted" title={session.user.email}>
        {session.user.email}
      </div>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          onClick={cycleTheme}
          aria-label={t("app.theme")}
          title={t("app.theme")}
        >
          <ThemeIcon className="size-4" aria-hidden />
          <span className="text-xs">{t(`app.theme_${theme}` as Label)}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("app.language")}
          title={t("app.language")}
          onClick={() => setLang(lang === "de" ? "en" : "de")}
        >
          <span className="text-xs font-semibold">{lang.toUpperCase()}</span>
        </Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={signOut} title={t("app.signOut")}>
          <LogOut className="size-4" aria-hidden />
          <span className="sr-only">{t("app.signOut")}</span>
        </Button>
      </div>
    </div>
  );

  const brand = (
    <div className="flex items-center gap-2.5 font-semibold tracking-tight">
      <span className="grid size-7 place-items-center rounded-lg bg-accent text-[13px] font-bold text-accent-fg">
        L
      </span>
      LorzoBase
      <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">admin</span>
    </div>
  );

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[240px_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:m-2 focus:rounded focus:bg-surface focus:p-2"
      >
        {t("app.skip")}
      </a>
      {/* Desktop sidebar */}
      <aside className="hidden border-r border-border bg-surface md:sticky md:top-0 md:flex md:h-dvh md:flex-col">
        <div className="px-5 pt-5 pb-6">{brand}</div>
        <div className="flex-1 overflow-y-auto px-2 pb-4">{nav()}</div>
        {account}
      </aside>
      {/* Phone: top bar + drawer */}
      <header className="sticky top-0 z-20 flex items-center gap-2 border-b border-border bg-surface/90 px-2 py-2 backdrop-blur md:hidden">
        <Button variant="ghost" size="sm" aria-label={t("nav.open")} onClick={() => setDrawer(true)}>
          <Menu className="size-5" aria-hidden />
        </Button>
        <span className="truncate text-sm font-semibold">{current ? t(current.label) : "LorzoBase"}</span>
      </header>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click only; Esc closes natively */}
      <dialog
        ref={drawerRef}
        onClose={() => setDrawer(false)}
        onClick={(e) => {
          if (e.target === drawerRef.current) setDrawer(false);
        }}
        aria-label={t("nav.main")}
        className="drawer m-0 h-dvh max-h-dvh w-[min(84vw,300px)] border-r border-border bg-surface p-0 text-fg"
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between px-4 py-3">
            {brand}
            <Button variant="ghost" size="sm" aria-label={t("nav.close")} onClick={() => setDrawer(false)}>
              <X className="size-5" aria-hidden />
            </Button>
          </div>
          <div className="flex-1 overflow-y-auto px-2 py-2">{nav(() => setDrawer(false))}</div>
          {account}
        </div>
      </dialog>
      <main id="main" className="mx-auto w-full min-w-0 max-w-6xl px-4 py-6 md:px-8 md:py-8">
        {locked && (
          <div role="alert" className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
            {t("security.2faRequired")}
          </div>
        )}
        {page === "dashboard" && <Dashboard />}
        {page === "users" && <Users selfId={session.user.id} />}
        {page === "tenants" && <Tenants />}
        {page === "database" && <Database />}
        {page === "storage" && <Storage />}
        {page === "functions" && <Functions />}
        {page === "secrets" && <Secrets />}
        {page === "jobs" && <Jobs />}
        {page === "audit" && <Audit />}
        {page === "migration" && <Migration />}
        {page === "mcp" && <Mcp />}
        {page === "mail" && <Mail />}
        {page === "security" && (
          <Security
            currentSessionId={session.session.id}
            twoFactorEnabled={Boolean(session.user.twoFactorEnabled)}
            onChanged={() => void loadSession()}
          />
        )}
        {page === "system" && <System />}
      </main>
    </div>
  );
}
