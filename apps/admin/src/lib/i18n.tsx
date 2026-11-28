import { createContext, type ReactNode, useContext, useMemo, useState } from "react";

const de = {
  "nav.dashboard": "Übersicht",
  "nav.users": "Benutzer",
  "nav.tenants": "Mandanten",
  "nav.jobs": "Jobs",
  "nav.audit": "Logs",
  "nav.security": "Sicherheit",
  "nav.system": "System",
  "app.signOut": "Abmelden",
  "app.search": "Suchen…",
  "app.loadMore": "Mehr laden",
  "app.cancel": "Abbrechen",
  "app.confirm": "Bestätigen",
  "app.empty": "Keine Einträge vorhanden.",
  "app.loading": "Lädt…",
  "app.error": "Fehler",
  "app.retry": "Erneut versuchen",
  "app.theme": "Darstellung",
  "app.language": "Sprache",
  "login.title": "Anmeldung Plattform-Administration",
  "login.email": "E-Mail-Adresse",
  "login.password": "Passwort",
  "login.submit": "Anmelden",
  "login.passkey": "Mit Passkey anmelden",
  "login.otp": "Code aus der Authenticator-App",
  "login.verify": "Code bestätigen",
  "login.notAdmin": "Dieses Konto hat keine Administrationsrechte.",
  "setup.title": "Ersteinrichtung",
  "setup.intro": "Lege den ersten Plattform-Administrator an. Den Setup-Token findest du im Server-Log.",
  "setup.token": "Setup-Token",
  "setup.name": "Name",
  "setup.submit": "Administrator anlegen",
  "setup.done": "Einrichtung abgeschlossen. Du kannst dich jetzt anmelden.",
  "dash.title": "Übersicht",
  "dash.users": "Benutzer",
  "dash.tenants": "Mandanten",
  "dash.sessions": "Aktive Sessions",
  "dash.db": "Datenbank",
  "dash.memory": "Arbeitsspeicher (RSS)",
  "dash.cpu": "CPU",
  "dash.connections": "DB-Verbindungen",
  "dash.failedJobs": "Fehlgeschlagene Jobs",
  "dash.mailFailures": "Mail-Fehler (24 h)",
  "dash.uptime": "Laufzeit",
  "dash.new30": "neu in 30 Tagen",
  "dash.health": "Systemzustand",
  "dash.allGood": "Alle Systeme betriebsbereit",
  "dash.attention": "Aufmerksamkeit erforderlich",
  "users.title": "Benutzer",
  "users.email": "E-Mail",
  "users.status": "Status",
  "users.created": "Registriert",
  "users.lastActive": "Zuletzt aktiv",
  "users.verified": "verifiziert",
  "users.unverified": "unverifiziert",
  "users.banned": "gesperrt",
  "users.active": "aktiv",
  "users.ban": "Sperren",
  "users.unban": "Entsperren",
  "users.revoke": "Sessions beenden",
  "users.banConfirm": "Benutzer sperren? Alle aktiven Sessions werden beendet.",
  "users.revokeConfirm": "Alle Sessions dieses Benutzers beenden?",
  "users.reason": "Grund (optional, nur intern sichtbar)",
  "tenants.title": "Mandanten",
  "tenants.name": "Name",
  "tenants.owner": "Eigentümer",
  "tenants.members": "Mitglieder",
  "tenants.suspend": "Sperren",
  "tenants.activate": "Aktivieren",
  "tenants.suspendConfirm": "Mandant sperren? Mitglieder und API-Keys verlieren sofort den Zugriff.",
  "jobs.title": "Jobs",
  "jobs.queue": "Queue",
  "jobs.queued": "Wartend",
  "jobs.active": "Aktiv",
  "jobs.failed": "Fehlgeschlagen",
  "jobs.total": "Gesamt",
  "jobs.disabled": "Das Jobs-Modul ist deaktiviert.",
  "audit.title": "Audit-Log",
  "audit.time": "Zeitpunkt",
  "audit.action": "Aktion",
  "audit.actor": "Akteur",
  "audit.target": "Ziel",
  "audit.filter": "Nach Aktion filtern (Präfix)",
  "system.backups": "Datenbank-Backups",
  "system.requests": "Fehlerhafte und langsame Anfragen (diese Instanz)",
  "system.refresh": "Aktualisieren",
  "system.noRequests": "Keine Einträge.",
  "system.backupNow": "Backup erstellen",
  "system.noBackups": "Noch keine Backups.",
  "system.verify": "Prüfen",
  "system.restoreHint": "Wiederherstellen nur per CLI: lorz backup:restore <id> --target <db-url>",
  "security.title": "Sicherheit",
  "security.sessions": "Deine Sessions",
  "security.current": "diese Sitzung",
  "security.revoke": "Beenden",
  "security.revokeOthers": "Alle anderen beenden",
  "security.2fa": "Zwei-Faktor-Authentifizierung",
  "security.2faOn": "Aktiv",
  "security.2faRequired":
    "Für den Admin-Bereich ist Zwei-Faktor-Authentifizierung vorgeschrieben. Richte sie hier ein, danach sind alle Bereiche freigeschaltet.",
  "security.2faOff": "Nicht aktiv – für Administratoren dringend empfohlen.",
  "security.2faEnable": "2FA einrichten",
  "security.2faDisable": "2FA deaktivieren",
  "security.2faScan": "Füge diesen Schlüssel in deiner Authenticator-App hinzu und bestätige mit einem Code.",
  "security.backupCodes": "Backup-Codes (einmalig sichtbar, sicher aufbewahren)",
  "security.passkeys": "Passkeys",
  "security.passkeyAdd": "Passkey hinzufügen",
  "security.passkeyName": "Name des Geräts",
  "security.passkeyUnsupported": "Dieser Browser unterstützt keine Passkeys.",
  "security.passwordConfirm": "Zur Bestätigung dein Passwort",
  "system.title": "System",
  "system.version": "Version",
  "system.modules": "Aktive Module",
  "system.node": "Node.js",
  "system.postgres": "PostgreSQL",
  "system.pools": "Connection Pools",
  "system.openapi": "OpenAPI-Spezifikation",
  "nav.storage": "Storage",
  "nav.secrets": "Secrets",
  "nav.functions": "Functions",
  "storage.title": "Storage",
  "storage.drivers": "Verfügbare Treiber",
  "storage.new": "Neuer Bucket",
  "storage.name": "Name",
  "storage.driver": "Treiber",
  "storage.public": "Öffentlich",
  "storage.tenantScoped": "Mandantenbezogen",
  "storage.encrypted": "Verschlüsselt",
  "storage.maxSize": "Max. Dateigröße (MB)",
  "storage.mimeTypes": "Erlaubte Typen (z. B. image/*, application/pdf)",
  "storage.retention": "Aufbewahrung (Tage, leer = unbegrenzt)",
  "storage.objects": "Objekte",
  "storage.size": "Belegt",
  "storage.delete": "Bucket löschen",
  "storage.deleteConfirm": "Bucket löschen? Das geht nur, wenn er leer ist.",
  "secrets.title": "Secrets",
  "secrets.intro":
    "Werte werden verschlüsselt gespeichert und nie wieder angezeigt. Ein neuer Wert erzeugt eine neue Version.",
  "secrets.name": "Name (GROSS_MIT_UNTERSTRICH)",
  "secrets.value": "Wert",
  "secrets.description": "Beschreibung",
  "secrets.save": "Speichern / rotieren",
  "secrets.version": "Version",
  "secrets.updated": "Aktualisiert",
  "secrets.delete": "Löschen",
  "secrets.deleteConfirm":
    "Secret samt aller Versionen löschen? Funktionen, die es nutzen, schlagen danach fehl.",
  "functions.title": "Functions",
  "functions.auth": "Zugriff",
  "functions.trigger": "Auslöser",
  "functions.calls": "Aufrufe 24 h",
  "functions.errors": "Fehler",
  "functions.latency": "p50 / p95",
  "functions.lastRun": "Zuletzt",
  "functions.none":
    "Keine Funktionen registriert. Lege Module in LORZ_FUNCTIONS_DIR ab oder übergib sie an buildApp().",
  "system.realtime": "Realtime-Verbindungen",
} as const;

