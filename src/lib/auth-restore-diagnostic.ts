/**
 * Sign-in restoration facts for the iPhone app's /app/sign-in entry.
 * A missing fact stays unknown. Nothing here grants a session.
 */

import { detectSummittMindsetPlatform } from "@/lib/native-app/platform";
import {
  AUTH_RESTORE_NATIVE_EVENT,
  applyNativeReport,
  parseAuthRestoreNativeReport,
  type AuthRestoreNativeReport,
} from "@/lib/auth-restore-native";
export { AUTH_RESTORE_NATIVE_EVENT };

export const AUTH_RESTORE_SOURCE = "auth_restore" as const;
export const AUTH_RESTORE_ENTRY_EVENT = "auth_restore_entry" as const;
export const AUTH_RESTORE_PAINTED_EVENT = "auth_restore_form_painted" as const;
export const AUTH_RESTORE_COMPLETED_EVENT = "auth_restore_completed" as const;
/** Clerk's reason on the protected request that middleware sent to sign-in. Not the sign-in page result. */
export const AUTH_RESTORE_GATE_EVENT = "auth_restore_gate" as const;
/**
 * Header Clerk's withDebugHeaders writes from authenticateRequest's reason.
 * App Router auth() later exposes that same string as debug().authReason.
 */
export const AUTH_RESTORE_CLERK_REASON_HEADER = "x-clerk-auth-reason" as const;

export const AUTH_RESTORE_TRACE_COOKIE = "sm_auth_trace" as const;
export const AUTH_RESTORE_PRIOR_COOKIE = "sm_prior_auth" as const;
export const AUTH_RESTORE_PROMPT_COOKIE = "sm_auth_prompt" as const;
/**
 * Two-minute diagnostic cookie. It is not an authentication cookie.
 * Middleware expires it on the first website response after the handshake.
 */
export const AUTH_RESTORE_HANDSHAKE_REASON_COOKIE = "sm_auth_hs_reason" as const;
export const AUTH_RESTORE_HANDSHAKE_REASON_HEADER = "x-sm-auth-hs-reason" as const;
export const AUTH_RESTORE_HANDSHAKE_REASON_MAX_AGE = 120 as const;
export const AUTH_RESTORE_GATE_PARAM = "sm_auth_entry" as const;
export const AUTH_RESTORE_GATE_VALUE = "gate" as const;
export const AUTH_RESTORE_HANDSHAKE_PARAM = "__clerk_hs_reason" as const;
export const AUTH_RESTORE_HANDSHAKE_NONCE_PARAM = "__clerk_handshake_nonce" as const;
export const AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM = "__clerk_handshake" as const;
export const AUTH_RESTORE_REDIRECT_COUNT_COOKIE = "__clerk_redirect_count" as const;

export const AUTH_RESTORE_WINDOW_DAYS = 7 as const;
export const AUTH_RESTORE_READ_LIMIT = 4000 as const;
export const AUTH_RESTORE_BUCKET_MS = 5 * 60 * 1000;

const TRACE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLERK_USER_ID = /^user_[A-Za-z0-9_-]{1,120}$/;

/**
 * Clerk's documented authenticateRequest reasons.
 * Strings outside this set are stored as unrecognized and are not copied.
 */
const DOCUMENTED_CLERK_REASONS = new Set([
  "client-uat-but-no-session-token",
  "dev-browser-missing",
  "dev-browser-sync",
  "primary-responds-to-syncing",
  "primary-domain-cross-origin-sync",
  "satellite-needs-syncing",
  "session-token-and-uat-missing",
  "session-token-missing",
  "session-token-expired",
  "session-token-iat-before-client-uat",
  "session-token-nbf",
  "session-token-iat-in-the-future",
  "session-token-but-no-client-uat",
  "active-organization-mismatch",
  "token-type-mismatch",
  "unexpected-error",
  "token-expired",
  "token-invalid",
  "token-invalid-algorithm",
  "token-invalid-authorized-parties",
  "token-invalid-signature",
  "token-not-active-yet",
  "token-iat-in-the-future",
  "token-verification-failed",
  "secret-key-invalid",
  "jwk-local-missing",
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
  "jwk-kid-mismatch",
]);

export const AUTH_RESTORE_CAUSES = [
  "session_token_accepted",
  "handshake_completed",
  "short_lived_token_expired",
  "session_token_rejected",
  "clerk_cookies_absent",
  "session_token_missing",
  "client_uat_without_session_token",
  "handshake_not_completed",
  "token_refresh_failed",
  "clerk_verification_failed",
  "unknown",
] as const;

export type AuthRestoreCause = (typeof AUTH_RESTORE_CAUSES)[number];
export type AuthRestorePlatform = "ios" | "android" | "browser" | "unknown";
export type AuthRestoreEntry = "direct_entry" | "auth_gate" | "unknown";
export type AuthRestoreOutcome = "authenticated" | "unauthenticated" | "form_painted" | "completed";

const REASON_CAUSE: Record<string, AuthRestoreCause> = {
  "session-token-expired": "short_lived_token_expired",
  "token-expired": "short_lived_token_expired",
  "token-invalid": "session_token_rejected",
  "token-invalid-signature": "session_token_rejected",
  "token-invalid-algorithm": "session_token_rejected",
  "token-invalid-authorized-parties": "session_token_rejected",
  "session-token-but-no-client-uat": "session_token_rejected",
  "token-type-mismatch": "session_token_rejected",
  "session-token-and-uat-missing": "clerk_cookies_absent",
  "session-token-missing": "session_token_missing",
  "client-uat-but-no-session-token": "client_uat_without_session_token",
  "session-token-iat-before-client-uat": "clerk_verification_failed",
  "session-token-nbf": "clerk_verification_failed",
  "session-token-iat-in-the-future": "clerk_verification_failed",
  "token-not-active-yet": "clerk_verification_failed",
  "token-iat-in-the-future": "clerk_verification_failed",
  "token-verification-failed": "clerk_verification_failed",
  "unexpected-error": "clerk_verification_failed",
  "secret-key-invalid": "clerk_verification_failed",
  "jwk-local-missing": "clerk_verification_failed",
  "jwk-remote-failed-to-load": "clerk_verification_failed",
  "jwk-remote-invalid": "clerk_verification_failed",
  "jwk-remote-missing": "clerk_verification_failed",
  "jwk-failed-to-resolve": "clerk_verification_failed",
  "jwk-kid-mismatch": "clerk_verification_failed",
};

export const AUTH_RESTORE_CAUSE_LABEL: Record<AuthRestoreCause, string> = {
  session_token_accepted: "Clerk accepted the session token on this request.",
  handshake_completed:
    "Clerk finished a handshake and this request was authenticated.",
  short_lived_token_expired:
    "Clerk reported that the short-lived session token was expired. This is not the 180-day session lifetime, and it does not establish that the session was revoked.",
  session_token_rejected:
    "Clerk rejected a session token. This does not establish that the session was revoked.",
  clerk_cookies_absent:
    "Clerk did not see an app-domain session token or client timestamp, so it did not start a handshake. The long-lived __client cookie is on the Clerk domain and was not visible here.",
  session_token_missing:
    "Clerk resolved a handshake and did not receive a session token. This does not establish that the 180-day session expired or was revoked.",
  client_uat_without_session_token:
    "Clerk reported an app-domain client timestamp and no session token.",
  handshake_not_completed:
    "A handshake marker reached this page and Clerk still returned no user. This does not establish that the 180-day session expired or was revoked.",
  token_refresh_failed:
    "Clerk reported a failure while refreshing the 60-second session token. This does not establish that the 180-day session expired or was revoked.",
  clerk_verification_failed: "Clerk could not verify the token.",
  unknown: "The available signals do not establish a cause.",
};

