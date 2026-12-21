/**
 * Centralized SoB onboarding gate status (no needs_why, no life_desires).
 */

import { MEMBER_APP_HOME_PATH } from "@/lib/member-app-home-path";
import { supabaseServer } from "@/lib/supabase-server";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import { hasValidSmsConsent, type ClerkSmsMetadata } from "@/lib/onboarding-sms-consent";
import { onboardingReviewBindingMatches } from "@/lib/onboarding-persist-commitment";
import {
  normalizeOnboardingGoalText,
  preserveExactTimestamp,
} from "@/lib/onboarding-review-revision";
import { readFinishSetupReceipt } from "@/lib/onboarding-finish-setup-receipt";
import { readFinishSetupMembership } from "@/lib/onboarding-finish-setup-membership";
import { evaluateEntitlementRestorationForAccountDeletion } from "@/lib/account-deletion/deletion-guards";

export { MEMBER_APP_HOME_PATH };

export type OnboardingSobStatus =
  | "needs_subscription"
  | "complete"
  | "needs_identity"
  | "needs_current_goal"
  | "needs_review"
  | "needs_sms"
  | "needs_complete"
  | "inconsistent_state";

export type OnboardingSobGateResult = {
  status: OnboardingSobStatus;
  redirectTo: string | null;
};

export type OnboardingVisitStatus =
  | OnboardingSobStatus
  | "needs_resume"
  | "setup_unreadable"
  | "welcome_ready"
  | "historical_complete"
  | "recheck_help";

export type OnboardingReviewedSubmitFacts = {
  identityVersionId: string;
  identityUpdatedAt: string;
  commitmentId: string;
  reviewAcknowledgedAt: string;
  reviewBinding: string;
};

export type OnboardingVisitDecision = {
  status: OnboardingVisitStatus;
  redirectTo: string | null;
  reviewed: OnboardingReviewedSubmitFacts | null;
};

/** Step order for skip-ahead prevention (backward navigation allowed). */
export const ONBOARDING_PATH_RANK: Record<string, number> = {
  "/onboarding": 0,
  "/onboarding/identity": 1,
  "/onboarding/commitment": 2,
  "/onboarding/review": 3,
  "/onboarding/sms": 4,
  "/onboarding/complete": 5,
};

const STATUS_MAX_ACCESSIBLE_RANK: Record<OnboardingSobStatus, number> = {
  needs_subscription: -1,
  complete: 99,
  needs_identity: 1,
  needs_current_goal: 2,
  needs_review: 3,
  needs_sms: 4,
  needs_complete: 5,
  inconsistent_state: 0,
};

