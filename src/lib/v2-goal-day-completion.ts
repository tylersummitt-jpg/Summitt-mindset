/**
 * One server entry for checking, unchecking, and restoring a daily goal
 * on a member-local day. The website route calls this. A later widget route
 * can call this same function after it has authenticated the member.
 *
 * The database function owns the lock, the fingerprint, and the write.
 * This module only resolves the member's saved timezone into a day window.
 */

import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import { getDateKeyInTimezone, localDayUtcRange, resolveUserTimezone } from "@/lib/timezone";
import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";
import { occurredAtIsoFromLocalDateKey } from "@/lib/v2-win-manual-persist";
import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT_RE = /^[0-9a-f]{32}$/;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export type GoalDayMode = "today" | "selected";
export type GoalDayDesired = "checked" | "unchecked";

export type GoalDayWinRef = {
  id: string;
  updatedAt: string;
  title?: string;
};

export type GoalDayPresentation = {
  id: string;
  behaviorStatement: string;
  title: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  cadenceKind: string;
  status: string;
  updatedAt: string;
  eligible: boolean;
};

export type GoalDaySnapshot = {
  fingerprint: string;
  checked: boolean;
  qualifyingCount: number;
  active: GoalDayWinRef[];
  restore: { id: string; updatedAt: string } | null;
  activeGoalWinCount: number;
  goal: GoalDayPresentation;
};

export type ActiveGoalRosterItem = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  cadenceKind: string;
};

export type PresentedActiveGoal = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  displayTitle: string;
  goalWinCount: number | null;
  cadenceKind: string;
  completedToday: boolean;
  renderedLocalDay: string;
  fingerprint: string;
  completionEligible: boolean;
  status?: string;
  goalUpdatedAt: string;
  activeWins: { id: string; updatedAt: string; title: string }[];
  restore: { id: string; updatedAt: string } | null;
};

export type GoalDayCompletionSuccess = {
  ok: true;
  result: "checked" | "unchecked" | "already_checked" | "already_unchecked";
  reason: string;
  snapshot: GoalDaySnapshot;
  winId: string | null;
};

export type GoalDayCompletionFailure = {
  ok: false;
  reason:
    | "invalid_input"
    | "invalid_day"
    | "future"
    | "stale_today"
    | "stale"
    | "ineligible"
    | "not_found"
    | "account_deletion_blocked"
    | "conflict"
    | "database_failure";
};

export type GoalDayCompletionResult = GoalDayCompletionSuccess | GoalDayCompletionFailure;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function winRef(value: unknown, withTitle: boolean): GoalDayWinRef | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = typeof row.id === "string" ? row.id : "";
  const updatedAt = typeof row.updated_at === "string" ? row.updated_at : "";
  if (!UUID_RE.test(id) || !STAMP_RE.test(updatedAt)) return null;
  const title = typeof row.display_title === "string" ? row.display_title : "";
  return withTitle ? { id, updatedAt, title } : { id, updatedAt };
}

export function parseGoalDaySnapshot(value: unknown): GoalDaySnapshot | null {
  const row = asRecord(value);
  if (!row) return null;
  const fingerprint = typeof row.fingerprint === "string" ? row.fingerprint : "";
  if (!FINGERPRINT_RE.test(fingerprint)) return null;
  const qualifyingCount = row.qualifying_count;
  const lifetime = row.active_goal_win_count;
  if (typeof qualifyingCount !== "number" || typeof lifetime !== "number") return null;
  if (!Array.isArray(row.active)) return null;
  const active: GoalDayWinRef[] = [];
  for (const item of row.active) {
    const parsed = winRef(item, true);
    if (!parsed) return null;
    active.push(parsed);
  }
  const restore = row.restore == null ? null : winRef(row.restore, false);
  if (row.restore != null && !restore) return null;
  const goal = parseGoalDayPresentation(row.goal);
  if (!goal) return null;
  return {
    fingerprint,
    checked: row.checked === true,
    qualifyingCount,
    active,
    restore,
    activeGoalWinCount: lifetime,
    goal,
  };
}

