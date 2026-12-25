/**
 * Authenticated Main Goal day read for the later widget.
 * The database function owns roster order, deletion denial, and snapshots.
 * This module validates the raw coherent payload before the shared parser
 * can erase missing fields, then bounds the widget view.
 */

import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import { localDayUtcRange } from "@/lib/timezone";
import {
  parseGoalDaySnapshot,
  type GoalDaySnapshot,
} from "@/lib/v2-goal-day-completion";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export type MainGoalDayAction = "check" | "uncheck" | "restore" | "choose_win";

export type MainGoalDayTarget = {
  id: string;
  updatedAt: string;
};

export type MainGoalDayGoal = {
  id: string;
  behaviorStatement: string;
  displayTitle: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  cadenceKind: string;
  checked: boolean;
  fingerprint: string;
  goalUpdatedAt: string;
  goalWinCount: number;
  action: MainGoalDayAction;
  target: MainGoalDayTarget | null;
};

export type MainGoalDayReadSuccess = {
  ok: true;
  goals: MainGoalDayGoal[];
};

export type MainGoalDayReadFailure = {
  ok: false;
  reason:
    | "invalid_input"
    | "invalid_day"
    | "account_deletion_blocked"
    | "unavailable";
};

export type MainGoalDayReadResult = MainGoalDayReadSuccess | MainGoalDayReadFailure;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isCanonicalStamp(value: unknown): value is string {
  return typeof value === "string" && STAMP_RE.test(value);
}

function rawWinComplete(value: unknown): boolean {
  const row = asRecord(value);
  if (!row) return false;
  return typeof row.id === "string" && UUID_RE.test(row.id) && isCanonicalStamp(row.updated_at);
}

/**
 * Inspect the raw snapshot before parseGoalDaySnapshot can coerce a missing
 * checked field to false or accept an empty goal updated_at.
 */
function rawSnapshotComplete(value: unknown): boolean {
  const row = asRecord(value);
  if (!row) return false;
  if (typeof row.checked !== "boolean") return false;
  if (typeof row.qualifying_count !== "number" || !Number.isInteger(row.qualifying_count)) return false;
  if (typeof row.active_goal_win_count !== "number" || !Number.isInteger(row.active_goal_win_count)) {
    return false;
  }
  if (!Array.isArray(row.active) || !row.active.every(rawWinComplete)) return false;
  if (!Object.hasOwn(row, "restore")) return false;
  if (row.restore !== null && !rawWinComplete(row.restore)) return false;
  const goal = asRecord(row.goal);
  if (!goal || !isCanonicalStamp(goal.updated_at)) return false;
  if (typeof goal.eligible !== "boolean") return false;
  return true;
}

function presentMainGoal(snapshot: GoalDaySnapshot): MainGoalDayGoal | null {
  if (snapshot.goal.status !== "active" || snapshot.goal.eligible !== true) return null;
  if (!isCanonicalStamp(snapshot.goal.updatedAt)) return null;
  if (!Number.isInteger(snapshot.activeGoalWinCount) || snapshot.activeGoalWinCount < 0) return null;
  if (!Number.isInteger(snapshot.qualifyingCount) || snapshot.qualifyingCount < 0) return null;
  if (snapshot.activeGoalWinCount < snapshot.qualifyingCount) return null;
  if (snapshot.checked !== snapshot.qualifyingCount > 0) return null;
  if (snapshot.active.length !== snapshot.qualifyingCount) return null;
  if (snapshot.restore && (snapshot.checked || snapshot.qualifyingCount !== 0)) return null;
  if (snapshot.active.some((win) => !isCanonicalStamp(win.updatedAt))) return null;
  if (snapshot.restore && !isCanonicalStamp(snapshot.restore.updatedAt)) return null;

  const displayTitle = snapshot.goal.title || snapshot.goal.behaviorStatement;
  let action: MainGoalDayAction;
  let target: MainGoalDayTarget | null = null;

  if (snapshot.checked) {
    if (snapshot.qualifyingCount > 1) {
      action = "choose_win";
    } else {
      const only = snapshot.active[0];
      if (!only) return null;
      action = "uncheck";
      target = { id: only.id, updatedAt: only.updatedAt };
    }
  } else if (snapshot.restore) {
    action = "restore";
    target = { id: snapshot.restore.id, updatedAt: snapshot.restore.updatedAt };
  } else {
    action = "check";
  }

  if (action === "check" && target !== null) return null;
  if (action === "choose_win" && target !== null) return null;
  if ((action === "uncheck" || action === "restore") && (!target || !isCanonicalStamp(target.updatedAt))) {
    return null;
  }

  return {
    id: snapshot.goal.id,
    behaviorStatement: snapshot.goal.behaviorStatement,
    displayTitle,
    overarchingObjective: snapshot.goal.overarchingObjective,
    objectivePosture: snapshot.goal.objectivePosture,
    cadenceKind: snapshot.goal.cadenceKind,
    checked: snapshot.checked,
    fingerprint: snapshot.fingerprint,
    goalUpdatedAt: snapshot.goal.updatedAt,
    goalWinCount: snapshot.activeGoalWinCount,
    action,
    target,
  };
}

