import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  inserts: [] as Array<Record<string, unknown>>,
  insertError: null as { code?: string } | null,
  throwOnInsert: false,
  cookies: new Map<string, string>(),
  headers: new Map<string, string>(),
  userAgent: "Mozilla/5.0 SummittMindsetiOS",
  setCalls: 0,
  cookiesThrow: false,
  entryHits: [{ id: "entry" }] as Array<Record<string, unknown>>,
  lookupError: null as { code?: string } | null,
}));

vi.mock("next/headers", () => ({
  cookies: async () => {
    if (state.cookiesThrow) throw new Error("cookie read unavailable");
    return {
    get(name: string) {
      const value = state.cookies.get(name);
      return value === undefined ? undefined : { value };
    },
    set() {
      state.setCalls += 1;
      throw new Error("Cookies can only be modified in a Server Action or Route Handler.");
    },
    getAll() {
      return [...state.cookies.entries()].map(([name, value]) => ({ name, value }));
    },
  };
  },
  headers: async () => ({
    get(name: string) {
      const key = name.toLowerCase();
      if (state.headers.has(key)) return state.headers.get(key) ?? null;
      return key === "user-agent" ? state.userAgent : null;
    },
  }),
}));

vi.mock("next/server", () => ({
  after: () => {
    throw new Error("outside request");
  },
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        if (state.throwOnInsert) throw new Error("db down");
        state.inserts.push(row);
        return { error: state.insertError };
      },
      select: () => {
        const query = {
          entryLookup: false,
          eq(column: string, value: string) {
            if (column === "event_type" && value === "auth_restore_entry") query.entryLookup = true;
            return query;
          },
          in() {
            return query;
          },
          gte() {
            return query;
          },
          order() {
            return query;
          },
          limit: async () =>
            query.entryLookup
              ? { data: state.entryHits, error: state.lookupError }
              : { data: state.inserts, error: state.insertError },
        };
        return query;
      },
    }),
  },
}));

import { parseAuthRestoreNativeReport } from "@/lib/auth-restore-native";
import {
  noteAuthRestoreAfterSignIn,
  noteAuthRestoreNative,
  noteAuthRestoreProtectedRejection,
  observeAppSignIn,
} from "@/lib/auth-restore-diagnostic.server";

const SECRET = "super-secret-session-value";

