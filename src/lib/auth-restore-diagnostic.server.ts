import "server-only";

import { after } from "next/server";
import { cookies, headers } from "next/headers";
import { supabaseServer } from "@/lib/supabase-server";
import { failOpenWithTimeout } from "@/lib/meta-capi-fail-open-timeout";
import { type AuthRestoreNativeReport } from "@/lib/auth-restore-native";
import {
  AUTH_RESTORE_COMPLETED_EVENT,
  AUTH_RESTORE_ENTRY_EVENT,
  AUTH_RESTORE_GATE_EVENT,
  AUTH_RESTORE_NATIVE_EVENT,
  AUTH_RESTORE_PAINTED_EVENT,
  AUTH_RESTORE_PRIOR_COOKIE,
  AUTH_RESTORE_PROMPT_COOKIE,
  AUTH_RESTORE_READ_LIMIT,
  AUTH_RESTORE_SOURCE,
  AUTH_RESTORE_HANDSHAKE_REASON_HEADER,
  AUTH_RESTORE_TRACE_COOKIE,
  AUTH_RESTORE_WINDOW_DAYS,
  authRestoreBucket,
  authRestoreIdempotencyKey,
  classifyPlatform,
  AUTH_RESTORE_HANDSHAKE_NONCE_PARAM,
  AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM,
  AUTH_RESTORE_REDIRECT_COUNT_COOKIE,
  classifyAuthRestore,
  clerkDocumentHandshakeEligible,
  safeRedirectCount,
  sanitizeClerkReason,
  sanitizeHandshakeRequestReason,
  summarizeAuthRestore,
  validAuthTrace,
  validDiagnosticClerkId,
  type AuthRestoreClientUatClass,
  type AuthRestoreGateBody,
  type AuthRestoreRouteCategory,
  type AuthRestoreAdminSummary,
  type AuthRestoreClassification,
  type AuthRestoreEventRow,
} from "@/lib/auth-restore-diagnostic";

const WRITE_TIMEOUT_MS = 250;

type CookieStore = {
  get(name: string): { value: string } | undefined;
  getAll?(): Array<{ name: string; value: string }>;
};

function cookiePresent(jar: CookieStore, name: string): boolean {
  const entry = jar.get(name);
  return Boolean(entry && typeof entry.value === "string" && entry.value.length > 0);
}

function listedNames(jar: CookieStore): string[] | null {
  if (typeof jar.getAll !== "function") return null;
  try {
    return jar.getAll().map((cookie) => cookie.name);
  } catch {
    return null;
  }
}

function namedCookiePresent(
  jar: CookieStore,
  name: string,
  names: string[] | null,
  exclude?: string
): boolean {
  if (cookiePresent(jar, name)) return true;
  if (!names) return false;
  const prefix = `${name}_`;
  return names.some((cookieName) => {
    if (!cookieName.startsWith(prefix)) return false;
    if (exclude && (cookieName === exclude || cookieName.startsWith(`${exclude}_`))) return false;
    return true;
  });
}

function redirectCountValue(jar: CookieStore, names: string[] | null): string | undefined {
  const exact = jar.get(AUTH_RESTORE_REDIRECT_COUNT_COOKIE)?.value;
  if (typeof exact === "string" && exact.length > 0) return exact;
  if (!names || typeof jar.getAll !== "function") return undefined;
  const suffix = names.find((cookieName) => cookieName.startsWith(`${AUTH_RESTORE_REDIRECT_COUNT_COOKIE}_`));
  if (!suffix) return undefined;
  try {
    const match = jar.getAll().find((cookie) => cookie.name === suffix);
    return match && match.value.length > 0 ? match.value : undefined;
  } catch {
    return undefined;
  }
}

async function persist(row: Record<string, unknown>): Promise<boolean> {
  try {
    const { error } = await supabaseServer.from("v2_event").insert(row);
    if (!error || error.code === "23505") return true;
    console.warn("[auth-restore] write failed", { code: error.code ?? "unknown" });
    return false;
  } catch {
    console.warn("[auth-restore] write failed", { code: "threw" });
    return false;
  }
}

function schedule(row: Record<string, unknown>): Promise<boolean> {
  const work = persist(row);
  try {
    after(() => work);
  } catch {
    void work;
  }
  return work;
}

