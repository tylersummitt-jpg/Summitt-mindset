import "server-only";

import { after } from "next/server";
import { cookies, headers } from "next/headers";
import { supabaseServer } from "@/lib/supabase-server";
import { failOpenWithTimeout } from "@/lib/meta-capi-fail-open-timeout";
import {
  AUTH_RESTORE_COMPLETED_EVENT,
  AUTH_RESTORE_ENTRY_EVENT,
  AUTH_RESTORE_PAINTED_EVENT,
  AUTH_RESTORE_PRIOR_COOKIE,
  AUTH_RESTORE_PROMPT_COOKIE,
  AUTH_RESTORE_READ_LIMIT,
  AUTH_RESTORE_SOURCE,
  AUTH_RESTORE_TRACE_COOKIE,
  AUTH_RESTORE_WINDOW_DAYS,
  authRestoreIdempotencyKey,
  AUTH_RESTORE_HANDSHAKE_NONCE_PARAM,
  AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM,
  AUTH_RESTORE_REDIRECT_COUNT_COOKIE,
  classifyAuthRestore,
  clerkDocumentHandshakeEligible,
  safeRedirectCount,
  summarizeAuthRestore,
  validAuthTrace,
  validDiagnosticClerkId,
  type AuthRestoreAdminSummary,
  type AuthRestoreClassification,
  type AuthRestoreEventRow,
} from "@/lib/auth-restore-diagnostic";

const WRITE_TIMEOUT_MS = 250;
const TRACE_MAX_AGE = 60 * 60 * 24 * 400;
const PROMPT_MAX_AGE = 60 * 60 * 24;

type CookieStore = {
  get(name: string): { value: string } | undefined;
  getAll?(): Array<{ name: string; value: string }>;
  set(
    name: string,
    value: string,
    options: {
      path: string;
      httpOnly: boolean;
      sameSite: "lax";
      secure: boolean;
      maxAge: number;
    }
  ): void;
};

function cookieOptions(maxAge: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    maxAge,
  };
}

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

function remember(jar: CookieStore, name: string, value: string, maxAge: number): void {
  jar.set(name, value, cookieOptions(maxAge));
}

async function persist(row: Record<string, unknown>): Promise<void> {
  try {
    const { error } = await supabaseServer.from("v2_event").insert(row);
    if (error && error.code !== "23505") {
      console.warn("[auth-restore] write failed", { code: error.code ?? "unknown" });
    }
  } catch {
    console.warn("[auth-restore] write failed", { code: "threw" });
  }
}

function schedule(row: Record<string, unknown>): Promise<void> {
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
    idempotency_key: authRestoreIdempotencyKey({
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
    redirectCount: classification.redirectCount,
    redirectCountUnreadable: classification.redirectCountUnreadable,
    handshakeDisposition: classification.handshakeDisposition,
    handshakeEligible: classification.handshakeEligible,
    cookieNamesChecked: classification.cookieNamesChecked,
    longLivedClientCookie: classification.longLivedClientCookie,
    observationScope: classification.observationScope,
  };
}

/**
 * Records one /app/sign-in observation. Never throws.
 * Sets a random trace cookie and, when the form is served, a prompt marker.
 * Neither cookie grants access.
 */
export async function observeAppSignIn(input: {
  userId: string | null;
  clerkReason: string | null;
  entryParam: string | null;
  handshakeReason: string | null;
  handshakeNonceOnQuery?: boolean;
  handshakeTokenOnQuery?: boolean;
}): Promise<void> {
  try {
    const jar = (await cookies()) as CookieStore;
    const headerList = await headers();
    const userAgent = headerList.get("user-agent");
    const names = listedNames(jar);
    const redirect = safeRedirectCount(redirectCountValue(jar, names));
    const existingTrace = validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value);
    const traceId = existingTrace ?? crypto.randomUUID();
    const priorAuthMarker = jar.get(AUTH_RESTORE_PRIOR_COOKIE)?.value === "1";
    const signedIn = typeof input.userId === "string" && input.userId.length > 0;
    const classification = classifyAuthRestore({
      authenticated: signedIn,
      userAgent,
      entryParam: input.entryParam,
      clerkReason: input.clerkReason,
      handshakeReason: input.handshakeReason,
      handshakeEligible: clerkDocumentHandshakeEligible(
        headerList.get("sec-fetch-dest"),
        headerList.get("accept")
      ),
      cookieNamesChecked: names ? "listed" : "exact_names_only",
      cookies: {
        sessionCookiePresent: namedCookiePresent(jar, "__session", names),
        refreshCookiePresent: namedCookiePresent(jar, "__refresh", names),
        clientUatPresent: namedCookiePresent(jar, "__client_uat", names),
        handshakeTokenPresent:
          input.handshakeTokenOnQuery === true ||
          namedCookiePresent(jar, AUTH_RESTORE_HANDSHAKE_TOKEN_PARAM, names, AUTH_RESTORE_HANDSHAKE_NONCE_PARAM),
        handshakeNoncePresent:
          input.handshakeNonceOnQuery === true ||
          namedCookiePresent(jar, AUTH_RESTORE_HANDSHAKE_NONCE_PARAM, names),
        redirectCount: redirect.redirectCount,
        redirectCountUnreadable: redirect.redirectCountUnreadable,
        priorAuthMarker,
      },
    });
    if (!existingTrace) remember(jar, AUTH_RESTORE_TRACE_COOKIE, traceId, TRACE_MAX_AGE);
    if (classification.outcome === "authenticated") {
      remember(jar, AUTH_RESTORE_PRIOR_COOKIE, "1", TRACE_MAX_AGE);
      remember(jar, AUTH_RESTORE_PROMPT_COOKIE, "", 0);
    } else {
      remember(jar, AUTH_RESTORE_PROMPT_COOKIE, "1", PROMPT_MAX_AGE);
    }
    const nowMs = Date.now();
    const work = schedule(
      eventRow({
        eventType: AUTH_RESTORE_ENTRY_EVENT,
        traceId,
        clerkUserId:
          classification.outcome === "authenticated" ? validDiagnosticClerkId(input.userId) : null,
        cause: classification.cause,
        payload: classificationPayload(classification),
        nowMs,
      })
    );
    if (classification.outcome !== "authenticated") {
      await failOpenWithTimeout(work, undefined, WRITE_TIMEOUT_MS);
    }
  } catch {
    console.warn("[auth-restore] observe failed");
  }
}

