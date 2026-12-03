import { beforeEach, describe, expect, it, vi } from "vitest";

const noted = vi.hoisted(() => vi.fn(async () => true));
const state = vi.hoisted(() => ({ trace: "11111111-1111-4111-8111-111111111111" as string | null }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get(name: string) {
      if (name !== "sm_auth_trace" || !state.trace) return undefined;
      return { value: state.trace };
    },
  }),
}));

vi.mock("@/lib/auth-restore-diagnostic.server", () => ({
  noteAuthRestoreNative: noted,
}));

import { POST } from "@/app/api/auth-restore/native/route";

const report = {
  appVersion: "1.0.3",
  appBuild: "11",
  persistentStore: "default",
  dataStorePersistent: true,
  clientBefore: "present",
  clientAfter: "present",
  clientChange: "remained",
  navigationFailed: false,
  openedOutsideApp: false,
  finalSurface: "sign_in",
  finalHost: "summittmindset.com",
  finalPath: "/app/sign-in",
  statusCodes: [200],
  decisions: [{ action: "allow", host: "summittmindset.com", path: "/app/sign-in" }],
  redirects: [],
  errorDomain: null,
  errorCode: null,
  traceId: "11111111-1111-4111-8111-111111111111",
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
};

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://summittmindset.com/api/auth-restore/native", {
    method: "POST",
    headers: { origin: "https://summittmindset.com", "sec-fetch-site": "same-origin", ...headers },
    body,
  });
}

describe("POST /api/auth-restore/native", () => {
  beforeEach(() => {
    noted.mockReset();
    noted.mockResolvedValue(true);
    state.trace = "11111111-1111-4111-8111-111111111111";
  });

  it("stores a same-origin report and does not accept an account id", async () => {
    const response = await POST(request(JSON.stringify(report)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stored: true });
    expect(noted).toHaveBeenCalledWith(state.trace, expect.objectContaining({ clientChange: "remained" }));
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("rejects a cross-site call, a forged identity, and a mismatched trace", async () => {
    const crossSite = await POST(
      request(JSON.stringify(report), { origin: "https://evil.example", "sec-fetch-site": "cross-site" })
    );
    const forged = await POST(request(JSON.stringify({ ...report, clerkUserId: "user_tyler" })));
    state.trace = "22222222-2222-4222-8222-222222222222";
    const mismatched = await POST(request(JSON.stringify(report)));
    state.trace = null;
    const unsigned = await POST(request(JSON.stringify(report)));
    expect(crossSite.status).toBe(204);
    expect(forged.status).toBe(204);
    expect(mismatched.status).toBe(204);
    expect(unsigned.status).toBe(200);
    expect(await unsigned.json()).toEqual({ stored: true });
    expect(noted).toHaveBeenCalledTimes(1);
  });

  it("stores a partial and a stalled report from the released app", async () => {
    const partial = await POST(
      request(JSON.stringify({ ...report, clientAfter: "unreadable", clientChange: "unreadable", observationWindowMs: 0 }))
    );
    const stalled = await POST(
      request(
        JSON.stringify({ ...report, clientAfter: "unreadable", clientChange: "unreadable", observationWindowMs: 20000 })
      )
    );
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({ stored: true });
    expect(stalled.status).toBe(200);
    expect(await stalled.json()).toEqual({ stored: true });
    expect(noted).toHaveBeenCalledTimes(2);
  });

  it("rejects an unrecognized window without storing it", async () => {
    const response = await POST(request(JSON.stringify({ ...report, observationWindowMs: 15000 })));
    expect(response.status).toBe(204);
    expect(noted).not.toHaveBeenCalled();
  });

  it("rejects cookie values and still returns 204 when recording throws", async () => {
    const leaked = await POST(
      request(JSON.stringify({ ...report, cookies: [{ ...report.cookies[0], value: "secret-value" }] }))
    );
    expect(leaked.status).toBe(204);
    expect(noted).not.toHaveBeenCalled();
    noted.mockRejectedValue(new Error("db down"));
    const response = await POST(request(JSON.stringify(report)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stored: false, retry: true });
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
