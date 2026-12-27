export type Locale = "de" | "en";
export type TemplateId =
  | "verify-email"
  | "email-change"
  | "email-changed"
  | "password-changed"
  | "reset-password"
  | "invitation"
  | "account-locked"
  | "magic-link"
  | "sign-in-code"
  | "test";

export interface TemplateVars {
  appName: string;
  url?: string;
  tenantName?: string;
  inviterName?: string;
  minutes?: number;
  /** One-time code shown in the mail (sign-in-code). */
  code?: string;
}

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

type Copy = { subject: string; intro: string; cta?: string; outro: string };

const COPY: Record<TemplateId, Record<Locale, (v: TemplateVars) => Copy>> = {
  "verify-email": {
    de: (v) => ({
      subject: `${v.appName}: Bitte bestätige deine E-Mail-Adresse`,
      intro: "Bitte bestätige deine E-Mail-Adresse, um dein Konto zu aktivieren.",
      cta: "E-Mail-Adresse bestätigen",
      outro: "Wenn du kein Konto angelegt hast, kannst du diese Nachricht ignorieren.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Please confirm your email address`,
      intro: "Please confirm your email address to activate your account.",
      cta: "Confirm email address",
      outro: "If you did not create an account, you can ignore this message.",
    }),
  },
  "email-change": {
    de: (v) => ({
      subject: `${v.appName}: Neue E-Mail-Adresse bestätigen`,
      intro:
        "Bitte bestätige diese Adresse als neue E-Mail-Adresse für dein Konto. Erst danach wird sie übernommen.",
      cta: "Neue Adresse bestätigen",
      outro:
        "Wenn du die Änderung nicht angefordert hast, ignoriere diese Nachricht. Dein Konto bleibt unverändert.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Confirm your new email address`,
      intro:
        "Please confirm this address as the new email address of your account. It only takes effect afterwards.",
      cta: "Confirm new address",
      outro: "If you did not request this change, ignore this message. Your account stays unchanged.",
    }),
  },
  "email-changed": {
    de: (v) => ({
      subject: `${v.appName}: Deine E-Mail-Adresse wurde geändert`,
      intro:
        "Für dein Konto gilt ab jetzt eine andere E-Mail-Adresse. Diese Adresse ist nicht mehr hinterlegt.",
      outro:
        "Wenn du das nicht warst, hat jemand Zugriff auf dein Konto. Bitte wende dich sofort an den Betreiber.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Your email address was changed`,
      intro: "Your account now uses a different email address. This address is no longer linked to it.",
      outro:
        "If this wasn't you, someone has access to your account. Please contact the operator immediately.",
    }),
  },
  "password-changed": {
    de: (v) => ({
      subject: `${v.appName}: Dein Passwort wurde geändert`,
      intro: "Das Passwort deines Kontos wurde gerade geändert.",
      outro: "Wenn du das nicht warst, setze dein Passwort sofort zurück und wende dich an den Betreiber.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Your password was changed`,
      intro: "The password of your account was just changed.",
      outro: "If this wasn't you, reset your password immediately and contact the operator.",
    }),
  },
  "reset-password": {
    de: (v) => ({
      subject: `${v.appName}: Passwort zurücksetzen`,
      intro: `Jemand hat das Zurücksetzen deines Passworts angefordert. Der Link ist ${v.minutes ?? 60} Minuten gültig.`,
      cta: "Neues Passwort festlegen",
      outro: "Wenn du das nicht warst, ignoriere diese Nachricht. Dein Passwort bleibt unverändert.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Reset your password`,
      intro: `Someone requested a password reset for your account. The link is valid for ${v.minutes ?? 60} minutes.`,
      cta: "Choose a new password",
      outro: "If this wasn't you, ignore this message. Your password stays unchanged.",
    }),
  },
  invitation: {
    de: (v) => ({
      subject: `${v.appName}: Einladung zu ${v.tenantName ?? ""}`,
      intro: `${v.inviterName ?? "Jemand"} hat dich zu „${v.tenantName ?? ""}“ eingeladen.`,
      cta: "Einladung annehmen",
      outro: "Wenn du diese Einladung nicht erwartet hast, kannst du sie ignorieren.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Invitation to ${v.tenantName ?? ""}`,
      intro: `${v.inviterName ?? "Someone"} invited you to "${v.tenantName ?? ""}".`,
      cta: "Accept invitation",
      outro: "If you did not expect this invitation, you can ignore it.",
    }),
  },
  "magic-link": {
    de: (v) => ({
      subject: `${v.appName}: Dein Anmeldelink`,
      intro: `Mit diesem Link meldest du dich an. Er ist ${v.minutes ?? 10} Minuten gültig und nur einmal verwendbar.`,
      cta: "Jetzt anmelden",
      outro: "Wenn du keine Anmeldung angefordert hast, kannst du diese Nachricht ignorieren.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Your sign-in link`,
      intro: `Use this link to sign in. It is valid for ${v.minutes ?? 10} minutes and can be used once.`,
      cta: "Sign in now",
      outro: "If you did not request a sign-in, you can ignore this message.",
    }),
  },
  "sign-in-code": {
    de: (v) => ({
      subject: `${v.appName}: Dein Code lautet ${v.code ?? ""}`,
      intro: `Dein Bestätigungscode ist ${v.minutes ?? 10} Minuten gültig.`,
      outro: "Gib den Code niemals weiter. Wenn du ihn nicht angefordert hast, ignoriere diese Nachricht.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Your code is ${v.code ?? ""}`,
      intro: `Your verification code is valid for ${v.minutes ?? 10} minutes.`,
      outro: "Never share this code. If you did not request it, ignore this message.",
    }),
  },
  test: {
    de: (v) => ({
      subject: `${v.appName}: Testmail`,
      intro: "Diese Testmail wurde aus dem Admin-Bereich verschickt. Der E-Mail-Versand funktioniert.",
      outro: "Du kannst diese Nachricht löschen.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Test email`,
      intro: "This test email was sent from the admin area. Email delivery works.",
      outro: "You can delete this message.",
    }),
  },
  "account-locked": {
    de: (v) => ({
      subject: `${v.appName}: Anmeldung vorübergehend gesperrt`,
      intro: `Nach mehreren fehlgeschlagenen Anmeldeversuchen ist dein Konto für ${v.minutes ?? 15} Minuten gesperrt.`,
      outro: "Wenn du das nicht warst, ändere bitte dein Passwort.",
    }),
    en: (v) => ({
      subject: `${v.appName}: Sign-in temporarily locked`,
      intro: `After several failed sign-in attempts your account is locked for ${v.minutes ?? 15} minutes.`,
      outro: "If this wasn't you, please change your password.",
    }),
  },
};

