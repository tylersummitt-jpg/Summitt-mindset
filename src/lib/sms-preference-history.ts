/**
 * Difference between a stored SMS preference and a write.
 * A no-op is not a change. Saving the product default over an unsaved
 * schedule confirms the same delivery time. It is not a new delivery time.
 * This module does not write and does not read message bodies.
 */

import { SMS_WEEKDAYS, defaultWeeklySchedule, parseWeeklySchedule, type SmsWeeklySchedule } from "@/lib/sms-account-schedule";

export type SmsPreferenceSnapshot = {
  weekly_schedule: SmsWeeklySchedule | null;
  schedule_invalid: boolean;
  schedule_timezone: string | null;
  pause_indefinite: boolean;
  pause_until: string | null;
  cadence_override: string | null;
  weekend_send_policy: string | null;
  preferred_send_window: string | null;
  preferred_local_hour: number | null;
};

export type SmsPreferenceChange = {
  kind: "noop" | "changed" | "confirmed_same_delivery";
  fields: string[];
  values: Record<string, unknown>;
};

const EMPTY_SNAPSHOT: SmsPreferenceSnapshot = {
  weekly_schedule: null,
  schedule_invalid: false,
  schedule_timezone: null,
  pause_indefinite: false,
  pause_until: null,
  cadence_override: null,
  weekend_send_policy: null,
  preferred_send_window: null,
  preferred_local_hour: null,
};

export function emptySmsPreferenceSnapshot(): SmsPreferenceSnapshot {
  return { ...EMPTY_SNAPSHOT };
}

export function snapshotFromPreferenceRow(
  row: {
    weekly_schedule?: SmsWeeklySchedule | null;
    weekly_schedule_invalid?: boolean;
    schedule_timezone?: string | null;
    pause_indefinite?: boolean;
    pause_until?: string | null;
    cadence_override?: string | null;
    weekend_send_policy?: string | null;
    preferred_send_window?: string | null;
    preferred_local_hour?: number | null;
  } | null
): SmsPreferenceSnapshot {
  if (!row) return emptySmsPreferenceSnapshot();
  return {
    weekly_schedule: row.weekly_schedule_invalid ? null : row.weekly_schedule ?? null,
    schedule_invalid: row.weekly_schedule_invalid === true,
    schedule_timezone: cleanText(row.schedule_timezone),
    pause_indefinite: row.pause_indefinite === true,
    pause_until: cleanText(row.pause_until),
    cadence_override: cleanText(row.cadence_override),
    weekend_send_policy: cleanText(row.weekend_send_policy),
    preferred_send_window: cleanText(row.preferred_send_window),
    preferred_local_hour:
      typeof row.preferred_local_hour === "number" && Number.isFinite(row.preferred_local_hour)
        ? row.preferred_local_hour
        : null,
  };
}

export function describeSmsPreferenceWrite(
  before: SmsPreferenceSnapshot | null,
  applied: Partial<SmsPreferenceSnapshot>
): SmsPreferenceChange {
  const prior = before ?? emptySmsPreferenceSnapshot();
  const fields: string[] = [];
  const values: Record<string, unknown> = {};
  const consider = <K extends keyof SmsPreferenceSnapshot>(key: K, same: boolean, value: SmsPreferenceSnapshot[K]) => {
    if (!(key in applied)) return;
    if (same) return;
    fields.push(key);
    values[key] = value;
  };
  if ("weekly_schedule" in applied || prior.schedule_invalid && "weekly_schedule" in applied) {
    const next = applied.weekly_schedule ?? null;
    const same =
      !prior.schedule_invalid && sameWeeklySchedule(prior.weekly_schedule, next);
    consider("weekly_schedule", same, next);
  }
  consider(
    "schedule_timezone",
    cleanText(applied.schedule_timezone) === prior.schedule_timezone,
    cleanText(applied.schedule_timezone)
  );
  consider("pause_indefinite", applied.pause_indefinite === prior.pause_indefinite, applied.pause_indefinite === true);
  consider("pause_until", sameInstant(applied.pause_until ?? null, prior.pause_until), cleanText(applied.pause_until));
  consider("cadence_override", cleanText(applied.cadence_override) === prior.cadence_override, cleanText(applied.cadence_override));
  consider(
    "weekend_send_policy",
    cleanText(applied.weekend_send_policy) === prior.weekend_send_policy,
    cleanText(applied.weekend_send_policy)
  );
  consider(
    "preferred_send_window",
    cleanText(applied.preferred_send_window) === prior.preferred_send_window,
    cleanText(applied.preferred_send_window)
  );
  consider(
    "preferred_local_hour",
    (applied.preferred_local_hour ?? null) === prior.preferred_local_hour,
    typeof applied.preferred_local_hour === "number" ? applied.preferred_local_hour : null
  );
  if (fields.length === 0) return { kind: "noop", fields, values };
  const onlyDefaultSchedule =
    fields.length === 1 &&
    fields[0] === "weekly_schedule" &&
    prior.weekly_schedule == null &&
    !prior.schedule_invalid &&
    sameWeeklySchedule(applied.weekly_schedule ?? null, defaultWeeklySchedule());
  return {
    kind: onlyDefaultSchedule ? "confirmed_same_delivery" : "changed",
    fields,
    values,
  };
}

