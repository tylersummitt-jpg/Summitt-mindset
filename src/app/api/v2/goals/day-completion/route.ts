import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { resolveUserTimezone } from "@/lib/timezone";
import {
  setGoalDayCompletion,
  type GoalDayDesired,
  type GoalDayMode,
} from "@/lib/v2-goal-day-completion";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function failureStatus(reason: string): number {
  if (reason === "database_failure") return 503;
  if (reason === "invalid_input" || reason === "invalid_day" || reason === "future") return 400;
  return 409;
}

function failureMessage(reason: string): string {
  if (reason === "account_deletion_blocked") return "This account is being closed.";
  if (reason === "stale_today") return "That day has passed. Refresh Victory Room and try again.";
  if (reason === "future") return "A future day cannot be recorded.";
  if (reason === "ineligible") return "That goal is not being coached.";
  if (reason === "not_found") return "That accomplishment could not be updated.";
  if (reason === "stale") return "That day changed. Refresh Victory Room and try again.";
  if (reason === "database_failure") return "That could not be saved. Please try again.";
  return "That could not be saved.";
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
  const commitmentId = typeof body?.commitmentId === "string" ? body.commitmentId.trim() : "";
  const dayKey = typeof body?.dayKey === "string" ? body.dayKey.trim() : "";
  const mode = body?.mode === "today" || body?.mode === "selected" ? body.mode : "";
  const desired = body?.desired === "checked" || body?.desired === "unchecked" ? body.desired : "";
  const fingerprint = typeof body?.fingerprint === "string" ? body.fingerprint.trim() : "";
  const winId = typeof body?.winId === "string" ? body.winId.trim() : "";
  const expectedUpdatedAt =
    typeof body?.expectedUpdatedAt === "string" ? body.expectedUpdatedAt.trim() : "";
  const actionId = typeof body?.actionId === "string" ? body.actionId.trim() : "";

  if (!UUID_RE.test(commitmentId) || !mode || !desired || !fingerprint) {
    return NextResponse.json({ ok: false, error: "That could not be saved." }, { status: 400 });
  }

  const user = await currentUser();
  const timeZone = resolveUserTimezone(
    user && typeof user.publicMetadata === "object" && user.publicMetadata
      ? (user.publicMetadata as { timezone?: unknown }).timezone
      : null
  );

  const saved = await setGoalDayCompletion({
    clerkUserId: userId,
    commitmentId,
    dayKey,
    mode: mode as GoalDayMode,
    desired: desired as GoalDayDesired,
    fingerprint,
    winId: winId || null,
    expectedUpdatedAt: expectedUpdatedAt || null,
    actionId: actionId || null,
    timeZone,
  });

  if (!saved.ok) {
    return NextResponse.json(
      { ok: false, error: failureMessage(saved.reason), reason: saved.reason },
      { status: failureStatus(saved.reason) }
    );
  }

  return NextResponse.json({
    ok: true,
    result: saved.result,
    reason: saved.reason,
    checked: saved.snapshot.checked,
    qualifyingCount: saved.snapshot.qualifyingCount,
    winId: saved.winId,
    activeGoalWinCount: saved.snapshot.activeGoalWinCount,
    fingerprint: saved.snapshot.fingerprint,
    behaviorStatement: saved.snapshot.goal.behaviorStatement,
    displayTitle: saved.snapshot.goal.title,
    overarchingObjective: saved.snapshot.goal.overarchingObjective,
    objectivePosture: saved.snapshot.goal.objectivePosture,
    cadenceKind: saved.snapshot.goal.cadenceKind,
    goalUpdatedAt: saved.snapshot.goal.updatedAt,
    completionEligible: saved.snapshot.goal.eligible,
    active: saved.snapshot.active.map((win) => ({
      id: win.id,
      updatedAt: win.updatedAt,
      title: win.title ?? "",
    })),
    restore: saved.snapshot.restore
      ? { id: saved.snapshot.restore.id, updatedAt: saved.snapshot.restore.updatedAt }
      : null,
  });
}
