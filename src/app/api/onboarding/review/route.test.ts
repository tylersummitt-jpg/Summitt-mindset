import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const getClerkPublicMetadataMock = vi.fn();
vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: (...args: unknown[]) => getClerkPublicMetadataMock(...args),
}));

const acknowledgeMock = vi.fn();
vi.mock("@/lib/onboarding-save-identity", () => ({
  runSobAcknowledgeOnboardingReview: (...args: unknown[]) => acknowledgeMock(...args),
}));

vi.mock("@/lib/onboarding-journey-diagnostics.server", () => ({
  recordOnboardingApiEvent: () => undefined,
}));

const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";
const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";

const validBody = {
  save_contract: "sob-onboarding-v2",
  expected_clerk_user_id: "user_1",
  expected_commitment_id: COMMITMENT_ID,
  expected_identity_version_id: IDENTITY_VERSION,
  expected_identity_anchor: "I am becoming steadier.",
  expected_identity_updated_at: "2026-12-18T12:00:00.123456+00:00",
  expected_title: "Be present after work",
  expected_behavior_statement: "I will put my phone away after I get home.",
  expected_selected_area_id: "parenting",
  expected_selected_template_id: null,
  expected_intake_origin: "user_written",
  expected_use_mine_anyway: false,
  expected_approval_state: "null",
  expected_review_acknowledged_at: null,
  expected_review_binding: null,
};

async function put(body: unknown) {
  const { PUT } = await import("./route");
  return PUT(
    new Request("http://localhost/api/onboarding/review", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("PUT /api/onboarding/review", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_1" });
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: false });
    acknowledgeMock.mockResolvedValue({
      ok: true,
      commitmentId: COMMITMENT_ID,
      replayed: false,
    });
  });

  it("rejects an obsolete POST before any customer write", async () => {
    const { POST } = await import("./route");
    const res = await POST();
    expect(res.status).toBe(409);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("acknowledges the displayed proposal facts", async () => {
    const res = await put(validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, commitmentId: COMMITMENT_ID });
    expect(acknowledgeMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      facts: expect.objectContaining({
        commitmentId: COMMITMENT_ID,
        identityVersionId: IDENTITY_VERSION,
        title: validBody.expected_title,
      }),
    });
  });

  it("does not stamp whichever goal happens to be latest when the body is empty", async () => {
    const res = await put({});
    expect(res.status).toBe(400);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("returns a stale recovery path without treating the write as success", async () => {
    acknowledgeMock.mockResolvedValue({
      ok: false,
      code: "stale",
      message: "This review is out of date. Reload Review your setup to continue.",
    });
    const res = await put(validBody);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("Reload Review");
  });

  it("no-ops for completed users", async () => {
    getClerkPublicMetadataMock.mockResolvedValue({ onboardingCompleted: true });
    const res = await put(validBody);
    expect(res.status).toBe(200);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("rejects a mismatched account start before acknowledging", async () => {
    const res = await put({ ...validBody, expected_clerk_user_id: "user_other" });
    expect(res.status).toBe(400);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("forwards the displayed microsecond identity revision", async () => {
    const res = await put(validBody);
    expect(res.status).toBe(200);
    expect(acknowledgeMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      facts: expect.objectContaining({
        identityUpdatedAt: "2026-12-18T12:00:00.123456+00:00",
      }),
    });
  });
});
