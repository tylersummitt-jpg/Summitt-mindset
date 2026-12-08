import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { recordAccomplishments } from "@/lib/v2-accomplishment-persist";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import { getDateKeyInTimezone, localDayUtcRange, resolveUserTimezone } from "@/lib/timezone";
import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";
import { occurredAtIsoFromLocalDateKey } from "@/lib/v2-win-manual-persist";
import { loadGoalWinCommitmentIdsOnLocalDay } from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const KINDS = new Set(["goal_win", "missed", "partial"]);
const LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const EXPLICIT_REPORT_PAST_MS = 48 * 60 * 60 * 1000;
const EXPLICIT_REPORT_FUTURE_MS = 2 * 60 * 1000;

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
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
  const kind = typeof body?.kind === "string" ? body.kind : "";
  const commitmentId = typeof body?.commitmentId === "string" ? body.commitmentId.trim() : "";
  const accomplishmentId =
    typeof body?.accomplishmentId === "string" ? body.accomplishmentId.trim() : "";

  if (!KINDS.has(kind) || !UUID_RE.test(commitmentId) || !UUID_RE.test(accomplishmentId)) {
    return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 400 });
  }

  const goal = await readGoalForMember(userId, commitmentId);
  if (!goal.ok) {
    return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 500 });
  }
  if (!goal.goal || goal.goal.status !== "active") {
    return NextResponse.json({ ok: false, error: "That goal is not being coached." }, { status: 409 });
  }

  const statement = collapse(goal.goal.behaviorStatement).slice(0, 240);
  const title = (collapse(goal.goal.title) || "Goal Win").slice(0, 80);
  if (kind === "goal_win" && (!statement || !title)) {
    return NextResponse.json({ ok: false, error: "That goal has no statement to record." }, { status: 400 });
  }

  const goalDayCompletion = body?.goalDayCompletion === true;
  const renderedLocalDay =
    typeof body?.renderedLocalDay === "string" ? body.renderedLocalDay.trim() : "";
  const operationOccurredAt =
    typeof body?.operationOccurredAt === "string" ? body.operationOccurredAt.trim() : "";
  let occurredAt = new Date().toISOString();
  let timeZone = "UTC";
  let goalDay: {
    occurrenceLocalDate: string;
    dayRangeStart: string;
    dayRangeEnd: string;
  } | null = null;

  if (goalDayCompletion || renderedLocalDay) {
    if (kind !== "goal_win" || !goalDayCompletion || !LOCAL_DAY.test(renderedLocalDay)) {
      return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 409 });
    }
    const user = await currentUser();
    timeZone = resolveUserTimezone(
      user && typeof user.publicMetadata === "object" && user.publicMetadata
        ? (user.publicMetadata as { timezone?: unknown }).timezone
        : null
    );
    const today = getDateKeyInTimezone(new Date(), timeZone);
    if (renderedLocalDay !== today || accomplishmentId !== dailyGoalCompletionId(commitmentId, today)) {
      return NextResponse.json(
        { ok: false, error: "That day has passed. Refresh Victory Room and try again." },
        { status: 409 }
      );
    }
    const range = localDayUtcRange(today, timeZone);
    const noon = occurredAtIsoFromLocalDateKey(today, timeZone);
    if (!range || !noon) {
      return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 500 });
    }
    occurredAt = noon;
    goalDay = {
      occurrenceLocalDate: today,
      dayRangeStart: range.startUtcIso,
      dayRangeEnd: range.endUtcIso,
    };
  } else if (operationOccurredAt) {
    const parsed = Date.parse(operationOccurredAt);
    const now = Date.now();
    if (
      !Number.isFinite(parsed) ||
      parsed > now + EXPLICIT_REPORT_FUTURE_MS ||
      parsed < now - EXPLICIT_REPORT_PAST_MS
    ) {
      return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 400 });
    }
    occurredAt = new Date(parsed).toISOString();
  }

  const saved = await recordAccomplishments({
    clerkUserId: userId,
    items: [
      {
        kind: kind as "goal_win" | "missed" | "partial",
        accomplishmentId,
        attribution: "independent",
        commitmentId,
        occurredAt,
        occurrenceLocalDate: goalDay?.occurrenceLocalDate ?? null,
        occurredTimeKnown: goalDay ? false : null,
        goalDayCompletion: goalDay != null,
        dayRangeStart: goalDay?.dayRangeStart ?? null,
        dayRangeEnd: goalDay?.dayRangeEnd ?? null,
        sourceType: "manual",
        recognitionMode: kind === "goal_win" ? "user_identified" : null,
        actionFact: kind === "goal_win" ? statement : null,
        displayTitle: kind === "goal_win" ? title : null,
        displayBody: kind === "goal_win" ? statement : null,
      },
    ],
  });

  if (saved.status === "rejected") {
    const error =
      saved.outcome === "account_deletion_blocked"
        ? "This account is being closed."
        : "That report could not be saved.";
    return NextResponse.json({ ok: false, error }, { status: 409 });
  }
  if (saved.status !== "completed") {
    return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 500 });
  }

  const item = saved.items[0];
  if (!item || item.status === "failed" || item.status === "rejected") {
    const error =
      item?.status === "rejected" && item.outcome === "conflict_deleted"
        ? "That goal is no longer available."
        : "That report could not be saved.";
    return NextResponse.json({ ok: false, error }, { status: 409 });
  }

  if (goalDay && item.status === "hidden") {
    return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 409 });
  }

  if (goalDay && item.status === "replayed") {
    const covered = await loadGoalWinCommitmentIdsOnLocalDay({
      clerkUserId: userId,
      commitmentIds: [commitmentId],
      timeZone,
      dayKey: goalDay.occurrenceLocalDate,
    });
    if (!covered?.has(commitmentId)) {
      return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 409 });
    }
    return NextResponse.json({
      ok: true,
      result: "already_complete",
      winId: item.winId,
    });
  }

  if (kind === "goal_win" && item.status === "recognized" && item.outcome === "recognized") {
    return NextResponse.json({
      ok: true,
      result: "already_complete",
      winId: item.winId,
    });
  }

  if (kind === "goal_win") {
    const savedWin =
      item.winId != null &&
      (item.status === "recorded" || item.status === "replayed" || item.status === "hidden") &&
      item.outcome !== "missed" &&
      item.outcome !== "partial";
    if (!savedWin) {
      return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 500 });
    }
    return NextResponse.json({
      ok: true,
      result: item.status === "recorded" ? "goal_win" : "replayed",
      winId: item.winId,
    });
  }

  const savedMiss =
    item.winId == null &&
    (item.status === "recorded" || item.status === "replayed") &&
    (item.outcome === kind || item.outcome === "replayed");
  if (!savedMiss) {
    return NextResponse.json({ ok: false, error: "That report could not be saved." }, { status: 500 });
  }
  return NextResponse.json({
    ok: true,
    result: item.status === "recorded" ? kind : "replayed",
    winId: null,
  });
}
