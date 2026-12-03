import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import { readActiveCommitments, reloadOwnedCommitment } from "@/lib/v2-commitment";
import {
  clearPendingResolution,
  getPendingResolutionOrNull,
  isPendingResolutionExpired,
  type V2PendingResolutionKind,
} from "@/lib/v2-guided-resolution";

/**
 * Same cleanup + visibility rules as `guided-resolution/page.tsx` entry:
 * clears expired pending, clears pending in low-pressure reactivation, then
 * returns an actionable pending kind for dashboard banner (or null).
 */
export async function resolveActionablePendingResolutionKindForDashboard(
  clerkUserId: string
): Promise<V2PendingResolutionKind | null> {
  const loaded = await readActiveCommitments(clerkUserId);
  if (!loaded.ok) throw new Error("dashboard_pending_read_failed");

  const actionable: V2PendingResolutionKind[] = [];
  for (const row of loaded.commitments) {
    let commitment = row;
    const pendingBefore = getPendingResolutionOrNull(commitment);
    if (pendingBefore && isPendingResolutionExpired(commitment, Date.now())) {
      await clearPendingResolution(commitment.id);
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "dashboard_pending_resolution_expired_cleanup",
      });
      commitment = await reloadOwnedCommitment(commitment);
    }

    if (commitment.accountability_phase === "low_pressure_reactivation") {
      const paused = getPendingResolutionOrNull(commitment);
      if (paused) {
        await clearPendingResolution(commitment.id);
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "dashboard_pending_resolution_pause_cleanup",
        });
        commitment = await reloadOwnedCommitment(commitment);
      }
    }

    const pending = getPendingResolutionOrNull(commitment);
    if (pending) actionable.push(pending.kind);
  }

  return actionable.length === 1 ? actionable[0]! : null;
}