/**
 * After a real sign-in prompt, attach the verified Clerk user to that trace.
 * A cold launch that was already authenticated does not record completion.
 * Never throws and never changes where the member is sent.
 */
export async function noteAuthRestoreAfterSignIn(clerkUserId: string): Promise<void> {
  try {
    const userId = validDiagnosticClerkId(clerkUserId);
    if (!userId) return;
    const jar = (await cookies()) as CookieStore;
    const userAgent = (await headers()).get("user-agent");
    remember(jar, AUTH_RESTORE_PRIOR_COOKIE, "1", TRACE_MAX_AGE);
    const prompted = jar.get(AUTH_RESTORE_PROMPT_COOKIE)?.value === "1";
    const traceId = validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value);
    if (!prompted || !traceId) return;
    remember(jar, AUTH_RESTORE_PROMPT_COOKIE, "", 0);
    const classification = classifyAuthRestore({
      authenticated: false,
      userAgent,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      cookies: {
        sessionCookiePresent: cookiePresent(jar, "__session"),
        refreshCookiePresent: cookiePresent(jar, "__refresh"),
        clientUatPresent: cookiePresent(jar, "__client_uat"),
        priorAuthMarker: true,
      },
    });
    const nowMs = Date.now();
    const work = schedule(
      eventRow({
        eventType: AUTH_RESTORE_COMPLETED_EVENT,
        traceId,
        clerkUserId: userId,
        cause: "unknown",
        payload: {
          platform: classification.platform,
          outcome: "completed",
          cause: "unknown",
        },
        nowMs,
      })
    );
    await failOpenWithTimeout(work, undefined, WRITE_TIMEOUT_MS);
  } catch {
    console.warn("[auth-restore] completion failed");
  }
}

/** The sign-in form's script ran. No body is trusted. Never throws. */
export async function noteAuthRestoreFormPainted(): Promise<void> {
  try {
    const jar = (await cookies()) as CookieStore;
    const traceId = validAuthTrace(jar.get(AUTH_RESTORE_TRACE_COOKIE)?.value);
    if (!traceId) return;
    const nowMs = Date.now();
    const work = schedule(
      eventRow({
        eventType: AUTH_RESTORE_PAINTED_EVENT,
        traceId,
        clerkUserId: null,
        cause: "unknown",
        payload: { outcome: "form_painted", cause: "unknown" },
        nowMs,
      })
    );
    await failOpenWithTimeout(work, undefined, WRITE_TIMEOUT_MS);
  } catch {
    console.warn("[auth-restore] paint failed");
  }
}

export async function loadAuthRestoreAdminSummary(nowMs = Date.now()): Promise<AuthRestoreAdminSummary> {
  const unavailable: AuthRestoreAdminSummary = {
    status: "unavailable",
    windowDays: AUTH_RESTORE_WINDOW_DAYS,
    platforms: [],
    recentIosPrompts: [],
  };
  try {
    const since = new Date(nowMs - AUTH_RESTORE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabaseServer
      .from("v2_event")
      .select("event_type, clerk_user_id, correlation_id, occurred_at, payload_json, source")
      .in("event_type", [
        AUTH_RESTORE_ENTRY_EVENT,
        AUTH_RESTORE_PAINTED_EVENT,
        AUTH_RESTORE_COMPLETED_EVENT,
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
    return summarizeAuthRestore(rows, { partial: (data ?? []).length >= AUTH_RESTORE_READ_LIMIT });
  } catch {
    console.warn("[auth-restore] read failed", { code: "threw" });
    return unavailable;
  }
}
