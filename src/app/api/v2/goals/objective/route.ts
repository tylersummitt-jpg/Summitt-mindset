import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import { applyGoalObjective } from "@/lib/v2-goal-objective";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Please sign in again." }, { status: 401 });
  }
  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status === "lookup_failed") {
    return NextResponse.json(
      { ok: false, error: "We couldn't confirm membership. Please try again." },
      { status: 503 }
    );
  }
  if (entitlement.status !== "entitled") {
    return NextResponse.json(
      { ok: false, error: "An active membership is required." },
      { status: 403 }
    );
  }
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ ok: false, error: "That objective could not be saved." }, { status: 400 });
  }
  const goalId = text(body.goalId).trim();
  const requestId = text(body.requestId).trim();
  const expectedUpdatedAt = text(body.expectedUpdatedAt).trim();
  const posture = text(body.posture).trim();
  const objectiveText = text(body.objectiveText);
  if (!UUID_RE.test(goalId) || !UUID_RE.test(requestId) || !expectedUpdatedAt) {
    return NextResponse.json({ ok: false, error: "That objective could not be saved." }, { status: 400 });
  }
  if (posture !== "established" && posture !== "none") {
    return NextResponse.json({ ok: false, error: "That objective could not be saved." }, { status: 400 });
  }
  if (objectiveText && isUnsafeSmsGoalCandidateText(objectiveText)) {
    return NextResponse.json({ ok: false, error: "That objective could not be saved." }, { status: 400 });
  }
  const saved = await applyGoalObjective({
    clerkUserId: userId,
    commitmentId: goalId,
    posture,
    text: posture === "established" ? objectiveText : null,
    expectedUpdatedAt,
  });
  if (saved.outcome === "applied" || saved.outcome === "replayed") {
    return NextResponse.json({ ok: true, updatedAt: saved.updatedAt });
  }
  if (saved.outcome === "stale") {
    return NextResponse.json(
      { ok: false, error: "This goal changed. Refresh and try again.", code: "stale" },
      { status: 409 }
    );
  }
  if (saved.outcome === "account_deletion_blocked") {
    return NextResponse.json(
      { ok: false, error: "This account is being closed.", code: "deletion" },
      { status: 409 }
    );
  }
  return NextResponse.json(
    { ok: false, error: "That objective could not be saved.", code: saved.outcome },
    { status: 400 }
  );
}