describe("auth restore writes", () => {
  beforeEach(() => {
    state.inserts.length = 0;
    state.insertError = null;
    state.throwOnInsert = false;
    state.cookies.clear();
    state.headers.clear();
    state.setCalls = 0;
    state.cookiesThrow = false;
    state.entryHits = [{ id: "entry" }];
    state.lookupError = null;
    state.userAgent = "Mozilla/5.0 SummittMindsetiOS";
  });

  it("records a signed-out iPhone arrival without the cookie values and still returns", async () => {
    state.cookies.set("__session", SECRET);
    state.cookies.set("__client_uat", "1730000000");
    await observeAppSignIn({
      userId: null,
      clerkReason: "session-token-expired",
      entryParam: null,
      handshakeReason: null,
    });
    expect(state.inserts).toHaveLength(1);
    const stored = JSON.stringify(state.inserts[0]);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("1730000000");
    expect(state.inserts[0]).toMatchObject({
      clerk_user_id: null,
      event_type: "auth_restore_entry",
      source: "auth_restore",
      payload_json: {
        platform: "ios",
        entry: "direct_entry",
        outcome: "unauthenticated",
        cause: "short_lived_token_expired",
        sessionCookiePresent: true,
        clientUatPresent: true,
      },
    });
    expect(state.setCalls).toBe(0);
    expect(state.cookies.get("sm_auth_prompt")).toBeUndefined();
    expect(state.cookies.get("sm_prior_auth")).toBeUndefined();
  });

  it("does not mark a prompt when Clerk already authenticated the open", async () => {
    state.cookies.set("sm_auth_prompt", "1");
    await observeAppSignIn({
      userId: "user_brooke",
      clerkReason: null,
      entryParam: null,
      handshakeReason: null,
    });
    await vi.waitFor(() => expect(state.inserts).toHaveLength(1));
    expect(state.inserts[0]).toMatchObject({
      clerk_user_id: "user_brooke",
      payload_json: { outcome: "authenticated", cause: "session_token_accepted" },
    });
    expect(state.setCalls).toBe(0);
    expect(state.cookies.get("sm_prior_auth")).toBeUndefined();
    expect(state.cookies.get("sm_auth_prompt")).toBe("1");
    await noteAuthRestoreAfterSignIn("user_brooke");
    expect(state.inserts.filter((row) => row.event_type === "auth_restore_completed")).toHaveLength(0);
  });

  it("links a later sign-in to the prompt and ignores a client-supplied account id shape", async () => {
    await observeAppSignIn({
      userId: null,
      clerkReason: "session-token-and-uat-missing",
      entryParam: "gate",
      handshakeReason: null,
    });
    state.userAgent = "Mozilla/5.0 SummittMindsetiOS";
    state.cookies.set("sm_auth_trace", String(state.inserts[0]?.correlation_id));
    state.cookies.set("sm_auth_prompt", "1");
    await noteAuthRestoreAfterSignIn("user_tyler");
    const completed = state.inserts.find((row) => row.event_type === "auth_restore_completed");
    expect(completed).toMatchObject({
      clerk_user_id: "user_tyler",
      correlation_id: state.inserts[0]?.correlation_id,
      payload_json: { outcome: "completed", cause: "unknown", platform: "ios" },
    });
    expect(state.setCalls).toBe(0);
    state.inserts.length = 0;
    await noteAuthRestoreAfterSignIn("not-a-user");
    expect(state.inserts).toHaveLength(0);
  });

  it("records handshake leftovers without cookie values or the long-lived client cookie", async () => {
    const handshakeSecret = "handshake-secret-token";
    const clientSecret = "client-secret-value";
    const suffixedSecret = "suffixed-session-secret";
    state.headers.set("sec-fetch-dest", "document");
    state.cookies.set("__clerk_handshake", handshakeSecret);
    state.cookies.set("__client", clientSecret);
    state.cookies.set("__session_abcd1234", suffixedSecret);
    state.cookies.set("__clerk_redirect_count", "2");
    await observeAppSignIn({
      userId: null,
      clerkReason: null,
      entryParam: null,
      handshakeReason: null,
      handshakeTokenOnQuery: false,
    });
    const stored = JSON.stringify(state.inserts[0]);
    expect(stored).not.toContain(handshakeSecret);
    expect(stored).not.toContain(clientSecret);
    expect(stored).not.toContain(suffixedSecret);
    expect(state.inserts[0]).toMatchObject({
      payload_json: {
        cause: "handshake_not_completed",
        handshakeDisposition: "not_established",
        handshakeTokenPresent: true,
        handshakeNoncePresent: false,
        redirectCount: 2,
        sessionCookiePresent: true,
        handshakeEligible: true,
        longLivedClientCookie: "not_visible_on_app_origin",
        observationScope: "server",
        cookieNamesChecked: "listed",
      },
    });
  });

  it("discards a redirect counter that is not 1, 2, or 3", async () => {
    const junk = "redirect-counter-secret";
    state.cookies.set("__clerk_redirect_count", junk);
    await observeAppSignIn({
      userId: null,
      clerkReason: "session-token-and-uat-missing",
      entryParam: null,
      handshakeReason: null,
    });
    const stored = JSON.stringify(state.inserts[0]);
    expect(stored).not.toContain(junk);
    expect(state.inserts[0]).toMatchObject({
      payload_json: {
        redirectCount: null,
        redirectCountUnreadable: true,
        handshakeDisposition: "not_requested",
      },
    });
  });

  it("stores only a sealed handshake reason and ignores a raw or query-forged value", async () => {
    const token = "eyJhbGciOiJub25lIn0.payload.signature";
    state.cookies.set("sm_auth_hs_reason", "session-token-expired-refresh-fetch-error");
    state.cookies.set("__session", token);
    state.headers.set("x-sm-auth-hs-reason", "session-token-expired-refresh-fetch-error");
    await observeAppSignIn({
      userId: null,
      clerkReason: null,
      entryParam: null,
      handshakeReason: null,
    });
    const stored = JSON.stringify(state.inserts[0]);
    expect(stored).toContain("session-token-expired-refresh-fetch-error");
    expect(stored).toContain("token_refresh_failed");
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("redirect_url");
    expect(stored).not.toContain("/v1/client/handshake");
    expect(state.setCalls).toBe(0);

    state.inserts.length = 0;
    state.headers.delete("x-sm-auth-hs-reason");
    await observeAppSignIn({
      userId: null,
      clerkReason: null,
      entryParam: null,
      handshakeReason: "session-token-expired-refresh-fetch-error",
    });
    expect(JSON.stringify(state.inserts[0])).not.toContain("token_refresh_failed");
    expect(state.setCalls).toBe(0);
  });

  it("stores a signed-out arrival when cookie writes are forbidden and no trace exists", async () => {
    const traceId = await observeAppSignIn({
      userId: null,
      clerkReason: null,
      entryParam: null,
      handshakeReason: null,
    });
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(state.setCalls).toBe(0);
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      clerk_user_id: null,
      event_type: "auth_restore_entry",
      correlation_id: traceId,
      payload_json: { outcome: "unauthenticated", priorAuthMarker: false },
    });
    expect(JSON.stringify(state.inserts[0])).not.toMatch(/first visit|session expired|session revoked/i);
  });

  it("still stores the entry when the cookie jar cannot be read", async () => {
    state.cookiesThrow = true;
    const traceId = await observeAppSignIn({
      userId: null,
      clerkReason: "session-token-and-uat-missing",
      entryParam: null,
      handshakeReason: null,
    });
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(state.setCalls).toBe(0);
    expect(state.inserts[0]).toMatchObject({
      clerk_user_id: null,
      correlation_id: traceId,
      payload_json: { cause: "clerk_cookies_absent", priorAuthMarker: false },
    });
  });

  it("does not report a failed write as stored", async () => {
    state.insertError = { code: "42501" };
    const traceId = await observeAppSignIn({
      userId: null,
      clerkReason: "session-token-and-uat-missing",
      entryParam: null,
      handshakeReason: null,
    });
    expect(traceId).toBeNull();
    expect(state.setCalls).toBe(0);
  });

  it("survives a database failure", async () => {
    state.throwOnInsert = true;
    await expect(
      observeAppSignIn({
        userId: null,
        clerkReason: null,
        entryParam: null,
        handshakeReason: null,
      })
    ).resolves.toBeNull();
  });

  it("stores a native report without a member id and does not block on a database failure", async () => {
    const report = parseAuthRestoreNativeReport({
      appVersion: "1.0.3",
      appBuild: "11",
      persistentStore: "default",
      dataStorePersistent: true,
      clientBefore: "absent",
      clientAfter: "absent",
      clientChange: "missing_before",
      navigationFailed: false,
      openedOutsideApp: false,
      finalSurface: "sign_in",
      finalHost: "summittmindset.com",
      finalPath: "/app/sign-in",
      statusCodes: [],
      decisions: [],
      redirects: [],
      errorDomain: null,
      errorCode: null,
      traceId: "11111111-1111-4111-8111-111111111111",
      observationWindowMs: 8000,
      handshakeObservedFinished: false,
      cookies: [],
    });
    expect(report).not.toBeNull();
    const stored = await noteAuthRestoreNative("11111111-1111-4111-8111-111111111111", report!);
    expect(stored).toBe(true);
    expect(state.inserts[0]).toMatchObject({
      clerk_user_id: null,
      event_type: "auth_restore_native",
      correlation_id: "11111111-1111-4111-8111-111111111111",
    });
    expect(JSON.stringify(state.inserts[0])).not.toContain(SECRET);
    expect(state.inserts[0]?.idempotency_key).toBe(
      "auth_restore:native:11111111-1111-4111-8111-111111111111"
    );
    expect(state.setCalls).toBe(0);
    state.entryHits = [];
    state.inserts.length = 0;
    await expect(
      noteAuthRestoreNative("11111111-1111-4111-8111-111111111111", report!)
    ).resolves.toBe(false);
    expect(state.inserts).toHaveLength(0);
    state.entryHits = [{ id: "entry" }];
    state.throwOnInsert = true;
    await expect(
      noteAuthRestoreNative("11111111-1111-4111-8111-111111111111", report!)
    ).resolves.toBe(false);
  });

  it("stores a protected-request reason without cookie values or a member id", async () => {
    const stored = await noteAuthRestoreProtectedRejection({
      traceId: "11111111-1111-4111-8111-111111111111",
      clerkReason: "session-token-and-uat-missing",
      carriedHandshakeReason: "none",
      routeCategory: "post_sign_in",
      clientUat: "inactive",
    });
    expect(stored).toBe(true);
    expect(state.setCalls).toBe(0);
    const row = state.inserts[0];
    expect(row).toMatchObject({
      clerk_user_id: null,
      event_type: "auth_restore_gate",
      source: "auth_restore",
      correlation_id: "11111111-1111-4111-8111-111111111111",
      payload_json: {
        observation: "protected_request",
        clerkReason: "session-token-and-uat-missing",
        carriedHandshakeReason: "none",
        routeCategory: "post_sign_in",
        clientUat: "inactive",
        traceLinked: true,
      },
    });
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(JSON.stringify(row)).not.toContain("__session");
    state.inserts.length = 0;
    await noteAuthRestoreProtectedRejection({
      traceId: null,
      clerkReason: SECRET,
      carriedHandshakeReason: "none",
      routeCategory: "other",
      clientUat: "missing",
    });
    expect(JSON.stringify(state.inserts[0])).not.toContain(SECRET);
    expect(state.inserts[0]?.payload_json).toMatchObject({
      clerkReason: "unrecognized",
      traceLinked: false,
    });
  });
});
