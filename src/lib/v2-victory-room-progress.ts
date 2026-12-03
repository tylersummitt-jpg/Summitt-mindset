import { createHash } from "crypto";

const DAILY_COMPLETION_PREFIX = "summitt-victory-room-complete:v1";

/** Stable accomplishment id for one goal on one member-local day. Repeats replay; they do not insert another win. */
export function dailyGoalCompletionId(goalId: string, dayKey: string): string {
  const hex = createHash("sha256")
    .update(`${DAILY_COMPLETION_PREFIX}:${goalId}:${dayKey}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Distinct coached goals that have a qualifying Goal Win.
 * Partials, misses, and Proud Moments do not count. Extra wins for the same goal count once.
 */
export function coachedGoalIdsCompletedOnDay(
  coachedIds: readonly string[],
  rows: readonly { commitmentId: string | null; winKind: string }[]
): string[] {
  const coached = new Set(coachedIds);
  const found = new Set<string>();
  for (const row of rows) {
    if (row.winKind !== "goal_win") continue;
    if (!row.commitmentId || !coached.has(row.commitmentId)) continue;
    found.add(row.commitmentId);
  }
  return [...found];
}
