/**
 * Validates a structured Daily Texts decision and executes it through the
 * atomic preference function. This file does not interpret English.
 */

import { describeSmsPreferenceReceipt } from "@/lib/sms-preference-history";
import { recordSmsPreferenceChange } from "@/lib/sms-preference-history-write";
import { supabaseServer } from "@/lib/supabase-server";
import {
  DEFAULT_SMS_LOCAL_MINUTE,
  SMS_WEEKDAYS,
  STANDARD_SMS_TIME_ZONES,
  REPRESENTABLE_PAUSE_DAYS,
  defaultWeeklySchedule,
  displayScheduleForAccount,
  formatLocalMinuteLabel,
  localCalendarDateStartUtc,
  localClockParts,
  pauseResumePresentation,
  resolveAccountSmsTimezone,
  type AccountTimezoneSource,
  type SmsWeekday,
  type SmsWeeklySchedule,
} from "@/lib/sms-account-schedule";
import { utcInstantForLocalMinute } from "@/lib/sms-proactive-schedule";
import type { V2UserSmsCommsPreferencesRead } from "@/lib/v2-sms-comms-preferences";
import type { TextScheduleExecutionReceipt } from "@/lib/inbound-sol-accepted-decision";

export const TEXT_SCHEDULE_PLAN_VERSION = "text_schedule_plan_v1" as const;

const SUPPORTED_ZONES = new Set(STANDARD_SMS_TIME_ZONES.map((option) => option.zone));
const WEEKDAY_SET = new Set<string>(SMS_WEEKDAYS);

export type TextScheduleInquiry = "none" | "read";
export type TextScheduleAction =
  | "none"
  | "replace"
  | "add"
  | "disable"
  | "set_time"
  | "enabled_time"
  | "every_day"
  | "cadence"
  | "clarify";
export type TextScheduleTimeAuthority = "stated" | "keep" | "default" | "unclear";
export type TextScheduleCadence = "every_other_day" | "every_3_days" | "clear" | null;
export type TextSchedulePause = "none" | "until" | "indefinite" | "resume" | "clarify";
export type TextScheduleTimezoneAction = "none" | "set" | "clarify";

export type TextScheduleDay = {
  weekday: SmsWeekday;
  local_minute: number | null;
};

export type TextScheduleDecision = {
  inquiry: TextScheduleInquiry;
  schedule: TextScheduleAction;
  days: TextScheduleDay[];
  time_authority: TextScheduleTimeAuthority;
  cadence: TextScheduleCadence;
  pause: TextSchedulePause;
  pause_for_days: number | null;
  pause_until_local_date: string | null;
  timezone_action: TextScheduleTimezoneAction;
  timezone: string | null;
};

export const EMPTY_TEXT_SCHEDULE: TextScheduleDecision = {
  inquiry: "none",
  schedule: "none",
  days: [],
  time_authority: "keep",
  cadence: null,
  pause: "none",
  pause_for_days: null,
  pause_until_local_date: null,
  timezone_action: "none",
  timezone: null,
};

export type TextScheduleSeen = {
  weekly_schedule: SmsWeeklySchedule | null;
  schedule_timezone: string | null;
  pause_until: string | null;
  pause_indefinite: boolean;
  cadence_override: string | null;
  weekend_send_policy: string | null;
};

export type TextScheduleNow = {
  readable: boolean;
  explicit: boolean;
  timezone: string | null;
  timezone_known: boolean;
  timezone_source: AccountTimezoneSource | "unreadable";
  days: TextScheduleDay[];
  paused: "no" | "until" | "indefinite";
  pause_until: string | null;
  legacy_cadence: "every_other_day" | "every_3_days" | null;
  weekend_restriction: "weekdays_only" | null;
  seen: TextScheduleSeen | null;
  /** Original message calendar date in the current delivery zone. Null when that zone is unconfirmed. */
  local_date: string | null;
  /** Original message calendar date in each supported delivery zone. */
  zone_local_dates: Record<string, string>;
};

export type TextSchedulePlan = {
  version: typeof TEXT_SCHEDULE_PLAN_VERSION;
  inquiry: TextScheduleInquiry;
  /** Frozen commit. Null when this turn must not call the preference function. */
  commit: Record<string, unknown> | null;
  withheld: "unreadable" | null;
};

export type TextScheduleTransport =
  | "none"
  | "read"
  | "receipt"
  | "confirmed_failure"
  | "uncertain"
  | "unreadable";

export type DeliveryDayFact = {
  weekday: SmsWeekday;
  local_minute: number;
  clock_label: string;
};

