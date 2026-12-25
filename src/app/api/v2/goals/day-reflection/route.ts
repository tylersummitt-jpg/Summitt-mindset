import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { readActiveGoals } from "@/lib/v2-goal-operations";
import {
  createGoalDayReflection,
  editGoalDayReflection,
  isBlankGoalDayReflectionBody,
  readGoalDayReflections,
  removeGoalDayReflection,
  GOAL_DAY_REFLECTION_MAX,
  type GoalDayReflectionFailure,
} from "@/lib/v2-goal-day-reflection";
import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function failureStatus(reason: GoalDayReflectionFailure): number {
  if (reason === "database_failure") return 503;
  if (reason === "invalid_input" || reason === "invalid_day" || reason === "future") return 400;
  if (reason === "account_deletion_blocked") return 409;
  return 409;
}

function failureMessage(reason: GoalDayReflectionFailure): string {
  if (reason === "account_deletion_blocked") return "This account is being closed.";
  if (reason === "future") return "A future day cannot be recorded.";
  if (reason === "ineligible") return "That goal cannot keep a note for this day.";
  if (reason === "not_found") return "That note could not be updated.";
  if (reason === "stale" || reason === "stale_action") return "That note changed. Refresh Victory Room and try again.";
  if (reason === "action_changed") return "This note belongs to an earlier version of the goal. You can remove it.";
  if (reason === "database_failure") return "That note could not be saved. Please try again.";
  return "That note could not be saved.";
}

async function authorize() {
  const { userId } = await auth();
  if (!userId) return { ok: false as const, response: json({ ok: false, error: "Please sign in again." }, 401) };
  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status === "lookup_failed") {
    return {
      ok: false as const,
      response: json({ ok: false, error: "Victory Room could not be verified. Please try again." }, 503),
    };
  }
  if (entitlement.status !== "entitled") {
    return { ok: false as const, response: json({ ok: false, error: "An active membership is required." }, 403) };
  }
  const user = await currentUser();
  const timeZone = resolveUserTimezone(
    user && typeof user.publicMetadata === "object" && user.publicMetadata
      ? (user.publicMetadata as { timezone?: unknown }).timezone
      : null
  );
  return { ok: true as const, userId, timeZone };
}

export async function GET(req: Request) {
  const session = await authorize();
  if (!session.ok) return session.response;
  const url = new URL(req.url);
  if (url.searchParams.has("clerkUserId") || url.searchParams.has("userId")) {
    return json({ ok: false, error: "That request could not be read." }, 400);
  }
  const dayKey = url.searchParams.get("dayKey")?.trim() ?? "";
  if (!isValidOccurredOnDateKey(dayKey)) {
    return json({ ok: false, error: "Choose a valid day." }, 400);
  }
  const todayKey = getDateKeyInTimezone(new Date(), session.timeZone);
  if (dayKey > todayKey) {
    return json({ ok: false, error: "A future day cannot be shown." }, 400);
  }

  const requestedId = url.searchParams.get("commitmentId")?.trim() ?? "";
  if (requestedId && !UUID_RE.test(requestedId)) {
    return json({ ok: false, error: "That note could not be read." }, 400);
  }

  const active = await readActiveGoals(session.userId);
  if (!active.ok) {
    return json({ ok: false, error: "That note could not be loaded. Please try again." }, 503);
  }
  const mainGoals = active.goals.filter((goal) => !requestedId || goal.id === requestedId);
  const currentActions = new Map(
    active.goals.map((goal) => [
      goal.id,
      { behaviorStatement: goal.behaviorStatement, cadenceKind: goal.cadenceKind },
    ])
  );
  const loaded = await readGoalDayReflections({
    clerkUserId: session.userId,
    commitmentIds: requestedId ? [requestedId] : active.goals.map((goal) => goal.id),
    dayKey,
    timeZone: session.timeZone,
    currentActions,
  });
  if (!loaded.ok) {
    return json(
      { ok: false, error: failureMessage(loaded.reason), reason: loaded.reason },
      failureStatus(loaded.reason)
    );
  }
  if (requestedId) {
    const owned =
      loaded.notes.some((note) => note.commitmentId === requestedId) ||
      loaded.previousNotes.some((note) => note.commitmentId === requestedId) ||
      loaded.absences.some((absence) => absence.commitmentId === requestedId) ||
      mainGoals.length > 0;
    if (!owned) {
      return json({ ok: false, error: "That note could not be read." }, 404);
    }
  }
  return json({
    ok: true,
    dayKey,
    notes: requestedId ? loaded.notes.filter((note) => note.commitmentId === requestedId) : loaded.notes,
    previousNotes: requestedId
      ? loaded.previousNotes.filter((note) => note.commitmentId === requestedId)
      : loaded.previousNotes,
    absences: requestedId
      ? loaded.absences.filter((absence) => absence.commitmentId === requestedId)
      : loaded.absences,
  });
}

