import { describe, expect, it } from "vitest";
import {
  AUTH_RESTORE_CAUSE_LABEL,
  authRestoreIdempotencyKey,
  classifyAuthRestore,
  explainAuthRestoreIncident,
  buildAuthRestoreGateReport,
  parseAuthRestoreGateBody,
  protectedRouteCategory,
  readClerkReason,
  readInstalledClerkReason,
  safeRedirectCount,
  applyHandshakeReasonDirective,
  clerkHandshakeRequestReason,
  planHandshakeReasonCarry,
  readHandshakeReasonCookie,
  sanitizeClerkReason,
  sealSignInHandshakeReasonHeader,
  AUTH_RESTORE_GATE_MAC_PURPOSE,
  AUTH_RESTORE_GATE_MAC_WINDOW_MS,
  signAuthRestoreGateBody,
  signHandshakeReasonCookie,
  summarizeAuthRestore,
  validAuthTrace,
  verifyAuthRestoreGateBody,
} from "@/lib/auth-restore-diagnostic";

const IOS = "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 SummittMindsetiOS";
const emptyCookies = {
  sessionCookiePresent: false,
  refreshCookiePresent: false,
  clientUatPresent: false,
  priorAuthMarker: false,
};

describe("auth restore classification", () => {
  it("treats an authenticated direct open as an accepted session token", () => {
    const result = classifyAuthRestore({
      authenticated: true,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      cookies: { ...emptyCookies, sessionCookiePresent: true },
    });
    expect(result).toMatchObject({
      platform: "ios",
      entry: "direct_entry",
      outcome: "authenticated",
      cause: "session_token_accepted",
    });
  });

  it("records a documented handshake only when the following request is authenticated", () => {
    const restored = classifyAuthRestore({
      authenticated: true,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: "session-token-expired",
      cookies: emptyCookies,
    });
    const failed = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: "session-token-expired",
      cookies: { ...emptyCookies, clientUatPresent: true },
    });
    expect(restored.cause).toBe("handshake_completed");
    expect(failed.cause).toBe("handshake_not_completed");
    expect(failed.outcome).toBe("unauthenticated");
  });

  it("names a short-lived token expiry without calling the session revoked", () => {
    const result = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: "gate",
      clerkReason: "token-expired",
      handshakeReason: null,
      cookies: { ...emptyCookies, sessionCookiePresent: true, priorAuthMarker: true },
    });
    expect(result.entry).toBe("auth_gate");
    expect(result.cause).toBe("short_lived_token_expired");
    expect(result.priorAuthMarker).toBe(true);
    expect(AUTH_RESTORE_CAUSE_LABEL[result.cause]).toContain("does not establish that the session was revoked");
    expect(result.cause).not.toBe("unknown");
    expect(result.handshakeDisposition).toBe("not_observed");
    const explanation = explainAuthRestoreIncident({
      ...result,
      authenticated: false,
      painted: true,
      completed: false,
      cookieNamesChecked: "listed",
      longLivedClientCookie: "not_visible_on_app_origin",
    });
    expect(explanation.verdict).toBe("short_lived_token_unresolved");
    expect(explanation.proven).toContain("60-second");
    expect(explanation.proven).not.toMatch(/180-day session was confirmed expired/);
    expect(explanation.unknown.join(" ")).toContain("Whether the 180-day Clerk session expired");
    expect(explanation.unknown.join(" ")).toContain("Whether the 180-day Clerk session was revoked");
  });

  it("keeps the handshake reason and drops the session token on Clerk's redirect", () => {
    const token = "eyJhbGciOiJub25lIn0.payload.signature";
    const location =
      "https://clerk.summittmindset.com/v1/client/handshake" +
      `?redirect_url=${encodeURIComponent("https://summittmindset.com/app/sign-in?__session=" + token)}` +
      `&__session=${token}` +
      "&__clerk_hs_reason=session-token-expired-refresh-fetch-error";
    expect(clerkHandshakeRequestReason(location)).toBe("session-token-expired-refresh-fetch-error");
    expect(clerkHandshakeRequestReason(location)).not.toContain(token);
    expect(clerkHandshakeRequestReason(location)).not.toContain("redirect_url");
    expect(
      clerkHandshakeRequestReason(`https://clerk.summittmindset.com/v1/client/handshake?__clerk_hs_reason=${token}`)
    ).toBe("unrecognized");
    expect(clerkHandshakeRequestReason("https://summittmindset.com/app/sign-in")).toBeNull();

    const failed = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      handshakeRequestReason: "session-token-expired-refresh-fetch-error",
      cookies: { ...emptyCookies, sessionCookiePresent: true, refreshCookiePresent: true },
    });
    expect(failed.cause).toBe("token_refresh_failed");
    expect(failed.handshakeDisposition).toBe("not_established");
    const explanation = explainAuthRestoreIncident({
      ...failed,
      authenticated: false,
      painted: true,
      completed: false,
    });
    expect(explanation.verdict).toBe("token_refresh_failed");
    expect(explanation.proven).toContain("60-second");
    expect(explanation.proven).toContain("not confirmed expired or revoked");
    expect(explanation.proven).not.toMatch(/session was revoked/);
    expect(JSON.stringify(explanation)).not.toContain(token);

    const notAttempted = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      handshakeRequestReason: "session-token-expired-refresh-non-eligible-no-refresh-cookie",
      cookies: { ...emptyCookies, sessionCookiePresent: true },
    });
    expect(notAttempted.cause).toBe("short_lived_token_expired");
    expect(notAttempted.cause).not.toBe("token_refresh_failed");
  });

  it("records one handshake return and does not lend that reason to a later sign-in", async () => {
    const key = "test-handshake-reason-key";
    const nowMs = 1_700_000_000_000;
    const token = "eyJhbGciOiJub25lIn0.payload.signature";
    const location =
      "https://clerk.summittmindset.com/v1/client/handshake" +
      `?redirect_url=${encodeURIComponent("https://summittmindset.com/app/sign-in?__session=" + token)}` +
      `&__session=${token}&__clerk_hs_reason=session-token-expired-refresh-fetch-error`;
    const issued = await planHandshakeReasonCarry({
      location,
      requestPath: "/app/sign-in",
      incomingCookie: null,
      nowMs,
      key,
    });
    expect(issued.cookie).toBe("set");
    expect(issued.cookieValue).not.toContain(token);
    expect(issued.cookieValue).not.toContain("redirect_url");
    expect(issued.sealSignInReason).toBe(false);

    const returned = await planHandshakeReasonCarry({
      location: null,
      requestPath: "/app/sign-in",
      incomingCookie: issued.cookieValue,
      nowMs: nowMs + 1_000,
      key,
    });
    expect(returned.cookie).toBe("clear");
    expect(returned.sealSignInReason).toBe(true);
    expect(returned.reason).toBe("session-token-expired-refresh-fetch-error");

    const headers = new Headers();
    headers.set("x-middleware-request-x-sm-auth-hs-reason", token);
    sealSignInHandshakeReasonHeader(headers, returned.reason);
    expect(headers.get("x-middleware-request-x-sm-auth-hs-reason")).toBe(
      "session-token-expired-refresh-fetch-error"
    );
    expect(headers.get("x-middleware-request-x-sm-auth-hs-reason")).not.toContain(token);

    const later = await planHandshakeReasonCarry({
      location: null,
      requestPath: "/app/sign-in",
      incomingCookie: null,
      nowMs: nowMs + 2_000,
      key,
    });
    expect(later.cookie).toBe("leave");
    expect(later.reason).toBeNull();
    expect(later.sealSignInReason).toBe(true);
  });

  it("drops a protected-page refresh before a later sign-in and rejects forged reasons", async () => {
    const key = "test-handshake-reason-key";
    const nowMs = 1_700_000_000_000;
    const signed = await signHandshakeReasonCookie(
      "session-token-expired-refresh-fetch-error",
      nowMs,
      key
    );
    const refresh = await planHandshakeReasonCarry({
      location: null,
      requestPath: "/dashboard",
      incomingCookie: signed,
      nowMs: nowMs + 1_000,
      key,
    });
    expect(refresh.cookie).toBe("clear");
    expect(refresh.reason).toBeNull();
    expect(refresh.sealSignInReason).toBe(false);

    const gate = await planHandshakeReasonCarry({
      location: "https://summittmindset.com/app/sign-in?sm_auth_entry=gate&__clerk_hs_reason=session-token-expired-refresh-fetch-error",
      requestPath: "/dashboard",
      incomingCookie: signed,
      nowMs: nowMs + 1_000,
      key,
    });
    expect(gate.cookie).toBe("clear");
    expect(gate.reason).toBeNull();
    expect(gate.sealSignInReason).toBe(false);

    const signIn = await planHandshakeReasonCarry({
      location: null,
      requestPath: "/app/sign-in",
      incomingCookie: null,
      nowMs: nowMs + 2_000,
      key,
    });
    expect(signIn.reason).toBeNull();

    expect(await readHandshakeReasonCookie("session-token-expired-refresh-fetch-error", nowMs, key)).toBeNull();
    expect(await readHandshakeReasonCookie(`${signed}ff`, nowMs + 1_000, key)).toBeNull();
    expect(await readHandshakeReasonCookie(signed, nowMs + 121_000, key)).toBeNull();
    const forgedHeaders = new Headers({
      "x-middleware-override-headers": "x-sm-auth-hs-reason",
      "x-middleware-request-x-sm-auth-hs-reason": "session-token-expired-refresh-fetch-error",
    });
    sealSignInHandshakeReasonHeader(forgedHeaders, null);
    expect(forgedHeaders.get("x-middleware-request-x-sm-auth-hs-reason")).toBe("");
  });

  it("keeps a successful handshake from being called a failed session", () => {
    const restored = classifyAuthRestore({
      authenticated: true,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      handshakeRequestReason: "session-token-expired-refresh-fetch-error",
      cookies: emptyCookies,
    });
    expect(restored.cause).toBe("handshake_completed");
    expect(restored.cause).not.toBe("token_refresh_failed");
    const explanation = explainAuthRestoreIncident({
      ...restored,
      authenticated: true,
      painted: false,
      completed: false,
    });
    expect(explanation.verdict).toBe("authentication_succeeded");
    expect(explanation.proven).toContain("Authentication succeeded");
  });

  it("returns the original response when the diagnostic cookie cannot be written", async () => {
    const response = {
      headers: new Headers({ location: "https://clerk.summittmindset.com/v1/client/handshake" }),
    };
    const same = await applyHandshakeReasonDirective(response, async () => {
      throw new Error("cookie write failed");
    });
    expect(same).toBe(response);
    expect(same.headers.get("location")).toBe("https://clerk.summittmindset.com/v1/client/handshake");
  });

  it("keeps an undocumented reason unknown and does not store it", () => {
    const token = "eyJhbGciOiJub25lIn0.payload.signature";
    expect(sanitizeClerkReason(token)).toBe("unrecognized");
    const result = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: token,
      handshakeReason: null,
      cookies: { ...emptyCookies, sessionCookiePresent: true },
    });
    expect(result.cause).toBe("unknown");
    expect(result.clerkReason).toBe("unrecognized");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain("revoked");
  });

  it("calls missing Clerk cookies absent even when a prior sign-in marker exists", () => {
    const result = classifyAuthRestore({
      authenticated: false,
      userAgent: "Mozilla/5.0 (Linux) SummittMindsetAndroid",
      entryParam: null,
      clerkReason: "session-token-and-uat-missing",
      handshakeReason: null,
      cookies: { ...emptyCookies, priorAuthMarker: true },
    });
    expect(result.platform).toBe("android");
    expect(result.cause).toBe("clerk_cookies_absent");
    expect(result.handshakeDisposition).toBe("not_requested");
    expect(result.longLivedClientCookie).toBe("not_visible_on_app_origin");
    expect(result.priorAuthMarker).toBe(true);
    expect(JSON.stringify(result)).not.toContain("__client");
  });

  it("does not call an unreadable cookie jar a missing session or a first visit", () => {
    const result = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      cookiesReadable: false,
      cookies: emptyCookies,
    });
    expect(result.cause).toBe("unknown");
    expect(result.priorAuthMarker).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/first visit|revoked/);
  });

  it("does not treat a browser opening the app address as an iPhone launch", () => {
    const result = classifyAuthRestore({
      authenticated: false,
      userAgent: "Mozilla/5.0 (Macintosh) Safari/605.1.15",
      entryParam: null,
      clerkReason: null,
      handshakeReason: null,
      cookies: emptyCookies,
    });
    expect(result.platform).toBe("browser");
    expect(result.entry).toBe("direct_entry");
    expect(result.cause).toBe("clerk_cookies_absent");
  });

  it("reads only the Clerk reason from a debug object", () => {
    const secret = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
    expect(
      readClerkReason({
        debug: () => ({ reason: "session-token-missing", sessionToken: secret, secretKey: "sk_live_secret" }),
      })
    ).toBe("session-token-missing");
    expect(readClerkReason({ debug: () => { throw new Error(secret); } })).toBeNull();
  });

  it("rejects a trace that is not a random id", () => {
    expect(validAuthTrace("user_12345678")).toBeNull();
    expect(validAuthTrace("not-a-uuid")).toBeNull();
    expect(validAuthTrace("11111111-1111-4111-8111-111111111111")).toBe(
      "11111111-1111-4111-8111-111111111111"
    );
  });

  it("keeps a handshake loop and a discarded redirect counter free of secrets", () => {
    const secret = "eyJhbGciOiJub25lIn0.payload.signature";
    expect(safeRedirectCount(secret)).toEqual({ redirectCount: null, redirectCountUnreadable: true });
    expect(safeRedirectCount("3")).toEqual({ redirectCount: 3, redirectCountUnreadable: false });
    const loop = classifyAuthRestore({
      authenticated: false,
      userAgent: IOS,
      entryParam: null,
      clerkReason: "token-expired",
      handshakeReason: null,
      handshakeEligible: true,
      cookieNamesChecked: "listed",
      cookies: { ...emptyCookies, redirectCount: 3 },
    });
    expect(loop.cause).toBe("handshake_not_completed");
    expect(loop.handshakeDisposition).toBe("loop_stopped");
    expect(JSON.stringify(loop)).not.toContain(secret);
    const explanation = explainAuthRestoreIncident({
      ...loop,
      authenticated: false,
      painted: false,
      completed: false,
    });
    expect(explanation.verdict).toBe("handshake_not_established");
    expect(explanation.proven).toContain("three handshake redirects");
    expect(explanation.proven).not.toContain("revoked");
  });

  it("collapses the same arrival inside one five-minute bucket", () => {
    const first = authRestoreIdempotencyKey({
      eventType: "auth_restore_entry",
      traceId: "11111111-1111-4111-8111-111111111111",
      cause: "unknown",
      nowMs: 1_700_000_000_000,
    });
    const second = authRestoreIdempotencyKey({
      eventType: "auth_restore_entry",
      traceId: "11111111-1111-4111-8111-111111111111",
      cause: "unknown",
      nowMs: 1_700_000_000_000 + 60_000,
    });
    expect(second).toBe(first);
    expect(first).not.toContain("eyJ");
  });
});

