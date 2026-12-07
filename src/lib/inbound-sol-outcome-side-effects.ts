/**
 * Sol canonical-outcome side effects — coaching-memory recompute only.
 * Authority is the already-resolved persist result. No classifier, regex, or TU.
 * A miss or partial does not arm blocker_capture_expires_at. Obstacle detail
 * stays in the same SOL turn's relationship memory and future context.
 * No V3 learning notebook append.
 */

import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import type { V2AccountabilityOutcome } from "@/lib/v2-commitment";
import type { InboundOutcomePersistResult } from "@/lib/v2-inbound-accountability-outcome-persist";

export type SolInboundOutcomeSideEffectsResult = {
  recomputed: boolean;
  /** Retired. Always null. Kept so existing callers can read the field. */
  blockerCaptureSet: V2AccountabilityOutcome | null;
};

function persistedAccountabilityEventType(
  persistResult: InboundOutcomePersistResult
): V2AccountabilityOutcome | null {
  if (persistResult.status !== "inserted" && persistResult.status !== "duplicate") {
    return null;
  }
  if (
    persistResult.eventType === "user_yes" ||
    persistResult.eventType === "user_no" ||
    persistResult.eventType === "user_partial"
  ) {
    return persistResult.eventType;
  }
  return null;
}

/**
 * After canonical Sol outcome persist, before writer/send.
 * inserted/duplicate user_yes, user_no, or user_partial → recompute only.
 * skipped/error/plan/attempt/life-only → neither.
 * Completion does not depend on a blocker window being created.
 */
export async function applySolInboundOutcomeSideEffects(args: {
  commitmentId: string;
  persistResult: InboundOutcomePersistResult;
}): Promise<SolInboundOutcomeSideEffectsResult> {
  const eventType = persistedAccountabilityEventType(args.persistResult);
  if (!eventType) {
    return { recomputed: false, blockerCaptureSet: null };
  }

  await recomputeV2CoachingMemory(args.commitmentId, {
    reasonCode: "inbound_user_outcome",
  });

  return { recomputed: true, blockerCaptureSet: null };
}
