export type Locale = "de" | "en";
export type TemplateId = "verify-email" | "reset-password" | "invitation" | "account-locked";

export interface TemplateVars {
  appName: string;
  url?: string;
  tenantName?: string;
  inviterName?: string;
  minutes?: number;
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
  const text = [c.intro, vars.url && c.cta ? `${c.cta}: ${vars.url}` : "", c.outro, "", `— ${vars.appName}`]
    .filter((l) => l !== "")
    .join("\n\n");
  const button =
    vars.url && c.cta
      ? `<p style="margin:24px 0"><a href="${escapeHtml(vars.url)}" style="background:#111827;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(c.cta)}</a></p><p style="font-size:12px;color:#6b7280;word-break:break-all">${escapeHtml(vars.url)}</p>`
      : "";
  const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(c.subject)}</title></head><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111827;max-width:560px;margin:0 auto;padding:24px"><p>${escapeHtml(c.intro)}</p>${button}<p style="color:#4b5563">${escapeHtml(c.outro)}</p><p style="color:#9ca3af;font-size:12px">${escapeHtml(vars.appName)}</p></body></html>`;
  return { subject: c.subject, text, html };
}