export async function POST(req: Request) {
  const session = await authorize();
  if (!session.ok) return session.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const intent = body?.intent === "create" || body?.intent === "edit" || body?.intent === "remove" ? body.intent : "";
  const commitmentId = typeof body?.commitmentId === "string" ? body.commitmentId.trim() : "";
  const dayKey = typeof body?.dayKey === "string" ? body.dayKey.trim() : "";
  const text = typeof body?.body === "string" ? body.body : "";
  const reflectionId = typeof body?.reflectionId === "string" ? body.reflectionId.trim() : "";
  const expectedRevision = typeof body?.expectedRevision === "number" ? body.expectedRevision : null;
  const expectedAbsenceRevision =
    typeof body?.expectedAbsenceRevision === "number" ? body.expectedAbsenceRevision : null;
  const expectedActionStatement =
    typeof body?.expectedActionStatement === "string" ? body.expectedActionStatement : "";
  const expectedCadenceKind = typeof body?.expectedCadenceKind === "string" ? body.expectedCadenceKind : "";
  const expectedGoalUpdatedAt =
    typeof body?.expectedGoalUpdatedAt === "string" ? body.expectedGoalUpdatedAt.trim() : "";
  if (!intent || !UUID_RE.test(commitmentId) || !isValidOccurredOnDateKey(dayKey)) {
    return json({ ok: false, error: "That note could not be saved." }, 400);
  }
  if (intent !== "remove" && (text.length > GOAL_DAY_REFLECTION_MAX || isBlankGoalDayReflectionBody(text))) {
    return json({ ok: false, error: "That note could not be saved." }, 400);
  }

  const saved =
    intent === "create"
      ? await createGoalDayReflection({
          clerkUserId: session.userId,
          commitmentId,
          dayKey,
          timeZone: session.timeZone,
          body: text,
          expectedActionStatement,
          expectedCadenceKind,
          expectedGoalUpdatedAt,
          expectedAbsenceRevision: expectedAbsenceRevision ?? -1,
        })
      : intent === "edit"
        ? await editGoalDayReflection({
            clerkUserId: session.userId,
            commitmentId,
            dayKey,
            timeZone: session.timeZone,
            body: text,
            reflectionId,
            expectedRevision: expectedRevision ?? 0,
            expectedActionStatement,
            expectedCadenceKind,
            expectedGoalUpdatedAt,
          })
        : await removeGoalDayReflection({
            clerkUserId: session.userId,
            commitmentId,
            dayKey,
            timeZone: session.timeZone,
            reflectionId,
            expectedRevision: expectedRevision ?? 0,
          });

  if (!saved.ok) {
    return json(
      {
        ok: false,
        error: failureMessage(saved.reason),
        reason: saved.reason,
        note: saved.note ?? null,
      },
      failureStatus(saved.reason)
    );
  }
  return json({
    ok: true,
    result: saved.result,
    note: saved.note,
    absenceRevision: saved.absenceRevision ?? null,
  });
}