export type AuthRestoreCookieFlags = {
  sessionCookiePresent: boolean;
  refreshCookiePresent: boolean;
  clientUatPresent: boolean;
  priorAuthMarker: boolean;
  handshakeTokenPresent?: boolean;
  handshakeNoncePresent?: boolean;
  redirectCount?: 1 | 2 | 3 | null;
  redirectCountUnreadable?: boolean;
};

export type AuthRestoreHandshakeDisposition =
  | "completed"
  | "not_observed"
  | "not_requested"
  | "not_eligible"
  | "not_established"
  | "loop_stopped";

export type AuthRestoreVerdict =
  | "authentication_succeeded"
  | "app_origin_cookies_absent"
  | "handshake_not_established"
  | "short_lived_token_unresolved"
  | "token_rejected"
  | "verification_failed"
  | "token_refresh_failed"
  | "unknown";

export type AuthRestoreExplanation = {
  happened: string;
  evidence: string[];
  proven: string | null;
  unknown: string[];
  next: string;
  verdict: AuthRestoreVerdict;
};

export type AuthRestoreClassification = {
  platform: AuthRestorePlatform;
  entry: AuthRestoreEntry;
  outcome: AuthRestoreOutcome;
  cause: AuthRestoreCause;
  clerkReason: string;
  handshakeReason: string;
  handshakeDisposition: AuthRestoreHandshakeDisposition;
  handshakeEligible: boolean | null;
  handshakeTokenPresent: boolean;
  handshakeNoncePresent: boolean;
  handshakeRequestReason: string;
  redirectCount: 1 | 2 | 3 | null;
  redirectCountUnreadable: boolean;
  cookieNamesChecked: "listed" | "exact_names_only";
  longLivedClientCookie: "not_visible_on_app_origin";
  observationScope: "server";
  sessionCookiePresent: boolean;
  refreshCookiePresent: boolean;
  clientUatPresent: boolean;
  priorAuthMarker: boolean;
};

export function readClerkReason(authState: unknown): string | null {
  if (!authState || typeof authState !== "object" || !("debug" in authState)) return null;
  const debug = (authState as { debug?: unknown }).debug;
  if (typeof debug !== "function") return null;
  let data: unknown;
  try {
    data = debug();
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}

function debugRecord(authState: unknown): Record<string, unknown> | null {
  if (!authState || typeof authState !== "object" || !("debug" in authState)) return null;
  const debug = (authState as { debug?: unknown }).debug;
  if (typeof debug !== "function") return null;
  let data: unknown;
  try {
    data = debug();
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

function nonemptyReason(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Clerk's reason from the auth object the installed SDK actually returns.
 * App Router auth() puts it on debug().authReason (from x-clerk-auth-reason).
 * Middleware's auth() puts the same authenticateRequest reason on debug().reason.
 * Anything else on the debug object, including tokens, is ignored.
 */
export function readInstalledClerkReason(authState: unknown): string {
  const data = debugRecord(authState);
  const authReason = nonemptyReason(data?.authReason);
  const reason = nonemptyReason(data?.reason);
  return sanitizeClerkReason(authReason ?? reason);
}

export const AUTH_RESTORE_ROUTE_CATEGORIES = [
  "post_sign_in",
  "membership",
  "onboarding",
  "member_home",
  "account",
  "film_room",
  "ask_pat",
  "programs",
  "other",
] as const;

export type AuthRestoreRouteCategory = (typeof AUTH_RESTORE_ROUTE_CATEGORIES)[number];

export type AuthRestoreClientUatClass = "missing" | "inactive" | "active";

const ROUTE_CATEGORY_LABEL: Record<AuthRestoreRouteCategory, string> = {
  post_sign_in: "the post-sign-in router",
  membership: "app membership",
  onboarding: "onboarding",
  member_home: "a member home page",
  account: "the account page",
  film_room: "film room",
  ask_pat: "ask pat",
  programs: "a program",
  other: "another protected page",
};

/** Allowlisted category only. The pathname is not returned. */
export function protectedRouteCategory(pathname: string): AuthRestoreRouteCategory {
  if (pathname === "/post-sign-in") return "post_sign_in";
  if (pathname === "/app/membership" || pathname.startsWith("/app/membership/")) return "membership";
  if (pathname === "/onboarding" || pathname.startsWith("/onboarding/")) return "onboarding";
  if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) return "member_home";
  if (pathname === "/user" || pathname.startsWith("/user/")) return "account";
  if (pathname === "/film-room" || pathname.startsWith("/film-room/")) return "film_room";
  if (pathname === "/ask-pat" || pathname.startsWith("/ask-pat/")) return "ask_pat";
  if (pathname === "/programs" || pathname.startsWith("/programs/")) return "programs";
  return "other";
}

function isRouteCategory(value: unknown): value is AuthRestoreRouteCategory {
  return typeof value === "string" && (AUTH_RESTORE_ROUTE_CATEGORIES as readonly string[]).includes(value);
}

function isClientUatClass(value: unknown): value is AuthRestoreClientUatClass {
  return value === "missing" || value === "inactive" || value === "active";
}

/**
 * Matches Clerk's active-client check: a positive integer is active.
 * Zero and any other present value are inactive. The value is not returned.
 */
export function classifyClientUatValues(values: readonly string[]): AuthRestoreClientUatClass {
  if (values.length === 0) return "missing";
  for (const value of values) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) return "active";
  }
  return "inactive";
}

export function clientUatValues(cookies: ReadonlyArray<{ name: string; value: string }>): string[] {
  const values: string[] = [];
  for (const cookie of cookies) {
    if (cookie.name === "__client_uat" || cookie.name.startsWith("__client_uat_")) {
      if (cookie.value.length > 0) values.push(cookie.value);
    }
  }
  return values;
}

export type AuthRestoreGateReport = {
  traceId: string | null;
  clerkReason: string;
  routeCategory: AuthRestoreRouteCategory;
  clientUat: AuthRestoreClientUatClass;
};

export function preferInstalledReason(fromAuth: string, fromHeader: string): string {
  if (fromAuth !== "none" && fromAuth !== "unrecognized") return fromAuth;
  if (fromHeader !== "none" && fromHeader !== "unrecognized") return fromHeader;
  if (fromAuth !== "none") return fromAuth;
  return fromHeader;
}

/** Facts safe to store. Cookie values and the raw path are not copied onto the result. */
export function buildAuthRestoreGateReport(input: {
  pathname: string;
  authState: unknown;
  clerkReasonHeader: string | null;
  traceCookie: string | null | undefined;
  cookies: ReadonlyArray<{ name: string; value: string }>;
}): AuthRestoreGateReport {
  return {
    traceId: validAuthTrace(input.traceCookie),
    clerkReason: preferInstalledReason(
      readInstalledClerkReason(input.authState),
      sanitizeClerkReason(input.clerkReasonHeader)
    ),
    routeCategory: protectedRouteCategory(input.pathname),
    clientUat: classifyClientUatValues(clientUatValues(input.cookies)),
  };
}

export type AuthRestoreGateBody = {
  traceId: string | null;
  clerkReason: string;
  carriedHandshakeReason: string;
  routeCategory: AuthRestoreRouteCategory;
  clientUat: AuthRestoreClientUatClass;
};

const GATE_BODY_KEYS = [
  "carriedHandshakeReason",
  "clerkReason",
  "clientUat",
  "routeCategory",
  "traceId",
] as const;

/** Accepts only the five diagnostic fields. Reasons are re-sanitized. Extra keys are rejected. */
export function parseAuthRestoreGateBody(value: unknown): AuthRestoreGateBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== GATE_BODY_KEYS.length || keys.some((key, index) => key !== GATE_BODY_KEYS[index])) {
    return null;
  }
  const traceId =
    record.traceId === null ? null : validAuthTrace(typeof record.traceId === "string" ? record.traceId : null);
  if (record.traceId !== null && !traceId) return null;
  if (!isRouteCategory(record.routeCategory) || !isClientUatClass(record.clientUat)) return null;
  return {
    traceId,
    clerkReason: sanitizeClerkReason(typeof record.clerkReason === "string" ? record.clerkReason : null),
    carriedHandshakeReason: sanitizeHandshakeRequestReason(
      typeof record.carriedHandshakeReason === "string" ? record.carriedHandshakeReason : null
    ),
    routeCategory: record.routeCategory,
    clientUat: record.clientUat,
  };
}