export function describeSmsPreferenceReceipt(args: {
  recovered: boolean;
  outcomes: { schedule: string; pause: string; timezone: string; cadence: string };
  saved: {
    weekly_schedule: Record<string, number | null> | null;
    schedule_timezone: string | null;
    pause_until: string | null;
    pause_indefinite: boolean;
    cadence_override: string | null;
    weekend_send_policy: string | null;
  };
}): SmsPreferenceChange | null {
  if (args.recovered) return null;
  const savedFields: string[] = [];
  const confirmedFields: string[] = [];
  const take = (outcome: string, field: string) => {
    if (outcome === "saved") savedFields.push(field);
    else if (outcome === "already_set") confirmedFields.push(field);
  };
  take(args.outcomes.schedule, "weekly_schedule");
  take(args.outcomes.pause, "pause");
  take(args.outcomes.timezone, "schedule_timezone");
  take(args.outcomes.cadence, "cadence_override");
  if (savedFields.length === 0 && confirmedFields.length === 0) return null;
  const fields = savedFields.length > 0 ? savedFields : confirmedFields;
  const values: Record<string, unknown> = {};
  if (fields.includes("weekly_schedule")) {
    values.weekly_schedule = args.saved.weekly_schedule;
    values.weekend_send_policy = args.saved.weekend_send_policy;
  }
  if (fields.includes("pause")) {
    values.pause_until = args.saved.pause_until;
    values.pause_indefinite = args.saved.pause_indefinite;
  }
  if (fields.includes("schedule_timezone")) values.schedule_timezone = args.saved.schedule_timezone;
  if (fields.includes("cadence_override")) values.cadence_override = args.saved.cadence_override;
  return {
    kind: savedFields.length > 0 ? "changed" : "confirmed_same_delivery",
    fields,
    values,
  };
}

/** True only when every applied field is the value the write returned. */
export function committedPreferenceMatches(
  applied: Partial<SmsPreferenceSnapshot>,
  returned: SmsPreferenceSnapshot
): boolean {
  const keys = Object.keys(applied) as Array<keyof SmsPreferenceSnapshot>;
  return keys.every((key) => {
    if (key === "weekly_schedule") return sameWeeklySchedule(applied.weekly_schedule ?? null, returned.weekly_schedule);
    if (key === "schedule_invalid") return applied.schedule_invalid === returned.schedule_invalid;
    if (key === "pause_indefinite") return (applied.pause_indefinite === true) === returned.pause_indefinite;
    if (key === "preferred_local_hour") return (applied.preferred_local_hour ?? null) === returned.preferred_local_hour;
    if (key === "pause_until") return sameInstant(applied.pause_until ?? null, returned.pause_until);
    return cleanText(applied[key]) === returned[key];
  });
}

export function appliedSmsPreferenceFields(payload: Record<string, unknown>): Partial<SmsPreferenceSnapshot> {
  const applied: Partial<SmsPreferenceSnapshot> = {};
  if ("weekly_schedule" in payload) {
    const parsed = parseWeeklySchedule(payload.weekly_schedule);
    applied.weekly_schedule = parsed.ok ? parsed.schedule : null;
    applied.schedule_invalid = !parsed.ok;
  }
  if ("schedule_timezone" in payload) applied.schedule_timezone = cleanText(payload.schedule_timezone);
  if ("pause_indefinite" in payload) applied.pause_indefinite = payload.pause_indefinite === true;
  if ("pause_until" in payload) applied.pause_until = cleanText(payload.pause_until);
  if ("cadence_override" in payload) applied.cadence_override = cleanText(payload.cadence_override);
  if ("weekend_send_policy" in payload) applied.weekend_send_policy = cleanText(payload.weekend_send_policy);
  if ("preferred_send_window" in payload) applied.preferred_send_window = cleanText(payload.preferred_send_window);
  if ("preferred_local_hour" in payload) {
    applied.preferred_local_hour = typeof payload.preferred_local_hour === "number" ? payload.preferred_local_hour : null;
  }
  return applied;
}

function sameWeeklySchedule(left: SmsWeeklySchedule | null, right: SmsWeeklySchedule | null): boolean {
  if (left == null || right == null) return left == null && right == null;
  return SMS_WEEKDAYS.every((day) => left[day] === right[day]);
}

function sameInstant(left: string | null, right: string | null): boolean {
  if (left == null || right == null) return left == null && right == null;
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
  return left === right;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
