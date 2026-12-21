import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  onboardingGoalFactsEqual,
  onboardingGoalSaveStartPayload,
  parseOnboardingGoalSaveStart,
} from "@/lib/onboarding-review-revision";

const rpcMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

const IDENTITY_VERSION = "11111111-1111-4111-8111-111111111111";
const COMMITMENT_ID = "22222222-2222-4222-8222-222222222222";
const IDENTITY = "I am a disciplined dad, steady husband, and consistent business leader.";
const IDENTITY_UPDATED_AT = "2026-12-18T12:00:00.123456+00:00";

const coherence = {
  directConnectionLikely: true,
  supportingConnectionLikely: true,
  confidence: 80,
  coherenceStatus: "high" as const,
  smsSuitability: "strong" as const,
  checkabilityScore: 80,
  coachPatNoteText: "note",
  coachPatNoteGenerated: true,
};

const requested = {
  title: "Be present after work",
  behaviorStatement: "I will put my phone away for the first 30 minutes after I get home.",
  selectedAreaId: "parenting",
  selectedTemplateId: "parenting_evening_checkin",
  intakeOrigin: "recommended" as const,
  useMineAnyway: false,
};

const emptyStart = {
  kind: "empty" as const,
  clerkUserId: "user_1",
  identityVersionId: IDENTITY_VERSION,
  identityAnchor: IDENTITY,
  identityUpdatedAt: IDENTITY_UPDATED_AT,
  approvalState: "absent" as const,
};

const existingNullAckStart = {
  kind: "existing" as const,
  clerkUserId: "user_1",
  commitmentId: COMMITMENT_ID,
  title: requested.title,
  behaviorStatement: requested.behaviorStatement,
  selectedAreaId: requested.selectedAreaId,
  selectedTemplateId: requested.selectedTemplateId,
  intakeOrigin: requested.intakeOrigin,
  useMineAnyway: false,
  identityVersionId: IDENTITY_VERSION,
  identityAnchor: IDENTITY,
  identityUpdatedAt: IDENTITY_UPDATED_AT,
  approvalState: "null" as const,
  reviewAcknowledgedAt: null,
  reviewBinding: null,
};

