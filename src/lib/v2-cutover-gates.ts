/**
 * V2 messaging readiness. Onboarding decides this, not how many goals are active.
 * A successful read of zero goals is fully on V2. A failed goal read is not.
 */

import { getClerkUser } from "@/lib/clerk-rest";
import { readActiveGoals } from "@/lib/v2-goal-operations";

export type FullyOnV2MessagingReason =
  | "onboarded"
  | "onboarding_incomplete"
  | "database_failure"
  | "active_commitment_with_behavior"
  | "no_active_commitment"
  | "empty_behavior_statement";

export type FullyOnV2MessagingStatus = {
  fullyOnV2: boolean;
  reason: FullyOnV2MessagingReason;
};

/**
 * Fully onboarded members stay on V2 messaging with zero, one, or several active goals.
 * Membership, trial, consent, and deletion stay on their existing gates.
 * A failed goal read is not treated as an empty goal list.
 */
export async function resolveUserFullyOnV2ForCutoverMessaging(
  clerkUserId: string
): Promise<FullyOnV2MessagingStatus> {
  const goals = await readActiveGoals(clerkUserId);
  if (!goals.ok) {
    return { fullyOnV2: false, reason: "database_failure" };
  }
  try {
    const user = await getClerkUser(clerkUserId);
    const md = (user.public_metadata ?? {}) as Record<string, unknown>;
    if (md.onboardingCompleted === true) {
      return { fullyOnV2: true, reason: "onboarded" };
    }
  } catch {
    return { fullyOnV2: false, reason: "database_failure" };
  }
  return { fullyOnV2: false, reason: "onboarding_incomplete" };
}

/** Same rule: onboarded V2 messaging, independent of active-goal count. */
export async function isUserFullyOnV2AccountabilityPath(clerkUserId: string): Promise<boolean> {
  const s = await resolveUserFullyOnV2ForCutoverMessaging(clerkUserId);
  return s.fullyOnV2;
}

/** Clerk public metadata mirror of dashboard subscription gate (read-only). */
export function isSummittSubscribedFromClerkMetadata(md: Record<string, unknown>): boolean {
  const subscribedRaw = md?.summittSubscribed;
  const plan = md?.summittPlan;
  return (
    subscribedRaw === true ||
    subscribedRaw === "true" ||
    plan === "monthly" ||
    plan === "annual"
  );
}