export async function getOnboardingSobStatus(
  clerkUserId: string,
  md: ClerkSmsMetadata
): Promise<OnboardingSobGateResult> {
  if (!isSubscribedFromPublicMetadata(md)) {
    return { status: "needs_subscription", redirectTo: "/subscribe?from=onboarding" };
  }

  if (md?.onboardingCompleted === true) {
    return { status: "complete", redirectTo: MEMBER_APP_HOME_PATH };
  }

  const { data: profile, error: profileError } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name, identity_anchor_text, active_identity_version_id")
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();

  if (profileError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding" };
  }

  const hasPreferred =
    typeof profile?.preferred_name === "string" &&
    profile.preferred_name.trim().length > 0;
  const hasAnchor =
    typeof profile?.identity_anchor_text === "string" &&
    profile.identity_anchor_text.trim().length > 0;
  const hasVersion = Boolean(profile?.active_identity_version_id);

  if (!profile || !hasPreferred || !hasAnchor || !hasVersion) {
    return { status: "needs_identity", redirectTo: "/onboarding/identity" };
  }

  const { data: identityVersion, error: identityError } = await supabaseServer
    .from("user_identity_version")
    .select("id, clerk_user_id, identity_anchor_text, is_active, updated_at")
    .eq("id", profile.active_identity_version_id)
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();

  if (identityError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding" };
  }

  const versionAnchor =
    typeof identityVersion?.identity_anchor_text === "string"
      ? identityVersion.identity_anchor_text
      : "";
  if (
    !identityVersion?.id ||
    identityVersion.clerk_user_id !== clerkUserId ||
    identityVersion.is_active !== true ||
    identityVersion.id !== profile.active_identity_version_id ||
    !preserveExactTimestamp(identityVersion.updated_at) ||
    !normalizeOnboardingGoalText(versionAnchor) ||
    normalizeOnboardingGoalText(profile.identity_anchor_text) !==
      normalizeOnboardingGoalText(versionAnchor)
  ) {
    return { status: "inconsistent_state", redirectTo: "/onboarding" };
  }

  const { data: proposedRows, error: proposedError } = await supabaseServer
    .from("v2_commitment")
    .select("id, title, behavior_statement")
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "proposed")
    .is("member_deleted_at", null);

  if (proposedError || !Array.isArray(proposedRows) || proposedRows.length > 1) {
    return { status: "inconsistent_state", redirectTo: "/onboarding" };
  }

  const proposed = proposedRows[0] ?? null;

  const { data: active, error: activeError } = await supabaseServer
    .from("v2_commitment")
    .select("id")
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "active")
    .maybeSingle();

  if (activeError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding" };
  }

  if (!proposed?.id && !active?.id) {
    return { status: "needs_current_goal", redirectTo: "/onboarding/commitment" };
  }

  if (proposed?.id && !active?.id) {
    const { data: intake, error: intakeError } = await supabaseServer
      .from("v2_commitment_intake")
      .select(
        "review_acknowledged_at, review_binding, selected_area_id, selected_template_id, intake_origin, use_mine_anyway, identity_version_id, clerk_user_id"
      )
      .eq("commitment_id", proposed.id)
      .maybeSingle();

    if (intakeError) {
      return { status: "inconsistent_state", redirectTo: "/onboarding" };
    }

    const { data: coherence, error: coherenceError } = await supabaseServer
      .from("goal_coherence_log")
      .select("commitment_id, clerk_user_id, identity_version_id")
      .eq("commitment_id", proposed.id)
      .maybeSingle();

    if (coherenceError) {
      return { status: "inconsistent_state", redirectTo: "/onboarding" };
    }

    if (
      (intake && intake.clerk_user_id !== clerkUserId) ||
      (coherence && coherence.clerk_user_id !== clerkUserId)
    ) {
      return { status: "inconsistent_state", redirectTo: "/onboarding" };
    }

    if (!intake || !coherence) {
      return { status: "needs_current_goal", redirectTo: "/onboarding/commitment" };
    }

    if (typeof intake.use_mine_anyway !== "boolean") {
      return { status: "inconsistent_state", redirectTo: "/onboarding" };
    }

    const identityAnchor = versionAnchor;
    const identityVersionId = identityVersion.id;
    const approved = onboardingReviewBindingMatches({
      clerkUserId,
      identityVersionId,
      identityAnchor,
      commitmentId: proposed.id,
      title: typeof proposed.title === "string" ? proposed.title : "",
      behaviorStatement:
        typeof proposed.behavior_statement === "string" ? proposed.behavior_statement : "",
      selectedAreaId: typeof intake.selected_area_id === "string" ? intake.selected_area_id : "",
      selectedTemplateId:
        typeof intake.selected_template_id === "string" ? intake.selected_template_id : null,
      intakeOrigin: typeof intake.intake_origin === "string" ? intake.intake_origin : "",
      useMineAnyway: intake.use_mine_anyway,
      reviewAcknowledgedAt: intake.review_acknowledged_at,
      reviewBinding: intake.review_binding,
    });

    if (!approved) {
      return { status: "needs_review", redirectTo: "/onboarding/review" };
    }
  }

  if (!hasValidSmsConsent(md)) {
    return { status: "needs_sms", redirectTo: "/onboarding/sms" };
  }

  if (active?.id || proposed?.id) {
    return { status: "needs_complete", redirectTo: "/onboarding/complete" };
  }

  return { status: "inconsistent_state", redirectTo: "/onboarding" };
}

async function currentAccessAllowsSetup(clerkUserId: string): Promise<"granted" | "denied" | "unreadable"> {
  const deletion = await evaluateEntitlementRestorationForAccountDeletion(clerkUserId);
  if (deletion.decision === "blocked_due_to_deletion") return "denied";
  if (deletion.decision !== "allowed") return "unreadable";
  const membership = await readFinishSetupMembership(clerkUserId);
  if (membership.status === "granted") return "granted";
  if (membership.status === "unresolved") return "unreadable";
  return "denied";
}

