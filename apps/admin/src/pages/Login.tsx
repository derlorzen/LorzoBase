import { type FormEvent, useState } from "react";
import { Button, ErrorBanner, Input } from "../components/ui";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { passkeysSupported, signInWithPasskey } from "../lib/passkey";

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const { t } = useI18n();
  const [step, setStep] = useState<"password" | "otp">("password");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      if (step === "password") {
        const res = await api<{ twoFactorRedirect?: boolean }>("/api/auth/sign-in/email", {
          method: "POST",
          json: { email: String(f.get("email")), password: String(f.get("password")) },
        });
        if (res.twoFactorRedirect) {
          setStep("otp");
          return;
        }
      } else {
        await api("/api/auth/two-factor/verify-totp", {
          method: "POST",
          json: { code: String(f.get("code")) },
        });
      }
      onSignedIn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function passkey() {
    setBusy(true);
    setError(null);
    try {
      await signInWithPasskey();
      onSignedIn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <form
        onSubmit={submit}
        className="grid w-full max-w-sm gap-4 rounded-2xl border border-border bg-surface p-6 shadow-sm"
      >
        <div className="grid gap-3">
          <div className="flex items-center gap-2.5 font-semibold tracking-tight">
            <span className="grid size-7 place-items-center rounded-lg bg-accent text-[13px] font-bold text-accent-fg">
              L
            </span>
            LorzoBase
          </div>
          <h1 className="text-base font-semibold">{t("login.title")}</h1>
        </div>
        <ErrorBanner error={error} />
        {step === "password" ? (
          <>
            <Input
              label={t("login.email")}
              name="email"
              type="email"
              autoComplete="username"
              required
              autoFocus
            />
            <Input
              label={t("login.password")}
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
            <Button type="submit" variant="primary" loading={busy}>
              {t("login.submit")}
            </Button>
            {passkeysSupported() && (
              <Button type="button" onClick={() => void passkey()} disabled={busy}>
                {t("login.passkey")}
              </Button>
            )}
          </>
        ) : (
          <>
            <Input
              label={t("login.otp")}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              required
              autoFocus
            />
            <Button type="submit" variant="primary" loading={busy}>
              {t("login.verify")}
            </Button>
          </>
        )}
      </form>
    </main>
  );
}

export function Setup({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("/api/v1/setup", {
        method: "POST",
        json: {
          token: f.get("token"),
          email: f.get("email"),
          name: f.get("name"),
          password: f.get("password"),
        },
      });
      setDone(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <form
        onSubmit={submit}
        className="grid w-full max-w-md gap-4 rounded-2xl border border-border bg-surface p-6 shadow-sm"
      >
        <h1 className="text-lg font-semibold">{t("setup.title")}</h1>
        <p className="text-sm text-fg-muted">{t("setup.intro")}</p>
        <ErrorBanner error={error} />
        {done ? (
          <>
            <p className="text-sm">{t("setup.done")}</p>
            <Button variant="primary" onClick={onDone}>
              {t("login.submit")}
            </Button>
          </>
        ) : (
          <>
            <Input label={t("setup.token")} name="token" required autoComplete="off" />
            <Input label={t("setup.name")} name="name" required autoComplete="name" />
            <Input label={t("login.email")} name="email" type="email" required autoComplete="username" />
            <Input
              label={t("login.password")}
              name="password"
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
            />
            <Button type="submit" variant="primary" loading={busy}>
              {t("setup.submit")}
            </Button>
          </>
        )}
      </form>
    </main>
  );
}
