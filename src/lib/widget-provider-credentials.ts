/**
 * Server-only widget provider credentials.
 * Missing credentials disable only that namespace.
 */

import "server-only";

export type ApnsEnvironment = "production" | "sandbox";

export type ApnsCredentials = {
  environment: ApnsEnvironment;
  teamId: string;
  keyId: string;
  privateKey: string;
};

export type FcmCredentials = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

function readEnv(name: string): string | null {
  const value = process.env[name];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeProviderPrivateKey(raw: string): string {
  return raw.replace(/\\n/g, "\n").trim();
}

export function loadApnsCredentials(environment: ApnsEnvironment): ApnsCredentials | null {
  const teamId = readEnv("APNS_TEAM_ID");
  const keyId =
    environment === "production"
      ? readEnv("APNS_PRODUCTION_KEY_ID")
      : readEnv("APNS_SANDBOX_KEY_ID");
  const privateKeyRaw =
    environment === "production"
      ? readEnv("APNS_PRODUCTION_PRIVATE_KEY")
      : readEnv("APNS_SANDBOX_PRIVATE_KEY");
  if (!teamId || !keyId || !privateKeyRaw) return null;
  return {
    environment,
    teamId,
    keyId,
    privateKey: normalizeProviderPrivateKey(privateKeyRaw),
  };
}

export function loadFcmCredentials(): FcmCredentials | null {
  const projectId = readEnv("FIREBASE_PROJECT_ID");
  const clientEmail = readEnv("FIREBASE_CLIENT_EMAIL");
  const privateKeyRaw = readEnv("FIREBASE_PRIVATE_KEY");
  if (!projectId || !clientEmail || !privateKeyRaw) return null;
  return {
    projectId,
    clientEmail,
    privateKey: normalizeProviderPrivateKey(privateKeyRaw),
  };
}

export function apnsHost(environment: ApnsEnvironment): string {
  return environment === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
}