type Key = keyof typeof de;
const en: Record<Key, string> = {
  "nav.dashboard": "Overview",
  "nav.users": "Users",
  "nav.tenants": "Tenants",
  "nav.jobs": "Jobs",
  "nav.audit": "Logs",
  "nav.security": "Security",
  "nav.system": "System",
  "app.signOut": "Sign out",
  "app.search": "Search…",
  "app.loadMore": "Load more",
  "app.cancel": "Cancel",
  "app.confirm": "Confirm",
  "app.empty": "Nothing here yet.",
  "app.loading": "Loading…",
  "app.error": "Error",
  "app.retry": "Retry",
  "app.theme": "Theme",
  "app.language": "Language",
  "login.title": "Platform administration sign-in",
  "login.email": "Email address",
  "login.password": "Password",
  "login.submit": "Sign in",
  "login.passkey": "Sign in with passkey",
  "login.otp": "Code from your authenticator app",
  "login.verify": "Verify code",
  "login.notAdmin": "This account has no administrator rights.",
  "setup.title": "First-run setup",
  "setup.intro": "Create the first platform administrator. The setup token is printed in the server log.",
  "setup.token": "Setup token",
  "setup.name": "Name",
  "setup.submit": "Create administrator",
  "setup.done": "Setup complete. You can sign in now.",
  "dash.title": "Overview",
  "dash.users": "Users",
  "dash.tenants": "Tenants",
  "dash.sessions": "Active sessions",
  "dash.db": "Database",
  "dash.memory": "Memory (RSS)",
  "dash.cpu": "CPU",
  "dash.connections": "DB connections",
  "dash.failedJobs": "Failed jobs",
  "dash.mailFailures": "Mail failures (24h)",
  "dash.uptime": "Uptime",
  "dash.new30": "new in 30 days",
  "dash.health": "System health",
  "dash.allGood": "All systems operational",
  "dash.attention": "Needs attention",
  "users.title": "Users",
  "users.email": "Email",
  "users.status": "Status",
  "users.created": "Joined",
  "users.lastActive": "Last active",
  "users.verified": "verified",
  "users.unverified": "unverified",
  "users.banned": "banned",
  "users.active": "active",
  "users.ban": "Ban",
  "users.unban": "Unban",
  "users.revoke": "End sessions",
  "users.banConfirm": "Ban this user? All active sessions will be ended.",
  "users.revokeConfirm": "End all sessions of this user?",
  "users.reason": "Reason (optional, internal only)",
  "tenants.title": "Tenants",
  "tenants.name": "Name",
  "tenants.owner": "Owner",
  "tenants.members": "Members",
  "tenants.suspend": "Suspend",
  "tenants.activate": "Activate",
  "tenants.suspendConfirm": "Suspend this tenant? Members and API keys lose access immediately.",
  "jobs.title": "Jobs",
  "jobs.queue": "Queue",
  "jobs.queued": "Queued",
  "jobs.active": "Active",
  "jobs.failed": "Failed",
  "jobs.total": "Total",
  "jobs.disabled": "The jobs module is disabled.",
  "audit.title": "Audit log",
  "audit.time": "Time",
  "audit.action": "Action",
  "audit.actor": "Actor",
  "audit.target": "Target",
  "audit.filter": "Filter by action (prefix)",
  "system.backups": "Database backups",
  "system.requests": "Failed and slow requests (this instance)",
  "system.refresh": "Refresh",
  "system.noRequests": "No entries.",
  "system.backupNow": "Create backup",
  "system.noBackups": "No backups yet.",
  "system.verify": "Verify",
  "system.restoreHint": "Restore via CLI only: lorz backup:restore <id> --target <db-url>",
  "security.title": "Security",
  "security.sessions": "Your sessions",
  "security.current": "this session",
  "security.revoke": "End",
  "security.revokeOthers": "End all others",
  "security.2fa": "Two-factor authentication",
  "security.2faOn": "Enabled",
  "security.2faRequired":
    "Two-factor authentication is required for the admin area. Set it up here to unlock all sections.",
  "security.2faOff": "Not enabled – strongly recommended for administrators.",
  "security.2faEnable": "Set up 2FA",
  "security.2faDisable": "Disable 2FA",
  "security.2faScan": "Add this key to your authenticator app and confirm with a code.",
  "security.backupCodes": "Backup codes (shown once, store safely)",
  "security.passkeys": "Passkeys",
  "security.passkeyAdd": "Add passkey",
  "security.passkeyName": "Device name",
  "security.passkeyUnsupported": "This browser does not support passkeys.",
  "security.passwordConfirm": "Your password to confirm",
  "system.title": "System",
  "system.version": "Version",
  "system.modules": "Enabled modules",
  "system.node": "Node.js",
  "system.postgres": "PostgreSQL",
  "system.pools": "Connection pools",
  "system.openapi": "OpenAPI specification",
  "nav.storage": "Storage",
  "nav.secrets": "Secrets",
  "nav.functions": "Functions",
  "storage.title": "Storage",
  "storage.drivers": "Available drivers",
  "storage.new": "New bucket",
  "storage.name": "Name",
  "storage.driver": "Driver",
  "storage.public": "Public",
  "storage.tenantScoped": "Tenant-scoped",
  "storage.encrypted": "Encrypted",
  "storage.maxSize": "Max file size (MB)",
  "storage.mimeTypes": "Allowed types (e.g. image/*, application/pdf)",
  "storage.retention": "Retention (days, empty = unlimited)",
  "storage.objects": "Objects",
  "storage.size": "Used",
  "storage.delete": "Delete bucket",
  "storage.deleteConfirm": "Delete bucket? Only possible when it is empty.",
  "secrets.title": "Secrets",
  "secrets.intro":
    "Values are stored encrypted and never shown again. Saving a new value creates a new version.",
  "secrets.name": "Name (UPPER_SNAKE_CASE)",
  "secrets.value": "Value",
  "secrets.description": "Description",
  "secrets.save": "Save / rotate",
  "secrets.version": "Version",
  "secrets.updated": "Updated",
  "secrets.delete": "Delete",
  "secrets.deleteConfirm": "Delete this secret and all versions? Functions using it will fail.",
  "functions.title": "Functions",
  "functions.auth": "Access",
  "functions.trigger": "Triggers",
  "functions.calls": "Calls 24h",
  "functions.errors": "Errors",
  "functions.latency": "p50 / p95",
  "functions.lastRun": "Last run",
  "functions.none":
    "No functions registered. Put modules into LORZ_FUNCTIONS_DIR or pass them to buildApp().",
  "system.realtime": "Realtime connections",
};

