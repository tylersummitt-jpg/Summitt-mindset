import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalOperationResult } from "@/lib/v2-goal-operations";

const {
  runGoalOperation,
  clearStaleMock,
  recomputeMock,
  proofInsertMock,
  unsafeMock,
  invalidateMock,
} = vi.hoisted(() => ({
  runGoalOperation: vi.fn(),
  clearStaleMock: vi.fn(),
  recomputeMock: vi.fn(),
  proofInsertMock: vi.fn(),
  unsafeMock: vi.fn(),
  invalidateMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/v2-goal-operations", () => ({
  runGoalOperation,
  goalOperationRecordAccepted: (result: { status: string }) =>
    result.status === "applied" || result.status === "replayed" || result.status === "unchanged",
}));

vi.mock("@/lib/v2-adaptive-contract", () => ({
  clearStaleAdaptiveContractColumns: clearStaleMock,
}));

vi.mock("@/lib/v2-coaching-memory", () => ({
  recomputeV2CoachingMemory: recomputeMock,
}));

vi.mock("@/lib/v2-proof-moment", () => ({
  insertSmsCommitmentChangeProofEvent: proofInsertMock,
}));

vi.mock("@/lib/sms-inbound-safety", () => ({
  isUnsafeSmsGoalCandidateText: unsafeMock,
}));

vi.mock("@/lib/v2-victory-snapshot-invalidation", () => ({
  invalidateVictorySnapshotsAfterCanonicalGoalChange: (...args: unknown[]) =>
    invalidateMock(...args),
}));

import { applyCanonicalGoalChangeWithSeasonMutation } from "@/lib/v2-apply-canonical-goal-change";

const baseCommitment = {
  id: "cmt_1",
  clerk_user_id: "user_1",
  status: "active",
  behavior_statement: "Walk 10 minutes",
  title: "Walk",
  success_criteria: null,
  blocker_capture_expires_at: null,
  blocker_capture_after_event: null,
  adaptive_ask_text: null,
  adaptive_ask_active_from: null,
  adaptive_ask_expires_at: null,
  adaptive_proposal_text: null,
  adaptive_proposal_created_at: null,
  adaptive_proposal_expires_at: null,
  accountability_phase: "active_accountability" as const,
  reactivation_entered_at: null,
  reactivation_last_sent_at: null,
  reactivation_entry_reason_code: null,
  refresh_session: null,
  commitment_refresh_last_prompted_at: null,
  pending_resolution_kind: "commitment_replace",
  pending_resolution_created_at: null,
  pending_resolution_expires_at: null,
  pending_resolution_payload: null,
  updated_at: "2026-01-01T00:00:00.000Z",
  started_at: null,
};

function replaced(statement: string, replay = false): GoalOperationResult {
  const original = {
    commitmentId: "cmt_1",
    behaviorStatement: "Walk 10 minutes",
    previousBehaviorStatement: "Walk 10 minutes",
    goalStatus: "paused",
    updatedAt: "2026-01-01T00:00:01.000Z",
    incomingCommitmentId: "cmt_2",
    incomingBehaviorStatement: statement,
    incomingGoalStatus: "active",
    incomingUpdatedAt: "2026-01-01T00:00:01.000Z",
    appliedAt: "2026-01-01T00:00:01.000Z",
  };
  const current = {
    behaviorStatement: "Walk 10 minutes",
    goalStatus: "paused",
    updatedAt: "2026-01-01T00:00:01.000Z",
    deleted: false,
    incomingBehaviorStatement: statement,
    incomingGoalStatus: "active",
    incomingUpdatedAt: "2026-01-01T00:00:01.000Z",
    incomingDeleted: false,
    activeCount: 1,
  };
  if (replay) {
    return { status: "replayed", outcome: "replayed", operation: "replace", original, current };
  }
  return { status: "applied", outcome: "replaced", operation: "replace", original, current };
}

