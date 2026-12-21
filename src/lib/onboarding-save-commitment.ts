import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import type { CoherenceResult } from "@/lib/onboarding-coherence";
import type {
  OnboardingGoalRequestedFacts,
  OnboardingGoalSaveStart,
} from "@/lib/onboarding-review-revision";
import { isOnboardingGoalUuid } from "@/lib/onboarding-review-revision";

export type SobSaveOnboardingCommitmentResult =
  | { ok: true; commitmentId: string; replayed: boolean }
  | {
      ok: false;
      code:
        | "conflict"
        | "stale"
        | "unsafe"
        | "active_goal"
        | "no_identity"
        | "account_deletion_blocked"
        | "invalid"
        | "error";
      message: string;
    };

type SobSaveOnboardingCommitmentRow = {
  result?: string | null;
  commitment_id?: string | null;
  replayed?: boolean | null;
};

const MEMBER_MESSAGES = {
  conflict: "This goal changed since the page loaded. Your newer saved goal was kept. Reload My Current Goal to continue.",
  stale: "This goal changed since the page loaded. Your newer saved goal was kept. Reload My Current Goal to continue.",
  unsafe: "This goal cannot be changed from onboarding. Reload My Current Goal or contact support if this continues.",
  active_goal:
    "Your commitment is already active. Continue to the final step to finish onboarding.",
  no_identity: "Save your identity before choosing a goal.",
  account_deletion_blocked: "This account cannot save a goal right now.",
  invalid: "Reload My Current Goal and try again.",
  error: "Failed to save commitment",
} as const;

function readSingleRpcRow(data: unknown): SobSaveOnboardingCommitmentRow | null {
  if (!Array.isArray(data) || data.length !== 1) return null;
  const row = data[0];
  if (!row || typeof row !== "object") return null;
  return row as SobSaveOnboardingCommitmentRow;
}

export async function runSobSaveOnboardingCommitment(input: {
  clerkUserId: string;
  start: OnboardingGoalSaveStart;
  requested: OnboardingGoalRequestedFacts;
  identityVersionId: string;
  identityAnchor: string;
  coherence: CoherenceResult;
  bridgeQuestionAsked: string | null;
  userResponse: string | null;
  bridgeQuestionOmitted: boolean;
  userResponseOmitted: boolean;
}): Promise<SobSaveOnboardingCommitmentResult> {
  const start = input.start;
  const { data, error } = await supabaseServer.rpc("sob_save_onboarding_commitment", {
    p_clerk_user_id: input.clerkUserId,
    p_start_kind: start.kind,
    p_expected_commitment_id:
      start.kind === "existing" || start.kind === "repair" ? start.commitmentId : null,
    p_expected_title:
      start.kind === "existing" || start.kind === "repair" ? start.title : null,
    p_expected_behavior_statement:
      start.kind === "existing" || start.kind === "repair" ? start.behaviorStatement : null,
    p_expected_selected_area_id:
      start.kind === "existing"
        ? start.selectedAreaId
        : start.kind === "repair"
          ? start.selectedAreaId
          : null,
    p_expected_selected_template_id:
      start.kind === "existing" || start.kind === "repair" ? start.selectedTemplateId : null,
    p_expected_intake_origin:
      start.kind === "existing"
        ? start.intakeOrigin
        : start.kind === "repair"
          ? start.intakeOrigin
          : null,
    p_expected_use_mine_anyway:
      start.kind === "existing"
        ? start.useMineAnyway
        : start.kind === "repair"
          ? start.useMineAnyway
          : null,
    p_expected_identity_version_id: start.identityVersionId,
    p_expected_identity_anchor: start.identityAnchor,
    p_expected_identity_updated_at: start.identityUpdatedAt,
    p_expected_approval_state: start.approvalState,
    p_expected_review_acknowledged_at:
      start.kind === "empty" ? null : start.reviewAcknowledgedAt,
    p_expected_review_binding: start.kind === "empty" ? null : start.reviewBinding,
    p_expected_intake_missing: start.kind === "repair" ? start.intakeMissing : false,
    p_expected_coherence_missing: start.kind === "repair" ? start.coherenceMissing : false,
    p_title: input.requested.title,
    p_behavior_statement: input.requested.behaviorStatement,
    p_selected_area_id: input.requested.selectedAreaId,
    p_selected_template_id: input.requested.selectedTemplateId,
    p_intake_origin: input.requested.intakeOrigin,
    p_use_mine_anyway: input.requested.useMineAnyway,
    p_identity_version_id: input.identityVersionId,
    p_identity_anchor: input.identityAnchor,
    p_checkability_score: input.coherence.checkabilityScore,
    p_coherence_status: input.coherence.coherenceStatus,
    p_sms_suitability: input.coherence.smsSuitability,
    p_direct_connection_likely: input.coherence.directConnectionLikely,
    p_supporting_connection_likely: input.coherence.supportingConnectionLikely,
    p_confidence: input.coherence.confidence,
    p_bridge_question_asked: input.bridgeQuestionAsked,
    p_user_response: input.userResponse,
    p_bridge_question_omitted: input.bridgeQuestionOmitted,
    p_user_response_omitted: input.userResponseOmitted,
    p_coach_pat_note_generated: input.coherence.coachPatNoteGenerated,
    p_coach_pat_note_text: input.coherence.coachPatNoteText,
  });

  if (error) {
    console.error("[onboarding-save-commitment] RPC failed", {
      code: error.code ?? "unknown",
    });
    return { ok: false, code: "error", message: MEMBER_MESSAGES.error };
  }

  const row = readSingleRpcRow(data);
  if (!row || typeof row.result !== "string") {
    return { ok: false, code: "error", message: MEMBER_MESSAGES.error };
  }

  if (row.result === "ok") {
    if (
      typeof row.commitment_id !== "string" ||
      !isOnboardingGoalUuid(row.commitment_id) ||
      typeof row.replayed !== "boolean"
    ) {
      return { ok: false, code: "error", message: MEMBER_MESSAGES.error };
    }
    if (
      (start.kind === "existing" || start.kind === "repair") &&
      row.commitment_id !== start.commitmentId
    ) {
      return { ok: false, code: "error", message: MEMBER_MESSAGES.error };
    }
    return {
      ok: true,
      commitmentId: row.commitment_id,
      replayed: row.replayed,
    };
  }

  if (row.result === "conflict" || row.result === "stale") {
    return { ok: false, code: row.result, message: MEMBER_MESSAGES[row.result] };
  }
  if (row.result === "unsafe") {
    return { ok: false, code: "unsafe", message: MEMBER_MESSAGES.unsafe };
  }
  if (row.result === "active_goal") {
    return { ok: false, code: "active_goal", message: MEMBER_MESSAGES.active_goal };
  }
  if (row.result === "no_identity") {
    return { ok: false, code: "no_identity", message: MEMBER_MESSAGES.no_identity };
  }
  if (row.result === "account_deletion_blocked") {
    return {
      ok: false,
      code: "account_deletion_blocked",
      message: MEMBER_MESSAGES.account_deletion_blocked,
    };
  }
  if (row.result === "invalid") {
    return { ok: false, code: "invalid", message: MEMBER_MESSAGES.invalid };
  }

  return { ok: false, code: "error", message: MEMBER_MESSAGES.error };
}
