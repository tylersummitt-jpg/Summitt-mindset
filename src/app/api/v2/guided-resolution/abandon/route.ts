import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readActiveCommitments } from "@/lib/v2-commitment";
import { clearPendingResolution, loadPendingCommitmentForMember } from "@/lib/v2-guided-resolution";
import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";

export const dynamic = "force-dynamic";

/**
 * POST /api/v2/guided-resolution/abandon
 * Clears pending guided resolution (user tapped Not now).
 */
export async function POST() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    const found = await loadPendingCommitmentForMember({ clerkUserId: userId });
    if (found.status === "database_failure") {
      return NextResponse.json({ ok: false, error: "Database error" }, { status: 503 });
    }
    if (found.status === "ambiguous") {
      return NextResponse.json({ ok: false, error: "Choose which goal to leave" }, { status: 409 });
    }
    if (found.status === "none") {
      const goals = await readActiveCommitments(userId);
      if (!goals.ok) {
        return NextResponse.json({ ok: false, error: "Database error" }, { status: 503 });
      }
      if (goals.commitments.length === 0) {
        return NextResponse.json({ ok: false, error: "No active commitment" }, { status: 404 });
      }
      return NextResponse.json({ ok: true, cleared: false });
    }

    const commitment = found.commitment;

    await clearPendingResolution(commitment.id);
    await recomputeV2CoachingMemory(commitment.id, {
      reasonCode: "guided_resolution_abandon",
    });
    return NextResponse.json({ ok: true, cleared: true });
  } catch (e) {
    console.error("[guided-resolution/abandon]", e);
    return NextResponse.json({ ok: false, error: "Server error" }, { status: 500 });
  }
}
