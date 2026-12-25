import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, rpcMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  currentUserMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { POST } from "./route";

const PROOF = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const GENERATION = "11111111-1111-4111-8111-111111111111";

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/v2/widget/installations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

function registerBody(overrides: Record<string, unknown> = {}) {
  return {
    operation: "register",
    platform: "ios",
    installationId: "install-phone-1",
    ownershipProof: PROOF,
    expectedRevision: 0,
    authGeneration: GENERATION,
    providerToken: "aa".repeat(16),
    providerNamespace: "production",
    ...overrides,
  };
}

describe("widget installation route", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    rpcMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_member", sessionId: "sess_member" });
    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: { summittSubscribed: true },
    });
    rpcMock.mockResolvedValue({
      data: { ok: true, registrationRevision: 1, tokenGeneration: 1, idempotent: false },
      error: null,
    });
  });

  it("rejects unsigned, mismatched, and unentitled register callers without writing", async () => {
    authMock.mockResolvedValue({ userId: null, sessionId: null });
    const unsigned = await post(registerBody());
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("cache-control")).toBe("private, no-store");
    expect(rpcMock).not.toHaveBeenCalled();

    authMock.mockResolvedValue({ userId: "user_member", sessionId: "sess_member" });
    currentUserMock.mockResolvedValue({
      id: "user_other",
      publicMetadata: { summittSubscribed: true },
    });
    expect((await post(registerBody())).status).toBe(503);

    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: {},
    });
    expect((await post(registerBody())).status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("lets an expired member discover and unregister without a membership lookup", async () => {
    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: {},
    });
    rpcMock.mockResolvedValue({
      data: { ok: true, registered: true, providerBound: true, registrationRevision: 3 },
      error: null,
    });

    const discovered = await post({
      operation: "discover",
      platform: "ios",
      installationId: "install-phone-1",
      ownershipProof: PROOF,
    });
    expect(discovered.status).toBe(200);
    expect(currentUserMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValue({
      data: { ok: true, registrationRevision: 4, idempotent: false },
      error: null,
    });
    const unregistered = await post({
      operation: "unregister",
      platform: "ios",
      installationId: "install-phone-1",
      ownershipProof: PROOF,
      expectedRevision: 3,
      authGeneration: GENERATION,
    });
    expect(unregistered.status).toBe(200);
    expect(currentUserMock).not.toHaveBeenCalled();
    expect((await post(registerBody())).status).toBe(403);
  });

  it("registers from verified Clerk identity and never echoes the proof or token", async () => {
    const response = await post(registerBody());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, registrationRevision: 1 });
    expect(JSON.stringify(body)).not.toContain(PROOF);
    expect(JSON.stringify(body)).not.toContain("aa".repeat(16));
    expect(rpcMock).toHaveBeenCalledWith(
      "widget_register_installation",
      expect.objectContaining({
        p_clerk_user_id: "user_member",
        p_clerk_session_id: "sess_member",
        p_expected_revision: 0,
      })
    );
    const args = rpcMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.p_ownership_proof_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(args.p_ownership_proof_hash).not.toBe(PROOF);
  });

  it("rejects client identity fields, stale revisions, invalid proof, and deletion blocks", async () => {
    expect((await post(registerBody({ clerkUserId: "user_other" }))).status).toBe(400);

    rpcMock.mockResolvedValue({
      data: { ok: false, reason: "stale_revision", registrationRevision: 4 },
      error: null,
    });
    expect((await post(registerBody({ expectedRevision: 2 }))).status).toBe(409);

    rpcMock.mockResolvedValue({
      data: { ok: false, reason: "invalid_proof" },
      error: null,
    });
    expect((await post(registerBody({ expectedRevision: 1 }))).status).toBe(400);

    rpcMock.mockResolvedValue({
      data: { ok: false, reason: "account_deletion_blocked" },
      error: null,
    });
    expect((await post(registerBody())).status).toBe(403);
  });

  it("discovers only revision control data and unregisters with the expected revision", async () => {
    rpcMock.mockResolvedValue({
      data: { ok: true, registered: true, providerBound: true, registrationRevision: 3 },
      error: null,
    });
    const discovered = await post({
      operation: "discover",
      platform: "ios",
      installationId: "install-phone-1",
      ownershipProof: PROOF,
    });
    const discoveredBody = await discovered.json();
    expect(discoveredBody).toEqual({
      ok: true,
      registrationRevision: 3,
      registered: true,
      providerBound: true,
      idempotent: false,
    });
    expect(JSON.stringify(discoveredBody)).not.toContain("user_");
    expect(JSON.stringify(discoveredBody)).not.toContain(PROOF);

    rpcMock.mockResolvedValue({
      data: { ok: true, registrationRevision: 4, idempotent: false },
      error: null,
    });
    const unregistered = await post({
      operation: "unregister",
      platform: "ios",
      installationId: "install-phone-1",
      ownershipProof: PROOF,
      expectedRevision: 3,
      authGeneration: GENERATION,
    });
    expect(unregistered.status).toBe(200);
    expect(rpcMock).toHaveBeenLastCalledWith(
      "widget_unregister_installation",
      expect.objectContaining({
        p_expected_revision: 3,
        p_clerk_user_id: "user_member",
        p_clerk_session_id: "sess_member",
      })
    );
  });

  it("rejects an oversized registration request body before writing", async () => {
    const oversized = await POST(
      new Request("http://localhost/api/v2/widget/installations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `${JSON.stringify(registerBody())}${"x".repeat(9000)}`,
      })
    );
    expect(oversized.status).toBe(400);
    expect(oversized.headers.get("cache-control")).toBe("private, no-store");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("forwards an explicit Android reassertion without changing ordinary register parsing", async () => {
    const response = await post(
      registerBody({
        platform: "android",
        installationId: "install-android-1",
        providerToken: "cWidgetFidRegistered01",
        widgetKind: "SummittMindsetWidget",
        expectedRevision: 2,
        reassert: true,
      })
    );
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      "widget_register_installation",
      expect.objectContaining({
        p_platform: "android",
        p_expected_revision: 2,
        p_reassert: true,
      })
    );
    expect((await post(registerBody({ reassert: true }))).status).toBe(400);
  });

  it("returns an unsuccessful unregister without affecting later host sign-out handling", async () => {
    rpcMock.mockResolvedValue({
      data: { ok: false, reason: "stale_revision", registrationRevision: 4 },
      error: null,
    });
    const response = await post({
      operation: "unregister",
      platform: "ios",
      installationId: "install-phone-1",
      ownershipProof: PROOF,
      expectedRevision: 3,
      authGeneration: GENERATION,
    });
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
