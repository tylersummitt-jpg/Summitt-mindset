import { createHash } from "crypto";
import { getDateKeyInTimezone } from "@/lib/timezone";

const DAILY_COMPLETION_PREFIX = "summitt-victory-room-complete:v1";

const EXPLICIT_LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Stored calendar day. Null when the victory has no explicit local date. */
export function explicitAccomplishmentLocalDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.trim();
  return EXPLICIT_LOCAL_DATE.test(day) ? day : null;
}

/**
 * The calendar day a victory belongs to.
 * An explicit local date is authoritative and is never overridden by occurred_at.
 * Without one, a timestamp fallback preserves older rows. Coaching context uses
 * known_time_only so an unknown clock time does not become an established day.
 */
export function accomplishmentCalendarDay(args: {
  occurredAt: string | null | undefined;
  occurredLocalDate: unknown;
  occurredTimeKnown?: boolean | null;
  timeZone: string;
  timestampFallback: "always" | "known_time_only";
}): string | null {
  const explicit = explicitAccomplishmentLocalDate(args.occurredLocalDate);
  if (explicit) return explicit;
  if (args.timestampFallback === "known_time_only" && args.occurredTimeKnown === false) return null;
  if (!args.occurredAt) return null;
  const parsed = new Date(args.occurredAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return getDateKeyInTimezone(parsed, args.timeZone);
}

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