export type AuthRestoreProtectedRequest = {
  routeCategory: AuthRestoreRouteCategory;
  clerkReason: string;
  carriedHandshakeReason: string;
  clientUat: AuthRestoreClientUatClass;
};

function clientUatSentence(value: AuthRestoreClientUatClass): string {
  if (value === "missing") return "No app-domain client timestamp cookie was on that request.";
  if (value === "inactive") {
    return "An app-domain client timestamp cookie was present, and it was zero or not a positive integer. The value was not stored.";
  }
  return "An app-domain client timestamp cookie was a positive integer. The value was not stored.";
}

export function protectedRequestEvidence(request: AuthRestoreProtectedRequest): string {
  const carried =
    request.carriedHandshakeReason === "none"
      ? "No handshake reason from an earlier response was still on that request."
      : request.carriedHandshakeReason === "unrecognized"
        ? "A handshake reason from an earlier response was present, but it was not a documented Clerk reason. The raw value was discarded."
        : `The handshake reason carried from an earlier response was ${request.carriedHandshakeReason}.`;
  const clerk =
    request.clerkReason === "unrecognized"
      ? "Clerk's reason on that protected request was not a documented reason. The raw value was discarded."
      : `Clerk's reason on that protected request was ${request.clerkReason}.`;
  return `Protected request category: ${ROUTE_CATEGORY_LABEL[request.routeCategory]}. ${clerk} ${carried} ${clientUatSentence(request.clientUat)} This is not the handshake reason's substitute, and it is not the later sign-in page result.`;
}

export function applyProtectedRequest<T extends AuthRestoreExplanation>(
  explanation: T,
  request: AuthRestoreProtectedRequest | null
): T {
  if (!request) return explanation;
  return {
    ...explanation,
    evidence: [...explanation.evidence, protectedRequestEvidence(request)],
    proven: explanation.proven,
    verdict: explanation.verdict,
  };
}

const REFRESH_REASON_PREFIX = "session-token-expired-refresh-";

/** Clerk's RefreshTokenErrorReason values that mean a refresh was attempted and failed. */
const REFRESH_FAILURE_SUFFIXES = new Set([
  "invalid-session-token",
  "missing-api-client",
  "missing-session-token",
  "missing-refresh-token",
  "expired-session-token-decode-failed",
  "expired-session-token-missing-sid-claim",
  "fetch-error",
  "unexpected-sdk-error",
  "unexpected-bapi-error",
]);

/** Suffixes Clerk attaches when it did not attempt a refresh. These are not refresh failures. */
const REFRESH_NOT_ATTEMPTED_SUFFIXES = new Set([
  "non-eligible-no-refresh-cookie",
  "non-eligible-non-get",
  "null",
]);

export function sanitizeClerkReason(value: string | null | undefined): string {
  const handshakeReason = sanitizeHandshakeRequestReason(value);
  if (handshakeReason !== "unrecognized") return handshakeReason;
  if (typeof value !== "string" || value.length === 0 || value.length > 80) {
    return value ? "unrecognized" : "none";
  }
  return DOCUMENTED_CLERK_REASONS.has(value) ? value : "unrecognized";
}

/**
 * Keeps a documented handshake reason, including Clerk's refresh suffix.
 * Anything else, including a token or a URL, becomes "unrecognized".
 */
export function sanitizeHandshakeRequestReason(value: string | null | undefined): string {
  if (typeof value !== "string" || value.length === 0) return "none";
  if (value === "none" || value === "unrecognized") return value;
  if (value.length > 120) return "unrecognized";
  if (DOCUMENTED_CLERK_REASONS.has(value)) return value;
  if (value.startsWith(REFRESH_REASON_PREFIX)) {
    const suffix = value.slice(REFRESH_REASON_PREFIX.length);
    if (REFRESH_FAILURE_SUFFIXES.has(suffix) || REFRESH_NOT_ATTEMPTED_SUFFIXES.has(suffix)) return value;
  }
  return "unrecognized";
}

export function handshakeRefreshFailed(reason: string): boolean {
  return (
    reason.startsWith(REFRESH_REASON_PREFIX) &&
    REFRESH_FAILURE_SUFFIXES.has(reason.slice(REFRESH_REASON_PREFIX.length))
  );
}

/**
 * Reads only the documented reason on a handshake redirect Clerk already created.
 * The redirect address, session token, and return URL are discarded.
 * Returns null when the response is not a Clerk handshake redirect.
 */
export function clerkHandshakeRequestReason(location: string | null): string | null {
  if (typeof location !== "string" || location.length === 0 || location.length > 8000) return null;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.pathname !== "/v1/client/handshake") return null;
  return sanitizeHandshakeRequestReason(url.searchParams.get("__clerk_hs_reason"));
}

export function isAppSignInPath(pathname: string | null | undefined): boolean {
  return pathname === "/app/sign-in" || (typeof pathname === "string" && pathname.startsWith("/app/sign-in/"));
}

function sameHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

/** Separates this MAC from the handshake-reason cookie, which signs a different message with the same server key. */
export const AUTH_RESTORE_GATE_MAC_PURPOSE = "summitt-auth-restore-gate-v1";
export const AUTH_RESTORE_GATE_MAC_WINDOW_MS = 60_000;
export const AUTH_RESTORE_GATE_TS_HEADER = "x-sm-auth-restore-gate-ts";
export const AUTH_RESTORE_GATE_SIG_HEADER = "x-sm-auth-restore-gate-sig";

const GATE_TIMESTAMP = /^\d{1,16}$/;
const GATE_SIGNATURE = /^[0-9a-f]{64}$/;

function gateMacMessage(timestamp: string, body: string): string {
  return `${AUTH_RESTORE_GATE_MAC_PURPOSE}\n${timestamp}\n${body}`;
}

function usableMacKey(key: string | null): key is string {
  return typeof key === "string" && key.length >= 16;
}

/**
 * Signs the exact body string, the issuance time, and the gate purpose.
 * Returns null when the server key is missing. The key is not included in the result.
 */
export async function signAuthRestoreGateBody(
  body: string,
  nowMs: number,
  key: string | null
): Promise<{ timestamp: string; signature: string } | null> {
  if (!usableMacKey(key) || !Number.isFinite(nowMs)) return null;
  const timestamp = String(Math.trunc(nowMs));
  if (!GATE_TIMESTAMP.test(timestamp)) return null;
  return { timestamp, signature: await signPayload(key, gateMacMessage(timestamp, body)) };
}

/**
 * Accepts a signature only for these exact body bytes, this purpose, and a fresh timestamp.
 * Comparison walks every signature character. A missing key returns false.
 */
