import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";

const DAY_MS = 86_400_000;

/**
 * Calendar days since identity intake was completed, in the member's timezone.
 * Day 0 is the completion date. A missing or unreadable timestamp is not a day.
 */
export function experienceDayFromIntake(
  completedAt: string | null | undefined,
  now: Date,
  timeZone: unknown
): number | null {
  if (typeof completedAt !== "string" || !completedAt.trim()) return null;
  const completed = new Date(completedAt);
  if (Number.isNaN(completed.getTime())) return null;
  const zone = resolveUserTimezone(timeZone);
  const start = Date.parse(`${getDateKeyInTimezone(completed, zone)}T00:00:00Z`);
  const today = Date.parse(`${getDateKeyInTimezone(now, zone)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(today) || today < start) return null;
  return Math.round((today - start) / DAY_MS);
}