function parseGoalDayPresentation(value: unknown): GoalDayPresentation | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = typeof row.id === "string" ? row.id : "";
  const behaviorStatement = typeof row.behavior_statement === "string" ? row.behavior_statement : null;
  const title = typeof row.title === "string" ? row.title : null;
  const cadenceKind = typeof row.cadence_kind === "string" ? row.cadence_kind : "";
  const status = typeof row.status === "string" ? row.status : "";
  const updatedAt = typeof row.updated_at === "string" ? row.updated_at : "";
  if (!UUID_RE.test(id) || behaviorStatement == null || title == null || !cadenceKind || !status) return null;
  if (updatedAt !== "" && !STAMP_RE.test(updatedAt)) return null;
  if (typeof row.eligible !== "boolean") return null;
  const purpose = row.overarching_objective;
  const posture = row.objective_posture;
  if (purpose != null && typeof purpose !== "string") return null;
  if (posture != null && typeof posture !== "string") return null;
  return {
    id,
    behaviorStatement,
    title,
    overarchingObjective: typeof purpose === "string" ? purpose : null,
    objectivePosture: typeof posture === "string" ? posture : null,
    cadenceKind,
    status,
    updatedAt,
    eligible: row.eligible,
  };
}

/**
 * Presentation comes from the snapshot that produced the fingerprint.
 * The roster supplies order only. A missing or ineligible snapshot cannot
 * authorize a circle. Daily and non_daily are both eligible when the snapshot says so.
 */
export function presentActiveGoalCards(args: {
  roster: ActiveGoalRosterItem[];
  snapshots: Map<string, GoalDaySnapshot> | null;
  dayKey: string;
}): PresentedActiveGoal[] {
  return args.roster.map((goal) => {
    const day = args.snapshots?.get(goal.id) ?? null;
    const shown = day?.goal && day.goal.id === goal.id ? day.goal : null;
    const eligible = shown?.eligible === true;
    const behaviorStatement = shown?.behaviorStatement ?? goal.behaviorStatement;
    const title = shown?.title || behaviorStatement;
    return {
      id: goal.id,
      behaviorStatement,
      overarchingObjective: shown ? shown.overarchingObjective : (goal.overarchingObjective ?? null),
      objectivePosture: shown ? shown.objectivePosture : (goal.objectivePosture ?? null),
      displayTitle: title,
      goalWinCount: day?.activeGoalWinCount ?? null,
      cadenceKind: shown?.cadenceKind ?? goal.cadenceKind,
      completedToday: Boolean(eligible && day?.checked),
      renderedLocalDay: args.dayKey,
      fingerprint: eligible && day ? day.fingerprint : "",
      completionEligible: eligible,
      status: shown?.status,
      goalUpdatedAt: shown?.updatedAt ?? "",
      activeWins:
        eligible && day
          ? day.active.map((win) => ({
              id: win.id,
              updatedAt: win.updatedAt,
              title: win.title || title,
            }))
          : [],
      restore: eligible && day ? day.restore : null,
    };
  });
}

