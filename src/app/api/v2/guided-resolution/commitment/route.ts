import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { applyCanonicalGoalChangeWithSeasonMutation } from "@/lib/v2-apply-canonical-goal-change";
import { reloadOwnedCommitment } from "@/lib/v2-commitment";
import {
  clearPendingResolution,
  clearPendingResolutionIfExpired,
  getPendingResolutionOrNull,
  loadPendingCommitmentForMember,
  type V2AppGoalChangePendingPayload,
} from "@/lib/v2-guided-resolution";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";

export const dynamic = "force-dynamic";

const BEHAVIOR_MAX = 2000;

function guidedIdempotencyKey(
  commitmentId: string,
  pending: ReturnType<typeof getPendingResolutionOrNull>,
  behavior: string
): string {
  const payload = pending?.payload;
  if (payload && "inbound_message_sid" in payload && typeof payload.inbound_message_sid === "string") {
    const sid = payload.inbound_message_sid.trim();
    if (sid) return `guided_resolution:${commitmentId}:${sid}`;
  }
  if (
    payload &&
    payload.source === "app_goal_change" &&
    typeof (payload as V2AppGoalChangePendingPayload).client_request_id === "string"
  ) {
    const cid = (payload as V2AppGoalChangePendingPayload).client_request_id.trim();
    if (cid) return `guided_resolution:${commitmentId}:${cid}`;
  }
  return `guided_resolution:${commitmentId}:${behavior.trim().slice(0, 80)}`;
}

/**
 * POST /api/v2/guided-resolution/commitment
 * Completes a pending replacement of the named goal through the canonical goal operation.
 * Does not close or create an accountability season.
 */
export async function POST(req: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
    }

    const raw =
      typeof body.behavior_statement === "string" ? body.behavior_statement.trim() : "";
    if (!raw) {
      return NextResponse.json({ ok: false, error: "behavior_statement required" }, {
        status: 400,
      });
    }
    if (raw.length > BEHAVIOR_MAX) {
      return NextResponse.json(
        { ok: false, error: `behavior_statement too long (max ${BEHAVIOR_MAX})` },
        { status: 400 }
      );
    }
    if (isUnsafeSmsGoalCandidateText(raw)) {
      return NextResponse.json({ ok: false, error: "unsafe_goal_content" }, { status: 400 });
    }

    const found = await loadPendingCommitmentForMember({
      clerkUserId: userId,
      kind: "commitment_replace",
    });
    if (found.status === "database_failure") {
      return NextResponse.json({ ok: false, error: "Database error" }, { status: 503 });
    }
    if (found.status === "ambiguous") {
      return NextResponse.json({ ok: false, error: "Choose which goal to update" }, { status: 409 });
    }
    if (found.status === "none") {
      return NextResponse.json({ ok: false, error: "No active commitment" }, { status: 404 });
    }

    let commitment = found.commitment;
    await clearPendingResolutionIfExpired(commitment.id, commitment);
    try {
      commitment = await reloadOwnedCommitment(commitment);
    } catch {
      return NextResponse.json({ ok: false, error: "Database error" }, { status: 503 });
    }

    const pending = getPendingResolutionOrNull(commitment);
    if (!pending || pending.kind !== "commitment_replace") {
      return NextResponse.json(
        { ok: false, error: "No pending commitment update" },
        { status: 409 }
      );
    }

    if (commitment.accountability_phase === "low_pressure_reactivation") {
      await clearPendingResolution(commitment.id);
      return NextResponse.json(
        { ok: false, error: "Guided resolution is not available during low-pressure pause." },
        { status: 409 }
      );
    }

    const idempotencyKey = guidedIdempotencyKey(commitment.id, pending, raw);
    const applied = await applyCanonicalGoalChangeWithSeasonMutation({
      clerkUserId: userId,
      commitment,
      behaviorStatement: raw,
      seasonMode: "new_chapter",
      idempotencyKey,
      proofMessageSid: idempotencyKey,
      memoryReasonCode: "guided_resolution_replace",
      memoryReasonCodeIdempotentReplay: "guided_resolution_replace_raced_winner",
    });

    if (!applied.ok) {
      if (applied.code === "stale_commitment") {
        return NextResponse.json(
          { ok: false, error: "Replacement changed by another request. Refresh and try again." },
          { status: 409 }
        );
      }
      if (applied.code === "invalid_pending_kind") {
        return NextResponse.json(
          { ok: false, error: "No pending commitment update" },
          { status: 409 }
        );
      }
      if (applied.code === "no_active_season_for_commitment") {
        // Legacy sync-only error; should not occur under new_chapter-only law.
        return NextResponse.json(
          {
            ok: false,
            code: applied.code,
            error: "Could not update goal. Please try again.",
          },
          { status: 409 }
        );
      }
      console.error("[guided-resolution/commitment] canonical apply failed", applied.code);
      return NextResponse.json({ ok: false, error: "Database error" }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      replacedCommitmentId: applied.oldCommitmentId,
      newCommitmentId: applied.newCommitmentId,
      seasonMode: null,
      seasonTransitionApplied: false,
    });
  } catch (e) {
    console.error("[guided-resolution/commitment]", e);
    return NextResponse.json({ ok: false, error: "Server error" }, { status: 500 });
  }
}
