import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  AUTH_RESTORE_GATE_SIG_HEADER,
  AUTH_RESTORE_GATE_TS_HEADER,
  signAuthRestoreGateBody,
} from "@/lib/auth-restore-diagnostic";

const noted = vi.hoisted(() => vi.fn(async () => true));

vi.mock("@/lib/auth-restore-diagnostic.server", () => ({
  noteAuthRestoreProtectedRejection: noted,
}));

import { POST } from "@/app/api/auth-restore/gate/route";

const TRACE = "11111111-1111-4111-8111-111111111111";
const SECRET = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
const KEY = "clerk_test_secret_key_value";
const previousKey = process.env.CLERK_SECRET_KEY;

function request(raw: string, headers: Record<string, string> = {}): Request {
  return new Request("https://summittmindset.com/api/auth-restore/gate", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

async function signedRequest(
  body: unknown,
  options?: { nowMs?: number; key?: string | null; headers?: Record<string, string>; raw?: string }
): Promise<Request> {
  const raw = options?.raw ?? JSON.stringify(body);
  const signed = await signAuthRestoreGateBody(JSON.stringify(body), options?.nowMs ?? Date.now(), options?.key ?? KEY);
  return request(raw, {
    ...(signed
      ? {
          [AUTH_RESTORE_GATE_TS_HEADER]: signed.timestamp,
          [AUTH_RESTORE_GATE_SIG_HEADER]: signed.signature,
        }
      : {}),
    ...options?.headers,
  });
}

const valid = {
  traceId: TRACE,
  clerkReason: "session-token-and-uat-missing",
  carriedHandshakeReason: "none",
  routeCategory: "post_sign_in",
  clientUat: "inactive",
};

describe("POST /api/auth-restore/gate", () => {
  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = KEY;
    noted.mockReset();
    noted.mockResolvedValue(true);
  });

  afterEach(() => {
    if (previousKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = previousKey;
  });

  it("records a signed protected-request reason and nothing else", async () => {
    const response = await POST(await signedRequest(valid));
    expect(response.status).toBe(204);
    expect(noted).toHaveBeenCalledWith(valid);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(JSON.stringify(noted.mock.calls)).not.toContain(KEY);
  });

  it("stores an unknown reason as unrecognized and drops a token", async () => {
    const response = await POST(
      await signedRequest({
        ...valid,
        clerkReason: SECRET,
        carriedHandshakeReason: "not-a-clerk-reason",
      })
    );
    expect(response.status).toBe(204);
    expect(noted).toHaveBeenCalledWith({
      ...valid,
      clerkReason: "unrecognized",
      carriedHandshakeReason: "unrecognized",
    });
    expect(JSON.stringify(noted.mock.calls)).not.toContain(SECRET);
  });

  it("rejects a missing signature, a wrong signature, and an altered body", async () => {
    const unsigned = await POST(request(JSON.stringify(valid)));
    const wrong = await POST(
      await signedRequest(valid, {
        headers: { [AUTH_RESTORE_GATE_SIG_HEADER]: "a".repeat(64) },
      })
    );
    const altered = await POST(
      await signedRequest(valid, { raw: JSON.stringify({ ...valid, clientUat: "active" }) })
    );
    expect(unsigned.status).toBe(204);
    expect(wrong.status).toBe(204);
    expect(altered.status).toBe(204);
    expect(noted).not.toHaveBeenCalled();
  });

  it("rejects an expired timestamp and a malformed timestamp", async () => {
    const expired = await POST(await signedRequest(valid, { nowMs: Date.now() - 120_000 }));
    const malformed = await POST(
      await signedRequest(valid, { headers: { [AUTH_RESTORE_GATE_TS_HEADER]: "yesterday" } })
    );
    expect(expired.status).toBe(204);
    expect(malformed.status).toBe(204);
    expect(noted).not.toHaveBeenCalled();
  });

  it("does not record a cross-site call, an extra field, or a request signed with no server key", async () => {
    const crossSite = await POST(
      await signedRequest(valid, { headers: { "sec-fetch-site": "cross-site" } })
    );
    const extra = await POST(
      await signedRequest({
        ...valid,
        pathname: "/dashboard/victory-room/goals/user_secret",
        session: SECRET,
        email: "member@example.com",
      })
    );
    delete process.env.CLERK_SECRET_KEY;
    const missingKey = await POST(await signedRequest(valid));
    process.env.CLERK_SECRET_KEY = "too-short";
    const shortKey = await POST(await signedRequest(valid));
    expect(crossSite.status).toBe(204);
    expect(extra.status).toBe(204);
    expect(missingKey.status).toBe(204);
    expect(shortKey.status).toBe(204);
    expect(noted).not.toHaveBeenCalled();
  });

  it("still returns 204 when the recorder throws", async () => {
    noted.mockRejectedValue(new Error("db down"));
    const response = await POST(await signedRequest(valid));
    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("keeps the protected-route redirect ahead of the signed diagnostic", () => {
    const middleware = readFileSync("src/middleware.ts", "utf8");
    const gate = middleware.slice(middleware.indexOf("if (!authState.userId)"));
    expect(gate.indexOf("NextResponse.redirect(signInUrl)")).toBeLessThan(
      gate.indexOf("rememberIosProtectedRejection")
    );
    expect(middleware).toContain("signAuthRestoreGateBody");
    expect(middleware).toContain("AbortSignal.timeout(1500)");
    expect(middleware).toContain("if (!signed) return");
    expect(middleware).not.toContain("__session");
  });
});
