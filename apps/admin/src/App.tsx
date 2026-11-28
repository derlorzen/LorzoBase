import {
  Activity,
  Building2,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Monitor,
  Moon,
  ScrollText,
  Settings2,
  ShieldCheck,
  SquareFunction,
  Sun,
  Users as UsersIcon,
} from "lucide-react";
import { type ComponentType, useCallback, useEffect, useState } from "react";
import { Button, Spinner } from "./components/ui";
import { api } from "./lib/api";
import { saveTheme, storedTheme, type Theme, useI18n } from "./lib/i18n";
import { Dashboard } from "./pages/Dashboard";
import { Audit, Jobs, Tenants, Users } from "./pages/Lists";
import { Login, Setup } from "./pages/Login";
import { Functions, Secrets, Storage } from "./pages/Platform";
import { Security, System } from "./pages/Security";

interface SessionInfo {
  user: { id: string; email: string; name: string; role?: string | null; twoFactorEnabled?: boolean | null };
  session: { id: string };
}

type Route =
  | "dashboard"
  | "users"
  | "tenants"
  | "storage"
  | "functions"
  | "secrets"
  | "jobs"
  | "audit"
  | "security"
  | "system";
const NAV: {
  route: Route;
  icon: ComponentType<{ className?: string }>;
  label: Parameters<ReturnType<typeof useI18n>["t"]>[0];
}[] = [
  { route: "dashboard", icon: LayoutDashboard, label: "nav.dashboard" },
  { route: "users", icon: UsersIcon, label: "nav.users" },
  { route: "tenants", icon: Building2, label: "nav.tenants" },
  { route: "storage", icon: HardDrive, label: "nav.storage" },
  { route: "functions", icon: SquareFunction, label: "nav.functions" },
  { route: "secrets", icon: KeyRound, label: "nav.secrets" },
  { route: "jobs", icon: ListChecks, label: "nav.jobs" },
  { route: "audit", icon: ScrollText, label: "nav.audit" },
  { route: "security", icon: ShieldCheck, label: "nav.security" },
  { route: "system", icon: Settings2, label: "nav.system" },
];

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
      setSession(await api<SessionInfo | null>("/api/auth/get-session"));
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
        <Setup
          onDone={() => {
            history.replaceState(null, "", "/admin/");
            void loadSession();
            setRoute("dashboard");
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

  const cycleTheme = () => {
    const next: Theme = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
    saveTheme(next);
    setTheme(next);
  };
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  // With AUTH_ADMIN_REQUIRE_2FA the server rejects admin API calls until 2FA is on: only the security page works.
  const locked = require2fa && !session.user.twoFactorEnabled;
  const page = locked ? "security" : route === "setup" ? "dashboard" : route;

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[232px_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:m-2 focus:rounded focus:bg-surface focus:p-2"
      >
        Skip to content
      </a>
      <aside className="border-b border-border bg-surface md:sticky md:top-0 md:h-dvh md:border-r md:border-b-0">
        <div className="flex items-center justify-between gap-2 px-4 py-3 md:py-5">
          <div className="flex items-center gap-2 font-semibold">
            <Activity className="size-5" aria-hidden /> LorzoBase
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("app.theme")}
              title={t("app.theme")}
              onClick={cycleTheme}
            >
              <ThemeIcon className="size-4" aria-hidden />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("app.language")}
              onClick={() => setLang(lang === "de" ? "en" : "de")}
            >
              {lang.toUpperCase()}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="md:hidden"
              aria-label={t("app.signOut")}
              onClick={() => void api("/api/auth/sign-out", { method: "POST", json: {} }).then(loadSession)}
            >
              <LogOut className="size-4" aria-hidden />
            </Button>
          </div>
        </div>
        <nav
          aria-label="Main"
          className="flex max-w-full gap-1 overflow-x-auto px-2 pb-2 md:grid md:overflow-visible md:pb-0"
        >
          {NAV.filter((n) => !locked || n.route === "security").map(({ route: r, icon: Icon, label }) => (
            <a
              key={r}
              href={`/admin/${r === "dashboard" ? "" : r}`}
              aria-current={page === r ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                navigate(r);
              }}
              className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm ${page === r ? "bg-muted font-medium" : "text-fg-muted hover:bg-muted hover:text-fg"}`}
            >
              <Icon className="size-4" aria-hidden />
              {t(label)}
            </a>
          ))}
        </nav>
        <div className="hidden px-4 py-4 text-xs text-fg-muted md:absolute md:bottom-0 md:block md:w-[232px]">
          <div className="truncate">{session.user.email}</div>
          <button
            type="button"
            className="mt-2 inline-flex items-center gap-1 hover:text-fg"
            onClick={() => void api("/api/auth/sign-out", { method: "POST", json: {} }).then(loadSession)}
          >
            <LogOut className="size-3.5" aria-hidden /> {t("app.signOut")}
          </button>
        </div>
      </aside>
      <main id="main" className="mx-auto w-full min-w-0 max-w-6xl px-4 py-6 md:px-8">
        {locked && (
          <div role="alert" className="mb-4 rounded-lg border border-warn bg-warn/10 p-3 text-sm">
            {t("security.2faRequired")}
          </div>
        )}
        {page === "dashboard" && <Dashboard />}
        {page === "users" && <Users selfId={session.user.id} />}
        {page === "tenants" && <Tenants />}
        {page === "storage" && <Storage />}
        {page === "functions" && <Functions />}
        {page === "secrets" && <Secrets />}
        {page === "jobs" && <Jobs />}
        {page === "audit" && <Audit />}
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