export async function verifyAuthRestoreGateBody(
  body: string,
  timestamp: string | null,
  signature: string | null,
  nowMs: number,
  key: string | null
): Promise<boolean> {
  if (!usableMacKey(key) || !Number.isFinite(nowMs)) return false;
  if (!timestamp || !GATE_TIMESTAMP.test(timestamp) || !signature || !GATE_SIGNATURE.test(signature)) return false;
  const issuedAt = Number(timestamp);
  if (!Number.isSafeInteger(issuedAt)) return false;
  if (issuedAt < nowMs - AUTH_RESTORE_GATE_MAC_WINDOW_MS || issuedAt > nowMs + AUTH_RESTORE_GATE_MAC_WINDOW_MS) {
    return false;
  }
  const expected = await signPayload(key, gateMacMessage(timestamp, body));
  return sameHex(expected, signature);
}

async function signPayload(key: string, payload: string): Promise<string> {
  const encoded = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoded.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoded.encode(payload));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Signs a documented reason. The cookie value contains no URL and no token. */
export async function signHandshakeReasonCookie(
  reason: string,
  nowMs: number,
  key: string | null
): Promise<string | null> {
  const safe = sanitizeHandshakeRequestReason(reason);
  if (!key || safe === "unrecognized") return null;
  const exp = Math.floor(nowMs / 1000) + AUTH_RESTORE_HANDSHAKE_REASON_MAX_AGE;
  const payload = `v1.${safe}.${exp}`;
  return `${payload}.${await signPayload(key, payload)}`;
}

/**
 * Returns a documented reason only when this server signed the cookie and it has not expired.
 * A raw reason, a query value, or a tampered signature returns null.
 */
export async function readHandshakeReasonCookie(
  value: string | null | undefined,
  nowMs: number,
  key: string | null
): Promise<string | null> {
  if (!key || typeof value !== "string" || value.length === 0 || value.length > 300) return null;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  const reason = sanitizeHandshakeRequestReason(parts[1]);
  const exp = Number(parts[2]);
  if (!Number.isInteger(exp) || reason === "unrecognized" || reason === "none") return null;
  const payload = `v1.${reason}.${exp}`;
  const expected = await signPayload(key, payload);
  if (!sameHex(expected, parts[3] ?? "")) return null;
  if (exp * 1000 <= nowMs) return null;
  return reason;
}

export type HandshakeReasonPlan = {
  cookie: "set" | "clear" | "leave";
  cookieValue: string | null;
  /** When true, this response renders /app/sign-in and the reason header must be overwritten. */
  sealSignInReason: boolean;
  reason: string | null;
};

/**
 * Associates a handshake reason with the one website return that still has the cookie.
 * A new handshake redirect stores a signed cookie. Any other response expires that cookie.
 * The reason is sealed only when this same response renders /app/sign-in.
 * A redirect, including a protected page sending the browser to sign-in, does not forward it.
 */
export async function planHandshakeReasonCarry(input: {
  location: string | null;
  requestPath: string;
  incomingCookie: string | null | undefined;
  nowMs: number;
  key: string | null;
}): Promise<HandshakeReasonPlan> {
  const outbound = clerkHandshakeRequestReason(input.location);
  if (outbound && input.key) {
    const cookieValue = await signHandshakeReasonCookie(outbound, input.nowMs, input.key);
    if (cookieValue) {
      return { cookie: "set", cookieValue, sealSignInReason: false, reason: null };
    }
  }
  const hasIncoming = typeof input.incomingCookie === "string" && input.incomingCookie.length > 0;
  const rendersSignIn = !input.location && isAppSignInPath(input.requestPath);
  if (rendersSignIn) {
    const reason = hasIncoming
      ? await readHandshakeReasonCookie(input.incomingCookie, input.nowMs, input.key)
      : null;
    return {
      cookie: hasIncoming ? "clear" : "leave",
      cookieValue: null,
      sealSignInReason: true,
      reason,
    };
  }
  if (hasIncoming) {
    return { cookie: "clear", cookieValue: null, sealSignInReason: false, reason: null };
  }
  return { cookie: "leave", cookieValue: null, sealSignInReason: false, reason: null };
}

export function sealSignInHandshakeReasonHeader(
  headers: { get(name: string): string | null; set(name: string, value: string): void },
  reason: string | null
): void {
  const current = headers.get("x-middleware-override-headers") ?? "";
  const parts = current
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (!parts.includes(AUTH_RESTORE_HANDSHAKE_REASON_HEADER)) {
    parts.push(AUTH_RESTORE_HANDSHAKE_REASON_HEADER);
  }
  headers.set("x-middleware-override-headers", parts.join(","));
  headers.set(`x-middleware-request-${AUTH_RESTORE_HANDSHAKE_REASON_HEADER}`, reason ?? "");
}

/**
 * One Set-Cookie line for the diagnostic cookie only.
 * Returns null when the value could not be serialized safely.
 */
