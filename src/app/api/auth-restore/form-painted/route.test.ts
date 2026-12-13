import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const painted = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/lib/auth-restore-diagnostic.server", () => ({
  noteAuthRestoreFormPainted: painted,
}));

import { POST } from "@/app/api/auth-restore/form-painted/route";

const TRACE = "11111111-1111-4111-8111-111111111111";

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://summittmindset.com/api/auth-restore/form-painted", {
    method: "POST",
    headers: { origin: "https://summittmindset.com", ...headers },
    body,
  });
}

function cookieNames(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  return (headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""]).join("\n");
}

describe("POST /api/auth-restore/form-painted", () => {
  beforeEach(() => {
    painted.mockReset();
    painted.mockResolvedValue(undefined);
  });

  it("accepts a same-origin trace and sets only the opaque cookies", async () => {
    const response = await POST(
      request(JSON.stringify({ traceId: TRACE }), { "sec-fetch-site": "same-origin" })
    );
    expect(response.status).toBe(204);
    expect(painted).toHaveBeenCalledWith(TRACE);
    const cookies = cookieNames(response);
    expect(cookies).toContain("sm_auth_trace=");
    expect(cookies).toContain("sm_auth_prompt=1");
    expect(cookies).not.toContain("user_");
    expect(cookies).not.toContain("eyJ");
  });

  it("does not record a cross-site call or a body that names an account", async () => {
    const crossSite = await POST(
      request("{}", { origin: "https://evil.example", "sec-fetch-site": "cross-site" })
    );
    const named = await POST(
      request(JSON.stringify({ clerkUserId: "user_tyler", code: "123456", cookie: "secret" }), {
        "sec-fetch-site": "same-origin",
      })
    );
    expect(crossSite.status).toBe(204);
    expect(named.status).toBe(204);
    expect(painted).not.toHaveBeenCalled();
    expect(cookieNames(crossSite)).not.toContain("sm_auth_trace");
    expect(cookieNames(named)).not.toContain("sm_auth_trace");
  });

  it("rejects a missing or invalid trace without setting a cookie", async () => {
    const empty = await POST(request("{}", { "sec-fetch-site": "same-origin" }));
    const invalid = await POST(
      request(JSON.stringify({ traceId: "not-a-trace" }), { "sec-fetch-site": "same-origin" })
    );
    expect(empty.status).toBe(204);
    expect(invalid.status).toBe(204);
    expect(painted).not.toHaveBeenCalled();
    expect(cookieNames(empty)).not.toContain("sm_auth_trace");
    expect(cookieNames(invalid)).not.toContain("sm_auth_trace");
  });

  it("still returns 204 when the recorder throws", async () => {
    painted.mockRejectedValue(new Error("db down"));
    const response = await POST(
      request(JSON.stringify({ traceId: TRACE }), { "sec-fetch-site": "same-origin" })
    );
    expect(response.status).toBe(204);
    expect(cookieNames(response)).toContain("sm_auth_trace=");
  });
});

describe("auth restore source boundaries", () => {
  const files = [
    "src/lib/auth-restore-diagnostic.ts",
    "src/lib/auth-restore-diagnostic.server.ts",
    "src/app/api/auth-restore/form-painted/route.ts",
    "src/app/api/auth-restore/native/route.ts",
    "src/app/api/auth-restore/gate/route.ts",
    "src/lib/auth-restore-native.ts",
    "src/components/app-sign-in/AuthRestoreFormBeacon.tsx",
    "src/app/admin/auth-restore-section.tsx",
  ];

  it("does not log, grant access, or touch billing and coaching", () => {
    const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
    expect(source).not.toContain("console.log");
    expect(source).not.toContain("console.info");
    expect(source).not.toContain("Authorization");
    expect(source).not.toContain("stripe");
    expect(source).not.toContain("onboardingCompleted");
    expect(source).not.toContain("summittSubscribed");
    expect(source).not.toContain("signOut");
    expect(source).not.toContain("localStorage");
    expect(source).not.toContain("document.cookie");
    expect(source).toContain("Never throws");
  });

  it("keeps the iPhone cold-launch address and the signed-in redirect", () => {
    const page = readFileSync("src/app/app/sign-in/page.tsx", "utf8");
    const middleware = readFileSync("src/middleware.ts", "utf8");
    expect(page.indexOf("observeAppSignIn")).toBeLessThan(page.indexOf("redirect(APP_POST_AUTH_PATH)"));
    expect(page).toContain("AuthRestoreFormBeacon");
    expect(page).not.toContain("redirect_url");
    expect(middleware).toContain('"/api/auth-restore/form-painted"');
    expect(middleware).toContain('"/api/auth-restore/native"');
    expect(middleware).toContain('"/api/auth-restore/gate"');
    expect(middleware).toContain("buildAuthRestoreGateReport");
    expect(middleware).toContain("AUTH_RESTORE_CLERK_REASON_HEADER");
    const gate = middleware.slice(middleware.indexOf("if (!authState.userId)"));
    expect(gate.indexOf("NextResponse.redirect(signInUrl)")).toBeLessThan(
      gate.indexOf("rememberIosProtectedRejection")
    );
    const outer = middleware.slice(middleware.lastIndexOf("export default"));
    expect(outer.indexOf("scheduleIosProtectedRejection(")).toBeLessThan(
      outer.indexOf("return applyHandshakeReasonDirective")
    );
    expect(middleware).toContain("AUTH_RESTORE_GATE_VALUE");
    expect(middleware).toContain("planHandshakeReasonCarry");
    expect(middleware).toContain("applyHandshakeReasonDirective");
    expect(middleware.indexOf("sealSignInHandshakeReasonHeader")).toBeLessThan(
      middleware.indexOf("writeHandshakeReasonCookie")
    );
    expect(middleware).toContain("AUTH_RESTORE_HANDSHAKE_REASON_COOKIE");
    expect(page).toContain("handshakeReason: null");
    expect(page).not.toContain("AUTH_RESTORE_HANDSHAKE_PARAM");
    expect(middleware).not.toContain("__session");
    expect(middleware).not.toMatch(/["']\/dashboard\(\.\*\)["']/);
    expect(readFileSync("src/lib/auth-restore-diagnostic.server.ts", "utf8")).not.toContain(".set(");
    expect(readFileSync("src/app/app/sign-in/page.tsx", "utf8")).not.toContain(".set(");
  });
});