describe("auth restore summary", () => {
  const trace = "11111111-1111-4111-8111-111111111111";

  it("separates a restored open from a repeat prompt and leaves the member unknown until sign-in", () => {
    const summary = summarizeAuthRestore([
      {
        eventType: "auth_restore_completed",
        clerkUserId: "user_tyler",
        correlationId: trace,
        occurredAt: "2026-11-30T15:00:00.000Z",
        payload: { outcome: "completed", cause: "unknown", platform: "ios" },
      },
      {
        eventType: "auth_restore_form_painted",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-11-30T14:59:00.000Z",
        payload: { outcome: "form_painted", cause: "unknown" },
      },
      {
        eventType: "auth_restore_entry",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-11-30T14:58:00.000Z",
        payload: {
          platform: "ios",
          entry: "direct_entry",
          outcome: "unauthenticated",
          cause: "clerk_cookies_absent",
          clerkReason: "session-token-and-uat-missing",
          sessionCookiePresent: false,
          refreshCookiePresent: false,
          clientUatPresent: false,
          priorAuthMarker: true,
        },
      },
      {
        eventType: "auth_restore_entry",
        clerkUserId: "user_brooke",
        correlationId: "22222222-2222-4222-8222-222222222222",
        occurredAt: "2026-11-30T14:00:00.000Z",
        payload: {
          platform: "ios",
          entry: "direct_entry",
          outcome: "authenticated",
          cause: "session_token_accepted",
          clerkReason: "none",
          sessionCookiePresent: true,
          refreshCookiePresent: false,
          clientUatPresent: true,
          priorAuthMarker: true,
        },
      },
    ]);
    const ios = summary.platforms.find((platform) => platform.platform === "ios");
    expect(ios).toMatchObject({
      directAuthenticated: 1,
      directUnauthenticated: 1,
      formPainted: 1,
      completedAfterPrompt: 1,
      repeatPromptTraces: 1,
      repeatMembers: 1,
    });
    expect(summary.recentIosPrompts[0]).toMatchObject({
      cause: "clerk_cookies_absent",
      priorAuthMarker: true,
      painted: true,
      completed: true,
      tracePrefix: "11111111",
    });
    expect(summary.recentIosPrompts[0]?.explanation.verdict).toBe("app_origin_cookies_absent");
    expect(summary.recentIosPrompts[0]?.explanation.proven).not.toMatch(/session expired|session revoked/i);
    expect(summary.recentIosPrompts[0]?.longLivedClientCookie).toBe("not_recorded");
    expect(summary.recentIosPrompts[0]?.explanation.evidence.join(" ")).toContain(
      "No app report is attached"
    );
    expect(JSON.stringify(summary.recentIosPrompts)).not.toContain("user_tyler");
    expect(JSON.stringify(summary.recentIosPrompts)).not.toContain("user_brooke");
  });

  it("shows an app report without turning cookie presence into a proven cause", () => {
    const summary = summarizeAuthRestore([
      {
        eventType: "auth_restore_native",
        clerkUserId: "user_forged",
        correlationId: trace,
        occurredAt: "2026-11-30T17:25:24.000Z",
        payload: {
          appVersion: "1.0.4",
          appBuild: "12",
          persistentStore: "default",
          dataStorePersistent: true,
          clientBefore: "present",
          clientAfter: "absent",
          clientChange: "disappeared",
          navigationFailed: true,
          openedOutsideApp: false,
          finalSurface: "sign_in",
          finalHost: "summittmindset.com",
          finalPath: "/app/sign-in",
          statusCodes: [200],
          decisions: [{ action: "allow", host: "summittmindset.com", path: "/app/sign-in" }],
          redirects: [{ host: "clerk.summittmindset.com", path: "/v1/client/handshake" }],
          errorDomain: "url",
          errorCode: -1009,
          traceId: trace,
          observationWindowMs: 8000,
          handshakeObservedFinished: false,
          cookies: [
            {
              name: "__client",
              domain: "clerk.summittmindset.com",
              secure: true,
              httpOnly: true,
              expires: "future",
              when: "before",
              suffixed: false,
            },
          ],
        },
      },
      {
        eventType: "auth_restore_entry",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-11-30T17:25:23.000Z",
        payload: {
          platform: "ios",
          entry: "direct_entry",
          outcome: "unauthenticated",
          cause: "unknown",
          clerkReason: "none",
          sessionCookiePresent: true,
          refreshCookiePresent: true,
          clientUatPresent: true,
          priorAuthMarker: false,
        },
      },
    ]);
    const prompt = summary.recentIosPrompts[0];
    expect(prompt?.explanation.verdict).toBe("unknown");
    expect(prompt?.explanation.proven).toBeNull();
    expect(prompt?.explanation.evidence.join(" ")).toContain("did not see it afterward");
    expect(prompt?.explanation.evidence.join(" ")).toContain("1.0.4");
    expect(prompt?.explanation.evidence.join(" ")).toContain("main-frame failure");
    expect(prompt?.explanation.unknown.join(" ")).toContain("does not prove a cookie was valid");
    expect(prompt?.explanation.evidence.join(" ")).toContain("does not prove a Clerk handshake finished");
    expect(JSON.stringify(prompt)).not.toContain("user_forged");
    expect(JSON.stringify(prompt)).not.toContain("secret-value");
  });

  it("lists an older unauthenticated iPhone arrival before a newer signed-in launch", () => {
    const summary = summarizeAuthRestore([
      {
        eventType: "auth_restore_entry",
        clerkUserId: "user_member",
        correlationId: "22222222-2222-4222-8222-222222222222",
        occurredAt: "2026-11-30T18:00:00.000Z",
        payload: {
          platform: "ios",
          entry: "direct_entry",
          outcome: "authenticated",
          cause: "session_token_accepted",
          clerkReason: "none",
        },
      },
      {
        eventType: "auth_restore_entry",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-11-30T12:00:00.000Z",
        payload: {
          platform: "ios",
          entry: "direct_entry",
          outcome: "unauthenticated",
          cause: "unknown",
          clerkReason: "none",
        },
      },
    ]);
    expect(summary.recentIosPrompts.map((prompt) => prompt.authenticated)).toEqual([false, true]);
    expect(summary.recentIosPrompts[0]?.tracePrefix).toBe("11111111");
    expect(summary.windowLabel).toBe("Last 7 days");
  });

  it("shows the protected request's Clerk reason apart from the sign-in page", () => {
    const secret = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
    const summary = summarizeAuthRestore([
      {
        eventType: "auth_restore_entry",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-12-12T00:31:26.803Z",
        payload: {
          platform: "ios",
          entry: "auth_gate",
          outcome: "unauthenticated",
          cause: "unknown",
          clerkReason: "none",
          handshakeRequestReason: "none",
        },
      },
      {
        eventType: "auth_restore_gate",
        clerkUserId: null,
        correlationId: trace,
        occurredAt: "2026-12-12T00:31:26.700Z",
        payload: {
          observation: "protected_request",
          clerkReason: "session-token-and-uat-missing",
          carriedHandshakeReason: "none",
          routeCategory: "post_sign_in",
          clientUat: "inactive",
          traceLinked: true,
          pathname: `/post-sign-in?${secret}`,
        },
      },
    ]);
    const evidence = summary.recentIosPrompts[0]?.explanation.evidence.join(" ") ?? "";
    expect(summary.recentIosPrompts[0]?.clerkReason).toBe("none");
    expect(summary.recentIosPrompts[0]?.explanation.verdict).toBe("unknown");
    expect(evidence).toContain("Clerk's reason on that protected request was session-token-and-uat-missing");
    expect(evidence).toContain("post-sign-in router");
    expect(evidence).toContain("not a positive integer");
    expect(evidence).toContain("not the later sign-in page result");
    expect(evidence).not.toContain(secret);
    expect(evidence).not.toContain("/post-sign-in?");
  });
});

