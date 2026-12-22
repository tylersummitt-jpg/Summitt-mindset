export type OnboardingHealthSetupState =
  | "no_saved_setup"
  | "identity_saved"
  | "goal_saved_not_accepted"
  | "accepted_pending"
  | "automatic_recovery_pending"
  | "automatic_recovery_temporarily_unavailable"
  | "attention_required"
  | "verified_setup"
  | "historical_completed_without_receipt";

export type OnboardingHealthCommunicationState =
  | "sms_enabled"
  | "texts_paused"
  | "sms_disabled"
  | "explicit_stop"
  | "communication_unavailable";

export type OnboardingHealthFirstTextOutcome =
  | "intentionally_not_scheduled"
  | "intentional_blank"
  | "draft_generated_or_protected"
  | "occurrence_failed"
  | "delivery_reserved"
  | "provider_acceptance"
  | "confirmed_delivery"
  | "explicit_undelivered_delivery"
  | "explicit_failed_delivery"
  | "unavailable_delivery_evidence"
  | "overdue"
  | "not_yet_due"
  | "insufficient_evidence"
  | "unavailable";

export type OnboardingHealthFirstText = {
  originalExpectation: "scheduled" | "intentionally_not_scheduled" | "insufficient_evidence" | "unavailable";
  outcome: OnboardingHealthFirstTextOutcome;
  memberLocalDate: string | null;
  sendSlot: string | null;
  detail: string;
};

export type OnboardingCheckoutMilestone = "recorded" | "not_recorded";

export type OnboardingCheckoutRecord = {
  trialConfirmed: OnboardingCheckoutMilestone;
  accountProvisioned: OnboardingCheckoutMilestone;
  sessionStarted: OnboardingCheckoutMilestone;
  onboardingReached: OnboardingCheckoutMilestone;
  holdReleased: OnboardingCheckoutMilestone;
  /** Recorded signup facts. Not current Stripe billing truth. */
  billingNote: string;
};

export type UnresolvedCheckoutIntent = {
  intentId: string;
  confirmedAt: string;
  label: "Account not provisioned";
};

export type OnboardingHealthMember = {
  clerkUserId: string;
  displayName: string;
  email: string | null;
  setupState: OnboardingHealthSetupState;
  communicationState: OnboardingHealthCommunicationState;
  pendingOperationId: string | null;
  lastRecoveryOutcome: string | null;
  lastRecoveryAt: string | null;
  firstText: OnboardingHealthFirstText;
  resumeEligible: boolean;
  checkout?: OnboardingCheckoutRecord | null;
};

export function missingRecentCheckoutNote(): string {
  return "No checkout milestone was observed in the last 14 days. That is missing recent evidence, not a failed setup and not proof the customer left.";
}

export function onboardingHealthMemberMatchesSearch(
  member: Pick<OnboardingHealthMember, "clerkUserId" | "displayName" | "email">,
  rawQuery: string,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const haystacks = [member.displayName, member.email, member.clerkUserId];
  return haystacks.some((value) => typeof value === "string" && value.toLowerCase().includes(query));
}

export type OnboardingHealthView =
  | { status: "unavailable"; reason: string }
  | {
      status: "ready";
      clerkListAvailable: boolean;
      members: OnboardingHealthMember[];
      unresolvedCheckouts?: UnresolvedCheckoutIntent[];
      checkoutReadAvailable?: boolean;
    };

export const ONBOARDING_HEALTH_PAGE_SIZE = 40;

export const ONBOARDING_HEALTH_SETUP_LABEL: Record<OnboardingHealthSetupState, string> = {
  no_saved_setup: "No saved setup information",
  identity_saved: "Identity information saved",
  goal_saved_not_accepted: "Goal information saved but setup not accepted",
  accepted_pending: "Accepted setup pending recovery",
  automatic_recovery_pending: "Automatic recovery pending",
  automatic_recovery_temporarily_unavailable: "Retryable recovery issue",
  attention_required: "Attention-required state",
  verified_setup: "Verified completed setup",
  historical_completed_without_receipt: "Historical completed setup without receipt",
};

export const ONBOARDING_HEALTH_COMMUNICATION_LABEL: Record<
  OnboardingHealthCommunicationState,
  string
> = {
  sms_enabled: "SMS enabled",
  texts_paused: "Scheduled texts paused",
  sms_disabled: "SMS disabled",
  explicit_stop: "Explicit STOP",
  communication_unavailable: "Communication state unavailable",
};