export function presentMainGoalDayRead(value: unknown, expectedDayKey: string): MainGoalDayReadResult {
  const row = asRecord(value);
  if (!row) return { ok: false, reason: "unavailable" };
  if (row.ok === false) {
    if (row.reason === "account_deletion_blocked") {
      return { ok: false, reason: "account_deletion_blocked" };
    }
    if (row.reason === "invalid_input" || row.reason === "invalid_day") {
      return { ok: false, reason: row.reason };
    }
    return { ok: false, reason: "unavailable" };
  }
  if (row.ok !== true || !Array.isArray(row.goals)) {
    return { ok: false, reason: "unavailable" };
  }
  if (typeof row.day_key !== "string" || row.day_key !== expectedDayKey) {
    return { ok: false, reason: "unavailable" };
  }
  if (row.goals.length > 3) return { ok: false, reason: "unavailable" };

  const goals: MainGoalDayGoal[] = [];
  const seen = new Set<string>();
  for (const item of row.goals) {
    const entry = asRecord(item);
    const commitmentId = typeof entry?.commitment_id === "string" ? entry.commitment_id : "";
    if (!commitmentId || seen.has(commitmentId) || !rawSnapshotComplete(entry?.snapshot)) {
      return { ok: false, reason: "unavailable" };
    }
    seen.add(commitmentId);
    const snapshot = parseGoalDaySnapshot(entry?.snapshot);
    if (!snapshot || snapshot.goal.id !== commitmentId) {
      return { ok: false, reason: "unavailable" };
    }
    const presented = presentMainGoal(snapshot);
    if (!presented) return { ok: false, reason: "unavailable" };
    goals.push(presented);
  }
  return { ok: true, goals };
}

export async function readMainGoalDay(args: {
  clerkUserId: string;
  dayKey: string;
  timeZone: string;
}): Promise<MainGoalDayReadResult> {
  const clerkUserId = args.clerkUserId.trim();
  const dayKey = args.dayKey.trim();
  if (!clerkUserId || !dayKey) return { ok: false, reason: "invalid_input" };

  const range = localDayUtcRange(dayKey, args.timeZone);
  if (!range) return { ok: false, reason: "invalid_day" };

  const { data, error } = await supabaseServer.rpc("v2_main_goal_day_read", {
    p_clerk_user_id: clerkUserId,
    p_day_key: dayKey,
    p_day_start: range.startUtcIso,
    p_day_end: range.endUtcIso,
  });
  if (error) {
    console.error("[v2-main-goal-day] database_failure", {
      code: error.code ?? "unknown",
    });
    return { ok: false, reason: "unavailable" };
  }
  return presentMainGoalDayRead(data, dayKey);
}