async function readIncompleteVisitProgress(
  clerkUserId: string
): Promise<OnboardingVisitDecision> {
  const { data: profile, error: profileError } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name, identity_anchor_text, active_identity_version_id")
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();

  if (profileError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const hasPreferred =
    typeof profile?.preferred_name === "string" &&
    profile.preferred_name.trim().length > 0;
  const hasAnchor =
    typeof profile?.identity_anchor_text === "string" &&
    profile.identity_anchor_text.trim().length > 0;
  const hasVersion = Boolean(profile?.active_identity_version_id);

  if (!profile || !hasPreferred || !hasAnchor || !hasVersion) {
    return { status: "needs_identity", redirectTo: "/onboarding/identity", reviewed: null };
  }

  const { data: identityVersion, error: identityError } = await supabaseServer
    .from("user_identity_version")
    .select("id, clerk_user_id, identity_anchor_text, is_active, updated_at")
    .eq("id", profile.active_identity_version_id)
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();

  if (identityError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const identityUpdatedAt = preserveExactTimestamp(identityVersion?.updated_at);
  const versionAnchor =
    typeof identityVersion?.identity_anchor_text === "string"
      ? identityVersion.identity_anchor_text
      : "";
  if (
    !identityVersion?.id ||
    identityVersion.clerk_user_id !== clerkUserId ||
    identityVersion.is_active !== true ||
    identityVersion.id !== profile.active_identity_version_id ||
    !identityUpdatedAt ||
    !normalizeOnboardingGoalText(versionAnchor) ||
    normalizeOnboardingGoalText(profile.identity_anchor_text) !==
      normalizeOnboardingGoalText(versionAnchor)
  ) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const { data: proposedRows, error: proposedError } = await supabaseServer
    .from("v2_commitment")
    .select("id, title, behavior_statement")
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "proposed")
    .is("member_deleted_at", null);

  if (proposedError || !Array.isArray(proposedRows) || proposedRows.length > 1) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const proposed = proposedRows[0] ?? null;

  const { data: activeRows, error: activeError } = await supabaseServer
    .from("v2_commitment")
    .select("id")
    .eq("clerk_user_id", clerkUserId)
    .eq("status", "active")
    .is("member_deleted_at", null);

  if (activeError || !Array.isArray(activeRows) || activeRows.length > 1) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const active = activeRows[0] ?? null;

  if (!proposed?.id && !active?.id) {
    return { status: "needs_current_goal", redirectTo: "/onboarding/commitment", reviewed: null };
  }

  if (active?.id) {
    return { status: "recheck_help", redirectTo: "/onboarding/sms", reviewed: null };
  }

  const { data: intake, error: intakeError } = await supabaseServer
    .from("v2_commitment_intake")
    .select(
      "review_acknowledged_at, review_binding, selected_area_id, selected_template_id, intake_origin, use_mine_anyway, identity_version_id, clerk_user_id"
    )
    .eq("commitment_id", proposed.id)
    .maybeSingle();

  if (intakeError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  const { data: coherence, error: coherenceError } = await supabaseServer
    .from("goal_coherence_log")
    .select("commitment_id, clerk_user_id, identity_version_id")
    .eq("commitment_id", proposed.id)
    .maybeSingle();

  if (coherenceError) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  if (
    (intake && intake.clerk_user_id !== clerkUserId) ||
    (coherence && coherence.clerk_user_id !== clerkUserId)
  ) {
    return { status: "inconsistent_state", redirectTo: "/onboarding", reviewed: null };
  }

  if (!intake || !coherence) {
    return { status: "needs_current_goal", redirectTo: "/onboarding/commitment", reviewed: null };
  }

  if (
    typeof intake.use_mine_anyway !== "boolean" ||
    intake.identity_version_id !== identityVersion.id ||
    coherence.identity_version_id !== identityVersion.id
  ) {
    return { status: "needs_current_goal", redirectTo: "/onboarding/commitment", reviewed: null };
  }

  const reviewAcknowledgedAt = preserveExactTimestamp(intake.review_acknowledged_at);
  const reviewBinding =
    typeof intake.review_binding === "string" ? intake.review_binding.trim() : "";
  const approved = onboardingReviewBindingMatches({
    clerkUserId,
    identityVersionId: identityVersion.id,
    identityAnchor: versionAnchor,
    commitmentId: proposed.id,
    title: typeof proposed.title === "string" ? proposed.title : "",
    behaviorStatement:
      typeof proposed.behavior_statement === "string" ? proposed.behavior_statement : "",
    selectedAreaId: typeof intake.selected_area_id === "string" ? intake.selected_area_id : "",
    selectedTemplateId:
      typeof intake.selected_template_id === "string" ? intake.selected_template_id : null,
    intakeOrigin: typeof intake.intake_origin === "string" ? intake.intake_origin : "",
    useMineAnyway: intake.use_mine_anyway,
    reviewAcknowledgedAt: intake.review_acknowledged_at,
    reviewBinding: intake.review_binding,
  });

  if (!approved || !reviewAcknowledgedAt || !/^[0-9a-f]{64}$/.test(reviewBinding)) {
    return { status: "needs_review", redirectTo: "/onboarding/review", reviewed: null };
  }

  return {
    status: "needs_sms",
    redirectTo: "/onboarding/sms",
    reviewed: {
      identityVersionId: identityVersion.id,
      identityUpdatedAt,
      commitmentId: proposed.id,
      reviewAcknowledgedAt,
      reviewBinding,
    },
  };
}

export async function getOnboardingVisitDecision(
  clerkUserId: string,
  md: ClerkSmsMetadata
): Promise<OnboardingVisitDecision> {
  if (!isSubscribedFromPublicMetadata(md)) {
    return { status: "needs_subscription", redirectTo: "/subscribe?from=onboarding", reviewed: null };
  }

  const receipt = await readFinishSetupReceipt(clerkUserId);
  if (receipt.state === "unreadable") {
    return { status: "setup_unreadable", redirectTo: "/onboarding/sms", reviewed: null };
  }
  if (receipt.state === "pending") {
    return { status: "needs_resume", redirectTo: "/onboarding/sms", reviewed: null };
  }
  if (receipt.state === "verified") {
    const access = await currentAccessAllowsSetup(clerkUserId);
    if (access !== "granted" || md?.onboardingCompleted !== true) {
      return { status: "recheck_help", redirectTo: "/onboarding/sms", reviewed: null };
    }
    return { status: "welcome_ready", redirectTo: "/onboarding/complete", reviewed: null };
  }

  if (receipt.state !== "absent") {
    return { status: "setup_unreadable", redirectTo: "/onboarding/sms", reviewed: null };
  }

  if (md?.onboardingCompleted === true) {
    return { status: "historical_complete", redirectTo: MEMBER_APP_HOME_PATH, reviewed: null };
  }

  try {
    const deletion = await evaluateEntitlementRestorationForAccountDeletion(clerkUserId);
    if (deletion.decision === "blocked_due_to_deletion") {
      return { status: "recheck_help", redirectTo: "/onboarding/sms", reviewed: null };
    }
    if (deletion.decision !== "allowed") {
      return { status: "setup_unreadable", redirectTo: "/onboarding/sms", reviewed: null };
    }
  } catch {
    return { status: "setup_unreadable", redirectTo: "/onboarding/sms", reviewed: null };
  }

  return readIncompleteVisitProgress(clerkUserId);
}

function visitRedirectForPath(
  decision: OnboardingVisitDecision,
  currentPath: string
): string | null {
  if (decision.status === "needs_subscription") {
    return decision.redirectTo;
  }

  if (decision.status === "setup_unreadable" || decision.status === "needs_resume" || decision.status === "recheck_help") {
    return currentPath === "/onboarding/sms" ? null : "/onboarding/sms";
  }

  if (decision.status === "welcome_ready") {
    if (currentPath === "/onboarding/complete" || currentPath === "/onboarding/sms") return null;
    return "/onboarding/complete";
  }

  if (decision.status === "historical_complete") {
    return currentPath === "/onboarding/sms" ? null : MEMBER_APP_HOME_PATH;
  }

  const required = decision.redirectTo;
  if (!required) return null;

  if (decision.status === "inconsistent_state") {
    return currentPath === "/onboarding" || currentPath === "/onboarding/sms" ? null : "/onboarding/sms";
  }

  if (currentPath === "/onboarding" && decision.status !== "needs_identity") {
    return required === "/onboarding" ? null : required;
  }

  const currentRank = ONBOARDING_PATH_RANK[currentPath] ?? -1;
  const maxRank =
    decision.status === "needs_sms" || decision.status === "needs_review" ||
    decision.status === "needs_identity" || decision.status === "needs_current_goal"
      ? STATUS_MAX_ACCESSIBLE_RANK[decision.status]
      : 0;

  if (decision.status === "needs_sms" && (currentPath === "/onboarding/complete" || currentPath === "/onboarding/review")) {
    return "/onboarding/sms";
  }

  if (currentRank > maxRank) {
    return required;
  }

  return null;
}

/**
 * Returns a redirect path when the user may not access currentPath, else null.
 * Onboarding visits use the receipt-aware decision. Historical callers keep
 * getOnboardingSobStatus.
 */
export async function resolveOnboardingVisit(
  clerkUserId: string,
  md: ClerkSmsMetadata,
  currentPath: string
): Promise<{ decision: OnboardingVisitDecision; redirectTo: string | null }> {
  const decision = await getOnboardingVisitDecision(clerkUserId, md);
  return { decision, redirectTo: visitRedirectForPath(decision, currentPath) };
}

export async function resolveOnboardingSobRedirect(
  clerkUserId: string,
  md: ClerkSmsMetadata,
  currentPath: string
): Promise<string | null> {
  const visit = await resolveOnboardingVisit(clerkUserId, md, currentPath);
  return visit.redirectTo;
}

/** @deprecated Use resolveOnboardingSobRedirect */
export async function enforceOnboardingSobGate(
  clerkUserId: string,
  md: ClerkSmsMetadata,
  currentPath: string,
  _allowedPaths: string[]
): Promise<string | null> {
  return resolveOnboardingSobRedirect(clerkUserId, md, currentPath);
}

export const SOB_ONBOARDING_PATHS = [
  "/onboarding",
  "/onboarding/identity",
  "/onboarding/commitment",
  "/onboarding/review",
  "/onboarding/sms",
  "/onboarding/complete",
] as const;
