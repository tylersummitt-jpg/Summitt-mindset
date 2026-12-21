import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import {
  isOnboardingGoalUuid,
  type OnboardingIdentitySaveStart,
  type OnboardingReviewDisplayFacts,
} from "@/lib/onboarding-review-revision";
import type { ImportantPersonInput } from "@/lib/onboarding-persist-identity";

export type SobSaveOnboardingIdentityResult =
  | {
      ok: true;
      versionId: string;
      identityAnchorText: string;
      replayed: boolean;
      approvalInvalidated: boolean;
    }
  | {
      ok: false;
      code: "stale" | "unsafe" | "account_deletion_blocked" | "invalid" | "error";
      message: string;
    };

export type SobAcknowledgeOnboardingReviewResult =
  | { ok: true; commitmentId: string; replayed: boolean }
  | {
      ok: false;
      code:
        | "stale"
        | "unsafe"
        | "active_goal"
        | "no_identity"
        | "account_deletion_blocked"
        | "invalid"
        | "error";
      message: string;
    };

const IDENTITY_MESSAGES = {
  stale: "This identity changed since the page loaded. Reload My Identity to continue.",
  unsafe: "This identity cannot be changed from onboarding. Reload My Identity or contact support if this continues.",
  account_deletion_blocked: "This account cannot save identity right now.",
  invalid: "Reload My Identity and try again.",
  error: "We couldn’t save this step. Please try again.",
} as const;

const REVIEW_MESSAGES = {
  stale: "This review is out of date. Reload Review your setup to continue.",
  unsafe: "Review cannot approve this setup. Reload My Current Goal or contact support if this continues.",
  active_goal: "Your commitment is already active. Continue to the final step to finish onboarding.",
  no_identity: "Save your identity before reviewing.",
  account_deletion_blocked: "This account cannot save review right now.",
  invalid: "Reload Review your setup and try again.",
  error: "Failed to save review.",
} as const;

function readSingleRpcRow(data: unknown): Record<string, unknown> | null {
  if (!Array.isArray(data) || data.length !== 1) return null;
  const row = data[0];
  if (!row || typeof row !== "object") return null;
  return row as Record<string, unknown>;
}

export async function runSobSaveOnboardingIdentity(input: {
  clerkUserId: string;
  start: OnboardingIdentitySaveStart;
  preferredName: string;
  identityAnchorText: string;
  ingredientIds: string[];
  otherText: string | null;
  intakeOrigin: "user_written" | "generated" | "template";
  useMineAnyway: boolean;
  clarityScore: number | null;
  importantPeople: ImportantPersonInput[];
  responsibility: string | null;
  replaceImportantPeople: boolean;
}): Promise<SobSaveOnboardingIdentityResult> {
  const start = input.start;
  const { data, error } = await supabaseServer.rpc("sob_save_onboarding_identity", {
    p_clerk_user_id: input.clerkUserId,
    p_start_kind: start.kind,
    p_expected_version_id: start.kind === "existing" ? start.versionId : null,
    p_expected_preferred_name: start.kind === "existing" ? start.preferredName : null,
    p_expected_identity_anchor: start.kind === "existing" ? start.identityAnchor : null,
    p_expected_identity_updated_at: start.kind === "existing" ? start.identityUpdatedAt : null,
    p_expected_ingredient_ids: start.kind === "existing" ? start.ingredientIds : [],
    p_expected_other_text: start.kind === "existing" ? start.otherText : null,
    p_expected_intake_origin: start.kind === "existing" ? start.intakeOrigin : null,
    p_expected_use_mine_anyway: start.kind === "existing" ? start.useMineAnyway : null,
    p_expected_important_people: start.importantPeople,
    p_expected_responsibility: start.kind === "existing" ? start.responsibility : null,
    p_preferred_name: input.preferredName,
    p_identity_anchor: input.identityAnchorText,
    p_ingredient_ids: input.ingredientIds,
    p_other_text: input.otherText,
    p_intake_origin: input.intakeOrigin,
    p_use_mine_anyway: input.useMineAnyway,
    p_clarity_score: input.clarityScore,
    p_important_people: input.importantPeople,
    p_responsibility: input.responsibility,
    p_replace_important_people: input.replaceImportantPeople,
  });

  if (error) {
    console.error("[onboarding-save-identity] RPC failed", {
      code: error.code ?? "unknown",
    });
    return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
  }

  const row = readSingleRpcRow(data);
  if (!row || typeof row.result !== "string") {
    return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
  }

  if (row.result === "ok") {
    if (
      typeof row.version_id !== "string" ||
      !isOnboardingGoalUuid(row.version_id) ||
      typeof row.identity_anchor_text !== "string" ||
      row.identity_anchor_text.trim().length === 0 ||
      typeof row.replayed !== "boolean" ||
      typeof row.approval_invalidated !== "boolean"
    ) {
      return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
    }
    if (input.start.kind === "existing" && row.version_id !== input.start.versionId) {
      return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
    }
    if (row.identity_anchor_text !== input.identityAnchorText) {
      return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
    }
    return {
      ok: true,
      versionId: row.version_id,
      identityAnchorText: row.identity_anchor_text,
      replayed: row.replayed,
      approvalInvalidated: row.approval_invalidated,
    };
  }

  if (
    row.result === "stale" ||
    row.result === "unsafe" ||
    row.result === "account_deletion_blocked" ||
    row.result === "invalid"
  ) {
    return { ok: false, code: row.result, message: IDENTITY_MESSAGES[row.result] };
  }

  return { ok: false, code: "error", message: IDENTITY_MESSAGES.error };
}

