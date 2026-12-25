// src/middleware.ts

import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import {
  COACH_ATTRIBUTION_COOKIE_NAME,
  COACH_ATTRIBUTION_COOKIE_VALUE_COACH,
  isCoachAttributionEnabled,
  isCoachAttributionPath,
} from "@/lib/coach-attribution";
import { applyHomepageExperiment } from "@/lib/homepage-experiment";
import { isLandingExperimentEntryPath } from "@/lib/landing-experiment-shared";
import { attachMarketingCookies } from "@/lib/marketing-middleware-cookies";
import { detectSummittMindsetPlatform, isNativeSummittMindsetApp } from "@/lib/native-app/platform";
import { signInPathForClient } from "@/lib/native-app/membership-paths";
import {
  AUTH_RESTORE_CLERK_REASON_HEADER,
  AUTH_RESTORE_GATE_PARAM,
  AUTH_RESTORE_GATE_VALUE,
  AUTH_RESTORE_HANDSHAKE_REASON_COOKIE,
  AUTH_RESTORE_TRACE_COOKIE,
  applyHandshakeReasonDirective,
  buildAuthRestoreGateReport,
  isAppSignInPath,
  planHandshakeReasonCarry,
  preferInstalledReason,
  AUTH_RESTORE_GATE_SIG_HEADER,
  AUTH_RESTORE_GATE_TS_HEADER,
  readHandshakeReasonCookie,
  sanitizeClerkReason,
  sanitizeHandshakeRequestReason,
  signAuthRestoreGateBody,
  sealSignInHandshakeReasonHeader,
  writeHandshakeReasonCookie,
  type AuthRestoreGateReport,
} from "@/lib/auth-restore-diagnostic";

/**
 * ======================================================
 * Clerk Middleware — Public Routes (CANONICAL)
 * ======================================================
 *
 * Public / middleware pass-through (no Clerk session redirect):
 * - Marketing pages + policies
 * - Auth pages
 * - Webhooks (Stripe, etc.)
 * - Twilio (verification + incoming webhooks)
 * - Cron jobs (Vercel cron -> our server auth, not Clerk)
 * - Exact POST /api/account/delete (APP-041F2): route owns auth/401 JSON
 *
 * NOTE:
 * Cron + Twilio must be public because they are server-to-server calls.
 * We secure them inside the route with secrets/signatures.
 * /api/account/delete pass-through is NOT unauthenticated mutation —
 * the handler still requires auth().userId.
 */

const isPublicRoute = createRouteMatcher([
  // Marketing / policies
  "/",
  "/privacy",
  "/terms",
  "/data-deletion",
  "/support",
  "/sms",
  "/twilio",
  "/subscribe(.*)",
  "/checkout/start",
  "/checkout/return",
  "/checkout/continue",
  "/checkout/hosted-test(.*)",
  "/api/checkout/hosted-test(.*)",
  "/api/checkout/stripe-first(.*)",
  "/daily-practice",
  "/ask-pat-preview",
  "/film-room-preview",
  "/about",
  "/stories",
  "/become-proud",
  "/for/(.*)",
  // Cold-email PDF pages. Exact paths only. Download handlers serve the catalog files.
  "/free/basketball-playbook",
  "/free/basketball-playbook/download",
  "/free/definite-dozen",
  "/free/definite-dozen/team/download",
  "/orange-mountain-designs",
  "/lady-vol-boost-her-club",
  // Retired URLs stay public so the permanent redirect is not sent to sign-in.
  "/leadership",
  "/daily-coaching",
  "/life-worth-remembering",
  "/go/(.*)",
  "/pat-summitt-quotes",
  "/pat-summitt-quotes/(.*)",
  "/pat-summitt-leadership",
  "/pat-summitt-leadership-principles",
  "/pat-summitt-discipline",
  "/pat-summitt-accountability",
  "/pat-summitt-team-culture",
  "/pat-summitt-best-quotes",
  "/pat-summitt-documentary",
  "/pat-xo-documentary",
  "/the-cinderella-season-documentary",
  "/pat-summitt-espn-documentary",
  "/pat-summitt-hulu-documentary",
  "/pat-summitt-discipline-quotes",
  "/pat-summitt-accountability-quotes",
  "/pat-summitt-teamwork-quotes",
  "/pat-summitt-leadership-quotes",
  "/pat-summitt-leadership-challenge",
  "/coach-leadership-kit(.*)",
  "/challenge(.*)",
  "/pulse",

  // Clerk auth pages should always be public
  "/sign-in(.*)",
  "/sign-up(.*)",
  // Native-app email-code sign-in (DEC-018 / APP-061) — same Clerk instance
  "/app/sign-in(.*)",
  // iPhone identity probe. Signed-out visitors get a null user id, not a sign-in redirect.
  "/app/native-resume",
  "/api/auth/native-session",

  // Webhooks must be public
  "/api/webhooks(.*)",
  "/api/stripe/webhook(.*)",
  "/api/apple/webhook",
  // Exact recovery inbound route. The handler verifies the Svix signature.
  "/api/recovery/inbound",
  // Exact recovery unsubscribe route. The handler requires that message's token.
  "/api/recovery/unsubscribe",
  // Exact acquisition routes. Instantly and Resend handlers reject a missing or bad signature.
  // Unsubscribe requires the message token. The admin backfill route stays behind Tyler auth.
  "/api/acquisition/instantly",
  "/api/acquisition/resend",
  "/api/acquisition/unsubscribe",

  // Challenge signup and unsubscribe (anonymous; no Clerk account)
  "/api/challenge/signup",
  "/api/challenge/unsubscribe",
  "/api/challenge/reenroll",

  // First-party marketing collect (anonymous, fail-open, no session required)
  "/api/marketing/collect",

  // Pulse flow (SMS users open /pulse?t=... and POST to pulse-reply without session)
  "/api/sms/pulse-reply",

  // ✅ Cron routes must be public (secured by CRON_SECRET inside handler)
  "/api/cron(.*)",

  // ✅ Twilio routes must be public (secured by Twilio signature inside handler)
  "/api/twilio(.*)",

  // APP-041F2: middleware pass-through only (exact path). Route still owns
  // auth().userId → 401 JSON; not an unauthenticated mutation allow.
  "/api/account/delete",

  // Paint confirmation for the app sign-in form. The handler grants nothing.
  "/api/auth-restore/form-painted",

  // App-reported cookie and navigation facts for an existing trace. The handler grants nothing.
  "/api/auth-restore/native",

  // Protected-request Clerk reason. The handler grants nothing and sets no cookie.
  "/api/auth-restore/gate",

  // Exact Supabase health probe. The route owns 200/503. No session, no cookies.
  "/api/health/supabase",
]);