export type DeliveryScheduleFact = {
  timezone: string | null;
  timezone_abbreviation: string | null;
  timezone_known: boolean;
  days: DeliveryDayFact[];
  resume_on: string | null;
  resume_on_label: string | null;
  resume_weekday_enabled: boolean | null;
};

export type TextScheduleWriterFact = {
  transport: TextScheduleTransport;
  inquiry: TextScheduleInquiry;
  receipt: TextScheduleExecutionReceipt | null;
  current: TextScheduleNow | null;
  /** Post-write delivery times. Present only when a database receipt exists. */
  confirmed_schedule: DeliveryScheduleFact | null;
  /** Pre-write delivery times. Present only for a read that did not save. */
  current_schedule: DeliveryScheduleFact | null;
  confirmed_error: string | null;
};

/** Year-round label when no single upcoming delivery establishes a seasonal abbreviation. */
export function yearRoundZoneAbbreviation(zone: string): string | null {
  switch (zone.trim()) {
    case "America/New_York":
      return "ET";
    case "America/Chicago":
      return "CT";
    case "America/Denver":
      return "MT";
    case "America/Los_Angeles":
      return "PT";
    case "America/Anchorage":
      return "AKT";
    case "Pacific/Honolulu":
      return "HST";
    case "America/Phoenix":
      return "MST";
    default:
      return null;
  }
}

/** Short daylight-saving abbreviation for a real zone. Never invents one. */
export function timeZoneAbbreviation(zone: string, at: Date): string | null {
  const trimmed = zone.trim();
  if (!trimmed) return null;
  try {
    const name =
      new Intl.DateTimeFormat("en-US", { timeZone: trimmed, timeZoneName: "short" })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")
        ?.value?.trim() ?? "";
    if (!name || name === trimmed || name.startsWith("GMT") || name.startsWith("UTC")) return null;
    return name;
  } catch {
    return null;
  }
}

