import "server-only";

import { clearStaleAdaptiveContractColumns } from "@/lib/v2-adaptive-contract";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import {
  normalizeIntakeWhitespace,
  V2_COMMITMENT_INTAKE_TITLE_MAX,
} from "@/lib/v2-commitment-intake-validation";
import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import { insertSmsCommitmentChangeProofEvent } from "@/lib/v2-proof-moment";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import type { SmsGoalSeasonMutationResult } from "@/lib/v2-sms-goal-season-mutation";
import type { SmsSeasonMode } from "@/lib/v2-sms-season-mode";
import {
  goalOperationRecordAccepted,
  runGoalOperation,
  type GoalOperationResult,
  type RejectedGoalOutcome,
} from "@/lib/v2-goal-operations";
import { invalidateVictorySnapshotsAfterCanonicalGoalChange } from "@/lib/v2-victory-snapshot-invalidation";

export type ApplyCanonicalGoalChangeArgs = {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow;
  behaviorStatement: string;
  seasonMode: SmsSeasonMode;
  /** Stored as the goal-operation request id. A repeat of this id replays; it does not create another goal. */
  idempotencyKey: string;
  /** Used for commitment_replaced proof row idempotency (v2_sms_commitment_change_proof:...). */
  proofMessageSid: string;
  memoryReasonCode: string;
  memoryReasonCodeIdempotentReplay?: string;
  cadenceKind?: "daily" | "non_daily" | null;
};

export type ApplyCanonicalGoalChangeResult =
  | SmsGoalSeasonMutationResult
  | { ok: false; code: string };

/**
 * Confirmed replacement of one named goal.
 * Pauses that goal and activates the new statement through v2_apply_goal_operation.
 * Does not close or create an accountability season. seasonMode is accepted and ignored.
 */
export async function applyCanonicalGoalChangeWithSeasonMutation(
  args: ApplyCanonicalGoalChangeArgs
): Promise<ApplyCanonicalGoalChangeResult> {
  if (isUnsafeSmsGoalCandidateText(args.behaviorStatement)) {
    return { ok: false, code: "unsafe_goal_content" };
  }
  void args.seasonMode;
  const expectedUpdatedAt = args.commitment.updated_at;
  if (!expectedUpdatedAt) return { ok: false, code: "invalid_input" };

  const applied = await runGoalOperation({
    kind: "replace_with_new",
    clerkUserId: args.clerkUserId,
    outgoingCommitmentId: args.commitment.id,
    expectedUpdatedAt,
    behaviorStatement: args.behaviorStatement,
    title: titleFor(args.behaviorStatement),
    requestId: args.idempotencyKey,
    ...(args.cadenceKind === "daily" || args.cadenceKind === "non_daily"
      ? { cadenceKind: args.cadenceKind }
      : {}),
  });

  if (!goalOperationRecordAccepted(applied)) {
    return { ok: false, code: rejectedCode(applied) };
  }
  const newCommitmentId = applied.original.incomingCommitmentId;
  if (!newCommitmentId) return { ok: false, code: "invalid_database_response" };

  const replay = applied.status === "replayed";
  const mapped: SmsGoalSeasonMutationResult = {
    ok: true,
    rpcResult: replay ? "already_applied" : "applied",
    seasonMode: "new_chapter",
    commitmentReplaceApplied: true,
    oldCommitmentId: applied.original.commitmentId,
    newCommitmentId,
    seasonTransitionApplied: false,
    seasonTransitionAction: null,
    oldSeasonId: null,
    newSeasonId: null,
    oldSeasonName: null,
    newSeasonName: null,
    sameSeasonGoalSnapshotSynced: false,
    idempotentReplay: replay,
    warningCode: null,
  };

  await clearStaleAdaptiveContractColumns(newCommitmentId);
  await recomputeV2CoachingMemory(newCommitmentId, {
    reasonCode: replay
      ? (args.memoryReasonCodeIdempotentReplay ?? `${args.memoryReasonCode}_raced_winner`)
      : args.memoryReasonCode,
  });

  if (!replay) {
    await insertSmsCommitmentChangeProofEvent({
      commitmentId: newCommitmentId,
      clerkUserId: args.clerkUserId,
      messageSid: args.proofMessageSid,
      messagePreview: args.behaviorStatement,
      kind: "commitment_replaced",
    });
  }

  try {
    const inv = await invalidateVictorySnapshotsAfterCanonicalGoalChange({
      clerkUserId: args.clerkUserId,
      oldCommitmentId: mapped.oldCommitmentId,
      newCommitmentId,
    });
    if (!inv.ok) {
      console.error("[v2-apply-canonical-goal-change] victory snapshot invalidation failed", {
        clerk_user_id: args.clerkUserId,
        old_commitment_id: mapped.oldCommitmentId,
        new_commitment_id: newCommitmentId,
        error: inv.error,
      });
    }
  } catch (e) {
    console.error("[v2-apply-canonical-goal-change] victory snapshot invalidation threw", {
      clerk_user_id: args.clerkUserId,
      old_commitment_id: mapped.oldCommitmentId,
      new_commitment_id: newCommitmentId,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  return mapped;
}

function titleFor(statement: string): string {
  const normalized = normalizeIntakeWhitespace(statement);
  if (normalized.length <= V2_COMMITMENT_INTAKE_TITLE_MAX) return normalized;
  return normalized.slice(0, V2_COMMITMENT_INTAKE_TITLE_MAX).trim();
}

function rejectedCode(result: GoalOperationResult): string {
  if (result.status === "failed") return result.error;
  if (result.status === "invalid_response") return result.error;
  if (result.status !== "rejected") return "invalid_database_response";
  return staleName(result.outcome);
}

function staleName(outcome: RejectedGoalOutcome): string {
  if (outcome === "conflict_stale") return "stale_commitment";
  return outcome;
}