describe("applyCanonicalGoalChangeWithSeasonMutation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    unsafeMock.mockReturnValue(false);
    clearStaleMock.mockResolvedValue(undefined);
    recomputeMock.mockResolvedValue(undefined);
    proofInsertMock.mockResolvedValue(true);
    invalidateMock.mockResolvedValue({
      ok: true,
      patReadDeleted: 1,
      principlesDeleted: 1,
      seasonSummaryDeleted: 0,
      error: null,
    });
  });

  it("replaces the named goal through the canonical operation and leaves the season alone", async () => {
    runGoalOperation.mockResolvedValue(replaced("Walk 20 minutes"));

    const r = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "Walk 20 minutes",
      seasonMode: "same_season_sync",
      idempotencyKey: "app_goal_change:test-uuid",
      proofMessageSid: "app_goal_change:test-uuid",
      memoryReasonCode: "app_goal_change",
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.seasonTransitionApplied).toBe(false);
      expect(r.oldSeasonId).toBeNull();
      expect(r.newSeasonId).toBeNull();
      expect(r.newCommitmentId).toBe("cmt_2");
      expect(r.oldCommitmentId).toBe("cmt_1");
      expect(r.idempotentReplay).toBe(false);
    }
    expect(runGoalOperation).toHaveBeenCalledWith({
      kind: "replace_with_new",
      clerkUserId: "user_1",
      outgoingCommitmentId: "cmt_1",
      expectedUpdatedAt: baseCommitment.updated_at,
      behaviorStatement: "Walk 20 minutes",
      title: "Walk 20 minutes",
      requestId: "app_goal_change:test-uuid",
    });
    expect(proofInsertMock).toHaveBeenCalledTimes(1);
    expect(invalidateMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      oldCommitmentId: "cmt_1",
      newCommitmentId: "cmt_2",
    });
  });

  it("does not invalidate Victory snapshots when the operation is rejected", async () => {
    runGoalOperation.mockResolvedValue({
      status: "rejected",
      outcome: "conflict_stale",
      operation: "replace",
      current: {
        behaviorStatement: "Walk 10 minutes",
        goalStatus: "active",
        updatedAt: baseCommitment.updated_at,
        deleted: false,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        incomingDeleted: null,
        activeCount: 1,
      },
    });

    const r = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "Walk 20 minutes",
      seasonMode: "new_chapter",
      idempotencyKey: "k-fail",
      proofMessageSid: "k-fail",
      memoryReasonCode: "app_goal_change",
    });

    expect(r).toEqual({ ok: false, code: "stale_commitment" });
    expect(invalidateMock).not.toHaveBeenCalled();
    expect(proofInsertMock).not.toHaveBeenCalled();
    expect(clearStaleMock).not.toHaveBeenCalled();
  });

  it("still returns success when snapshot invalidation fails", async () => {
    runGoalOperation.mockResolvedValue(replaced("Walk 20 minutes"));
    invalidateMock.mockResolvedValue({
      ok: false,
      patReadDeleted: 0,
      principlesDeleted: 0,
      seasonSummaryDeleted: 0,
      error: "pat_read:boom",
    });

    const r = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "Walk 20 minutes",
      seasonMode: "new_chapter",
      idempotencyKey: "k-inv-fail",
      proofMessageSid: "k-inv-fail",
      memoryReasonCode: "app_goal_change",
    });
    expect(r.ok).toBe(true);
    expect(invalidateMock).toHaveBeenCalled();
  });

  it("inserts proof on a fresh replacement", async () => {
    runGoalOperation.mockResolvedValue(replaced("Read 10 pages"));

    await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "Read 10 pages",
      seasonMode: "new_chapter",
      idempotencyKey: "app_goal_change:uuid-2",
      proofMessageSid: "app_goal_change:uuid-2",
      memoryReasonCode: "app_goal_change",
    });

    expect(proofInsertMock).toHaveBeenCalledTimes(1);
    expect(proofInsertMock.mock.calls[0]![0]).toMatchObject({
      commitmentId: "cmt_2",
      kind: "commitment_replaced",
    });
  });

  it("does not insert proof on an idempotent replay", async () => {
    runGoalOperation.mockResolvedValue(replaced("Read 10 pages", true));

    const r = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "Read 10 pages",
      seasonMode: "new_chapter",
      idempotencyKey: "app_goal_change:uuid-3",
      proofMessageSid: "app_goal_change:uuid-3",
      memoryReasonCode: "app_goal_change",
    });

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.idempotentReplay).toBe(true);
    expect(proofInsertMock).not.toHaveBeenCalled();
  });

  it("rejects unsafe goal text before the operation", async () => {
    unsafeMock.mockReturnValue(true);
    const r = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: "user_1",
      commitment: baseCommitment,
      behaviorStatement: "bad",
      seasonMode: "same_season_sync",
      idempotencyKey: "k",
      proofMessageSid: "k",
      memoryReasonCode: "app_goal_change",
    });
    expect(r).toEqual({ ok: false, code: "unsafe_goal_content" });
    expect(runGoalOperation).not.toHaveBeenCalled();
  });

  it("does not call the legacy season mutation", () => {
    const src = readFileSync(join(process.cwd(), "src/lib/v2-apply-canonical-goal-change.ts"), "utf8");
    expect(src).not.toContain("v2_apply_sms_goal_change_with_season_mutation");
    expect(src).not.toContain("v2_apply_guided_commitment_replace_mutation");
    expect(src).toContain("replace_with_new");
    const goalChange = readFileSync(
      join(process.cwd(), "src/app/api/v2/commitment/goal-change/route.ts"),
      "utf8"
    );
    const guided = readFileSync(
      join(process.cwd(), "src/app/api/v2/guided-resolution/commitment/route.ts"),
      "utf8"
    );
    const confirm = readFileSync(
      join(process.cwd(), "src/lib/sol-goal-change-pending-confirm.ts"),
      "utf8"
    );
    for (const file of [goalChange, guided, confirm]) {
      expect(file).toContain("applyCanonicalGoalChangeWithSeasonMutation");
      expect(file).not.toContain("v2_apply_sms_goal_change_with_season_mutation");
    }
  });
});
