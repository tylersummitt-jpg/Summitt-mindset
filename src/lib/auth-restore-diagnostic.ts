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

export const AUTH_RESTORE_TRACE_COOKIE = "sm_auth_trace" as const;
export const AUTH_RESTORE_PRIOR_COOKIE = "sm_prior_auth" as const;
export const AUTH_RESTORE_PROMPT_COOKIE = "sm_auth_prompt" as const;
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

export function sanitizeClerkReason(value: string | null | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) {
    return value ? "unrecognized" : "none";
  }
  return DOCUMENTED_CLERK_REASONS.has(value) ? value : "unrecognized";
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
  handshakeEligible?: boolean | null;
  cookieNamesChecked?: "listed" | "exact_names_only";
  cookiesReadable?: boolean;
  cookies: AuthRestoreCookieFlags;
}): AuthRestoreClassification {
  const platform = classifyPlatform(input.userAgent);
  const entry = classifyEntry(platform, input.entryParam);
  const clerkReason = sanitizeClerkReason(input.clerkReason);
  const handshakeReason = sanitizeClerkReason(input.handshakeReason);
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
    return {
      ...shared,
      outcome: "authenticated",
      cause: handshakeMarked ? "handshake_completed" : "session_token_accepted",
      handshakeDisposition: handshakeMarked ? "completed" : "not_observed",
    };
  }

  if (redirectCount === 3 || handshakeMarked) {
    return {
      ...shared,
      outcome: "unauthenticated",
      cause: "handshake_not_completed",
      handshakeDisposition: redirectCount === 3 ? "loop_stopped" : "not_established",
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
  unknown: "Unknown / insufficient evidence",
};

function presentWord(value: boolean): string {
  return value ? "present" : "absent";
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
    "Server observation of the request that reached summittmindset.com. The released app did not report cookies, navigation, or a version.",
    `Clerk reason: ${input.clerkReason}. Handshake reason on the return URL: ${input.handshakeReason}.`,
    `App-domain __session ${presentWord(input.sessionCookiePresent)}. __refresh ${presentWord(input.refreshCookiePresent)}. __client_uat ${presentWord(input.clientUatPresent)}.`,
    names,
    clientCookie,
    `Handshake marker: token ${presentWord(input.handshakeTokenPresent)}, nonce ${presentWord(input.handshakeNoncePresent)}, redirect count ${
      input.redirectCount ?? "not visible"
    }.${input.redirectCountUnreadable ? " A redirect-count cookie was present but was not 1, 2, or 3, so its value was discarded." : ""}`,
    eligible,
    `Prior sign-in marker ${presentWord(input.priorAuthMarker)}.`,
  ];

  const sharedUnknown = [
    "Whether the 180-day Clerk session expired.",
    "Whether the 180-day Clerk session was revoked.",
    "Whether __client was present on the Clerk domain.",
    "Whether the app cancelled navigation or opened an external browser.",
    "Whether Clerk's token refresh failed. That error is not on this request.",
    "App version and build. The released app does not send them.",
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
        "App version and build. The released app does not send them.",
      ],
      next: "No sign-in failure on this arrival.",
      verdict: "authentication_succeeded",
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
      next: "The website cannot see the Clerk-domain hop. A future app release can record a cancelled top-level navigation by host only, without the address or any cookie value.",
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
        next: "The released app cannot show whether __client exists. A future app release can report that cookie's presence for the Clerk domain without reading its value.",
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

  if (input.cause === "short_lived_token_expired") {
    return {
      happened,
      evidence,
      proven:
        "Clerk reported that the 60-second session token was expired on the request that reached this page. The 180-day session was not confirmed expired or revoked.",
      unknown: [
        ...sharedUnknown,
        input.handshakeEligible === true
          ? "Clerk normally redirects a document request with this reason into a handshake before the page runs. This page still rendered, and no handshake marker was visible."
          : input.handshakeEligible === false
            ? "This request was not a document navigation, so Clerk does not start a handshake for it."
            : "Document-handshake eligibility was not recorded on this row.",
      ],
      next: "Do not treat this 60-second token as an expired or revoked Clerk session.",
      verdict: "short_lived_token_unresolved",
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

  const recentIosPrompts = [...groups.entries()]
    .filter(([, group]) => group.platform === "ios" && group.sawEntry)
    .sort((a, b) => (a[1].at < b[1].at ? 1 : -1))
    .slice(0, 8)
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
        explanation: applyNativeReport(explainAuthRestoreIncident(incident), group.native),
      };
    });

  return {
    status: options?.partial ? "partial" : "ready",
    windowDays: AUTH_RESTORE_WINDOW_DAYS,
    platforms: PLATFORMS.map((platform) => counts.get(platform) ?? emptyPlatform(platform)),
    recentIosPrompts,
  };
}
