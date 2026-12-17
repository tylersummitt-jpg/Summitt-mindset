/**
 * Pure Victory Calendar month / grid helpers.
 * Client-safe. No DB, auth, SMS, Sol, media, or persistence.
 *
 * Weekday-of-date uses Gregorian UTC calendar math (Date.UTC + getUTCDay).
 * Timezone conversion is not used here — callers bucket Wins and "today"
 * with timezone helpers separately.
 */

import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";

const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const VICTORY_CALENDAR_PATH = "/dashboard/victory-room";
export const VICTORY_CALENDAR_WEEKDAY_LABELS = ["S", "M", "T", "W", "T", "F", "S"] as const;

export const VICTORY_CALENDAR_SLOT_COUNT = 42;
export const VICTORY_CALENDAR_WEEKDAY_COUNT = 7;

export type VictoryCalendarSlot =
  | { kind: "blank" }
  | { kind: "day"; dateKey: string; dayOfMonth: number };

export function parseVictoryCalendarMonthKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = MONTH_KEY_RE.exec(raw.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m)) return null;
  const dt = new Date(Date.UTC(y, m - 1, 1));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1) return null;
  return `${match[1]}-${match[2]}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatMonthKey(y: number, monthIndexZeroBased: number): string {
  const dt = new Date(Date.UTC(y, monthIndexZeroBased, 1));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}`;
}

/**
 * Visible month: missing/malformed/future → current member-local month.
 * Historical valid YYYY-MM is kept. Normalized YYYY-MM lexical compare is chronological.
 */
export function resolveVisibleVictoryCalendarMonth(args: {
  requestedMonth: unknown;
  currentMonthKey: string;
}): string | null {
  const current = parseVictoryCalendarMonthKey(args.currentMonthKey);
  if (!current) {
    return parseVictoryCalendarMonthKey(args.requestedMonth);
  }
  const requested = parseVictoryCalendarMonthKey(args.requestedMonth);
  if (!requested) return current;
  if (requested > current) return current;
  return requested;
}

export function previousVictoryCalendarMonth(monthKey: unknown): string | null {
  const parsed = parseVictoryCalendarMonthKey(monthKey);
  if (!parsed) return null;
  const y = Number(parsed.slice(0, 4));
  const m = Number(parsed.slice(5, 7));
  return formatMonthKey(y, m - 2);
}

export function nextVictoryCalendarMonth(monthKey: unknown): string | null {
  const parsed = parseVictoryCalendarMonthKey(monthKey);
  if (!parsed) return null;
  const y = Number(parsed.slice(0, 4));
  const m = Number(parsed.slice(5, 7));
  return formatMonthKey(y, m);
}

/**
 * English month label from calendar YYYY-MM pieces (UTC), e.g. "September 2026".
 * Uses Date.UTC year/month indexes — never Date-string parsing of YYYY-MM.
 */