function eventRow(args: {
  eventType: string;
  traceId: string;
  clerkUserId: string | null;
  cause: AuthRestoreClassification["cause"];
  payload: Record<string, unknown>;
  nowMs: number;
}): Record<string, unknown> {
  return {
    idempotency_key:
      args.eventType === AUTH_RESTORE_NATIVE_EVENT
        ? `auth_restore:native:${args.traceId}`
        : authRestoreIdempotencyKey({
            eventType: args.eventType,
            traceId: args.traceId,
            cause: args.cause,
            nowMs: args.nowMs,
          }),
    clerk_user_id: args.clerkUserId,
    event_type: args.eventType,
    source: AUTH_RESTORE_SOURCE,
    occurred_at: new Date(args.nowMs).toISOString(),
    correlation_id: args.traceId,
    payload_json: args.payload,
  };
}

function classificationPayload(classification: AuthRestoreClassification): Record<string, unknown> {
  return {
    platform: classification.platform,
    entry: classification.entry,
    outcome: classification.outcome,
    cause: classification.cause,
    clerkReason: classification.clerkReason,
    handshakeReason: classification.handshakeReason,
    sessionCookiePresent: classification.sessionCookiePresent,
    refreshCookiePresent: classification.refreshCookiePresent,
    clientUatPresent: classification.clientUatPresent,
    priorAuthMarker: classification.priorAuthMarker,
    handshakeTokenPresent: classification.handshakeTokenPresent,
    handshakeNoncePresent: classification.handshakeNoncePresent,
    handshakeRequestReason: classification.handshakeRequestReason,
    redirectCount: classification.redirectCount,
    redirectCountUnreadable: classification.redirectCountUnreadable,
    handshakeDisposition: classification.handshakeDisposition,
    handshakeEligible: classification.handshakeEligible,
    cookieNamesChecked: classification.cookieNamesChecked,
    longLivedClientCookie: classification.longLivedClientCookie,
    observationScope: classification.observationScope,
  };
}

async function readCookieStore(): Promise<CookieStore | null> {
  try {
    return (await cookies()) as CookieStore;
  } catch {
    console.warn("[auth-restore] cookie read failed", { code: "threw" });
    return null;
  }
}

/**
 * Records one /app/sign-in observation. Never throws and never sets a cookie.
 * Returns the opaque trace when the signed-out entry was stored or is still in flight.
 * A returned trace does not grant access. A null return means the entry was not confirmed.
 */
export async function observeAppSignIn(input: {
  userId: string | null;
  clerkReason: string | null;
  entryParam: string | null;
  handshakeReason: string | null;
  handshakeNonceOnQuery?: boolean;
  handshakeTokenOnQuery?: boolean;
}): Promise<string | null> {
  try {
    const jar = await readCookieStore();
    const headerList = await headers();
    const userAgent = headerList.get("user-agent");
    const names = jar ? listedNames(jar) : null;
    const redirect = jar
      ? safeRedirectCount(redirectCountValue(jar, names))
      : { redirectCount: null, redirectCountUnreadable: false };
    const existingTrace = jar ? validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value) : null;
    const traceId = existingTrace ?? crypto.randomUUID();
    const priorAuthMarker = jar?.get(AUTH_RESTORE_PRIOR_COOKIE)?.value === "1";
    const signedIn = typeof input.userId === "string" && input.userId.length > 0;
    const classification = classifyAuthRestore({
      authenticated: signedIn,
      userAgent,
      entryParam: input.entryParam,
      clerkReason: input.clerkReason,
      handshakeReason: input.handshakeReason,
      handshakeRequestReason: sanitizeHandshakeRequestReason(
        headerList.get(AUTH_RESTORE_HANDSHAKE_REASON_HEADER)
      ),
      handshakeEligible: clerkDocumentHandshakeEligible(
        headerList.get("sec-fetch-dest"),
        headerList.get("accept")
      ),
      cookieNamesChecked: names ? "listed" : "exact_names_only",
      cookiesReadable: jar !== null,
      cookies: {
        sessionCookiePresent: jar ? namedCookiePresent(jar, "__session", names) : false,
        refreshCookiePresent: jar ? namedCookiePresent(jar, "__refresh", names) : false,
        clientUatPresent: jar ? namedCookiePresent(jar, "__client_uat", names) : false,
        handshakeTokenPresent:
          input.handshakeTokenOnQuery === true ||
          (jar ? namedCookiePresent(jar, AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM, names, AUTH_RESTORE_HANDSHAKE_NONCE_PARAM) : false),
        handshakeNoncePresent:
          input.handshakeNonceOnQuery === true ||
          (jar ? namedCookiePresent(jar, AUTH_RESTORE_HANDSHAKE_NONCE_PARAM, names) : false),
        redirectCount: redirect.redirectCount,
        redirectCountUnreadable: redirect.redirectCountUnreadable,
        priorAuthMarker,
      },
    });
    const row = eventRow({
      eventType: AUTH_RESTORE_ENTRY_EVENT,
      traceId,
      clerkUserId: signedIn ? validDiagnosticClerkId(input.userId) : null,
      cause: classification.cause,
      payload: classificationPayload(classification),
      nowMs: Date.now(),
    });
    if (signedIn) {
      schedule(row);
      return null;
    }
    const stored = await failOpenWithTimeout<boolean | "pending">(schedule(row), "pending", WRITE_TIMEOUT_MS);
    if (stored === false) {
      console.warn("[auth-restore] entry not stored", { code: "rejected" });
      return null;
    }
    return traceId;
  } catch {
    console.warn("[auth-restore] observe failed", { code: "threw" });
    return null;
  }
}

