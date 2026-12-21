import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const getClerkPublicMetadataMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: (...args: unknown[]) => getClerkPublicMetadataMock(...args),
}));

const recordOnboardingApiEventMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/onboarding-journey-diagnostics.server", () => ({
  recordOnboardingApiEvent: (...args: unknown[]) => recordOnboardingApiEventMock(...args),
}));

const fromMock = vi.hoisted(() => vi.fn());
const rpcMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (...args: unknown[]) => fromMock(...args),
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";
const IDENTITY = "I am a disciplined dad, steady husband, and consistent business leader.";
const IDENTITY_UPDATED_AT = "2026-12-18T12:00:00.123456+00:00";
const TITLE = "Be present after work";
const BEHAVIOR = "I will put my phone away for the first 30 minutes after I get home.";

function emptyStartBody(overrides: Record<string, unknown> = {}) {
  return {
    save_contract: "sob-onboarding-v2",
    commitment_title: TITLE,
    behavior_statement: BEHAVIOR,
    selected_area_id: "parenting",
    selected_template_id: null,
    intake_origin: "user_written",
    intake_weak_accept: false,
    start_kind: "empty",
    expected_clerk_user_id: "user_1",
    expected_commitment_id: null,
    expected_identity_version_id: IDENTITY_VERSION,
    expected_identity_anchor: IDENTITY,
    expected_identity_updated_at: IDENTITY_UPDATED_AT,
    expected_approval_state: "absent",
    expected_review_acknowledged_at: null,
    expected_review_binding: null,
    ...overrides,
  };
}

function existingStartBody(overrides: Record<string, unknown> = {}) {
  return {
    ...emptyStartBody(),
    start_kind: "existing",
    expected_commitment_id: COMMITMENT_ID,
    expected_title: TITLE,
    expected_behavior_statement: BEHAVIOR,
    expected_selected_area_id: "parenting",
    expected_selected_template_id: null,
    expected_intake_origin: "user_written",
    expected_use_mine_anyway: false,
    expected_approval_state: "null",
    expected_review_acknowledged_at: null,
    expected_review_binding: null,
    ...overrides,
  };
}

function mockActiveCount(count: number, error: unknown = null) {
  return {
    select: () => ({
      eq: () => ({
        eq: () => ({
          is: async () => ({ count, error }),
        }),
      }),
    }),
  };
}

function mockProfile(profile: Record<string, unknown> | null, error: unknown = null) {
  return {
    select: () => ({
      eq: () => ({
        maybeSingle: async () => ({ data: profile, error }),
      }),
    }),
  };
}

function mockIdentityVersion(
  row: Record<string, unknown> | null = {
    id: IDENTITY_VERSION,
    clerk_user_id: "user_1",
    identity_anchor_text: IDENTITY,
    is_active: true,
    updated_at: IDENTITY_UPDATED_AT,
  },
  error: unknown = null
) {
  return {
    select: () => ({
      eq: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: row, error }),
        }),
      }),
    }),
  };
}

function mockCoherence(row: Record<string, unknown> | null, error: unknown = null) {
  return {
    select: () => ({
      eq: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: row, error }),
        }),
      }),
    }),
  };
}