export function formatVictoryCalendarMonthLabel(monthKey: unknown): string | null {
  const parsed = parseVictoryCalendarMonthKey(monthKey);
  if (!parsed) return null;
  const y = Number(parsed.slice(0, 4));
  const m = Number(parsed.slice(5, 7));
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

function daysInCalendarMonth(year: number, monthIndexZeroBased: number): number {
  return new Date(Date.UTC(year, monthIndexZeroBased + 1, 0)).getUTCDate();
}

/**
 * Fixed 6×7 Sunday-first grid. Leading/trailing cells are blanks (not adjacent-month dates).
 */
export function buildVictoryCalendarGrid(monthKey: unknown): VictoryCalendarSlot[] | null {
  const parsed = parseVictoryCalendarMonthKey(monthKey);
  if (!parsed) return null;
  const year = Number(parsed.slice(0, 4));
  const month = Number(parsed.slice(5, 7));
  const monthIndex = month - 1;
  const leadingBlanks = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const daysInMonth = daysInCalendarMonth(year, monthIndex);
  const slots: VictoryCalendarSlot[] = [];

  for (let i = 0; i < leadingBlanks; i++) {
    slots.push({ kind: "blank" });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    slots.push({
      kind: "day",
      dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
      dayOfMonth: day,
    });
  }
  while (slots.length < VICTORY_CALENDAR_SLOT_COUNT) {
    slots.push({ kind: "blank" });
  }

  return slots.length === VICTORY_CALENDAR_SLOT_COUNT ? slots : null;
}

export type VictoryCalendarPageState = {
  monthKey: string;
  selectedDay: string;
};

/** A real calendar day on or before the member-local today. Invalid and future values are rejected. */
function acceptedCalendarDay(raw: unknown, todayKey: string): string | null {
  if (typeof raw !== "string") return null;
  const day = raw.trim();
  if (!isValidOccurredOnDateKey(day) || day > todayKey) return null;
  return day;
}

/**
 * One selected accomplishment day and one browsed month.
 * Day wins over a legacy goalsDay. A missing, invalid, or future day falls through to that
 * legacy value, then to member-local today. A selected day stays selected when it is outside
 * the browsed month. A missing month follows the selected day. An invalid or future month
 * falls back to the current month.
 */
export function resolveVictoryCalendarPageState(args: {
  requestedMonth: unknown;
  requestedDay: unknown;
  todayKey: string;
  requestedGoalsDay?: unknown;
}): VictoryCalendarPageState | null {
  if (!isValidOccurredOnDateKey(args.todayKey)) return null;
  const currentMonthKey = args.todayKey.slice(0, 7);
  const selectedDay =
    acceptedCalendarDay(args.requestedDay, args.todayKey) ??
    acceptedCalendarDay(args.requestedGoalsDay, args.todayKey) ??
    args.todayKey;

  const monthSupplied = typeof args.requestedMonth === "string" && args.requestedMonth.trim() !== "";
  let monthKey: string;
  if (!monthSupplied) {
    monthKey = selectedDay.slice(0, 7);
  } else {
    monthKey =
      resolveVisibleVictoryCalendarMonth({
        requestedMonth: args.requestedMonth,
        currentMonthKey,
      }) ?? currentMonthKey;
  }
  if (monthKey > currentMonthKey) monthKey = currentMonthKey;
  return { monthKey, selectedDay };
}

/**
 * Calendar navigation. `month` is the browsed month and `day` is the selected accomplishment
 * day, including when that day is outside the month. Today on the current month is the bare path.
 * Legacy goalsDay is never written.
 */
const VIEW_PARAM_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/** Serializable calendar navigation. Omitted on the Victory Room, which keeps its own href. */
export type VictoryCalendarNavigation = {
  path: string;
  monthParam: string;
  dayParam: string;
  preserve?: { month?: string; day?: string };
};

function internalCalendarPath(path: string): string | null {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#")
  ) {
    return null;
  }
  return path;
}

/**
 * Goal-calendar href. Origin month and day stay on their existing names.
 * The browsed month and selected day use the supplied names.
 * The current month and today omit those view parameters.
 * An external or colliding path returns null.
 */