export type Lang = "de" | "en";
const dict: Record<Lang, Record<Key, string>> = { de, en };

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    // storage unavailable – setting lives for this tab only
  }
};

interface I18n {
  lang: Lang;
  setLang(l: Lang): void;
  t(k: Key): string;
  fmtDate(v: string | null | undefined): string;
  fmtNumber(n: number): string;
}
const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const initial = (read("lorz.lang") as Lang | null) ?? (navigator.language.startsWith("de") ? "de" : "en");
  const [lang, setLangState] = useState<Lang>(initial === "en" ? "en" : "de");
  const value = useMemo<I18n>(() => {
    document.documentElement.lang = lang;
    const locale = lang === "de" ? "de-DE" : "en-GB";
    return {
      lang,
      setLang: (l) => {
        write("lorz.lang", l);
        setLangState(l);
      },
      t: (k) => dict[lang][k] ?? k,
      fmtDate: (v) =>
        v ? new Date(v).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "–",
      fmtNumber: (n) => n.toLocaleString(locale),
    };
  }, [lang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error("I18nProvider missing");
  return v;
}

export type Theme = "light" | "dark" | "system";
export function applyTheme(theme: Theme): void {
  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}
export function storedTheme(): Theme {
  const v = read("lorz.theme");
  return v === "light" || v === "dark" ? v : "system";
}
export function saveTheme(t: Theme): void {
  write("lorz.theme", t);
  applyTheme(t);
}