async function put(body: unknown) {
  const { PUT } = await import("./route");
  return PUT(
    new Request("http://localhost/api/onboarding/commitment", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("PUT /api/onboarding/commitment", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_1" });
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: false });
    recordOnboardingApiEventMock.mockResolvedValue(undefined);
    fromMock.mockImplementation((table: string) => {
      if (table === "v2_commitment") return mockActiveCount(0);
      if (table === "user_profiles") {
        return mockProfile({
          identity_anchor_text: IDENTITY,
          active_identity_version_id: IDENTITY_VERSION,
        });
      }
      if (table === "user_identity_version") return mockIdentityVersion();
      if (table === "goal_coherence_log") return mockCoherence(null);
      throw new Error(`unexpected table ${table}`);
    });
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: false }],
      error: null,
    });
  });

  it("rejects an obsolete POST before any customer write", async () => {
    const { POST } = await import("./route");
    const res = await POST();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("Reload My Current Goal");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("returns 403 for completed users before writing proposed commitment", async () => {
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: true });
    const res = await put({
      commitment_title: "Walk",
      behavior_statement: "I will walk ten minutes each morning before coffee.",
      selected_area_id: "walking_health",
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain("already completed");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    authMock.mockResolvedValue({ userId: null });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("keeps the existing missing-identity response", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "v2_commitment") return mockActiveCount(0);
      return mockProfile({
        identity_anchor_text: null,
        active_identity_version_id: null,
      });
    });
    const res = await put({
      commitment_title: TITLE,
      behavior_statement: BEHAVIOR,
      selected_area_id: "parenting",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Save your identity before choosing a goal.");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("fails closed for an obsolete client that omits the start contract", async () => {
    const res = await put({
      commitment_title: TITLE,
      behavior_statement: BEHAVIOR,
      selected_area_id: "parenting",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Reload My Current Goal and try again.");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("saves a first goal through the transactional function and returns the existing success fields", async () => {
    const res = await put(emptyStartBody({ clerk_user_id: "user_other" }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, commitmentId: COMMITMENT_ID });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_commitment",
      expect.objectContaining({
        p_clerk_user_id: "user_1",
        p_start_kind: "empty",
        p_title: TITLE,
        p_behavior_statement: BEHAVIOR,
        p_bridge_question_omitted: true,
        p_user_response_omitted: true,
      })
    );
    expect(fromMock).not.toHaveBeenCalledWith("v2_commitment_event");
  });

  it("sends an existing start with a null acknowledgment after Identity Back", async () => {
    const res = await put(
      existingStartBody({
        commitment_title: TITLE,
        behavior_statement: BEHAVIOR,
      })
    );
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_commitment",
      expect.objectContaining({
        p_start_kind: "existing",
        p_expected_commitment_id: COMMITMENT_ID,
        p_expected_approval_state: "null",
        p_expected_review_acknowledged_at: null,
      })
    );
  });

  it("sends an existing start for an intentional edit, including after Back", async () => {
    const res = await put(
      existingStartBody({
        commitment_title: "Walk after dinner",
        behavior_statement: "I will walk for ten minutes after dinner each night.",
        expected_approval_state: "present",
        expected_review_acknowledged_at: "2026-12-18T12:00:00.000Z",
        expected_review_binding: "abc",
      })
    );
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_commitment",
      expect.objectContaining({
        p_start_kind: "existing",
        p_expected_commitment_id: COMMITMENT_ID,
        p_expected_title: TITLE,
        p_title: "Walk after dinner",
      })
    );
  });

  it("returns the existing id for an exact first-save retry after a lost response", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: true }],
      error: null,
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, commitmentId: COMMITMENT_ID });
  });

  it("returns a conflict for a same-id stale edit and does not fall back to delete", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "stale", commitment_id: null, replayed: false }],
      error: null,
    });
    const res = await put(existingStartBody({ commitment_title: "Walk after dinner" }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("newer saved goal was kept");
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it("returns a conflict when identity changed under the same proposal id", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "stale", commitment_id: null, replayed: false }],
      error: null,
    });
    const res = await put(existingStartBody());
    expect(res.status).toBe(409);
  });

  it("returns 409 when the function reports an active, unsafe, or deleting account", async () => {
    for (const result of ["active_goal", "unsafe", "account_deletion_blocked"] as const) {
      rpcMock.mockResolvedValueOnce({
        data: [{ result, commitment_id: null, replayed: false }],
        error: null,
      });
      const res = await put(emptyStartBody());
      expect(res.status).toBe(409);
    }
  });

  it("rejects a malformed success body that omits replayed or uses a non-uuid id", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: "not-a-uuid", replayed: false }],
      error: null,
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(500);
  });

  it("returns 503 when the active-goal read fails", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "v2_commitment") return mockActiveCount(0, { message: "read failed" });
      return mockProfile({
        identity_anchor_text: IDENTITY,
        active_identity_version_id: IDENTITY_VERSION,
      });
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(503);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("returns 503 when the identity read fails", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "v2_commitment") return mockActiveCount(0);
      return mockProfile(null, { message: "read failed" });
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(503);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("maps a returned Supabase error to a generic member error", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: "duplicate key value violates unique constraint" },
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Failed to save commitment");
    expect(JSON.stringify(body)).not.toContain("duplicate key");
    expect(JSON.stringify(body)).not.toContain("user_1");
  });

  it("keeps the existing active-goal response", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "v2_commitment") return mockActiveCount(1);
      return mockProfile({
        identity_anchor_text: IDENTITY,
        active_identity_version_id: IDENTITY_VERSION,
      });
    });
    const res = await put(emptyStartBody());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("already active");
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

/*
 * These route tests mock Supabase. They do not prove rollback, locking,
 * two-member isolation, or denial of public execution. Later isolated
 * PostgreSQL verification must cover those cases, plus the null-approval
 * Continue after Identity Back, stale empty-start approval, omitted bridge
 * answers, and missing intake/coherence repair.
 */
