/**
 * Server-only Firebase HTTP v1 widget delivery using installation FIDs.
 * HTTP 200 with the expected name field means provider acceptance only.
 * OAuth cancellation is not available from google-auth-library; a late token
 * must not authorize a late provider submission.
 */

import "server-only";

import { GoogleAuth } from "google-auth-library";

import type { FcmCredentials } from "@/lib/widget-provider-credentials";

export const FCM_WIDGET_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const FCM_REQUEST_DEADLINE_MS = 10_000;
export const FCM_RESTRICTED_PACKAGE = "com.summittmindset.app";
export const FCM_ERROR_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";

export type FcmSendResult = {
  status: number | null;
  errorCode: string | null;
  errorType: string | null;
  quotaScope: "device" | "provider" | "unknown" | null;
  responseName: string | null;
  retryAfter: string | null;
  networkUnknown: boolean;
};

type CachedAccessToken = {
  token: string;
  expiresAtMs: number;
  cacheKey: string;
};

let cachedAccessToken: CachedAccessToken | null = null;
let cachedAuth: { cacheKey: string; auth: GoogleAuth } | null = null;
const inflightTokens = new Map<string, Promise<string | null>>();

export function buildFcmWidgetMessage(fid: string): Record<string, unknown> {
  return {
    message: {
      fid,
      data: {
        widget_refresh: "1",
      },
      android: {
        priority: "normal",
        ttl: "300s",
        collapse_key: "widget_refresh",
        restricted_package_name: FCM_RESTRICTED_PACKAGE,
      },
    },
  };
}

function credentialCacheKey(credentials: FcmCredentials): string {
  return `${credentials.projectId}:${credentials.clientEmail}`;
}

export async function prepareFcmAccessToken(args: {
  credentials: FcmCredentials;
  deadlineMs: number;
  nowMs?: () => number;
  authFactory?: (credentials: FcmCredentials) => GoogleAuth;
}): Promise<{ ok: true; token: string } | { ok: false; reason: "deadline" | "oauth" | "credentials" }> {
  const nowMs = args.nowMs ?? Date.now;
  if (nowMs() >= args.deadlineMs) return { ok: false, reason: "deadline" };

  const cacheKey = credentialCacheKey(args.credentials);
  if (
    cachedAccessToken &&
    cachedAccessToken.cacheKey === cacheKey &&
    cachedAccessToken.expiresAtMs - 60_000 > nowMs()
  ) {
    return { ok: true, token: cachedAccessToken.token };
  }

  let pending = inflightTokens.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const auth =
        cachedAuth && cachedAuth.cacheKey === cacheKey
          ? cachedAuth.auth
          : (args.authFactory ??
              ((creds: FcmCredentials) =>
                new GoogleAuth({
                  credentials: {
                    client_email: creds.clientEmail,
                    private_key: creds.privateKey,
                  },
                  scopes: [FCM_WIDGET_SCOPE],
                })))(args.credentials);
      cachedAuth = { cacheKey, auth };
      const client = await auth.getClient();
      const tokenResponse = await client.getAccessToken();
      const token = typeof tokenResponse === "string" ? tokenResponse : tokenResponse?.token;
      if (!token) return null;
      cachedAccessToken = {
        token,
        expiresAtMs: nowMs() + 50 * 60 * 1000,
        cacheKey,
      };
      return token;
    })().finally(() => {
      inflightTokens.delete(cacheKey);
    });
    inflightTokens.set(cacheKey, pending);
  }

  const remaining = Math.max(1, args.deadlineMs - nowMs());
  const token = await Promise.race([
    pending,
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), remaining);
    }),
  ]);

  if (nowMs() >= args.deadlineMs) return { ok: false, reason: "deadline" };
  if (!token) return { ok: false, reason: "oauth" };
  return { ok: true, token };
}

export function resetFcmProviderStateForTests(): void {
  cachedAccessToken = null;
  cachedAuth = null;
  inflightTokens.clear();
}

function readFcmError(body: unknown): {
  errorCode: string | null;
  errorType: string | null;
  quotaScope: "device" | "provider" | "unknown" | null;
} {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const error = record?.error && typeof record.error === "object" ? (record.error as Record<string, unknown>) : null;
  if (!error || !Array.isArray(error.details)) {
    return { errorCode: null, errorType: null, quotaScope: null };
  }

  for (const detail of error.details) {
    if (!detail || typeof detail !== "object") continue;
    const row = detail as Record<string, unknown>;
    if (row["@type"] !== FCM_ERROR_TYPE) continue;
    const errorCode = typeof row.errorCode === "string" ? row.errorCode : null;
    let quotaScope: "device" | "provider" | "unknown" | null = null;
    // Typed FCM evidence currently identifies quota exhaustion without a
    // reachable device-specific scope. Unknown scope uses namespace cooldown.
    if (errorCode === "QUOTA_EXCEEDED") {
      quotaScope = "unknown";
    }
    return {
      errorCode,
      errorType: FCM_ERROR_TYPE,
      quotaScope,
    };
  }
  return { errorCode: null, errorType: null, quotaScope: null };
}

export async function sendFcmWidgetRefresh(args: {
  credentials: FcmCredentials;
  fid: string;
  deadlineMs?: number;
  nowMs?: number;
  accessToken?: string;
  fetchImpl?: typeof fetch;
  authFactory?: (credentials: FcmCredentials) => GoogleAuth;
}): Promise<FcmSendResult> {
  const empty = (networkUnknown: boolean, status: number | null = null): FcmSendResult => ({
    status,
    errorCode: null,
    errorType: null,
    quotaScope: null,
    responseName: null,
    retryAfter: null,
    networkUnknown,
  });

  const nowMs = args.nowMs ?? Date.now();
  let accessToken = args.accessToken ?? null;
  if (!accessToken) {
    const prepared = await prepareFcmAccessToken({
      credentials: args.credentials,
      deadlineMs: nowMs + (args.deadlineMs ?? FCM_REQUEST_DEADLINE_MS),
      nowMs: () => Date.now(),
      authFactory: args.authFactory,
    });
    if (!prepared.ok) {
      return prepared.reason === "credentials" || prepared.reason === "oauth"
        ? empty(false, 401)
        : empty(true);
    }
    accessToken = prepared.token;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.deadlineMs ?? FCM_REQUEST_DEADLINE_MS);
  try {
    const response = await (args.fetchImpl ?? fetch)(
      `https://fcm.googleapis.com/v1/projects/${args.credentials.projectId}/messages:send`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(buildFcmWidgetMessage(args.fid)),
        signal: controller.signal,
      }
    );
    const retryAfter = response.headers.get("retry-after");
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    const parsed = readFcmError(body);
    return {
      status: response.status,
      errorCode: parsed.errorCode,
      errorType: parsed.errorType,
      quotaScope: parsed.quotaScope,
      responseName: typeof record?.name === "string" ? record.name : null,
      retryAfter,
      networkUnknown: false,
    };
  } catch {
    return empty(true);
  } finally {
    clearTimeout(timer);
  }
}