describe("protected-request clerk reason", () => {
  const secret = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
  const trace = "11111111-1111-4111-8111-111111111111";

  it("reads authReason before the middleware reason and drops every other debug field", () => {
    expect(
      readInstalledClerkReason({
        debug: () => ({
          authReason: "session-token-and-uat-missing",
          reason: "token-invalid",
          sessionToken: secret,
          secretKey: "sk_live_secret",
        }),
      })
    ).toBe("session-token-and-uat-missing");
    expect(
      readInstalledClerkReason({
        debug: () => ({ reason: "session-token-but-no-client-uat", sessionToken: secret }),
      })
    ).toBe("session-token-but-no-client-uat");
    expect(readInstalledClerkReason({ debug: () => ({ reason: secret }) })).toBe("unrecognized");
    expect(readInstalledClerkReason({ debug: () => { throw new Error(secret); } })).toBe("none");
  });

  it("classifies the route and the client timestamp without keeping either raw value", () => {
    expect(protectedRouteCategory("/post-sign-in")).toBe("post_sign_in");
    expect(protectedRouteCategory(`/dashboard/victory-room/goals/${secret}`)).toBe("member_home");
    expect(protectedRouteCategory("/unknown")).toBe("other");
    const report = buildAuthRestoreGateReport({
      pathname: `/dashboard/victory-room/goals/${secret}`,
      authState: { debug: () => ({ reason: "token-invalid", sessionToken: secret }) },
      clerkReasonHeader: null,
      traceCookie: trace,
      cookies: [
        { name: "__session", value: secret },
        { name: "__client_uat", value: "0" },
        { name: "__client_uat_suffix", value: "0" },
      ],
    });
    expect(report).toEqual({
      traceId: trace,
      clerkReason: "token-invalid",
      routeCategory: "member_home",
      clientUat: "inactive",
    });
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain("/dashboard");
    const active = buildAuthRestoreGateReport({
      pathname: "/onboarding/identity",
      authState: { debug: () => ({}) },
      clerkReasonHeader: "session-token-expired",
      traceCookie: null,
      cookies: [{ name: "__client_uat", value: "1730000000" }],
    });
    expect(active.clientUat).toBe("active");
    expect(active.clerkReason).toBe("session-token-expired");
    expect(active.traceId).toBeNull();
    expect(JSON.stringify(active)).not.toContain("1730000000");
    expect(
      buildAuthRestoreGateReport({
        pathname: "/film-room",
        authState: null,
        clerkReasonHeader: null,
        traceCookie: trace,
        cookies: [],
      }).clientUat
    ).toBe("missing");
  });

  it("rejects a gate body that carries a secret or an extra field", () => {
    expect(
      parseAuthRestoreGateBody({
        traceId: trace,
        clerkReason: secret,
        carriedHandshakeReason: "session-token-expired-refresh-fetch-error",
        routeCategory: "membership",
        clientUat: "active",
      })
    ).toEqual({
      traceId: trace,
      clerkReason: "unrecognized",
      carriedHandshakeReason: "session-token-expired-refresh-fetch-error",
      routeCategory: "membership",
      clientUat: "active",
    });
    expect(
      parseAuthRestoreGateBody({
        traceId: trace,
        clerkReason: "token-invalid",
        carriedHandshakeReason: "none",
        routeCategory: "post_sign_in",
        clientUat: "missing",
        pathname: "/post-sign-in",
        session: secret,
      })
    ).toBeNull();
    expect(
      parseAuthRestoreGateBody({
        traceId: "not-a-trace",
        clerkReason: "token-invalid",
        carriedHandshakeReason: "none",
        routeCategory: "post_sign_in",
        clientUat: "missing",
      })
    ).toBeNull();
  });
});