function calendarDateKey(at: Date, zone: string): string | null {
  const parts = localClockParts(at.toISOString(), zone);
  if (!parts) return null;
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${parts.year}-${month}-${day}`;
}

function zoneLocalDates(at: Date): Record<string, string> {
  const dates: Record<string, string> = {};
  for (const option of STANDARD_SMS_TIME_ZONES) {
    const key = calendarDateKey(at, option.zone);
    if (key) dates[option.zone] = key;
  }
  return dates;
}

function addCalendarDays(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const nextMonth = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const nextDay = String(utc.getUTCDate()).padStart(2, "0");
  return `${utc.getUTCFullYear()}-${nextMonth}-${nextDay}`;
}

/** Abbreviation at the next exact local delivery of this weekday, on or after notBefore. */
function abbreviationForWeekdayDelivery(args: {
  zone: string;
  weekday: SmsWeekday;
  minute: number;
  notBefore: Date;
}): string | null {
  const start = calendarDateKey(args.notBefore, args.zone);
  if (!start) return null;
  for (let offset = 0; offset <= 7; offset += 1) {
    const ymd = addCalendarDays(start, offset);
    const noon = utcInstantForLocalMinute(ymd, 12 * 60, args.zone);
    if (!noon) continue;
    if (localClockParts(noon, args.zone)?.weekday !== args.weekday) continue;
    const instant = utcInstantForLocalMinute(ymd, args.minute, args.zone);
    if (Date.parse(instant ?? "") < args.notBefore.getTime()) continue;
    // A missing local minute is a spring-forward gap. Do not label the
    // scheduler's later minute as if the requested minute existed.
    if (!instant) return null;
    return timeZoneAbbreviation(args.zone, new Date(instant));
  }
  return null;
}

function deliveryReference(at: Date, pauseUntil?: string | null): Date {
  const pauseMs = pauseUntil ? Date.parse(pauseUntil) : NaN;
  if (Number.isFinite(pauseMs) && pauseMs > at.getTime()) return new Date(pauseMs);
  return at;
}

function deliveryScheduleFact(args: {
  week: SmsWeeklySchedule | null;
  zone: string | null;
  known: boolean;
  at: Date;
  pauseUntil?: string | null;
  /** No upcoming delivery is established, so use the year-round zone label. */
  omitSeasonalAbbreviation?: boolean;
}): DeliveryScheduleFact | null {
  if (!args.week) return null;
  const zone = args.known && args.zone ? args.zone : null;
  const resume =
    zone && args.pauseUntil ? pauseResumePresentation(args.pauseUntil, zone, args.week) : null;
  const notBefore = deliveryReference(args.at, args.pauseUntil);
  const abbreviations = new Set<string>();
  const days = SMS_WEEKDAYS.flatMap((weekday) => {
    const minute = args.week?.[weekday];
    if (minute == null) return [];
    const clock = formatLocalMinuteLabel(minute).replace(":00", "");
    const seasonal =
      zone && !args.omitSeasonalAbbreviation
        ? abbreviationForWeekdayDelivery({ zone, weekday, minute, notBefore })
        : null;
    const abbreviation = seasonal ?? (zone ? yearRoundZoneAbbreviation(zone) : null);
    if (abbreviation) abbreviations.add(abbreviation);
    return [
      {
        weekday,
        local_minute: minute,
        clock_label: abbreviation ? `${clock} ${abbreviation}` : clock,
      },
    ];
  });
  const shared = abbreviations.size === 1 ? [...abbreviations][0]! : null;
  return {
    timezone: zone,
    timezone_abbreviation: shared,
    timezone_known: Boolean(zone),
    resume_on: resume?.resume_on ?? null,
    resume_on_label: resume?.resume_on_label ?? null,
    resume_weekday_enabled: resume?.resume_weekday_enabled ?? null,
    days,
  };
}

function savedWeek(saved: TextScheduleExecutionReceipt["saved"]): SmsWeeklySchedule {
  const raw = saved.weekly_schedule;
  if (raw && typeof raw === "object") {
    const week = emptyWeek();
    for (const day of SMS_WEEKDAYS) {
      const value = raw[day];
      week[day] = typeof value === "number" && Number.isInteger(value) ? value : null;
    }
    return week;
  }
  return displayScheduleForAccount({
    explicitSchedule: null,
    weekendSendPolicy: saved.weekend_send_policy === "weekdays_only" ? "weekdays_only" : null,
  });
}

function factAt(receipt: TextScheduleExecutionReceipt | null, at: Date | undefined): Date {
  const parsed = receipt ? Date.parse(receipt.anchored_at) : NaN;
  if (Number.isFinite(parsed)) return new Date(parsed);
  return at ?? new Date();
}

function confirmedDelivery(receipt: TextScheduleExecutionReceipt, current: TextScheduleNow | null, at: Date): DeliveryScheduleFact | null {
  const savedZone = receipt.saved.schedule_timezone?.trim() ?? "";
  const zoneChanged = receipt.outcomes.timezone === "saved" || receipt.outcomes.timezone === "already_set";
  let zone: string | null = null;
  let known = false;
  if (zoneChanged) {
    zone = savedZone || null;
    known = savedZone.length > 0;
  } else if (savedZone) {
    zone = savedZone;
    known = true;
  } else if (current?.timezone_known && current.timezone) {
    zone = current.timezone;
    known = true;
  }
  const explicit = receipt.saved.weekly_schedule != null && typeof receipt.saved.weekly_schedule === "object";
  const cadence = receipt.saved.cadence_override;
  const cadenceHidesNext =
    !explicit && (cadence === "every_other_day" || cadence === "every_3_days");
  return deliveryScheduleFact({
    week: savedWeek(receipt.saved),
    zone,
    known,
    at,
    pauseUntil: receipt.saved.pause_until,
    omitSeasonalAbbreviation: receipt.saved.pause_indefinite === true || cadenceHidesNext,
  });
}

function currentDelivery(current: TextScheduleNow | null, at: Date): DeliveryScheduleFact | null {
  if (!current?.readable) return null;
  return deliveryScheduleFact({
    week: displayScheduleForAccount({
      explicitSchedule: current.seen?.weekly_schedule ?? null,
      weekendSendPolicy: current.explicit ? null : current.weekend_restriction,
    }),
    zone: current.timezone,
    known: current.timezone_known,
    at,
    pauseUntil: current.pause_until,
    omitSeasonalAbbreviation:
      current.paused === "indefinite" || (!current.explicit && current.legacy_cadence != null),
  });
}

const CONFIRMED_ERRORS = [
  "inbound_commit_invalid",
  "inbound_turn_not_owned",
  "inbound_revision_conflict",
  "inbound_receipt_not_persisted",
  "account_deletion",
  "missing_clerk_user_id",
  "sms_consent",
  "receipt_missing",
];

export function parseTextScheduleDecision(raw: unknown): TextScheduleDecision | null {
  if (raw == null) return { ...EMPTY_TEXT_SCHEDULE, days: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const inquiry = row.inquiry === "read" ? "read" : row.inquiry === "none" ? "none" : null;
  const schedule = isSchedule(row.schedule) ? row.schedule : null;
  const time = isTime(row.time_authority) ? row.time_authority : null;
  const pause = isPause(row.pause) ? row.pause : null;
  const timezoneAction = isZone(row.timezone_action) ? row.timezone_action : null;
  if (!inquiry || !schedule || !time || !pause || !timezoneAction) return null;
  if (!Array.isArray(row.days) || row.days.length > 7) return null;
  const days: TextScheduleDay[] = [];
  for (const item of row.days) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const day = item as Record<string, unknown>;
    if (!isWeekday(day.weekday)) return null;
    if (day.local_minute != null && !isMinute(day.local_minute)) return null;
    days.push({
      weekday: day.weekday,
      local_minute: day.local_minute == null ? null : day.local_minute,
    });
  }
  const cadence = parseCadence(row.cadence);
  if (cadence === undefined) return null;
  const pauseForDays = parseDayCount(row.pause_for_days);
  if (pauseForDays === undefined) return null;
  const pauseDate = parseLocalDate(row.pause_until_local_date);
  if (pauseDate === undefined) return null;
  const timezone = parseZone(row.timezone);
  if (timezone === undefined) return null;
  return {
    inquiry,
    schedule,
    days,
    time_authority: time,
    cadence,
    pause,
    pause_for_days: pauseForDays,
    pause_until_local_date: pauseDate,
    timezone_action: timezoneAction,
    timezone,
  };
}

export function buildTextScheduleNow(args: {
  read: V2UserSmsCommsPreferencesRead;
  /** Raw Clerk timezone. A missing value stays unknown. It is not Eastern. */
  clerkTimezone: unknown;
  /** Readable audience timezone. Null is a real absence, not a failed read. */
  audienceTimezone?: unknown;
  /** True only when the audience timezone read failed. A missing row is false. */
  audienceUnreadable?: boolean;
  now?: Date;
}): TextScheduleNow {
  const now = args.now ?? new Date();
  if (!args.read.ok) {
    return unreadable(now);
  }
  const row = args.read.row;
  if (row?.weekly_schedule_invalid) return unreadable(now);
  const explicit = row?.weekly_schedule ?? null;
  const weekend = row?.weekend_send_policy === "weekdays_only" ? "weekdays_only" : null;
  const cadence =
    row?.cadence_override === "every_other_day" || row?.cadence_override === "every_3_days"
      ? row.cadence_override
      : null;
  const resolved = resolveAccountSmsTimezone({
    scheduleTimezone: row?.schedule_timezone ?? null,
    clerkTimezone: args.clerkTimezone,
    audienceTimezone: args.audienceTimezone ?? null,
    audienceUnreadable: args.audienceUnreadable ?? true,
  });
  const timezoneKnown = resolved.source !== "unknown" && resolved.source !== "default" && !resolved.invalidExplicit;
  const pauseUntil = row?.pause_until ?? null;
  const indefinite = row?.pause_indefinite === true;
  const untilActive = pauseUntil != null && Date.parse(pauseUntil) > now.getTime();
  const deliveryZone = timezoneKnown ? resolved.zone : null;
  const effective = explicit
    ? displayScheduleForAccount({ explicitSchedule: explicit, weekendSendPolicy: null })
    : displayScheduleForAccount({ explicitSchedule: null, weekendSendPolicy: weekend });
  return {
    readable: true,
    explicit: explicit != null,
    timezone: deliveryZone,
    timezone_known: timezoneKnown,
    timezone_source: resolved.source,
    days: SMS_WEEKDAYS.map((weekday) => ({ weekday, local_minute: effective[weekday] })),
    paused: indefinite ? "indefinite" : untilActive ? "until" : "no",
    pause_until: indefinite ? null : untilActive ? pauseUntil : null,
    legacy_cadence: explicit ? null : cadence,
    weekend_restriction: explicit ? null : weekend,
    seen: {
      weekly_schedule: explicit,
      schedule_timezone: row?.schedule_timezone ?? null,
      pause_until: pauseUntil,
      pause_indefinite: indefinite,
      cadence_override: row?.cadence_override ?? null,
      weekend_send_policy: row?.weekend_send_policy ?? null,
    },
    local_date: deliveryZone ? calendarDateKey(now, deliveryZone) : null,
    zone_local_dates: zoneLocalDates(now),
  };
}

export function buildTextSchedulePlan(args: {
  decision: TextScheduleDecision;
  now: TextScheduleNow;
  messageSid: string;
  turnToken: string;
  expectedRevision: number;
  anchoredAt: string;
}): TextSchedulePlan {
  const inquiry = args.decision.inquiry;
  const requested = hasMutation(args.decision);
  if (!requested) {
    return { version: TEXT_SCHEDULE_PLAN_VERSION, inquiry, commit: null, withheld: null };
  }
  if (!args.now.readable || !args.now.seen) {
    return { version: TEXT_SCHEDULE_PLAN_VERSION, inquiry, commit: null, withheld: "unreadable" };
  }
  const built = buildCommit({ ...args, seen: args.now.seen, snapshot: args.now });
  return {
    version: TEXT_SCHEDULE_PLAN_VERSION,
    inquiry,
    commit: built,
    withheld: null,
  };
}

export function writerFactFromPlan(args: {
  plan: TextSchedulePlan | null;
  current: TextScheduleNow | null;
  receipt: TextScheduleExecutionReceipt | null;
  transport?: TextScheduleTransport;
  confirmedError?: string | null;
  at?: Date;
}): TextScheduleWriterFact {
  const at = factAt(args.receipt, args.at);
  if (args.receipt) {
    return {
      transport: "receipt",
      inquiry: args.plan?.inquiry ?? "none",
      receipt: args.receipt,
      current: args.current,
      confirmed_schedule: confirmedDelivery(args.receipt, args.current, at),
      current_schedule: null,
      confirmed_error: null,
    };
  }
  if (args.plan?.withheld === "unreadable") {
    return {
      transport: "unreadable",
      inquiry: args.plan.inquiry,
      receipt: null,
      current: args.current,
      confirmed_schedule: null,
      current_schedule: null,
      confirmed_error: null,
    };
  }
  if (args.plan?.inquiry === "read" && !args.plan.commit) {
    return {
      transport: "read",
      inquiry: "read",
      receipt: null,
      current: args.current,
      confirmed_schedule: null,
      current_schedule: currentDelivery(args.current, at),
      confirmed_error: null,
    };
  }
  return {
    transport: args.transport ?? "none",
    inquiry: args.plan?.inquiry ?? "none",
    receipt: null,
    current: args.current,
    confirmed_schedule: null,
    current_schedule: null,
    confirmed_error: args.confirmedError ?? null,
  };
}

export async function executeTextSchedulePlan(args: {
  clerkUserId: string;
  plan: TextSchedulePlan;
}): Promise<
  | { ok: true; receipt: TextScheduleExecutionReceipt; revision: number; recovered: boolean }
  | { ok: false; transport: "confirmed_failure" | "uncertain"; error: string }
> {
  if (!args.plan.commit) {
    return { ok: false, transport: "confirmed_failure", error: "no_commit" };
  }
  const first = await callCommit(args.clerkUserId, args.plan.commit);
  if (first.ok) return first;
  if (first.transport === "confirmed_failure") return first;
  const second = await callCommit(args.clerkUserId, args.plan.commit);
  if (second.ok) return second;
  return { ok: false, transport: "uncertain", error: second.error };
}

function hasMutation(decision: TextScheduleDecision): boolean {
  return decision.schedule !== "none" || decision.pause !== "none" || decision.timezone_action !== "none";
}

function buildCommit(args: {
  decision: TextScheduleDecision;
  seen: TextScheduleSeen;
  snapshot: TextScheduleNow;
  messageSid: string;
  turnToken: string;
  expectedRevision: number;
  anchoredAt: string;
}): Record<string, unknown> {
  const decision = args.decision;
  const seen = args.seen;
  const legacy = args.snapshot.legacy_cadence != null && seen.weekly_schedule == null;
  const zoneSet = decision.timezone_action === "set" && decision.timezone != null && SUPPORTED_ZONES.has(decision.timezone);
  const zoneClarify = decision.timezone_action === "clarify" || (decision.timezone_action === "set" && !zoneSet);
  const pauseUsesRequested = decision.pause === "until" && zoneSet;
  const zoneKnown = args.snapshot.timezone_known || zoneSet;
  let scheduleMode: "none" | "merge_days" | "replace_week" | "clarify" = "none";
  let dayPatch: Record<string, number | null> | null = null;
  let replacement: SmsWeeklySchedule | null = null;
  let convertsNull = false;
  let preserveLegacy = false;
  if (decision.schedule === "clarify" || decision.time_authority === "unclear") {
    if (decision.schedule !== "none" && decision.schedule !== "cadence") scheduleMode = "clarify";
  } else if (decision.schedule === "cadence") {
    scheduleMode = "none";
  } else if (
    legacy &&
    (decision.schedule === "set_time" || decision.schedule === "enabled_time" || decision.schedule === "add")
  ) {
    scheduleMode = "clarify";
    preserveLegacy = true;
  } else if (decision.schedule !== "none") {
    const built = buildScheduleWrite(decision, args.snapshot);
    if (!built) {
      scheduleMode = "clarify";
    } else {
      scheduleMode = built.mode;
      dayPatch = built.patch;
      replacement = built.replacement;
      convertsNull = built.convertsNull;
    }
  }
  let pauseAction = decision.pause;
  let pauseUntil: string | null = null;
  if (decision.pause === "until") {
    const instant = pauseInstant({
      decision,
      anchoredAt: args.anchoredAt,
      zone: pauseUsesRequested ? decision.timezone! : args.snapshot.timezone,
    });
    if (!instant || !args.snapshot.timezone_known && !pauseUsesRequested) {
      pauseUntil = instant;
      pauseAction = instant ? "until" : "clarify";
    } else {
      pauseUntil = instant;
    }
    if (!instant) pauseAction = "clarify";
  }
  let cadenceAction: "none" | "set" | "clear" | "clarify" = "none";
  let cadence: string | null = null;
  if (decision.schedule === "cadence") {
    if (decision.cadence === "clear") cadenceAction = "clear";
    else if (decision.cadence === "every_other_day" || decision.cadence === "every_3_days") {
      cadenceAction = "set";
      cadence = decision.cadence;
    } else cadenceAction = "clarify";
  }
  const depends =
    pauseAction === "until" && !pauseUsesRequested;
  return {
    message_sid: args.messageSid,
    turn_token: args.turnToken,
    expected_revision: args.expectedRevision,
    anchored_at: args.anchoredAt,
    seen: {
      ...(scheduleMode === "merge_days" || scheduleMode === "replace_week" || cadenceAction !== "none" || preserveLegacy || convertsNull
        ? { weekly_schedule: seen.weekly_schedule }
        : {}),
      ...(pauseAction === "until" || pauseAction === "indefinite" || pauseAction === "resume"
        ? { pause_until: seen.pause_until, pause_indefinite: seen.pause_indefinite }
        : {}),
      ...(depends || zoneSet ? { schedule_timezone: seen.schedule_timezone } : {}),
      ...(convertsNull || cadenceAction === "set" || cadenceAction === "clear" || preserveLegacy
        ? {
            cadence_override: seen.cadence_override,
            weekend_send_policy: seen.weekend_send_policy,
            weekly_schedule: seen.weekly_schedule,
          }
        : {}),
    },
    schedule_mode: scheduleMode,
    day_patch: dayPatch,
    replacement_schedule: replacement,
    pause_action: pauseAction,
    pause_until: pauseUntil,
    timezone_action: zoneClarify ? "clarify" : zoneSet ? "set" : "none",
    schedule_timezone: zoneSet ? decision.timezone : null,
    cadence_action: cadenceAction,
    cadence_override: cadence,
    depends_on_timezone: depends,
    preserve_legacy_frequency: preserveLegacy,
    converts_null_schedule: convertsNull,
    pause_uses_requested_zone: pauseUsesRequested,
    effective_timezone_known: zoneKnown,
  };
}

function effectiveBase(snapshot: TextScheduleNow): { seen: SmsWeeklySchedule | null; base: SmsWeeklySchedule } {
  const seen = snapshot.seen?.weekly_schedule ?? null;
  const base = seen ? { ...seen } : defaultWeeklySchedule();
  if (snapshot.weekend_restriction === "weekdays_only" && !seen) {
    base.saturday = null;
    base.sunday = null;
  }
  return { seen, base };
}

function sharedEnabledMinute(base: SmsWeeklySchedule): number | null {
  const enabled = SMS_WEEKDAYS.map((day) => base[day]).filter((minute): minute is number => minute != null);
  if (enabled.length === 0) return null;
  return enabled.every((minute) => minute === enabled[0]) ? enabled[0]! : null;
}

/**
 * A retained enabled day keeps its own minute when no new time was requested.
 * A newly enabled day may use a stated minute, one shared existing minute, or
 * the authorized 7:00 AM default. Differing existing times are never collapsed.
 */
function statedMinute(decision: TextScheduleDecision, weekday: SmsWeekday): number | null {
  const onDay = decision.days.find((day) => day.weekday === weekday)?.local_minute ?? null;
  if (onDay != null) return onDay;
  if (decision.schedule !== "enabled_time") return null;
  return decision.days.find((day) => day.local_minute != null)?.local_minute ?? null;
}

function minuteForDay(
  decision: TextScheduleDecision,
  weekday: SmsWeekday,
  base: SmsWeeklySchedule
): number | null | "unclear" {
  const stated = statedMinute(decision, weekday);
  if (stated != null) return stated;
  if (decision.schedule === "disable") return null;
  if (decision.time_authority === "unclear" || decision.time_authority === "stated") return "unclear";
  const existing = base[weekday];
  if (existing != null && decision.schedule !== "enabled_time") return existing;
  if (decision.schedule === "enabled_time" && decision.time_authority === "keep" && existing != null) {
    return existing;
  }
  const shared = sharedEnabledMinute(base);
  if (decision.time_authority === "keep") return shared ?? "unclear";
  return shared ?? DEFAULT_SMS_LOCAL_MINUTE;
}

function fillWeek(
  decision: TextScheduleDecision,
  days: readonly SmsWeekday[],
  base: SmsWeeklySchedule,
  blank: SmsWeeklySchedule
): SmsWeeklySchedule | null {
  const week = { ...blank };
  for (const day of days) {
    const minute = minuteForDay(decision, day, base);
    if (minute === "unclear") return null;
    week[day] = minute;
  }
  return week;
}

function buildScheduleWrite(
  decision: TextScheduleDecision,
  snapshot: TextScheduleNow
): { mode: "merge_days" | "replace_week"; patch: Record<string, number | null> | null; replacement: SmsWeeklySchedule | null; convertsNull: boolean } | null {
  const { seen, base } = effectiveBase(snapshot);
  const named = decision.days.map((day) => day.weekday);
  if (decision.schedule === "every_day") {
    const week = fillWeek(decision, SMS_WEEKDAYS, base, emptyWeek());
    if (!week) return null;
    return { mode: "replace_week", patch: null, replacement: week, convertsNull: seen == null };
  }
  if (decision.schedule === "replace" || (decision.schedule === "disable" && named.length === 7)) {
    if (named.length === 0) return null;
    const week = fillWeek(decision, named, base, emptyWeek());
    if (!week) return null;
    return { mode: "replace_week", patch: null, replacement: week, convertsNull: seen == null };
  }
  if (decision.schedule === "enabled_time") {
    const enabled = SMS_WEEKDAYS.filter((day) => base[day] != null);
    if (enabled.length === 0) return null;
    const week = fillWeek(decision, enabled, base, base);
    if (!week) return null;
    if (seen) {
      const patch: Record<string, number | null> = {};
      for (const day of enabled) patch[day] = week[day];
      return { mode: "merge_days", patch, replacement: null, convertsNull: false };
    }
    return { mode: "replace_week", patch: null, replacement: week, convertsNull: true };
  }
  if (named.length === 0) return null;
  const patch: Record<string, number | null> = {};
  for (const day of named) {
    const minute = minuteForDay(decision, day, base);
    if (minute === "unclear") return null;
    patch[day] = minute;
  }
  if (seen) return { mode: "merge_days", patch, replacement: null, convertsNull: false };
  const week = { ...base };
  for (const [day, value] of Object.entries(patch)) week[day as SmsWeekday] = value;
  return { mode: "replace_week", patch: null, replacement: week, convertsNull: true };
}

function pauseInstant(args: {
  decision: TextScheduleDecision;
  anchoredAt: string;
  zone: string | null;
}): string | null {
  if (!args.zone) return null;
  const anchor = new Date(args.anchoredAt);
  if (Number.isNaN(anchor.getTime())) return null;
  const local = localDateParts(anchor, args.zone);
  let target = local;
  if (args.decision.pause_until_local_date) {
    const [y, m, d] = args.decision.pause_until_local_date.split("-").map(Number);
    target = { y, m, d };
  } else if (args.decision.pause_for_days != null && args.decision.pause_for_days >= 1) {
    target = addDays(local, args.decision.pause_for_days);
  } else {
    return null;
  }
  const month = String(target.m).padStart(2, "0");
  const day = String(target.d).padStart(2, "0");
  return localCalendarDateStartUtc(`${target.y}-${month}-${day}`, args.zone);
}

async function callCommit(
  clerkUserId: string,
  commit: Record<string, unknown>
): Promise<
  | { ok: true; receipt: TextScheduleExecutionReceipt; revision: number; recovered: boolean }
  | { ok: false; transport: "confirmed_failure" | "uncertain"; error: string }
> {
  try {
    const result = await supabaseServer.rpc("v2_upsert_sms_comms_preferences", {
      p_clerk_user_id: clerkUserId,
      p_patch: { inbound_commit: commit },
    });
    if (result.error) {
      const message = result.error.message || "preference_rpc_error";
      return {
        ok: false,
        transport: CONFIRMED_ERRORS.some((code) => message.includes(code)) ? "confirmed_failure" : "uncertain",
        error: message,
      };
    }
    const parsed = parseReceiptPayload(result.data);
    if (!parsed) return { ok: false, transport: "uncertain", error: "preference_response_unconfirmed" };
    if (!parsed.recovered) {
      try {
        await recordSmsPreferenceChange({
          clerkUserId,
          change: describeSmsPreferenceReceipt({
            recovered: false,
            outcomes: parsed.receipt.outcomes,
            saved: parsed.receipt.saved,
          }),
          idempotencyKey: `sms_preference:receipt:${parsed.receipt.message_sid}`,
        });
      } catch {
        // The preference commit already succeeded. History must not change that result.
      }
    }
    return { ok: true, ...parsed };
  } catch (error) {
    return {
      ok: false,
      transport: "uncertain",
      error: error instanceof Error ? error.message : "preference_transport_error",
    };
  }
}

function parseReceiptPayload(
  data: unknown
): { receipt: TextScheduleExecutionReceipt; revision: number; recovered: boolean } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (row.inbound_receipt !== true) return null;
  const receipt = row.text_schedule_result;
  if (!isReceipt(receipt)) return null;
  return {
    receipt,
    revision: typeof row.revision === "number" ? row.revision : 0,
    recovered: row.recovered === true,
  };
}

function isReceipt(value: unknown): value is TextScheduleExecutionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.version === "text_schedule_result_v1" && typeof row.message_sid === "string" && !!row.outcomes && !!row.saved;
}

function unreadable(at: Date): TextScheduleNow {
  return {
    readable: false,
    explicit: false,
    timezone: null,
    timezone_known: false,
    timezone_source: "unreadable",
    days: [],
    paused: "no",
    pause_until: null,
    legacy_cadence: null,
    weekend_restriction: null,
    seen: null,
    local_date: null,
    zone_local_dates: zoneLocalDates(at),
  };
}

function emptyWeek(): SmsWeeklySchedule {
  const week = defaultWeeklySchedule();
  for (const day of SMS_WEEKDAYS) week[day] = null;
  return week;
}

function localDateParts(at: Date, timeZone: string): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  return {
    y: Number(parts.find((part) => part.type === "year")?.value),
    m: Number(parts.find((part) => part.type === "month")?.value),
    d: Number(parts.find((part) => part.type === "day")?.value),
  };
}

function addDays(date: { y: number; m: number; d: number }, days: number) {
  const utc = new Date(Date.UTC(date.y, date.m - 1, date.d));
  utc.setUTCDate(utc.getUTCDate() + days);
  return { y: utc.getUTCFullYear(), m: utc.getUTCMonth() + 1, d: utc.getUTCDate() };
}

function isWeekday(value: unknown): value is SmsWeekday {
  return typeof value === "string" && WEEKDAY_SET.has(value);
}
function isMinute(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1439;
}
function isSchedule(value: unknown): value is TextScheduleAction {
  return (
    value === "none" || value === "replace" || value === "add" || value === "disable" ||
    value === "set_time" || value === "enabled_time" || value === "every_day" ||
    value === "cadence" || value === "clarify"
  );
}
function isTime(value: unknown): value is TextScheduleTimeAuthority {
  return value === "stated" || value === "keep" || value === "default" || value === "unclear";
}
function isPause(value: unknown): value is TextSchedulePause {
  return value === "none" || value === "until" || value === "indefinite" || value === "resume" || value === "clarify";
}
function isZone(value: unknown): value is TextScheduleTimezoneAction {
  return value === "none" || value === "set" || value === "clarify";
}
function parseCadence(value: unknown): TextScheduleCadence | undefined {
  if (value == null) return null;
  if (value === "every_other_day" || value === "every_3_days" || value === "clear") return value;
  return undefined;
}
function parseDayCount(value: unknown): number | null | undefined {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined;
  if (value > REPRESENTABLE_PAUSE_DAYS) return null;
  return value;
}
function parseLocalDate(value: unknown): string | null | undefined {
  if (value == null) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return undefined;
}
function parseZone(value: unknown): string | null | undefined {
  if (value == null) return null;
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}