const pendingIosGateReports = new WeakMap<object, AuthRestoreGateReport>();

type WaitUntilEvent = { waitUntil?: (promise: Promise<unknown>) => void };

function rememberIosProtectedRejection(
  response: object,
  report: AuthRestoreGateReport
): void {
  try {
    pendingIosGateReports.set(response, report);
  } catch {
    // A diagnostic miss must not change the redirect.
  }
}

function responseHeaders(response: unknown): { get(name: string): string | null } | null {
  if (!response || typeof response !== "object" || !("headers" in response)) return null;
  const headers = response.headers;
  if (!headers || typeof headers !== "object" || !("get" in headers) || typeof headers.get !== "function") {
    return null;
  }
  return headers as { get(name: string): string | null };
}

function scheduleIosProtectedRejection(
  request: { url: string; cookies: { get(name: string): { value: string } | undefined } },
  response: unknown,
  event: WaitUntilEvent | undefined
): void {
  const headers = responseHeaders(response);
  if (!headers || !response || typeof response !== "object") return;
  let report: AuthRestoreGateReport | undefined;
  try {
    report = pendingIosGateReports.get(response);
    if (report) pendingIosGateReports.delete(response);
  } catch {
    return;
  }
  if (!report) return;
  const snapshot = report;
  const clerkReason = preferInstalledReason(
    snapshot.clerkReason,
    sanitizeClerkReason(headers.get(AUTH_RESTORE_CLERK_REASON_HEADER))
  );
  const pending = deliverIosProtectedRejection(request, { ...snapshot, clerkReason }).catch(() => undefined);
  try {
    event?.waitUntil?.(pending);
  } catch {
    // The redirect is already decided.
  }
}

async function deliverIosProtectedRejection(
  request: { url: string; cookies: { get(name: string): { value: string } | undefined } },
  report: AuthRestoreGateReport
): Promise<void> {
  let carriedHandshakeReason = "none";
  try {
    const verified = await readHandshakeReasonCookie(
      request.cookies.get(AUTH_RESTORE_HANDSHAKE_REASON_COOKIE)?.value,
      Date.now(),
      handshakeReasonSigningKey()
    );
    carriedHandshakeReason = sanitizeHandshakeRequestReason(verified);
  } catch {
    carriedHandshakeReason = "none";
  }
  const body = JSON.stringify({
    traceId: report.traceId,
    clerkReason: report.clerkReason,
    carriedHandshakeReason,
    routeCategory: report.routeCategory,
    clientUat: report.clientUat,
  });
  const signed = await signAuthRestoreGateBody(body, Date.now(), handshakeReasonSigningKey());
  if (!signed) return;
  const url = new URL("/api/auth-restore/gate", request.url);
  await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [AUTH_RESTORE_GATE_TS_HEADER]: signed.timestamp,
      [AUTH_RESTORE_GATE_SIG_HEADER]: signed.signature,
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(1500),
  });
}