export function renderTemplate(id: TemplateId, locale: Locale, vars: TemplateVars): RenderedMail {
  const c = COPY[id][locale](vars);
  if (vars.url && !/^https?:\/\//.test(vars.url)) throw new Error("mail link must be absolute http(s)");
  if (vars.code !== undefined && !/^[A-Za-z0-9]{4,12}$/.test(vars.code)) throw new Error("invalid mail code");
  const text = [
    c.intro,
    vars.code ?? "",
    vars.url && c.cta ? `${c.cta}: ${vars.url}` : "",
    c.outro,
    "",
    `— ${vars.appName}`,
  ]
    .filter((l) => l !== "")
    .join("\n\n");
  const button =
    vars.url && c.cta
      ? `<p style="margin:24px 0"><a href="${escapeHtml(vars.url)}" style="background:#111827;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(c.cta)}</a></p><p style="font-size:12px;color:#6b7280;word-break:break-all">${escapeHtml(vars.url)}</p>`
      : "";
  const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(c.subject)}</title></head><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111827;max-width:560px;margin:0 auto;padding:24px"><p>${escapeHtml(c.intro)}</p>${vars.code ? `<p style="font-size:28px;font-weight:600;letter-spacing:6px;font-family:ui-monospace,monospace">${escapeHtml(vars.code)}</p>` : ""}${button}<p style="color:#4b5563">${escapeHtml(c.outro)}</p><p style="color:#9ca3af;font-size:12px">${escapeHtml(vars.appName)}</p></body></html>`;
  return { subject: c.subject, text, html };
}