export function buildScopedVictoryCalendarHref(args: {
  navigation: VictoryCalendarNavigation;
  monthKey: string;
  currentMonthKey: string;
  todayKey: string;
  dayKey?: string | null;
}): string | null {
  const path = internalCalendarPath(args.navigation.path);
  const monthParam = args.navigation.monthParam;
  const dayParam = args.navigation.dayParam;
  if (!path || !VIEW_PARAM_RE.test(monthParam) || !VIEW_PARAM_RE.test(dayParam)) return null;
  if (monthParam === "month" || monthParam === "day" || dayParam === "month" || dayParam === "day" || monthParam === dayParam) {
    return null;
  }
  if (!isValidOccurredOnDateKey(args.todayKey)) return null;
  const current = parseVictoryCalendarMonthKey(args.currentMonthKey) ?? args.todayKey.slice(0, 7);
  let month = parseVictoryCalendarMonthKey(args.monthKey);
  if (!month || month > current) month = current;
  const requested = typeof args.dayKey === "string" ? args.dayKey.trim() : "";
  const day = isValidOccurredOnDateKey(requested) && requested <= args.todayKey ? requested : args.todayKey;
  const params = new URLSearchParams();
  const preserveMonth =
    typeof args.navigation.preserve?.month === "string" && parseVictoryCalendarMonthKey(args.navigation.preserve.month)
      ? args.navigation.preserve.month
      : undefined;
  const preserveDay =
    typeof args.navigation.preserve?.day === "string" && isValidOccurredOnDateKey(args.navigation.preserve.day)
      ? args.navigation.preserve.day
      : undefined;
  if (preserveMonth) params.set("month", preserveMonth);
  if (preserveDay) params.set("day", preserveDay);
  if (!(month === current && day === args.todayKey)) {
    params.set(monthParam, month);
    params.set(dayParam, day);
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/**
 * Same day rules as the Victory Room calendar, on a member page that already
 * owns `month` and `day`. The scoped helper refuses those names.
 */
export function buildLocatedVictoryCalendarHref(args: {
  path: string;
  monthKey: string;
  currentMonthKey: string;
  todayKey: string;
  dayKey?: string | null;
}): string | null {
  const path = internalCalendarPath(args.path);
  if (!path) return null;
  if (!isValidOccurredOnDateKey(args.todayKey)) return path;
  const current = parseVictoryCalendarMonthKey(args.currentMonthKey) ?? args.todayKey.slice(0, 7);
  let month = parseVictoryCalendarMonthKey(args.monthKey);
  if (!month || month > current) month = current;
  const requested = acceptedCalendarDay(args.dayKey, args.todayKey);
  const day = requested ?? args.todayKey;
  if (month === current && day === args.todayKey) return path;
  return `${path}?month=${encodeURIComponent(month)}&day=${encodeURIComponent(day)}`;
}

export function buildVictoryCalendarHref(args: {
  monthKey: string;
  currentMonthKey: string;
  todayKey: string;
  dayKey?: string | null;
}): string {
  if (!isValidOccurredOnDateKey(args.todayKey)) return VICTORY_CALENDAR_PATH;
  const current = parseVictoryCalendarMonthKey(args.currentMonthKey) ?? args.todayKey.slice(0, 7);
  let month = parseVictoryCalendarMonthKey(args.monthKey);
  if (!month || month > current) month = current;
  const requested = acceptedCalendarDay(args.dayKey, args.todayKey);
  const day = requested ?? args.todayKey;
  if (month === current && day === args.todayKey) return VICTORY_CALENDAR_PATH;
  return `${VICTORY_CALENDAR_PATH}?month=${encodeURIComponent(month)}&day=${encodeURIComponent(day)}`;
}

function calendarUtcDate(dateKey: string): Date | null {
  if (!isValidOccurredOnDateKey(dateKey)) return null;
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** "September 14, 2026" from calendar YYYY-MM-DD pieces (UTC), not Date-string parsing. */
export function formatVictoryCalendarLongDate(dateKey: unknown): string | null {
  if (typeof dateKey !== "string") return null;
  const dt = calendarUtcDate(dateKey);
  if (!dt) return null;
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(dt);
}

/** "September 14" heading for selected-day detail. */
export function formatVictoryCalendarDayHeading(dateKey: unknown): string | null {
  if (typeof dateKey !== "string") return null;
  const dt = calendarUtcDate(dateKey);
  if (!dt) return null;
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(dt);
}

/**
 * Single date parameter. Missing, malformed, and future values stay on today.
 * The Victory Room page does not use this alone; it resolves day, then legacy goalsDay, then today.
 */
export function resolveGoalsDay(args: { requestedDay: unknown; todayKey: string }): string | null {
  if (!isValidOccurredOnDateKey(args.todayKey)) return null;
  if (typeof args.requestedDay !== "string") return args.todayKey;
  const day = args.requestedDay.trim();
  if (!isValidOccurredOnDateKey(day) || day > args.todayKey) return args.todayKey;
  return day;
}

export function formatGoalsDayHeading(dayKey: string, todayKey: string): string | null {
  const dt = calendarUtcDate(dayKey);
  if (!dt || !isValidOccurredOnDateKey(todayKey)) return null;
  const date = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(dt);
  return dayKey === todayKey ? `Today, ${date}` : date;
}

export function victoryCalendarDayAccessibleName(args: {
  dateKey: string;
  winCount: number;
  isToday: boolean;
  hasGoalWin?: boolean;
  hasProudMoment?: boolean;
}): string | null {
  const date = formatVictoryCalendarLongDate(args.dateKey);
  if (!date) return null;
  const n = Number.isFinite(args.winCount) ? Math.max(0, Math.floor(args.winCount)) : 0;
  const winPart =
    n === 0
      ? "no Victories"
      : n === 1
        ? args.hasGoalWin
          ? "1 Goal Win"
          : args.hasProudMoment
            ? "1 Proud Moment"
            : "1 Victory"
        : `${n} Victories`;
  return args.isToday ? `Today, ${date}, ${winPart}` : `${date}, ${winPart}`;
}