/**
 * After a real sign-in prompt, attach the verified Clerk user to that trace.
 * A cold launch that was already authenticated does not record completion.
 * Never throws and never changes where the member is sent.
 */
/**
 * After the paint route has set the trace, attach the verified Clerk user.
 * Never throws, never sets a cookie, and never accepts an id from the client body.
 */
export async function noteAuthRestoreAfterSignIn(clerkUserId: string): Promise<void> {
  try {
    const userId = validDiagnosticClerkId(clerkUserId);
    if (!userId) return;
    const jar = await readCookieStore();
    if (!jar) return;
    const prompted = jar.get(AUTH_RESTORE_PROMPT_COOKIE)?.value === "1";
    const traceId = validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value);
    if (!prompted || !traceId) return;
    const userAgent = (await headers()).get("user-agent");
    const stored = await failOpenWithTimeout(
      schedule(
        eventRow({
          eventType: AUTH_RESTORE_COMPLETED_EVENT,
          traceId,
          clerkUserId: userId,
          cause: "unknown",
          payload: {
            platform: classifyPlatform(userAgent),
            outcome: "completed",
            cause: "unknown",
          },
          nowMs: Date.now(),
        })
      ),
      false,
      WRITE_TIMEOUT_MS
    );
    if (stored === false) console.warn("[auth-restore] completion not stored", { code: "rejected" });
  } catch {
    console.warn("[auth-restore] completion failed", { code: "threw" });
  }
}

/**
 * The sign-in form's script ran for this trace. Never throws.
 * The account id is always null. An invalid trace stores nothing.
 */
export async function noteAuthRestoreFormPainted(traceId: string): Promise<boolean> {
  try {
    const id = validAuthTrace(traceId);
    if (!id) return false;
    const stored = await failOpenWithTimeout(
      schedule(
        eventRow({
          eventType: AUTH_RESTORE_PAINTED_EVENT,
          traceId: id,
          clerkUserId: null,
          cause: "unknown",
          payload: { outcome: "form_painted", cause: "unknown" },
          nowMs: Date.now(),
        })
      ),
      false,
      WRITE_TIMEOUT_MS
    );
    if (stored === false) console.warn("[auth-restore] paint not stored", { code: "rejected" });
    return stored === true;
  } catch {
    console.warn("[auth-restore] paint failed", { code: "threw" });
    return false;
  }
}

/**
 * Stores Clerk's reason for one iOS protected-route rejection.
 * Never throws, never sets a cookie, and never accepts an account id.
 * A missing trace still stores an unlinked row. The sign-in page result stays a separate event.
 */
export async function noteAuthRestoreProtectedRejection(input: AuthRestoreGateBody): Promise<boolean> {
  try {
    const nowMs = Date.now();
    const traceId = input.traceId ?? crypto.randomUUID();
    const clerkReason = sanitizeClerkReason(input.clerkReason);
    const carriedHandshakeReason = sanitizeHandshakeRequestReason(input.carriedHandshakeReason);
    const routeCategory: AuthRestoreRouteCategory = input.routeCategory;
    const clientUat: AuthRestoreClientUatClass = input.clientUat;
    const stored = await failOpenWithTimeout(
      schedule({
        idempotency_key: `auth_restore:${AUTH_RESTORE_GATE_EVENT}:${traceId}:${clerkReason}:${carriedHandshakeReason}:${routeCategory}:${clientUat}:${authRestoreBucket(nowMs)}`,
        clerk_user_id: null,
        event_type: AUTH_RESTORE_GATE_EVENT,
        source: AUTH_RESTORE_SOURCE,
        occurred_at: new Date(nowMs).toISOString(),
        correlation_id: traceId,
        payload_json: {
          observation: "protected_request",
          clerkReason,
          carriedHandshakeReason,
          routeCategory,
          clientUat,
          traceLinked: input.traceId !== null,
        },
      }),
      false,
      WRITE_TIMEOUT_MS
    );
    if (stored === false) console.warn("[auth-restore] gate not stored", { code: "rejected" });
    return stored === true;
  } catch {
    console.warn("[auth-restore] gate failed", { code: "threw" });
    return false;
  }
}

