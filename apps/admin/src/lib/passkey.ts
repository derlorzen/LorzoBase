import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api } from "./api";

export const passkeysSupported = () => browserSupportsWebAuthn();

/** Registers a new passkey for the signed-in user (Better Auth passkey plugin). */
export async function registerPasskey(name: string): Promise<void> {
  const optionsJSON = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
    "/api/auth/passkey/generate-register-options",
  );
  const response = await startRegistration({ optionsJSON });
  await api("/api/auth/passkey/verify-registration", { method: "POST", json: { response, name } });
}

/** Signs in with a passkey (discoverable credential, no email needed). */
export async function signInWithPasskey(): Promise<void> {
  const optionsJSON = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
    "/api/auth/passkey/generate-authenticate-options",
  );
  const response = await startAuthentication({ optionsJSON });
  await api("/api/auth/passkey/verify-authentication", { method: "POST", json: { response } });
}