const handleClerkRequest = clerkMiddleware(async (auth, req) => {
  if (req.nextUrl.pathname === "/api/health/supabase") {
    return NextResponse.next();
  }

  const shouldSetCoachAttributionCookie =
    isCoachAttributionEnabled() && isCoachAttributionPath(req.nextUrl.pathname);

  if (isPublicRoute(req)) {
    const res = NextResponse.next();
    if (shouldSetCoachAttributionCookie) {
      res.cookies.set(COACH_ATTRIBUTION_COOKIE_NAME, COACH_ATTRIBUTION_COOKIE_VALUE_COACH, {
        path: "/",
        maxAge: 60 * 60 * 24 * 30,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        httpOnly: false,
      });
    }
    if (isLandingExperimentEntryPath(req.nextUrl.pathname)) return res;
    if (
      req.nextUrl.pathname === "/" &&
      (req.method === "GET" || req.method === "HEAD") &&
      !isNativeSummittMindsetApp(req.headers.get("user-agent"))
    ) {
      const { userId } = await auth();
      const split = await applyHomepageExperiment(req, { signedIn: Boolean(userId) });
      if (split) {
        if (shouldSetCoachAttributionCookie) {
          split.cookies.set(COACH_ATTRIBUTION_COOKIE_NAME, COACH_ATTRIBUTION_COOKIE_VALUE_COACH, {
            path: "/",
            maxAge: 60 * 60 * 24 * 30,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
            httpOnly: false,
          });
        }
        return split;
      }
    }
    return attachMarketingCookies(req, res);
  }

  const authState = await auth();

  if (!authState.userId) {
    const pathname = req.nextUrl.pathname;
    const hasAuthorizationHeader = req.headers.has("authorization");
    if (
      pathname === "/api/v2/goals/main-day" ||
      pathname === "/api/v2/widget/installations" ||
      (pathname === "/api/v2/goals/day-completion" && hasAuthorizationHeader)
    ) {
      return NextResponse.json(
        { ok: false, error: "Please sign in again.", reason: "unauthenticated" },
        { status: 401, headers: { "Cache-Control": "private, no-store" } }
      );
    }
    const nativeApp = isNativeSummittMindsetApp(req.headers.get("user-agent"));
    const signInPath = signInPathForClient(nativeApp);
    const signInUrl = new URL(signInPath, req.url);
    if (nativeApp) signInUrl.searchParams.set(AUTH_RESTORE_GATE_PARAM, AUTH_RESTORE_GATE_VALUE);
    const res = NextResponse.redirect(signInUrl);
    if (detectSummittMindsetPlatform(req.headers.get("user-agent")) === "ios") {
      try {
        rememberIosProtectedRejection(
          res,
          buildAuthRestoreGateReport({
            pathname: req.nextUrl.pathname,
            authState,
            clerkReasonHeader: null,
            traceCookie: req.cookies.get(AUTH_RESTORE_TRACE_COOKIE)?.value,
            cookies: req.cookies.getAll(),
          })
        );
      } catch {
        // Reading the reason must not change where this request is sent.
      }
    }
    if (shouldSetCoachAttributionCookie) {
      res.cookies.set(COACH_ATTRIBUTION_COOKIE_NAME, COACH_ATTRIBUTION_COOKIE_VALUE_COACH, {
        path: "/",
        maxAge: 60 * 60 * 24 * 30,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        httpOnly: false,
      });
    }
    return attachMarketingCookies(req, res);
  }

  const res = NextResponse.next();
  if (shouldSetCoachAttributionCookie) {
    res.cookies.set(COACH_ATTRIBUTION_COOKIE_NAME, COACH_ATTRIBUTION_COOKIE_VALUE_COACH, {
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      httpOnly: false,
    });
  }
  return attachMarketingCookies(req, res);
});

function handshakeReasonSigningKey(): string | null {
  const key = process.env.CLERK_SECRET_KEY;
  return typeof key === "string" && key.length >= 16 ? key : null;
}

export default async function middleware(
  request: Parameters<typeof handleClerkRequest>[0],
  event: Parameters<typeof handleClerkRequest>[1]
) {
  const response = await handleClerkRequest(request, event);
  scheduleIosProtectedRejection(request, response, event);
  return applyHandshakeReasonDirective(response, async () => {
    if (!response?.headers || !("cookies" in response)) return;
    const rendersSignIn =
      !response.headers.get("location") && isAppSignInPath(request.nextUrl.pathname);
    let plan: Awaited<ReturnType<typeof planHandshakeReasonCarry>>;
    try {
      plan = await planHandshakeReasonCarry({
        location: response.headers.get("location"),
        requestPath: request.nextUrl.pathname,
        incomingCookie: request.cookies.get(AUTH_RESTORE_HANDSHAKE_REASON_COOKIE)?.value,
        nowMs: Date.now(),
        key: handshakeReasonSigningKey(),
      });
    } catch {
      if (rendersSignIn) sealSignInHandshakeReasonHeader(response.headers, null);
      return;
    }
    if (plan.sealSignInReason) sealSignInHandshakeReasonHeader(response.headers, plan.reason);
    writeHandshakeReasonCookie(response.headers, plan, process.env.NODE_ENV === "production");
  });
}

export const config = {
  matcher: ["/((?!_next|.*\\..*).*)"],
};