export async function setGoalDayCompletion(args: {
  clerkUserId: string;
  commitmentId: string;
  dayKey: string;
  mode: GoalDayMode;
  desired: GoalDayDesired;
  fingerprint: string;
  winId: string | null;
  expectedUpdatedAt: string | null;
  actionId: string | null;
  timeZone: string;
}): Promise<GoalDayCompletionResult> {
  const clerkUserId = args.clerkUserId.trim();
  const commitmentId = args.commitmentId.trim();
  const dayKey = args.dayKey.trim();
  const fingerprint = args.fingerprint.trim();
  const timeZone = resolveUserTimezone(args.timeZone);
  if (!clerkUserId || !UUID_RE.test(commitmentId) || !isValidOccurredOnDateKey(dayKey)) {
    return { ok: false, reason: "invalid_input" };
  }
  if (args.mode !== "today" && args.mode !== "selected") {
    return { ok: false, reason: "invalid_input" };
  }
  if (args.desired !== "checked" && args.desired !== "unchecked") {
    return { ok: false, reason: "invalid_input" };
  }
  if (!FINGERPRINT_RE.test(fingerprint)) {
    return { ok: false, reason: "invalid_input" };
  }
  const winId = args.winId?.trim() || null;
  const expectedUpdatedAt = args.expectedUpdatedAt?.trim() || null;
  const actionId = args.actionId?.trim() || null;
  if (winId && !UUID_RE.test(winId)) return { ok: false, reason: "invalid_input" };
  if (expectedUpdatedAt && !STAMP_RE.test(expectedUpdatedAt)) {
    return { ok: false, reason: "invalid_input" };
  }
  if (winId && !expectedUpdatedAt) return { ok: false, reason: "invalid_input" };
  if (args.desired === "checked" && !winId && (!actionId || !UUID_RE.test(actionId))) {
    return { ok: false, reason: "invalid_input" };
  }

  const todayKey = getDateKeyInTimezone(new Date(), timeZone);
  if (!isValidOccurredOnDateKey(todayKey)) return { ok: false, reason: "invalid_day" };
  if (dayKey > todayKey) return { ok: false, reason: "future" };
  if (args.mode === "today" && dayKey !== todayKey) return { ok: false, reason: "stale_today" };

  const range = localDayUtcRange(dayKey, timeZone);
  const noon = occurredAtIsoFromLocalDateKey(dayKey, timeZone);
  if (!range || !noon) return { ok: false, reason: "invalid_day" };

  const { data, error } = await supabaseServer.rpc("v2_set_goal_day_completion", {
    p_clerk_user_id: clerkUserId,
    p_commitment_id: commitmentId,
    p_day_key: dayKey,
    p_today: todayKey,
    p_mode: args.mode,
    p_desired: args.desired,
    p_day_start: range.startUtcIso,
    p_day_end: range.endUtcIso,
    p_occurred_at: noon,
    p_daily_accomplishment_id: dailyGoalCompletionId(commitmentId, dayKey),
    p_fingerprint: fingerprint,
    p_win_id: winId,
    p_expected_win_updated_at: expectedUpdatedAt,
    p_action_id: actionId,
  });

  if (error) {
    console.error("[v2-goal-day-completion] database_failure", {
      code: error.code ?? "unknown",
    });
    return { ok: false, reason: "database_failure" };
  }

  const row = asRecord(data);
  const result = typeof row?.result === "string" ? row.result : "";
  const reason = typeof row?.reason === "string" ? row.reason : result;
  if (
    result === "checked" ||
    result === "unchecked" ||
    result === "already_checked" ||
    result === "already_unchecked"
  ) {
    const snapshot = parseGoalDaySnapshot(row);
    if (!snapshot) return { ok: false, reason: "database_failure" };
    const winIdOut = typeof row?.win_id === "string" && UUID_RE.test(row.win_id) ? row.win_id : null;
    return { ok: true, result, reason, snapshot, winId: winIdOut };
  }

  if (reason === "future" || reason === "stale_today" || reason === "invalid_day") {
    return { ok: false, reason };
  }
  if (reason === "stale" || reason === "not_on_day" || reason === "ambiguous" || reason === "active_exists" || reason === "restore_identity_required" || reason === "action_occupied") {
    return { ok: false, reason: "stale" };
  }
  if (reason === "ineligible" || reason === "invalid_goal") {
    return { ok: false, reason: "ineligible" };
  }
  if (reason === "not_found" || reason === "not_restorable") {
    return { ok: false, reason: "not_found" };
  }
  if (reason === "account_deletion_blocked") {
    return { ok: false, reason: "account_deletion_blocked" };
  }
  if (reason === "invalid_input" || reason === "invalid_day") {
    return { ok: false, reason };
  }
  return { ok: false, reason: "conflict" };
}