describe("onboarding goal save start contract", () => {
  it("treats a missing start contract as obsolete", () => {
    expect(parseOnboardingGoalSaveStart({ commitment_title: "Walk" }).ok).toBe(false);
  });

  it("accepts an explicitly empty starting draft", () => {
    const parsed = parseOnboardingGoalSaveStart({
      save_contract: "sob-onboarding-v2",
      start_kind: "empty",
      expected_clerk_user_id: "user_1",
      expected_commitment_id: null,
      expected_identity_version_id: IDENTITY_VERSION,
      expected_identity_anchor: IDENTITY,
      expected_identity_updated_at: IDENTITY_UPDATED_AT,
      expected_approval_state: "absent",
      expected_review_acknowledged_at: null,
      expected_review_binding: null,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.start.kind).toBe("empty");
    }
  });

  it("rejects an empty start that also names a proposal", () => {
    expect(
      parseOnboardingGoalSaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "empty",
        expected_clerk_user_id: "user_1",
        expected_commitment_id: COMMITMENT_ID,
        expected_identity_version_id: IDENTITY_VERSION,
        expected_identity_anchor: IDENTITY,
        expected_identity_updated_at: IDENTITY_UPDATED_AT,
        expected_approval_state: "absent",
      }).ok
    ).toBe(false);
  });

  it("requires the original proposal contents, including intake choices, identity, and approval state", () => {
    const parsed = parseOnboardingGoalSaveStart({
      save_contract: "sob-onboarding-v2",
      start_kind: "existing",
      expected_clerk_user_id: "user_1",
      expected_commitment_id: COMMITMENT_ID,
      expected_title: requested.title,
      expected_behavior_statement: requested.behaviorStatement,
      expected_selected_area_id: requested.selectedAreaId,
      expected_selected_template_id: requested.selectedTemplateId,
      expected_intake_origin: requested.intakeOrigin,
      expected_use_mine_anyway: false,
      expected_identity_version_id: IDENTITY_VERSION,
      expected_identity_anchor: IDENTITY,
      expected_identity_updated_at: IDENTITY_UPDATED_AT,
      expected_approval_state: "null",
      expected_review_acknowledged_at: null,
      expected_review_binding: null,
    });
    expect(parsed.ok).toBe(true);
  });

  it("does not treat an id alone as a valid existing start", () => {
    expect(
      parseOnboardingGoalSaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "existing",
        expected_clerk_user_id: "user_1",
        expected_commitment_id: COMMITMENT_ID,
        expected_identity_version_id: IDENTITY_VERSION,
        expected_identity_anchor: IDENTITY,
        expected_identity_updated_at: IDENTITY_UPDATED_AT,
      }).ok
    ).toBe(false);
  });

  it("requires explicit null acknowledgment rather than a missing approval field", () => {
    expect(
      parseOnboardingGoalSaveStart({
        save_contract: "sob-onboarding-v2",
        start_kind: "existing",
        expected_clerk_user_id: "user_1",
        expected_commitment_id: COMMITMENT_ID,
        expected_title: requested.title,
        expected_behavior_statement: requested.behaviorStatement,
        expected_selected_area_id: requested.selectedAreaId,
        expected_selected_template_id: requested.selectedTemplateId,
        expected_intake_origin: requested.intakeOrigin,
        expected_use_mine_anyway: false,
        expected_identity_version_id: IDENTITY_VERSION,
        expected_identity_anchor: IDENTITY,
        expected_identity_updated_at: IDENTITY_UPDATED_AT,
      }).ok
    ).toBe(false);
  });

  it("accepts a repair start for a missing intake on an otherwise identified proposal", () => {
    const parsed = parseOnboardingGoalSaveStart({
      save_contract: "sob-onboarding-v2",
      start_kind: "repair",
      expected_clerk_user_id: "user_1",
      expected_commitment_id: COMMITMENT_ID,
      expected_title: requested.title,
      expected_behavior_statement: requested.behaviorStatement,
      expected_selected_area_id: null,
      expected_selected_template_id: null,
      expected_intake_origin: null,
      expected_use_mine_anyway: null,
      expected_identity_version_id: IDENTITY_VERSION,
      expected_identity_anchor: IDENTITY,
      expected_identity_updated_at: IDENTITY_UPDATED_AT,
      expected_intake_missing: true,
      expected_coherence_missing: true,
      expected_approval_state: "absent",
      expected_review_acknowledged_at: null,
      expected_review_binding: null,
    });
    expect(parsed.ok).toBe(true);
  });

  it("compares requested facts without using a timestamp", () => {
    expect(onboardingGoalFactsEqual(requested, { ...requested })).toBe(true);
    expect(
      onboardingGoalFactsEqual(requested, { ...requested, selectedAreaId: "relationship" })
    ).toBe(false);
  });

  it("serializes empty and existing starts separately", () => {
    expect(onboardingGoalSaveStartPayload(emptyStart).start_kind).toBe("empty");
    expect(onboardingGoalSaveStartPayload(existingNullAckStart).expected_approval_state).toBe(
      "null"
    );
  });
});

