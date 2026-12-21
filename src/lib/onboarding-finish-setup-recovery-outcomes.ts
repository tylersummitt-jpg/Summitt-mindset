export type FinishSetupRecoveryClass =
  | "success"
  | "temporary"
  | "hold"
  | "attention"
  | "unavailable";

type FinishSetupRecoveryResult =
  | { status: "hold"; reason: string }
  | { status: "verified_history"; operationId: string }
  | { status: "verified_enrolled"; operationId: string }
  | { status: "verified_off"; operationId: string };

const TEMPORARY_HOLDS = new Set([
  "receipt_unreadable",
  "setup_read_failed",
  "clerk_unavailable",
  "clerk_unconfirmed",
  "stripe_unavailable",
  "apple_unavailable",
  "schedule_unreadable",
  "identity_unreadable",
  "activation_unconfirmed",
  "finalize_unconfirmed",
  "accept_unconfirmed",
  "lookup_failed",
  "pending_unconfirmed",
  "activation_conflict",
  "consent_time_unreadable",
]);

const PROVIDER_UNAVAILABLE = new Set([
  "stripe_unavailable",
  "apple_unavailable",
  "clerk_unavailable",
]);

const PERMANENT_HOLDS = new Set([
  "stale",
  "unsafe",
  "invalid",
  "stale_form",
  "stale_review",
  "invalid_resume",
  "phone_in_use",
  "identity_conflict",
  "audience_conflict",
  "consent_conflict",
  "consent_changed",
  "consent_review_required",
  "consent_time_unconfirmed",
  "schedule_conflict",
  "clerk_conflict",
  "membership_conflict",
  "no_grant_found",
  "subscription_projection_stale",
  "blocked_due_to_deletion",
  "account_deletion_blocked",
  "accepted_choices_changed",
  "historical_complete",
  "prior_verification",
  "activation_error",
  "accept_error",
  "invalid_saved_schedule",
  "invalid_preference",
  "completion_state_unclear",
  "receipt_changed",
  "no_identity",
  "no_commitment",
  "active_goal",
  "stripe_link_missing",
  "stripe_link_conflict",
  "stripe_owner_unverified",
  "unauthenticated",
  "missing_consent",
  "invalid_phone",
  "timezone_required",
]);

export function classifyFinishSetupRecoveryResult(
  result: FinishSetupRecoveryResult,
): FinishSetupRecoveryClass {
  if (
    result.status === "verified_enrolled" ||
    result.status === "verified_off" ||
    result.status === "verified_history"
  ) {
    return "success";
  }
  if (result.status !== "hold") return "attention";
  if (PROVIDER_UNAVAILABLE.has(result.reason) || TEMPORARY_HOLDS.has(result.reason)) {
    return "temporary";
  }
  if (PERMANENT_HOLDS.has(result.reason)) return "hold";
  return "attention";
}

export function isFinishSetupProviderUnavailable(reason: string): boolean {
  return PROVIDER_UNAVAILABLE.has(reason);
}

export function isFinishSetupAutomaticRetryableOutcome(outcome: string | null): boolean {
  if (outcome == null) return true;
  if (outcome === "in_progress") return true;
  return TEMPORARY_HOLDS.has(outcome) || PROVIDER_UNAVAILABLE.has(outcome);
}

export function isFinishSetupPermanentHoldOutcome(outcome: string | null): boolean {
  return typeof outcome === "string" && PERMANENT_HOLDS.has(outcome);
}

export const FINISH_SETUP_AUTOMATIC_RETRY_OUTCOMES = [
  "in_progress",
  ...TEMPORARY_HOLDS,
  ...PROVIDER_UNAVAILABLE,
] as const;