export function diagnosticHandshakeCookieLine(
  value: string,
  maxAge: number,
  secure: boolean,
  expires?: Date
): string | null {
  if (value.includes(";") || value.includes(",") || /[\r\n\0]/.test(value)) return null;
  if (!Number.isInteger(maxAge) || maxAge < 0) return null;
  const parts = [
    `${AUTH_RESTORE_HANDSHAKE_REASON_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (expires) parts.push(`Expires=${expires.toUTCString()}`);
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Appends one diagnostic Set-Cookie line.
 * Does not call cookies.set. That setter rebuilds every Set-Cookie header from
 * the snapshot taken when the response was constructed, which drops provider
 * cookies appended afterward and collapses same-name cookies.
 */
export function writeHandshakeReasonCookie(
  headers: { append(name: string, value: string): void },
  plan: HandshakeReasonPlan,
  secure: boolean
): void {
  if (plan.cookie === "leave") return;
  const line =
    plan.cookie === "clear"
      ? diagnosticHandshakeCookieLine("", 0, secure, new Date(0))
      : plan.cookieValue
        ? diagnosticHandshakeCookieLine(plan.cookieValue, AUTH_RESTORE_HANDSHAKE_REASON_MAX_AGE, secure)
        : null;
  if (!line) return;
  headers.append("set-cookie", line);
}

/** Returns the original response even when the diagnostic cookie cannot be written. */
export async function applyHandshakeReasonDirective<T>(
  response: T,
  apply: () => Promise<void>
): Promise<T> {
  try {
    await apply();
  } catch {
    // A diagnostic cookie failure must leave Clerk's redirect and session decision untouched.
  }
  return response;
}

const HANDSHAKE_TRIGGER_REASONS = new Set([
  "client-uat-but-no-session-token",
  "session-token-but-no-client-uat",
  "session-token-iat-before-client-uat",
  "session-token-expired",
  "session-token-nbf",
  "session-token-iat-in-the-future",
  "token-expired",
  "token-not-active-yet",
  "token-iat-in-the-future",
]);

export function queryPresent(value: string | string[] | undefined): boolean {
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.some((item) => typeof item === "string" && item.length > 0);
  return false;
}

/** Same document check Clerk uses before it will redirect into a handshake. */
export function clerkDocumentHandshakeEligible(
  secFetchDest: string | null | undefined,
  accept: string | null | undefined
): boolean {
  if (secFetchDest === "document" || secFetchDest === "iframe") return true;
  if (!secFetchDest && typeof accept === "string" && accept.startsWith("text/html")) return true;
  return false;
}

/** Clerk's redirect counter is only the digits 1, 2, or 3. Anything else is discarded. */
export function safeRedirectCount(value: string | undefined): {
  redirectCount: 1 | 2 | 3 | null;
  redirectCountUnreadable: boolean;
} {
  if (typeof value !== "string" || value.length === 0) {
    return { redirectCount: null, redirectCountUnreadable: false };
  }
  if (value === "1" || value === "2" || value === "3") {
    return { redirectCount: Number(value) as 1 | 2 | 3, redirectCountUnreadable: false };
  }
  return { redirectCount: null, redirectCountUnreadable: true };
}

export function classifyPlatform(userAgent: string | null | undefined): AuthRestorePlatform {
  const detected = detectSummittMindsetPlatform(userAgent);
  if (detected === "ios" || detected === "android") return detected;
  if (typeof userAgent !== "string" || userAgent.trim().length === 0) return "unknown";
  return "browser";
}

export function classifyEntry(
  platform: AuthRestorePlatform,
  entryParam: string | null | undefined
): AuthRestoreEntry {
  if (entryParam === AUTH_RESTORE_GATE_VALUE) return "auth_gate";
  if (platform === "unknown") return "unknown";
  return "direct_entry";
}

function documentedReason(value: string): boolean {
  return value !== "none" && value !== "unrecognized";
}

export function classifyAuthRestore(input: {
  authenticated: boolean;
  userAgent: string | null | undefined;
  entryParam: string | null | undefined;
  clerkReason: string | null | undefined;
  handshakeReason: string | null | undefined;
  handshakeRequestReason?: string | null;
  handshakeEligible?: boolean | null;
  cookieNamesChecked?: "listed" | "exact_names_only";
  cookiesReadable?: boolean;
  cookies: AuthRestoreCookieFlags;
}): AuthRestoreClassification {
  const platform = classifyPlatform(input.userAgent);
  const entry = classifyEntry(platform, input.entryParam);
  const clerkReason = sanitizeClerkReason(input.clerkReason);
  const handshakeReason = sanitizeClerkReason(input.handshakeReason);
  const handshakeRequestReason = sanitizeHandshakeRequestReason(input.handshakeRequestReason);
  const refreshFailure = [handshakeRequestReason, clerkReason].find((reason) => handshakeRefreshFailed(reason));
  const handshakeWasRequested = handshakeRequestReason !== "none" && handshakeRequestReason !== "unrecognized";
  const handshakeTokenPresent = input.cookies.handshakeTokenPresent === true;
  const handshakeNoncePresent = input.cookies.handshakeNoncePresent === true;
  const redirectCount =
    input.cookies.redirectCount === 1 ||
    input.cookies.redirectCount === 2 ||
    input.cookies.redirectCount === 3
      ? input.cookies.redirectCount
      : null;
  const redirectCountUnreadable = input.cookies.redirectCountUnreadable === true;
  const handshakeEligible =
    input.handshakeEligible === true ? true : input.handshakeEligible === false ? false : null;
  const handshakeMarked =
    handshakeTokenPresent ||
    handshakeNoncePresent ||
    documentedReason(handshakeReason) ||
    redirectCount !== null ||
    clerkReason === "session-token-missing";
  const cookiesAbsent =
    !input.cookies.sessionCookiePresent &&
    !input.cookies.refreshCookiePresent &&
    !input.cookies.clientUatPresent;
  const shared = {
    platform,
    entry,
    clerkReason,
    handshakeReason,
    handshakeRequestReason,
    handshakeEligible,
    handshakeTokenPresent,
    handshakeNoncePresent,
    redirectCount,
    redirectCountUnreadable,
    cookieNamesChecked: input.cookieNamesChecked === "listed" ? "listed" as const : "exact_names_only" as const,
    longLivedClientCookie: "not_visible_on_app_origin" as const,
    observationScope: "server" as const,
    sessionCookiePresent: input.cookies.sessionCookiePresent,
    refreshCookiePresent: input.cookies.refreshCookiePresent,
    clientUatPresent: input.cookies.clientUatPresent,
    priorAuthMarker: input.cookies.priorAuthMarker,
  };

  if (input.authenticated) {
    const handshakeSeen = handshakeMarked || handshakeWasRequested;
    return {
      ...shared,
      outcome: "authenticated",
      cause: handshakeSeen ? "handshake_completed" : "session_token_accepted",
      handshakeDisposition: handshakeSeen ? "completed" : "not_observed",
    };
  }

  if (redirectCount === 3) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: "handshake_not_completed",
      handshakeDisposition: "loop_stopped",
    };
  }

  if (refreshFailure) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: "token_refresh_failed",
      handshakeDisposition: "not_established",
    };
  }

  if (handshakeWasRequested && !handshakeMarked) {
    const expiredToken =
      handshakeRequestReason === "session-token-expired" ||
      handshakeRequestReason.startsWith(REFRESH_REASON_PREFIX);
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: expiredToken ? "short_lived_token_expired" : "handshake_not_completed",
      handshakeDisposition: "not_established",
    };
  }

  if (handshakeMarked) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: "handshake_not_completed",
      handshakeDisposition: "not_established",
    };
  }

  const mapped = documentedReason(clerkReason) ? REASON_CAUSE[clerkReason] : undefined;
  if (mapped && HANDSHAKE_TRIGGER_REASONS.has(clerkReason) && handshakeEligible === false) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: mapped,
      handshakeDisposition: "not_eligible",
    };
  }
  if (mapped) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: mapped,
      handshakeDisposition:
        clerkReason === "session-token-and-uat-missing" ? "not_requested" : "not_observed",
    };
  }
  if (cookiesAbsent && input.cookiesReadable !== false) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: "clerk_cookies_absent",
      handshakeDisposition: "not_requested",
    };
  }
  return { ...shared, outcome: "unauthenticated", cause: "unknown", handshakeDisposition: "not_observed" };
}

export function validAuthTrace(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length !== 36) return null;
  return TRACE_ID.test(value) ? value.toLowerCase() : null;
}

export function validDiagnosticClerkId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return CLERK_USER_ID.test(id) ? id : null;
}

export function authRestoreBucket(nowMs: number): number {
  if (!Number.isFinite(nowMs)) return 0;
  return Math.floor(nowMs / AUTH_RESTORE_BUCKET_MS);
}

export function authRestoreIdempotencyKey(args: {
  eventType: string;
  traceId: string;
  cause: AuthRestoreCause;
  nowMs: number;
}): string {
  return `auth_restore:${args.eventType}:${args.traceId}:${args.cause}:${authRestoreBucket(args.nowMs)}`;
}

export function oneQueryValue(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export type AuthRestoreEventRow = {
  eventType: string;
  clerkUserId: string | null;
  correlationId: string | null;
  occurredAt: string;
  payload: unknown;
};

export type AuthRestorePlatformCount = {
  platform: AuthRestorePlatform;
  directAuthenticated: number;
  directUnauthenticated: number;
  gateUnauthenticated: number;
  formPainted: number;
  completedAfterPrompt: number;
  repeatPromptTraces: number;
  repeatMembers: number;
  causes: Array<{ cause: AuthRestoreCause; count: number }>;
};

export type AuthRestoreRecentPrompt = {
  at: string;
  platform: AuthRestorePlatform;
  entry: AuthRestoreEntry | "unknown";
  cause: AuthRestoreCause;
  clerkReason: string;
  handshakeReason: string;
  handshakeDisposition: AuthRestoreHandshakeDisposition | "unknown";
  handshakeEligible: boolean | null;
  handshakeTokenPresent: boolean;
  handshakeNoncePresent: boolean;
  redirectCount: 1 | 2 | 3 | null;
  redirectCountUnreadable: boolean;
  cookieNamesChecked: "listed" | "exact_names_only" | "not_recorded";
  longLivedClientCookie: "not_visible_on_app_origin" | "not_recorded";
  sessionCookiePresent: boolean;
  refreshCookiePresent: boolean;
  clientUatPresent: boolean;
  priorAuthMarker: boolean;
  authenticated: boolean;
  painted: boolean;
  completed: boolean;
  tracePrefix: string;
  explanation: AuthRestoreExplanation;
};

const PLATFORM_WORD: Record<AuthRestorePlatform, string> = {
  ios: "iPhone app",
  android: "Android app",
  browser: "Browser",
  unknown: "Unknown client",
};

export const AUTH_RESTORE_VERDICT_LABEL: Record<AuthRestoreVerdict, string> = {
  authentication_succeeded: "Authentication succeeded normally",
  app_origin_cookies_absent: "App-domain cookies absent. Handshake was not started",
  handshake_not_established: "Handshake did not establish a session",
  short_lived_token_unresolved: "60-second token expired. The long-lived session was not confirmed",
  token_rejected: "Session token rejected. Revocation was not established",
  verification_failed: "Token verification failed. Expiry and revocation were not established",
  token_refresh_failed: "60-second token refresh failed. The long-lived session was not confirmed",
  unknown: "Unknown / insufficient evidence",
};

function presentWord(value: boolean): string {
  return value ? "present" : "absent";
}

function handshakeRequestEvidence(reason: string | undefined): string {
  if (!reason || reason === "not_recorded") {
    return "The reason Clerk attached to its handshake redirect was not recorded on this row.";
  }
  if (reason === "none") return "No handshake-redirect reason was carried to this page.";
  if (reason === "unrecognized") {
    return "A handshake redirect reason was carried, but it was not a documented Clerk reason. The raw value was discarded.";
  }
  return `This sign-in return carried Clerk handshake reason ${reason}. The redirect address and session token were not stored. The temporary cookie expires on this response, so a later sign-in does not inherit it.`;
}

export function explainAuthRestoreIncident(input: {
  authenticated: boolean;
  platform: AuthRestorePlatform;
  entry: AuthRestoreEntry | "unknown";
  cause: AuthRestoreCause;
  clerkReason: string;
  handshakeReason: string;
  handshakeDisposition: AuthRestoreHandshakeDisposition | "unknown";
  handshakeEligible: boolean | null;
  handshakeTokenPresent: boolean;
  handshakeNoncePresent: boolean;
  handshakeRequestReason?: string;
  redirectCount: 1 | 2 | 3 | null;
  redirectCountUnreadable: boolean;
  cookieNamesChecked: "listed" | "exact_names_only" | "not_recorded";
  longLivedClientCookie: "not_visible_on_app_origin" | "not_recorded";
  sessionCookiePresent: boolean;
  refreshCookiePresent: boolean;
  clientUatPresent: boolean;
  priorAuthMarker: boolean;
  painted: boolean;
  completed: boolean;
}): AuthRestoreExplanation {
  const client =
    input.platform === "ios"
      ? "iPhone app"
      : input.platform === "android"
        ? "Android app"
        : PLATFORM_WORD[input.platform];
  const opened =
    input.entry === "auth_gate"
      ? `A protected page sent the ${client} to the sign-in address.`
      : `The ${client} opened the sign-in address directly.`;
  const happened = input.authenticated
    ? `${opened} Clerk authenticated the request that reached this page, so the sign-in form was not sent.`
    : `${opened} The server sent the sign-in form. ${
        input.painted
          ? "The form script confirmed that it painted."
          : "The form script did not confirm that it painted."
      } ${input.completed ? "A later sign-in was recorded." : "A later sign-in was not recorded."}`;

  const eligible =
    input.handshakeEligible === true
      ? "This request was eligible for a document handshake."
      : input.handshakeEligible === false
        ? "This request was not eligible for a document handshake."
        : "Document-handshake eligibility was not recorded.";
  const clientCookie =
    input.longLivedClientCookie === "not_visible_on_app_origin"
      ? "The long-lived __client cookie was not visible. It is stored on the Clerk domain, not on this website."
      : "This older row did not record the long-lived __client cookie. It was not visible to the website.";
  const names =
    input.cookieNamesChecked === "listed"
      ? "App-domain cookie names were listed, including Clerk's suffixed names. Values were not stored."
      : input.cookieNamesChecked === "exact_names_only"
        ? "Only the exact app-domain cookie names were checked. A suffixed name could still have been present."
        : "Which cookie names were checked was not recorded.";
  const evidence = [
    "No app report is attached to this arrival. The lines below are the website's observation only.",
    `Clerk reason: ${input.clerkReason}. Handshake reason on the return URL: ${input.handshakeReason}.`,
    `App-domain __session ${presentWord(input.sessionCookiePresent)}. __refresh ${presentWord(input.refreshCookiePresent)}. __client_uat ${presentWord(input.clientUatPresent)}.`,
    names,
    clientCookie,
    `Handshake marker: token ${presentWord(input.handshakeTokenPresent)}, nonce ${presentWord(input.handshakeNoncePresent)}, redirect count ${
      input.redirectCount ?? "not visible"
    }.${input.redirectCountUnreadable ? " A redirect-count cookie was present but was not 1, 2, or 3, so its value was discarded." : ""}`,
    eligible,
    handshakeRequestEvidence(input.handshakeRequestReason),
    `Prior sign-in marker ${presentWord(input.priorAuthMarker)}.`,
  ];

  const sharedUnknown = [
    "Whether the 180-day Clerk session expired.",
    "Whether the 180-day Clerk session was revoked.",
    "Whether __client was present on the Clerk domain.",
    "Whether the app cancelled navigation or opened an external browser.",
    "Whether Clerk's token refresh failed. That error is not on this request.",
    "App version and build were not attached to this arrival.",
  ];

  if (input.authenticated) {
    const handshakeSeen = input.handshakeDisposition === "completed";
    return {
      happened,
      evidence,
      proven: handshakeSeen
        ? "Authentication succeeded. A handshake marker was on this request and Clerk accepted the session."
        : "Authentication succeeded. Clerk accepted the session token on this request.",
      unknown: [
        handshakeSeen
          ? "The handshake marker shows a handshake touched this request. Earlier steps in that handshake were not replayed."
          : "A handshake may have finished before this request and left no marker. That was not visible.",
        "The long-lived __client cookie was not visible to this server.",
        "App version and build were not attached to this arrival.",
      ],
      next: "No sign-in failure on this arrival.",
      verdict: "authentication_succeeded",
    };
  }

  if (input.cause === "token_refresh_failed") {
    return {
      happened,
      evidence,
      proven: handshakeRefreshFailed(input.clerkReason)
        ? "Clerk's reason on this request says the 60-second token refresh failed, and this page has no user. The 180-day session was not confirmed expired or revoked."
        : "The diagnostic cookie carried a 60-second token refresh failure from Clerk's handshake redirect, and this page has no user. The handshake response was not visible. The 180-day session was not confirmed expired or revoked.",
      unknown: [
        ...sharedUnknown,
        "The handshake response was not visible. This reason came from the redirect Clerk had already created.",
      ],
      next: "This is a failed refresh of the short-lived token, not an expired or revoked Clerk session.",
      verdict: "token_refresh_failed",
    };
  }

  if (input.cause === "short_lived_token_expired") {
    return {
      happened,
      evidence,
      proven:
        input.handshakeDisposition === "not_established"
          ? "Clerk reported that the 60-second session token was expired and requested a handshake. This page still has no user. The 180-day session was not confirmed expired or revoked."
          : "Clerk reported that the 60-second session token was expired on the request that reached this page. The 180-day session was not confirmed expired or revoked.",
      unknown: [
        ...sharedUnknown,
        input.handshakeDisposition === "not_established"
          ? "The handshake response itself was not visible."
          : input.handshakeEligible === true
            ? "Clerk normally redirects a document request with this reason into a handshake before the page runs. This page still rendered, and no handshake marker was visible."
            : input.handshakeEligible === false
              ? "This request was not a document navigation, so Clerk does not start a handshake for it."
              : "Document-handshake eligibility was not recorded on this row.",
      ],
      next: "Do not treat this 60-second token as an expired or revoked Clerk session.",
      verdict: "short_lived_token_unresolved",
    };
  }

  if (
    input.handshakeDisposition === "loop_stopped" ||
    input.handshakeDisposition === "not_established" ||
    input.cause === "handshake_not_completed"
  ) {
    return {
      happened,
      evidence,
      proven:
        input.handshakeDisposition === "loop_stopped"
          ? "Clerk counted three handshake redirects and then returned no user. The handshake did not establish a session."
          : "A handshake marker reached this page and Clerk returned no user. The handshake did not establish a session.",
      unknown: sharedUnknown,
      next: "No app report is attached, so a cancelled navigation or external browser was not observed.",
      verdict: "handshake_not_established",
    };
  }

  if (input.cause === "clerk_cookies_absent" || input.handshakeDisposition === "not_requested") {
    const clerkSaidAbsent = input.clerkReason === "session-token-and-uat-missing";
    const listedAndAbsent =
      input.cookieNamesChecked === "listed" &&
      !input.sessionCookiePresent &&
      !input.refreshCookiePresent &&
      !input.clientUatPresent;
    if (clerkSaidAbsent || listedAndAbsent) {
      return {
        happened,
        evidence,
        proven: clerkSaidAbsent
          ? "Clerk's reason was session-token-and-uat-missing, so Clerk did not start a handshake. The long-lived session was not consulted from this request."
          : "The listed app-domain session, refresh, and client-timestamp cookies were absent, so a handshake was not started from this request. The long-lived session was not consulted.",
        unknown: sharedUnknown,
        next: "No app report is attached, so the Clerk-domain __client cookie is unknown.",
        verdict: "app_origin_cookies_absent",
      };
    }
    return {
      happened,
      evidence,
      proven: null,
      unknown: [
        ...sharedUnknown,
        "The exact app-domain cookie names were absent, and suffixed names were not listed. That does not prove the cookies were missing.",
      ],
      next: "Do not assign a cause. The evidence on this request is not sufficient.",
      verdict: "unknown",
    };
  }

  if (input.cause === "session_token_rejected") {
    return {
      happened,
      evidence,
      proven: "Clerk rejected the session token. Revocation was not established.",
      unknown: sharedUnknown,
      next: "This is a rejected token, not a revoked-session finding.",
      verdict: "token_rejected",
    };
  }

  if (input.cause === "clerk_verification_failed") {
    return {
      happened,
      evidence,
      proven: "Clerk could not verify the token. Expiry and revocation were not established.",
      unknown: sharedUnknown,
      next: "Keep this as a verification failure until a documented handshake or session result says more.",
      verdict: "verification_failed",
    };
  }

  return {
    happened,
    evidence,
    proven: null,
    unknown: sharedUnknown,
    next: "Do not assign a cause. The evidence on this request is not sufficient.",
    verdict: "unknown",
  };
}

export type AuthRestoreAdminSummary = {
  status: "ready" | "unavailable" | "partial";
  windowDays: number;
  windowLabel: string;
  platforms: AuthRestorePlatformCount[];
  recentIosPrompts: AuthRestoreRecentPrompt[];
};

const PLATFORMS: AuthRestorePlatform[] = ["ios", "android", "browser", "unknown"];

function emptyPlatform(platform: AuthRestorePlatform): AuthRestorePlatformCount {
  return {
    platform,
    directAuthenticated: 0,
    directUnauthenticated: 0,
    gateUnauthenticated: 0,
    formPainted: 0,
    completedAfterPrompt: 0,
    repeatPromptTraces: 0,
    repeatMembers: 0,
    causes: [],
  };
}

function isCause(value: unknown): value is AuthRestoreCause {
  return typeof value === "string" && (AUTH_RESTORE_CAUSES as readonly string[]).includes(value);
}

function isPlatform(value: unknown): value is AuthRestorePlatform {
  return value === "ios" || value === "android" || value === "browser" || value === "unknown";
}

function isEntry(value: unknown): value is AuthRestoreEntry {
  return value === "direct_entry" || value === "auth_gate" || value === "unknown";
}

function payloadObject(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  return payload as Record<string, unknown>;
}

function flag(record: Record<string, unknown>, key: string): boolean {
  return record[key] === true;
}

function isDisposition(value: unknown): value is AuthRestoreHandshakeDisposition {
  return (
    value === "completed" ||
    value === "not_observed" ||
    value === "not_requested" ||
    value === "not_eligible" ||
    value === "not_established" ||
    value === "loop_stopped"
  );
}

function storedRedirectCount(value: unknown): 1 | 2 | 3 | null {
  return value === 1 || value === 2 || value === 3 ? value : null;
}

function storedReason(value: unknown): string {
  if (value === "none" || value === "unrecognized") return value;
  return sanitizeClerkReason(typeof value === "string" ? value : null);
}

function parseStoredProtectedRequest(payload: Record<string, unknown> | null): AuthRestoreProtectedRequest | null {
  if (!payload || payload.observation !== "protected_request") return null;
  if (!isRouteCategory(payload.routeCategory) || !isClientUatClass(payload.clientUat)) return null;
  return {
    routeCategory: payload.routeCategory,
    clerkReason: storedReason(payload.clerkReason),
    carriedHandshakeReason: sanitizeHandshakeRequestReason(
      typeof payload.carriedHandshakeReason === "string" ? payload.carriedHandshakeReason : null
    ),
    clientUat: payload.clientUat,
  };
}

export function summarizeAuthRestore(
  rows: AuthRestoreEventRow[],
  options?: { partial?: boolean }
): AuthRestoreAdminSummary {
  const groups = new Map<
    string,
    {
      platform: AuthRestorePlatform;
      entry: AuthRestoreEntry;
      cause: AuthRestoreCause;
      clerkReason: string;
      handshakeReason: string;
      handshakeDisposition: AuthRestoreHandshakeDisposition | "unknown";
      handshakeEligible: boolean | null;
      handshakeTokenPresent: boolean;
      handshakeNoncePresent: boolean;
      handshakeRequestReason: string;
      redirectCount: 1 | 2 | 3 | null;
      redirectCountUnreadable: boolean;
      cookieNamesChecked: "listed" | "exact_names_only" | "not_recorded";
      longLivedClientCookie: "not_visible_on_app_origin" | "not_recorded";
      cookies: AuthRestoreCookieFlags;
      at: string;
      sawEntry: boolean;
      unauthenticated: boolean;
      painted: boolean;
      completedUserId: string | null;
      native: AuthRestoreNativeReport | null;
      protectedRequest: AuthRestoreProtectedRequest | null;
      protectedAt: string;
    }
  >();

  const counts = new Map<AuthRestorePlatform, AuthRestorePlatformCount>(
    PLATFORMS.map((platform) => [platform, emptyPlatform(platform)])
  );

  for (const row of rows) {
    const trace = validAuthTrace(row.correlationId);
    if (!trace) continue;
    const payload = payloadObject(row.payload);
    let group = groups.get(trace);
    if (!group) {
      group = {
        platform: "unknown",
        entry: "unknown",
        cause: "unknown",
        clerkReason: "none",
        handshakeReason: "none",
        handshakeDisposition: "unknown",
        handshakeEligible: null,
        handshakeTokenPresent: false,
        handshakeNoncePresent: false,
        handshakeRequestReason: "not_recorded",
        redirectCount: null,
        redirectCountUnreadable: false,
        cookieNamesChecked: "not_recorded",
        longLivedClientCookie: "not_recorded",
        cookies: {
          sessionCookiePresent: false,
          refreshCookiePresent: false,
          clientUatPresent: false,
          priorAuthMarker: false,
        },
        at: row.occurredAt,
        sawEntry: false,
        unauthenticated: false,
        painted: false,
        completedUserId: null,
        native: null,
        protectedRequest: null,
        protectedAt: "",
      };
      groups.set(trace, group);
    }
    if (row.eventType === AUTH_RESTORE_PAINTED_EVENT) group.painted = true;
    if (row.eventType === AUTH_RESTORE_COMPLETED_EVENT) {
      group.completedUserId = validDiagnosticClerkId(row.clerkUserId);
    }
    if (row.eventType === AUTH_RESTORE_NATIVE_EVENT && !group.native) {
      group.native = parseAuthRestoreNativeReport(row.payload);
      continue;
    }
    if (row.eventType === AUTH_RESTORE_GATE_EVENT) {
      const rejection = parseStoredProtectedRequest(payload);
      if (rejection && (!group.protectedRequest || row.occurredAt >= group.protectedAt)) {
        group.protectedRequest = rejection;
        group.protectedAt = row.occurredAt;
      }
      continue;
    }
    if (row.eventType !== AUTH_RESTORE_ENTRY_EVENT || !payload) continue;
    const platform = isPlatform(payload.platform) ? payload.platform : "unknown";
    const entry = isEntry(payload.entry) ? payload.entry : "unknown";
    const cause = isCause(payload.cause) ? payload.cause : "unknown";
    if (!group.sawEntry) {
      group.sawEntry = true;
      group.platform = platform;
      group.entry = entry;
      group.cause = cause;
      group.clerkReason = storedReason(payload.clerkReason);
      group.handshakeReason = storedReason(payload.handshakeReason);
      group.handshakeDisposition = isDisposition(payload.handshakeDisposition)
        ? payload.handshakeDisposition
        : "unknown";
      group.handshakeEligible =
        payload.handshakeEligible === true ? true : payload.handshakeEligible === false ? false : null;
      group.handshakeTokenPresent = flag(payload, "handshakeTokenPresent");
      group.handshakeNoncePresent = flag(payload, "handshakeNoncePresent");
      group.handshakeRequestReason =
        typeof payload.handshakeRequestReason === "string"
          ? sanitizeHandshakeRequestReason(payload.handshakeRequestReason)
          : "not_recorded";
      group.redirectCount = storedRedirectCount(payload.redirectCount);
      group.redirectCountUnreadable = flag(payload, "redirectCountUnreadable");
      group.cookieNamesChecked =
        payload.cookieNamesChecked === "listed" || payload.cookieNamesChecked === "exact_names_only"
          ? payload.cookieNamesChecked
          : "not_recorded";
      group.longLivedClientCookie =
        payload.longLivedClientCookie === "not_visible_on_app_origin"
          ? "not_visible_on_app_origin"
          : "not_recorded";
      group.cookies = {
        sessionCookiePresent: flag(payload, "sessionCookiePresent"),
        refreshCookiePresent: flag(payload, "refreshCookiePresent"),
        clientUatPresent: flag(payload, "clientUatPresent"),
        priorAuthMarker: flag(payload, "priorAuthMarker"),
      };
      group.at = row.occurredAt;
      group.unauthenticated = payload.outcome === "unauthenticated";
    }
    const bucket = counts.get(platform);
    if (!bucket) continue;
    if (payload.outcome === "authenticated" && entry === "direct_entry") bucket.directAuthenticated += 1;
    if (payload.outcome === "unauthenticated" && entry === "direct_entry") bucket.directUnauthenticated += 1;
    if (payload.outcome === "unauthenticated" && entry === "auth_gate") bucket.gateUnauthenticated += 1;
    const existing = bucket.causes.find((item) => item.cause === cause);
    if (payload.outcome === "unauthenticated") {
      if (existing) existing.count += 1;
      else bucket.causes.push({ cause, count: 1 });
    }
  }

  const members = new Map<AuthRestorePlatform, Set<string>>();
  for (const group of groups.values()) {
    const bucket = counts.get(group.platform);
    if (!bucket) continue;
    if (group.painted) bucket.formPainted += 1;
    if (group.completedUserId && group.unauthenticated) bucket.completedAfterPrompt += 1;
    if (group.unauthenticated && group.cookies.priorAuthMarker) {
      bucket.repeatPromptTraces += 1;
      if (group.completedUserId) {
        const set = members.get(group.platform) ?? new Set<string>();
        set.add(group.completedUserId);
        members.set(group.platform, set);
      }
    }
  }
  for (const [platform, set] of members) {
    const bucket = counts.get(platform);
    if (bucket) bucket.repeatMembers = set.size;
  }
  for (const bucket of counts.values()) {
    bucket.causes.sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause));
  }

  const iosArrivals = [...groups.entries()]
    .filter(([, group]) => group.platform === "ios" && group.sawEntry)
    .sort((a, b) => (a[1].at < b[1].at ? 1 : -1));
  const recentIosPrompts = [
    ...iosArrivals.filter(([, group]) => group.unauthenticated).slice(0, 8),
    ...iosArrivals.filter(([, group]) => !group.unauthenticated).slice(0, 4),
  ]
    .map(([trace, group]): AuthRestoreRecentPrompt => {
      const authenticated = !group.unauthenticated;
      const incident = {
        at: group.at,
        platform: group.platform,
        entry: group.entry,
        cause: group.cause,
        clerkReason: group.clerkReason,
        handshakeReason: group.handshakeReason,
        handshakeDisposition: group.handshakeDisposition,
        handshakeEligible: group.handshakeEligible,
        handshakeTokenPresent: group.handshakeTokenPresent,
        handshakeNoncePresent: group.handshakeNoncePresent,
        handshakeRequestReason: group.handshakeRequestReason,
        redirectCount: group.redirectCount,
        redirectCountUnreadable: group.redirectCountUnreadable,
        cookieNamesChecked: group.cookieNamesChecked,
        longLivedClientCookie: group.longLivedClientCookie,
        sessionCookiePresent: group.cookies.sessionCookiePresent,
        refreshCookiePresent: group.cookies.refreshCookiePresent,
        clientUatPresent: group.cookies.clientUatPresent,
        priorAuthMarker: group.cookies.priorAuthMarker,
        authenticated,
        painted: group.painted,
        completed: Boolean(group.completedUserId),
        tracePrefix: trace.slice(0, 8),
      };
      return {
        ...incident,
        explanation: applyProtectedRequest(
          applyNativeReport(explainAuthRestoreIncident(incident), group.native),
          group.protectedRequest
        ),
      };
    });

  return {
    status: options?.partial ? "partial" : "ready",
    windowDays: AUTH_RESTORE_WINDOW_DAYS,
    windowLabel: `Last ${AUTH_RESTORE_WINDOW_DAYS} days`,
    platforms: PLATFORMS.map((platform) => counts.get(platform) ?? emptyPlatform(platform)),
    recentIosPrompts,
  };
}
