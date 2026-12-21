import "server-only";

import { createHash } from "node:crypto";
import { computeGoalCoherence, type CoherenceResult } from "@/lib/onboarding-coherence";
import { buildOnboardingReviewBindingCanonical } from "@/lib/onboarding-review-revision";

export type BuildCoherenceForCommitmentInput = {
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: "user_written" | "generated" | "template" | "recommended";
  useMineAnyway: boolean;
  identityVersionId: string | null;
  identityAnchor: string;
  goalTitle: string;
  goalBehavior: string;
  bridgeQuestionAsked?: string | null;
  userResponse?: string | null;
};

export function buildCoherenceForCommitment(
  input: BuildCoherenceForCommitmentInput
): CoherenceResult {
  return computeGoalCoherence({
    identityAnchor: input.identityAnchor,
    goalTitle: input.goalTitle,
    goalBehavior: input.goalBehavior,
    selectedAreaId: input.selectedAreaId,
    bridgeUserResponse: input.userResponse,
  });
}

export function computeOnboardingReviewBinding(input: {
  clerkUserId: string;
  identityVersionId: string;
  identityAnchor: string;
  commitmentId: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: string;
  useMineAnyway: boolean;
}): string | null {
  const canonical = buildOnboardingReviewBindingCanonical(input);
  if (!canonical) return null;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function onboardingReviewBindingMatches(input: {
  clerkUserId: string;
  identityVersionId: string;
  identityAnchor: string;
  commitmentId: string;
  title: string;
  behaviorStatement: string;
  selectedAreaId: string;
  selectedTemplateId: string | null;
  intakeOrigin: string;
  useMineAnyway: boolean;
  reviewAcknowledgedAt: unknown;
  reviewBinding: unknown;
}): boolean {
  if (input.reviewAcknowledgedAt == null || String(input.reviewAcknowledgedAt).trim() === "") {
    return false;
  }
  if (typeof input.reviewBinding !== "string" || input.reviewBinding.trim() === "") {
    return false;
  }
  const expected = computeOnboardingReviewBinding(input);
  return expected != null && expected === input.reviewBinding.trim();
}