describe("runSobSaveOnboardingCommitment", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("calls the single save function with the authenticated member id", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: false }],
      error: null,
    });
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");
    const result = await runSobSaveOnboardingCommitment({
      clerkUserId: "user_1",
      start: emptyStart,
      requested,
      identityVersionId: IDENTITY_VERSION,
      identityAnchor: IDENTITY,
      coherence,
      bridgeQuestionAsked: null,
      userResponse: null,
      bridgeQuestionOmitted: true,
      userResponseOmitted: true,
    });
    expect(result).toEqual({ ok: true, commitmentId: COMMITMENT_ID, replayed: false });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_commitment",
      expect.objectContaining({
        p_clerk_user_id: "user_1",
        p_start_kind: "empty",
        p_expected_commitment_id: null,
        p_expected_identity_updated_at: IDENTITY_UPDATED_AT,
        p_title: requested.title,
        p_bridge_question_omitted: true,
        p_user_response_omitted: true,
      })
    );
  });

  it("sends a null approval state for a fresh Continue after Identity cleared review", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: false }],
      error: null,
    });
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");
    await runSobSaveOnboardingCommitment({
      clerkUserId: "user_1",
      start: existingNullAckStart,
      requested,
      identityVersionId: IDENTITY_VERSION,
      identityAnchor: IDENTITY,
      coherence,
      bridgeQuestionAsked: null,
      userResponse: null,
      bridgeQuestionOmitted: true,
      userResponseOmitted: true,
    });
    expect(rpcMock).toHaveBeenCalledWith(
      "sob_save_onboarding_commitment",
      expect.objectContaining({
        p_start_kind: "existing",
        p_expected_approval_state: "null",
        p_expected_review_acknowledged_at: null,
      })
    );
  });

  it("maps a stale result to a member conflict without SQL text", async () => {
    rpcMock.mockResolvedValue({
      data: [{ result: "stale", commitment_id: null, replayed: false }],
      error: null,
    });
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");
    const result = await runSobSaveOnboardingCommitment({
      clerkUserId: "user_1",
      start: existingNullAckStart,
      requested: { ...requested, title: "Walk after dinner" },
      identityVersionId: IDENTITY_VERSION,
      identityAnchor: IDENTITY,
      coherence,
      bridgeQuestionAsked: null,
      userResponse: null,
      bridgeQuestionOmitted: true,
      userResponseOmitted: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("stale");
      expect(result.message).not.toMatch(/sql|user_1|22222222/i);
    }
  });

  it("rejects a multirow RPC result and a truthy non-boolean replayed flag", async () => {
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");
    rpcMock.mockResolvedValueOnce({
      data: [
        { result: "ok", commitment_id: COMMITMENT_ID, replayed: false },
        { result: "ok", commitment_id: COMMITMENT_ID, replayed: false },
      ],
      error: null,
    });
    await expect(
      runSobSaveOnboardingCommitment({
        clerkUserId: "user_1",
        start: emptyStart,
        requested,
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: IDENTITY,
        coherence,
        bridgeQuestionAsked: null,
        userResponse: null,
        bridgeQuestionOmitted: true,
        userResponseOmitted: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "error" });

    rpcMock.mockResolvedValueOnce({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: "yes" }],
      error: null,
    });
    await expect(
      runSobSaveOnboardingCommitment({
        clerkUserId: "user_1",
        start: emptyStart,
        requested,
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: IDENTITY,
        coherence,
        bridgeQuestionAsked: null,
        userResponse: null,
        bridgeQuestionOmitted: true,
        userResponseOmitted: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "error" });
  });

  it("maps a returned Supabase error without exposing the raw error", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "42501", message: "permission denied for function sob_save_onboarding_commitment" },
    });
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");
    const result = await runSobSaveOnboardingCommitment({
      clerkUserId: "user_1",
      start: emptyStart,
      requested,
      identityVersionId: IDENTITY_VERSION,
      identityAnchor: IDENTITY,
      coherence,
      bridgeQuestionAsked: null,
      userResponse: null,
      bridgeQuestionOmitted: true,
      userResponseOmitted: true,
    });
    expect(result).toEqual({
      ok: false,
      code: "error",
      message: "Failed to save commitment",
    });
  });

  it("maps deletion, unsafe, and replay results", async () => {
    const { runSobSaveOnboardingCommitment } = await import("./onboarding-save-commitment");

    rpcMock.mockResolvedValueOnce({
      data: [{ result: "account_deletion_blocked", commitment_id: null, replayed: false }],
      error: null,
    });
    await expect(
      runSobSaveOnboardingCommitment({
        clerkUserId: "user_1",
        start: emptyStart,
        requested,
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: IDENTITY,
        coherence,
        bridgeQuestionAsked: null,
        userResponse: null,
        bridgeQuestionOmitted: true,
        userResponseOmitted: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "account_deletion_blocked" });

    rpcMock.mockResolvedValueOnce({
      data: [{ result: "unsafe", commitment_id: null, replayed: false }],
      error: null,
    });
    await expect(
      runSobSaveOnboardingCommitment({
        clerkUserId: "user_1",
        start: emptyStart,
        requested,
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: IDENTITY,
        coherence,
        bridgeQuestionAsked: null,
        userResponse: null,
        bridgeQuestionOmitted: true,
        userResponseOmitted: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "unsafe" });

    rpcMock.mockResolvedValueOnce({
      data: [{ result: "ok", commitment_id: COMMITMENT_ID, replayed: true }],
      error: null,
    });
    await expect(
      runSobSaveOnboardingCommitment({
        clerkUserId: "user_1",
        start: emptyStart,
        requested,
        identityVersionId: IDENTITY_VERSION,
        identityAnchor: IDENTITY,
        coherence,
        bridgeQuestionAsked: null,
        userResponse: null,
        bridgeQuestionOmitted: true,
        userResponseOmitted: true,
      })
    ).resolves.toEqual({ ok: true, commitmentId: COMMITMENT_ID, replayed: true });
  });
});

/*
 * Isolated PostgreSQL verification still required later. Mocks cannot prove:
 * - first save creates one proposal, created event, intake, coherence row, and binding
 * - edited save updates the same id and preserves created_at, started_at, and event id
 * - exact initial retry after a lost response returns the existing id with no timestamp change
 * - fresh Continue with a null acknowledgment establishes a new approval
 * - a stale empty start cannot approve a proposal whose acknowledgment was cleared
 * - omitted bridge answers are preserved, and an edited goal with a stored answer is refused
 * - missing intake or coherence can be repaired only by an explicit save
 * - forced event, intake, or coherence failure rolls back the whole save
 * - two database sessions serialize on v2_lock_member_goal_mutation
 * - PUBLIC, anon, and authenticated cannot execute the function
 */