export async function runSobAcknowledgeOnboardingReview(input: {
  clerkUserId: string;
  facts: OnboardingReviewDisplayFacts;
}): Promise<SobAcknowledgeOnboardingReviewResult> {
  const facts = input.facts;
  const { data, error } = await supabaseServer.rpc("sob_acknowledge_onboarding_review", {
    p_clerk_user_id: input.clerkUserId,
    p_expected_commitment_id: facts.commitmentId,
    p_expected_identity_version_id: facts.identityVersionId,
    p_expected_identity_anchor: facts.identityAnchor,
    p_expected_identity_updated_at: facts.identityUpdatedAt,
    p_expected_title: facts.title,
    p_expected_behavior_statement: facts.behaviorStatement,
    p_expected_selected_area_id: facts.selectedAreaId,
    p_expected_selected_template_id: facts.selectedTemplateId,
    p_expected_intake_origin: facts.intakeOrigin,
    p_expected_use_mine_anyway: facts.useMineAnyway,
    p_expected_approval_state: facts.approvalState,
    p_expected_review_acknowledged_at: facts.reviewAcknowledgedAt,
    p_expected_review_binding: facts.reviewBinding,
  });

  if (error) {
    console.error("[onboarding-acknowledge-review] RPC failed", {
      code: error.code ?? "unknown",
    });
    return { ok: false, code: "error", message: REVIEW_MESSAGES.error };
  }

  const row = readSingleRpcRow(data);
  if (!row || typeof row.result !== "string") {
    return { ok: false, code: "error", message: REVIEW_MESSAGES.error };
  }

  if (row.result === "ok") {
    if (
      typeof row.commitment_id !== "string" ||
      !isOnboardingGoalUuid(row.commitment_id) ||
      row.commitment_id !== facts.commitmentId ||
      typeof row.replayed !== "boolean"
    ) {
      return { ok: false, code: "error", message: REVIEW_MESSAGES.error };
    }
    return {
      ok: true,
      commitmentId: row.commitment_id,
      replayed: row.replayed,
    };
  }

  if (
    row.result === "stale" ||
    row.result === "unsafe" ||
    row.result === "active_goal" ||
    row.result === "no_identity" ||
    row.result === "account_deletion_blocked" ||
    row.result === "invalid"
  ) {
    return { ok: false, code: row.result, message: REVIEW_MESSAGES[row.result] };
  }

  return { ok: false, code: "error", message: REVIEW_MESSAGES.error };
}