async function recentEntryExists(traceId: string, nowMs: number): Promise<boolean> {
  const since = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const { data, error } = await supabaseServer
    .from("v2_event")
    .select("id")
    .eq("source", AUTH_RESTORE_SOURCE)
    .eq("event_type", AUTH_RESTORE_ENTRY_EVENT)
    .eq("correlation_id", traceId)
    .gte("occurred_at", since)
    .limit(1);
  if (error || !Array.isArray(data)) return false;
  return data.length > 0;
}

/**
 * Attaches an app report to a sign-in observation from the last 30 minutes.
 * One row per trace. The member id is always null. Never throws and never sets a cookie.
 */
export async function noteAuthRestoreNative(
  traceId: string,
  report: AuthRestoreNativeReport
): Promise<boolean> {
  try {
    const id = validAuthTrace(traceId);
    if (!id || id !== report.traceId) return false;
    const nowMs = Date.now();
    const matched = await recentEntryExists(id, nowMs);
    if (!matched) {
      console.warn("[auth-restore] native not stored", { code: "no-entry" });
      return false;
    }
    const stored = await failOpenWithTimeout(
      schedule(
        eventRow({
          eventType: AUTH_RESTORE_NATIVE_EVENT,
          traceId: id,
          clerkUserId: null,
          cause: "unknown",
          payload: report as unknown as Record<string, unknown>,
          nowMs,
        })
      ),
      false,
      WRITE_TIMEOUT_MS
    );
    if (stored === false) console.warn("[auth-restore] native not stored", { code: "rejected" });
    return stored === true;
  } catch {
    console.warn("[auth-restore] native failed", { code: "threw" });
    return false;
  }
}

export async function loadAuthRestoreAdminSummary(
  nowMs = Date.now(),
  window?: { days?: number; label?: string }
): Promise<AuthRestoreAdminSummary> {
  const windowDays = window?.days && window.days > 0 ? window.days : AUTH_RESTORE_WINDOW_DAYS;
  const windowLabel = window?.label || `Last ${windowDays} days`;
  const unavailable: AuthRestoreAdminSummary = {
    status: "unavailable",
    windowDays,
    windowLabel,
    platforms: [],
    recentIosPrompts: [],
  };
  try {
    const since = new Date(nowMs - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabaseServer
      .from("v2_event")
      .select("event_type, clerk_user_id, correlation_id, occurred_at, payload_json, source")
      .in("event_type", [
        AUTH_RESTORE_ENTRY_EVENT,
        AUTH_RESTORE_PAINTED_EVENT,
        AUTH_RESTORE_COMPLETED_EVENT,
        AUTH_RESTORE_NATIVE_EVENT,
        AUTH_RESTORE_GATE_EVENT,
      ])
      .gte("occurred_at", since)
      .order("occurred_at", { ascending: false })
      .limit(AUTH_RESTORE_READ_LIMIT);
    if (error) {
      console.warn("[auth-restore] read failed", { code: error.code ?? "unknown" });
      return unavailable;
    }
    const rows: AuthRestoreEventRow[] = [];
    for (const row of data ?? []) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (record.source !== AUTH_RESTORE_SOURCE) continue;
      if (typeof record.occurred_at !== "string") continue;
      rows.push({
        eventType: typeof record.event_type === "string" ? record.event_type : "",
        clerkUserId: typeof record.clerk_user_id === "string" ? record.clerk_user_id : null,
        correlationId: typeof record.correlation_id === "string" ? record.correlation_id : null,
        occurredAt: record.occurred_at,
        payload: record.payload_json,
      });
    }
    const summary = summarizeAuthRestore(rows, { partial: (data ?? []).length >= AUTH_RESTORE_READ_LIMIT });
    return { ...summary, windowDays, windowLabel };
  } catch {
    console.warn("[auth-restore] read failed", { code: "threw" });
    return unavailable;
  }
}
