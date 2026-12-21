import { createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";

/**
 * Sign-ins that only prove access to the mailbox. Better Auth asks for the second factor after
 * password sign-ins only; without this, a mail link or mail code would replace the password
 * *and* skip TOTP. Google/OIDC and passkeys are not listed: there the identity provider or the
 * authenticator is responsible for strong authentication.
 */
const MAIL_LINK_PATHS = new Set(["/magic-link/verify", "/verify-email"]);
const MAIL_SIGN_IN_PATHS = new Set(["/sign-in/email-otp", "/email-otp/verify-email", ...MAIL_LINK_PATHS]);

/** Query parameter added to the redirect target of a mail link when TOTP is still missing. */
export const TWO_FACTOR_REDIRECT_PARAM = "twoFactorRedirect";

/** Better Auth's two-factor plugin, whose challenge also covers passwordless sign-ins by mail. */
export function strictTwoFactor(options: { issuer: string }) {
  const plugin = twoFactor({
    issuer: options.issuer,
    schema: { twoFactor: { modelName: "two_factors" } },
  });
  const [challenge] = plugin.hooks.after;
  // Fail at startup, not silently at sign-in, if an update of Better Auth changes the plugin.
  if (!challenge || plugin.hooks.after.length !== 1)
    throw new Error("unexpected two-factor plugin: the sign-in challenge was not found");
  type Matcher = typeof challenge.matcher;
  const matcher: Matcher = (ctx) => {
    if (challenge.matcher(ctx)) return true;
    if (!MAIL_SIGN_IN_PATHS.has(ctx.path ?? "")) return false;
    // Confirming an address while signed in keeps the current session: nothing to challenge.
    const token = ctx.context.newSession?.session.token;
    const sent = `${ctx.headers?.get("cookie") ?? ""} ${ctx.headers?.get("authorization") ?? ""}`;
    return !(token && sent.includes(token));
  };
  return {
    ...plugin,
    hooks: {
      after: [
        { ...challenge, matcher },
        {
          // Mail links end in a redirect: tell the target page that the second factor is missing.
          matcher: ((ctx) => MAIL_LINK_PATHS.has(ctx.path ?? "")) as Matcher,
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned as { twoFactorRedirect?: boolean } | undefined;
            const location = ctx.context.responseHeaders?.get("location");
            if (returned?.twoFactorRedirect !== true || !location) return;
            const target = new URL(location, ctx.context.baseURL);
            target.searchParams.set(TWO_FACTOR_REDIRECT_PARAM, "true");
            throw ctx.redirect(target.toString());
          }),
        },
      ],
    },
  };
}
