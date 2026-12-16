import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import {
  setGoalDayCompletion,
  type GoalDayDesired,
  type GoalDayMode,
} from "@/lib/v2-goal-day-completion";
import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";
import { readOtherGoalCompletionPage } from "@/lib/v2-win-public-read";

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
  if (reason === "ineligible") return "That goal cannot be checked for this day.";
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

function isCursorTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isValidOccurredOnDateKey(match[1])) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  return hour <= 23 && minute <= 59 && second <= 60;
}

function otherGoalsCursor(url: URL): { createdAt: string; id: string } | null | "invalid" {
  const createdAt = url.searchParams.get("createdAt")?.trim() ?? "";
  const id = url.searchParams.get("id")?.trim() ?? "";
  if (!createdAt && !id) return null;
  if (!createdAt || !id || !UUID_RE.test(id) || !isCursorTimestamp(createdAt)) return "invalid";
  return { createdAt, id };
}

function getJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/** Paused goals for the selected local day. Identity comes from the Clerk session. */
export async function GET(req: Request) {
  const { userId } = await auth();
  if (!userId) return getJson({ ok: false, error: "Please sign in again." }, 401);
  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status === "lookup_failed") {
    return getJson({ ok: false, error: "Victory Room could not be verified. Please try again." }, 503);
  }
  if (entitlement.status !== "entitled") {
    return getJson({ ok: false, error: "An active membership is required." }, 403);
  }
  const url = new URL(req.url);
  if (url.searchParams.has("clerkUserId") || url.searchParams.has("userId")) {
    return getJson({ ok: false, error: "That request could not be read." }, 400);
  }
  const dayKey = url.searchParams.get("dayKey")?.trim() ?? "";
  if (!isValidOccurredOnDateKey(dayKey)) {
    return getJson({ ok: false, error: "Choose a valid day." }, 400);
  }
  const cursor = otherGoalsCursor(url);
  if (cursor === "invalid") {
    return getJson({ ok: false, error: "That page could not be read." }, 400);
  }
  const user = await currentUser();
  const timeZone = resolveUserTimezone(
    user && typeof user.publicMetadata === "object" && user.publicMetadata
      ? (user.publicMetadata as { timezone?: unknown }).timezone
      : null
  );
  const todayKey = getDateKeyInTimezone(new Date(), timeZone);
  if (dayKey > todayKey) {
    return getJson({ ok: false, error: "A future day cannot be shown." }, 400);
  }
  const page = await readOtherGoalCompletionPage({
    clerkUserId: userId,
    dayKey,
    timeZone,
    cursor,
  });
  if (!page.ok) {
    const status = page.error === "database_failure" ? 503 : 400;
    return getJson(
      {
        ok: false,
        error: page.error === "database_failure" ? "That could not be loaded. Please try again." : "That page could not be read.",
      },
      status
    );
  }
  return getJson({
    ok: true,
    goals: page.goals,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  });
}