describe("protected-request report signature", () => {
  const key = "clerk_test_secret_key_value";
  const now = 1_700_000_000_000;
  const body = JSON.stringify({
    traceId: "11111111-1111-4111-8111-111111111111",
    clerkReason: "session-token-and-uat-missing",
    carriedHandshakeReason: "none",
    routeCategory: "post_sign_in",
    clientUat: "inactive",
  });

  it("accepts the exact body and rejects a changed body, a stale time, or a missing key", async () => {
    const signed = await signAuthRestoreGateBody(body, now, key);
    expect(signed).not.toBeNull();
    expect(JSON.stringify(signed)).not.toContain(key);
    expect(signed?.signature).toMatch(/^[0-9a-f]{64}$/);
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, signed!.signature, now, key)).resolves.toBe(true);
    await expect(
      verifyAuthRestoreGateBody(`${body} `, signed!.timestamp, signed!.signature, now, key)
    ).resolves.toBe(false);
    const flipped = `${signed!.signature.slice(0, -1)}${signed!.signature.endsWith("a") ? "b" : "a"}`;
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, flipped, now, key)).resolves.toBe(false);
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, null, now, key)).resolves.toBe(false);
    await expect(
      verifyAuthRestoreGateBody(body, signed!.timestamp, signed!.signature, now + AUTH_RESTORE_GATE_MAC_WINDOW_MS + 1, key)
    ).resolves.toBe(false);
    await expect(verifyAuthRestoreGateBody(body, "yesterday", signed!.signature, now, key)).resolves.toBe(false);
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, signed!.signature, now, null)).resolves.toBe(false);
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, signed!.signature, now, "short-key")).resolves.toBe(false);
    const handshake = await signHandshakeReasonCookie("session-token-expired", now, key);
    const handshakeSignature = handshake?.split(".").at(-1) ?? "";
    await expect(verifyAuthRestoreGateBody(body, signed!.timestamp, handshakeSignature, now, key)).resolves.toBe(false);
    expect(AUTH_RESTORE_GATE_MAC_PURPOSE).toBe("summitt-auth-restore-gate-v1");
  });
});
