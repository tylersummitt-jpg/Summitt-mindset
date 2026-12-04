import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EMPTY_TEXT_SCHEDULE,
  buildTextScheduleNow,
  buildTextSchedulePlan,
  parseTextScheduleDecision,
  timeZoneAbbreviation,
  writerFactFromPlan,
  type TextScheduleDecision,
  type TextScheduleNow,
} from "@/lib/inbound-text-schedule";
import type { TextScheduleExecutionReceipt } from "@/lib/inbound-sol-accepted-decision";
import { resolveProactiveSchedule } from "@/lib/sms-proactive-schedule";
import { defaultWeeklySchedule, type SmsWeeklySchedule } from "@/lib/sms-account-schedule";

const TOKEN = "11111111-1111-4111-8111-111111111111";
const ANCHOR = "2026-12-04T15:05:00.000Z";

function decision(overrides: Partial<TextScheduleDecision> = {}): TextScheduleDecision {
  return { ...EMPTY_TEXT_SCHEDULE, days: [], ...overrides };
}

function week(minute: number | null): SmsWeeklySchedule {
  const schedule = defaultWeeklySchedule();
  for (const day of Object.keys(schedule) as (keyof SmsWeeklySchedule)[]) schedule[day] = minute;
  return schedule;
}

function now(overrides: Partial<TextScheduleNow> = {}): TextScheduleNow {
  const seenSchedule = week(420);
  return {
    readable: true,
    explicit: true,
    timezone: "America/Chicago",
    timezone_known: true,
    timezone_source: "schedule",
    days: [],
    paused: "no",
    pause_until: null,
    legacy_cadence: null,
    weekend_restriction: null,
    local_date: "2026-12-04",
    zone_local_dates: {
      "America/New_York": "2026-12-04",
      "America/Chicago": "2026-12-04",
      "America/Denver": "2026-12-04",
      "America/Los_Angeles": "2026-12-04",
      "America/Anchorage": "2026-12-04",
      "Pacific/Honolulu": "2026-12-04",
      "America/Phoenix": "2026-12-04",
    },
    seen: {
      weekly_schedule: seenSchedule,
      schedule_timezone: "America/Chicago",
      pause_until: null,
      pause_indefinite: false,
      cadence_override: null,
      weekend_send_policy: null,
    },
    ...overrides,
  };
}

function planFor(next: TextScheduleDecision, snapshot: TextScheduleNow = now()) {
  return buildTextSchedulePlan({
    decision: next,
    now: snapshot,
    messageSid: "SMtest",
    turnToken: TOKEN,
    expectedRevision: 4,
    anchoredAt: ANCHOR,
  });
}

describe("text schedule commit", () => {
  it("does not build a preference write for ordinary coaching", () => {
    expect(planFor(decision()).commit).toBeNull();
  });

  it("does not build a preference write for a read", () => {
    expect(planFor(decision({ inquiry: "read" })).commit).toBeNull();
  });

  it("replaces the week with only the named days", () => {
    const plan = planFor(decision({
      schedule: "replace",
      time_authority: "stated",
      days: [
        { weekday: "monday", local_minute: 480 },
        { weekday: "wednesday", local_minute: 480 },
      ],
    }));
    const commit = plan.commit as Record<string, unknown>;
    const replacement = commit.replacement_schedule as SmsWeeklySchedule;
    expect(commit.schedule_mode).toBe("replace_week");
    expect(replacement.monday).toBe(480);
    expect(replacement.wednesday).toBe(480);
    expect(replacement.tuesday).toBeNull();
    expect(replacement.sunday).toBeNull();
  });

  it("adds a weekday without clearing the others", () => {
    const plan = planFor(decision({
      schedule: "add",
      time_authority: "stated",
      days: [{ weekday: "saturday", local_minute: 540 }],
    }));
    expect(plan.commit?.schedule_mode).toBe("merge_days");
    expect(plan.commit?.day_patch).toEqual({ saturday: 540 });
  });

  it("changes the common time and leaves disabled days disabled", () => {
    const snapshot = now();
    snapshot.seen!.weekly_schedule = { ...week(420), sunday: null };
    const plan = planFor(decision({
      schedule: "enabled_time",
      time_authority: "stated",
      days: [{ weekday: "monday", local_minute: 480 }],
    }), snapshot);
    const patch = plan.commit?.day_patch as Record<string, number | null>;
    expect(patch.monday).toBe(480);
    expect(patch.sunday).toBeUndefined();
  });

  it("stores different times on different days", () => {
    const plan = planFor(decision({
      schedule: "replace",
      time_authority: "stated",
      days: [
        { weekday: "tuesday", local_minute: 15 * 60 },
        { weekday: "thursday", local_minute: 8 * 60 },
      ],
    }));
    const replacement = plan.commit?.replacement_schedule as SmsWeeklySchedule;
    expect(replacement.tuesday).toBe(900);
    expect(replacement.thursday).toBe(480);
    expect(replacement.monday).toBeNull();
  });

  it("can disable every day", () => {
    const plan = planFor(decision({
      schedule: "disable",
      days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map(
        (weekday) => ({ weekday: weekday as "monday", local_minute: null })
      ),
    }));
    const replacement = plan.commit?.replacement_schedule as SmsWeeklySchedule;
    expect(Object.values(replacement).every((minute) => minute == null)).toBe(true);
  });

  it("keeps a clear pause when the schedule needs clarification", () => {
    const plan = planFor(decision({
      schedule: "clarify",
      time_authority: "unclear",
      pause: "indefinite",
    }));
    expect(plan.commit?.schedule_mode).toBe("clarify");
    expect(plan.commit?.pause_action).toBe("indefinite");
  });

  it("does not turn an every-other-day time change into a weekly schedule", () => {
    const snapshot = now({
      explicit: false,
      legacy_cadence: "every_other_day",
      seen: {
        weekly_schedule: null,
        schedule_timezone: "America/Chicago",
        pause_until: null,
        pause_indefinite: false,
        cadence_override: "every_other_day",
        weekend_send_policy: null,
      },
    });
    const plan = planFor(decision({
      schedule: "enabled_time",
      time_authority: "stated",
      days: [{ weekday: "monday", local_minute: 480 }],
    }), snapshot);
    expect(plan.commit?.schedule_mode).toBe("clarify");
    expect(plan.commit?.preserve_legacy_frequency).toBe(true);
    expect(plan.commit?.replacement_schedule).toBeNull();
  });

  it("anchors a temporary pause to the original message time", () => {
    const plan = planFor(decision({
      pause: "until",
      pause_for_days: 7,
    }));
    expect(plan.commit?.anchored_at).toBe(ANCHOR);
    expect(plan.commit?.pause_action).toBe("until");
    expect(plan.commit?.pause_until).toBe("2026-12-11T06:00:00.000Z");
    expect(plan.commit?.pause_uses_requested_zone).toBe(false);
  });

  it("freezes a counted pause at local midnight and does not shorten a long one", () => {
    const threeWeeks = planFor(decision({ pause: "until", pause_for_days: 21 }));
    const ninety = planFor(decision({ pause: "until", pause_for_days: 90 }));
    const fourHundred = planFor(decision({ pause: "until", pause_for_days: 400 }));
    expect(threeWeeks.commit?.pause_until).toBe("2026-12-25T06:00:00.000Z");
    expect(ninety.commit?.pause_until).toBe("2027-03-04T06:00:00.000Z");
    expect(fourHundred.commit?.pause_action).toBe("until");
    expect(String(fourHundred.commit?.pause_until)).toMatch(/T06:00:00.000Z$/);
    const again = planFor(decision({ pause: "until", pause_for_days: 21 }));
    expect(again.commit?.pause_until).toBe(threeWeeks.commit?.pause_until);
    const later = buildTextSchedulePlan({
      decision: decision({ pause: "until", pause_for_days: 21 }),
      now: now(),
      messageSid: "SMtest",
      turnToken: TOKEN,
      expectedRevision: 4,
      anchoredAt: "2026-12-05T15:05:00.000Z",
    });
    expect(later.commit?.pause_until).toBe("2026-12-26T06:00:00.000Z");
  });

  it("uses the named resume date at local midnight, including a combined zone change", () => {
    const named = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-12-10",
    }));
    expect(named.commit?.pause_until).toBe("2026-12-10T06:00:00.000Z");
    const moved = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-12-10",
      timezone_action: "set",
      timezone: "America/New_York",
    }));
    expect(moved.commit?.pause_uses_requested_zone).toBe(true);
    expect(moved.commit?.pause_until).toBe("2026-12-10T05:00:00.000Z");
    const spring = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-03-08",
      timezone_action: "set",
      timezone: "America/New_York",
    }));
    const fall = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-11-01",
      timezone_action: "set",
      timezone: "America/New_York",
    }));
    expect(spring.commit?.pause_until).toBe("2026-03-08T05:00:00.000Z");
    expect(fall.commit?.pause_until).toBe("2026-11-01T04:00:00.000Z");
    const combined = planFor(decision({
      schedule: "replace",
      time_authority: "stated",
      days: [{ weekday: "monday", local_minute: 480 }],
      pause: "until",
      pause_for_days: 21,
    }));
    expect(combined.commit?.schedule_mode).not.toBe("none");
    expect(combined.commit?.pause_action).toBe("until");
    expect(combined.commit?.pause_until).toBe("2026-12-25T06:00:00.000Z");
  });

  it("clarifies an impossible date or an unknown zone instead of saving a pause", () => {
    const impossible = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-02-31",
    }));
    expect(impossible.commit?.pause_action).toBe("clarify");
    expect(impossible.commit?.pause_until).toBeNull();
    const unknown = planFor(
      decision({ pause: "until", pause_until_local_date: "2026-12-10" }),
      now({ timezone: null, timezone_known: false, timezone_source: "unknown" })
    );
    expect(unknown.commit?.pause_action).toBe("clarify");
    expect(unknown.commit?.pause_until).toBeNull();
  });

  it("keeps a schedule change when a pause duration is not representable", () => {
    const parsed = parseTextScheduleDecision({
      inquiry: "none",
      schedule: "replace",
      days: [{ weekday: "monday", local_minute: 480 }],
      time_authority: "stated",
      cadence: null,
      pause: "until",
      pause_for_days: 40000,
      pause_until_local_date: null,
      timezone_action: "none",
      timezone: null,
    });
    expect(parsed?.pause_for_days).toBeNull();
    expect(parsed?.schedule).toBe("replace");
    const parsedLong = parseTextScheduleDecision({
      inquiry: "none",
      schedule: "none",
      days: [],
      time_authority: "keep",
      cadence: null,
      pause: "until",
      pause_for_days: 90,
      pause_until_local_date: null,
      timezone_action: "none",
      timezone: null,
    });
    expect(parsedLong?.pause_for_days).toBe(90);
  });

  it("marks a pause calculated in a newly requested zone as dependent", () => {
    const plan = planFor(decision({
      pause: "until",
      pause_until_local_date: "2026-12-11",
      timezone_action: "set",
      timezone: "America/New_York",
    }));
    expect(plan.commit?.pause_uses_requested_zone).toBe(true);
    expect(plan.commit?.timezone_action).toBe("set");
    expect(plan.commit?.schedule_timezone).toBe("America/New_York");
  });

  it("does not build a mutation from an unreadable preference", () => {
    const plan = planFor(decision({ pause: "indefinite" }), now({
      readable: false,
      timezone_known: false,
      timezone_source: "unreadable",
      seen: null,
    }));
    expect(plan.commit).toBeNull();
    expect(plan.withheld).toBe("unreadable");
  });

  it("does not treat a failed preference read as a default week", () => {
    const snapshot = buildTextScheduleNow({
      read: { ok: false, error: "preference_read_failed" },
      clerkTimezone: "America/Chicago",
    });
    expect(snapshot.readable).toBe(false);
    expect(snapshot.days).toEqual([]);
    expect(snapshot.seen).toBeNull();
  });

  it("does not treat a missing time zone as confirmed Eastern", () => {
    const snapshot = buildTextScheduleNow({
      read: { ok: true, row: null },
      clerkTimezone: null,
    });
    expect(snapshot.timezone_known).toBe(false);
    expect(snapshot.timezone_source).toBe("unknown");
  });
});

describe("saved preferences use the existing scheduler", () => {
  it("resolves a saved weekday time and withholds a paused or disabled day", () => {
    const replacement = week(null);
    replacement.monday = 480;
    const base = {
      clerkTimezone: "America/Chicago",
      audienceTimezone: null,
      audienceUnreadable: true,
      memberLocalDate: "2026-12-07",
      proactiveDeliveryAllowed: true,
    };
    const row = {
      weekly_schedule: replacement,
      schedule_timezone: "America/Chicago",
      pause_until: null,
      pause_indefinite: false,
      cadence_override: "every_other_day",
      weekend_send_policy: "weekdays_only",
    };
    const scheduled = resolveProactiveSchedule({
      ...base,
      preferenceRead: { ok: true, row: row as never },
    });
    expect(scheduled.kind).toBe("scheduled");
    if (scheduled.kind === "scheduled") expect(scheduled.selectedLocalMinute).toBe(480);

    const paused = resolveProactiveSchedule({
      ...base,
      preferenceRead: { ok: true, row: { ...row, pause_indefinite: true } as never },
    });
    expect(paused).toMatchObject({ kind: "unscheduled", reason: "pause_indefinite" });

    const disabled = resolveProactiveSchedule({
      ...base,
      memberLocalDate: "2026-12-08",
      preferenceRead: { ok: true, row: row as never },
    });
    expect(disabled).toMatchObject({ kind: "unscheduled", reason: "weekday_disabled" });
  });
});

describe("live matcher removal", () => {
  it("does not call the phrase matcher from the inbound coach route", () => {
    const source = readFileSync("src/app/api/cron/sms-inbound-coach/route.ts", "utf8");
    expect(source).not.toContain("applyInboundSmsCommsPreferencesFromMessage(");
  });

  it("passes the raw Clerk time zone into the overlay and degenerate Sol entries", () => {
    const source = readFileSync("src/app/api/cron/sms-inbound-coach/route.ts", "utf8");
    for (const name of [
      "sendSolTemporaryOverlayConfirmInboundReply",
      "sendDegenerateSavedReplacePendingSafetyReply",
    ]) {
      const start = source.indexOf(`async function ${name}`);
      const end = source.indexOf("async function ", start + 20);
      const body = source.slice(start, end);
      expect(body).toContain("clerkTimezone?: unknown");
      expect(body).toContain("clerkTimezone: args.clerkTimezone");
    }
  });
});

function unequalWeek(): SmsWeeklySchedule {
  return {
    monday: 8 * 60,
    tuesday: 8 * 60,
    wednesday: null,
    thursday: 17 * 60,
    friday: null,
    saturday: null,
    sunday: null,
  };
}

describe("weekday selection keeps each retained delivery time", () => {
  const snapshot = now();
  snapshot.seen!.weekly_schedule = unequalWeek();

  it("keeps Tuesday at 8:00 and Thursday at 5:00 when those days stay selected", () => {
    const plan = planFor(decision({
      schedule: "replace",
      time_authority: "keep",
      days: [
        { weekday: "tuesday", local_minute: null },
        { weekday: "thursday", local_minute: null },
      ],
    }), snapshot);
    const replacement = plan.commit?.replacement_schedule as SmsWeeklySchedule;
    expect(replacement.tuesday).toBe(8 * 60);
    expect(replacement.thursday).toBe(17 * 60);
    expect(replacement.monday).toBeNull();
    expect(replacement.wednesday).toBeNull();
  });

  it("adds a day at the shared time and does not rewrite retained days", () => {
    const shared = now();
    shared.seen!.weekly_schedule = { ...week(8 * 60), wednesday: null };
    const plan = planFor(decision({
      schedule: "add",
      time_authority: "keep",
      days: [{ weekday: "wednesday", local_minute: null }],
    }), shared);
    expect(plan.commit?.day_patch).toEqual({ wednesday: 8 * 60 });
  });

  it("clarifies a newly enabled day when existing times differ and no time was chosen", () => {
    const plan = planFor(decision({
      schedule: "add",
      time_authority: "keep",
      days: [{ weekday: "wednesday", local_minute: null }],
    }), snapshot);
    expect(plan.commit?.schedule_mode).toBe("clarify");
    expect(plan.commit?.day_patch).toBeNull();
  });

  it("disables one day and leaves the other day's time untouched", () => {
    const plan = planFor(decision({
      schedule: "disable",
      time_authority: "keep",
      days: [{ weekday: "thursday", local_minute: null }],
    }), snapshot);
    expect(plan.commit?.schedule_mode).toBe("merge_days");
    expect(plan.commit?.day_patch).toEqual({ thursday: null });
  });

  it("keeps each existing time when every day is requested without a new time", () => {
    const full = now();
    full.seen!.weekly_schedule = {
      monday: 8 * 60,
      tuesday: 9 * 60,
      wednesday: 10 * 60,
      thursday: 17 * 60,
      friday: 18 * 60,
      saturday: 11 * 60,
      sunday: 12 * 60,
    };
    const plan = planFor(decision({
      schedule: "every_day",
      time_authority: "keep",
      days: [],
    }), full);
    const replacement = plan.commit?.replacement_schedule as SmsWeeklySchedule;
    expect(replacement.tuesday).toBe(9 * 60);
    expect(replacement.thursday).toBe(17 * 60);
    expect(replacement.sunday).toBe(12 * 60);
  });

  it("uses the authorized default only for a newly enabled day", () => {
    const plan = planFor(decision({
      schedule: "every_day",
      time_authority: "default",
      days: [],
    }), snapshot);
    const replacement = plan.commit?.replacement_schedule as SmsWeeklySchedule;
    expect(replacement.tuesday).toBe(8 * 60);
    expect(replacement.thursday).toBe(17 * 60);
    expect(replacement.wednesday).toBe(420);
  });

  it("changes enabled days to one stated time and leaves disabled days off", () => {
    const plan = planFor(decision({
      schedule: "enabled_time",
      time_authority: "stated",
      days: [{ weekday: "monday", local_minute: 9 * 60 }],
    }), snapshot);
    const patch = plan.commit?.day_patch as Record<string, number>;
    expect(patch.tuesday).toBe(9 * 60);
    expect(patch.thursday).toBe(9 * 60);
    expect(patch.wednesday).toBeUndefined();
  });
});

describe("authoritative time zone and delivery labels", () => {
  it("uses a readable audience zone when schedule and Clerk zones are absent", () => {
    const snapshot = buildTextScheduleNow({
      read: { ok: true, row: null },
      clerkTimezone: null,
      audienceTimezone: "America/Denver",
      audienceUnreadable: false,
    });
    expect(snapshot.timezone_known).toBe(true);
    expect(snapshot.timezone).toBe("America/Denver");
    expect(snapshot.timezone_source).toBe("audience");
  });

  it("does not turn a failed audience read into confirmed Eastern", () => {
    const snapshot = buildTextScheduleNow({
      read: { ok: true, row: null },
      clerkTimezone: null,
      audienceTimezone: null,
      audienceUnreadable: true,
    });
    expect(snapshot.timezone_known).toBe(false);
    expect(snapshot.timezone).toBeNull();
    expect(snapshot.timezone_source).toBe("unknown");
  });

  it("keeps a readable missing audience zone unconfirmed", () => {
    const snapshot = buildTextScheduleNow({
      read: { ok: true, row: null },
      clerkTimezone: null,
      audienceTimezone: null,
      audienceUnreadable: false,
    });
    expect(snapshot.timezone_known).toBe(false);
    expect(snapshot.timezone_source).toBe("default");
  });

  it("formats winter and summer abbreviations for the supported zones", () => {
    const winter = new Date("2026-01-15T18:00:00.000Z");
    const summer = new Date("2026-07-15T18:00:00.000Z");
    expect(timeZoneAbbreviation("America/New_York", winter)).toBe("EST");
    expect(timeZoneAbbreviation("America/New_York", summer)).toBe("EDT");
    expect(timeZoneAbbreviation("America/Chicago", winter)).toBe("CST");
    expect(timeZoneAbbreviation("America/Chicago", summer)).toBe("CDT");
    expect(timeZoneAbbreviation("America/Denver", winter)).toBe("MST");
    expect(timeZoneAbbreviation("America/Denver", summer)).toBe("MDT");
    expect(timeZoneAbbreviation("America/Los_Angeles", winter)).toBe("PST");
    expect(timeZoneAbbreviation("America/Los_Angeles", summer)).toBe("PDT");
    expect(timeZoneAbbreviation("America/Phoenix", winter)).toBe("MST");
    expect(timeZoneAbbreviation("America/Phoenix", summer)).toBe("MST");
    expect(timeZoneAbbreviation("America/Anchorage", winter)).toBe("AKST");
    expect(timeZoneAbbreviation("America/Anchorage", summer)).toBe("AKDT");
    expect(timeZoneAbbreviation("Pacific/Honolulu", winter)).toBe("HST");
    expect(timeZoneAbbreviation("Pacific/Honolulu", summer)).toBe("HST");
  });

  it("confirms a changed zone from the saved snapshot, not the earlier zone", () => {
    const current = now({
      timezone: "America/New_York",
      timezone_source: "clerk",
      seen: {
        weekly_schedule: unequalWeek(),
        schedule_timezone: null,
        pause_until: null,
        pause_indefinite: false,
        cadence_override: null,
        weekend_send_policy: null,
      },
    });
    const fact = writerFactFromPlan({
      plan: {
        version: "text_schedule_plan_v1",
        inquiry: "read",
        commit: { schedule_mode: "none" },
        withheld: null,
      },
      current,
      receipt: receipt({
        timezone: "saved",
        savedZone: "America/Chicago",
        week: unequalWeek(),
      }),
    });
    expect(fact.current_schedule).toBeNull();
    expect(fact.confirmed_schedule?.timezone).toBe("America/Chicago");
    expect(fact.confirmed_schedule?.timezone_abbreviation).toBe("CST");
    expect(fact.confirmed_schedule?.days.find((day) => day.weekday === "tuesday")?.clock_label).toBe(
      "8 AM CST"
    );
    expect(fact.confirmed_schedule?.days.find((day) => day.weekday === "thursday")?.clock_label).toBe(
      "5 PM CST"
    );
  });

  it("answers a read from the current schedule and does not invent an abbreviation", () => {
    const known = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now(),
      receipt: null,
      at: new Date("2026-07-15T18:00:00.000Z"),
    });
    expect(known.transport).toBe("read");
    expect(known.confirmed_schedule).toBeNull();
    expect(known.current_schedule?.timezone_abbreviation).toBe("CDT");

    const unknown = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now({ timezone: null, timezone_known: false, timezone_source: "unknown" }),
      receipt: null,
    });
    expect(unknown.current_schedule?.timezone_abbreviation).toBeNull();
    expect(unknown.current_schedule?.days[0]?.clock_label).toBe("7 AM");
  });

  it("gives the writer the saved resume date and keeps a 7 AM pause on the clock", () => {
    const midnight = writerFactFromPlan({
      plan: null,
      current: now(),
      receipt: receipt({
        pause: "saved",
        pauseUntil: "2026-12-11T06:00:00.000Z",
        week: week(420),
      }),
    });
    expect(midnight.confirmed_schedule?.resume_on).toBe("2026-12-11");
    expect(midnight.confirmed_schedule?.resume_on_label).toBe("December 11, 2026");
    expect(midnight.confirmed_schedule?.resume_weekday_enabled).toBe(true);
    const legacy = writerFactFromPlan({
      plan: null,
      current: now(),
      receipt: receipt({
        pause: "saved",
        pauseUntil: "2026-12-11T13:00:00.000Z",
        week: { ...week(420), friday: null },
      }),
    });
    expect(legacy.confirmed_schedule?.resume_on_label).toContain("7:00");
    expect(legacy.confirmed_schedule?.resume_on_label).not.toBe("December 11, 2026");
    expect(legacy.confirmed_schedule?.resume_weekday_enabled).toBe(false);
  });

  it("dates a counted pause in the requested zone near local midnight", () => {
    const nearMidnight = "2026-12-05T05:30:00.000Z";
    const snapshot = buildTextScheduleNow({
      read: {
        ok: true,
        row: {
          clerk_user_id: "user_1",
          pause_until: null,
          pause_reason_category: null,
          cadence_override: null,
          weekend_send_policy: null,
          preferred_send_window: null,
          preferred_local_hour: null,
          source_message_sid: null,
          resume_prompt_sent_at: null,
          weekly_schedule: week(420),
          schedule_timezone: "America/Chicago",
          pause_indefinite: false,
          created_at: nearMidnight,
          updated_at: nearMidnight,
        },
      },
      clerkTimezone: "America/New_York",
      audienceUnreadable: false,
      now: new Date(nearMidnight),
    });
    expect(snapshot.local_date).toBe("2026-12-04");
    expect(snapshot.zone_local_dates["America/New_York"]).toBe("2026-12-05");
    expect(snapshot.zone_local_dates["America/Los_Angeles"]).toBe("2026-12-04");
    const stayed = buildTextSchedulePlan({
      decision: decision({ pause: "until", pause_for_days: 1 }),
      now: snapshot,
      messageSid: "SMmidnight",
      turnToken: TOKEN,
      expectedRevision: 4,
      anchoredAt: nearMidnight,
    });
    expect(stayed.commit?.pause_until).toBe("2026-12-05T06:00:00.000Z");
    const moved = buildTextSchedulePlan({
      decision: decision({
        pause: "until",
        pause_for_days: 1,
        timezone_action: "set",
        timezone: "America/New_York",
      }),
      now: snapshot,
      messageSid: "SMmidnight",
      turnToken: TOKEN,
      expectedRevision: 4,
      anchoredAt: nearMidnight,
    });
    expect(moved.commit?.pause_uses_requested_zone).toBe(true);
    expect(moved.commit?.pause_until).toBe("2026-12-06T05:00:00.000Z");
  });

  it("abbreviates each delivery at its own instant across DST, resume, and zone changes", () => {
    const split = writerFactFromPlan({
      plan: null,
      current: now(),
      at: new Date("2026-03-06T18:00:00.000Z"),
      receipt: receipt({
        week: {
          monday: 7 * 60,
          tuesday: null,
          wednesday: null,
          thursday: null,
          friday: null,
          saturday: 7 * 60,
          sunday: null,
        },
        anchoredAt: "2026-03-06T18:00:00.000Z",
      }),
    });
    expect(split.confirmed_schedule?.days.find((day) => day.weekday === "saturday")?.clock_label).toBe(
      "7 AM CST"
    );
    expect(split.confirmed_schedule?.days.find((day) => day.weekday === "monday")?.clock_label).toBe(
      "7 AM CDT"
    );
    expect(split.confirmed_schedule?.timezone_abbreviation).toBeNull();

    const summer = writerFactFromPlan({
      plan: null,
      current: now({ timezone: "America/Los_Angeles", timezone_source: "schedule" }),
      receipt: receipt({
        savedZone: "America/Los_Angeles",
        timezone: "saved",
        week: week(8 * 60),
        anchoredAt: "2026-07-15T18:00:00.000Z",
      }),
    });
    expect(summer.confirmed_schedule?.days[0]?.clock_label).toBe("8 AM PDT");
    expect(summer.confirmed_schedule?.days.every((day) => day.local_minute === 8 * 60)).toBe(true);

    const winter = writerFactFromPlan({
      plan: null,
      current: now({ timezone: "America/Anchorage", timezone_source: "schedule" }),
      receipt: receipt({
        savedZone: "America/Anchorage",
        timezone: "saved",
        week: week(8 * 60),
        anchoredAt: "2026-01-15T18:00:00.000Z",
      }),
    });
    expect(winter.confirmed_schedule?.timezone_abbreviation).toBe("AKST");
    const alaskaSummer = writerFactFromPlan({
      plan: null,
      current: now({ timezone: "America/Anchorage", timezone_source: "schedule" }),
      receipt: receipt({
        savedZone: "America/Anchorage",
        timezone: "saved",
        week: week(8 * 60),
        anchoredAt: "2026-07-15T18:00:00.000Z",
      }),
    });
    expect(alaskaSummer.confirmed_schedule?.timezone_abbreviation).toBe("AKDT");

    for (const zone of ["America/Phoenix", "Pacific/Honolulu"] as const) {
      const cold = writerFactFromPlan({
        plan: null,
        current: now({ timezone: zone, timezone_source: "schedule" }),
        receipt: receipt({
          savedZone: zone,
          timezone: "saved",
          week: week(8 * 60),
          anchoredAt: "2026-01-15T18:00:00.000Z",
        }),
      });
      const hot = writerFactFromPlan({
        plan: null,
        current: now({ timezone: zone, timezone_source: "schedule" }),
        receipt: receipt({
          savedZone: zone,
          timezone: "saved",
          week: week(8 * 60),
          anchoredAt: "2026-07-15T18:00:00.000Z",
        }),
      });
      const expected = zone === "America/Phoenix" ? "MST" : "HST";
      expect(cold.confirmed_schedule?.timezone_abbreviation).toBe(expected);
      expect(hot.confirmed_schedule?.timezone_abbreviation).toBe(expected);
      expect(cold.confirmed_schedule?.days[0]?.local_minute).toBe(8 * 60);
      expect(hot.confirmed_schedule?.days[0]?.local_minute).toBe(8 * 60);
    }

    const resumed = writerFactFromPlan({
      plan: null,
      current: now(),
      receipt: receipt({
        pause: "saved",
        pauseUntil: "2026-03-10T06:00:00.000Z",
        week: week(8 * 60),
        anchoredAt: "2026-01-15T18:00:00.000Z",
      }),
    });
    expect(resumed.confirmed_schedule?.resume_on).toBe("2026-03-10");
    expect(resumed.confirmed_schedule?.days.find((day) => day.weekday === "tuesday")?.clock_label).toBe(
      "8 AM CDT"
    );
    expect(resumed.confirmed_schedule?.days.find((day) => day.weekday === "tuesday")?.local_minute).toBe(8 * 60);
  });

  it("uses a year-round zone label when no upcoming delivery is established", () => {
    const indefinite = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now({ paused: "indefinite" }),
      receipt: null,
      at: new Date("2026-07-15T18:00:00.000Z"),
    });
    expect(indefinite.current_schedule?.timezone_abbreviation).toBe("CT");
    expect(indefinite.current_schedule?.days[0]?.clock_label).toBe("7 AM CT");
    expect(indefinite.current_schedule?.days[0]?.local_minute).toBe(420);

    const legacy = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now({
        explicit: false,
        legacy_cadence: "every_other_day",
        seen: {
          weekly_schedule: null,
          schedule_timezone: "America/Chicago",
          pause_until: null,
          pause_indefinite: false,
          cadence_override: "every_other_day",
          weekend_send_policy: null,
        },
      }),
      receipt: null,
      at: new Date("2026-07-15T18:00:00.000Z"),
    });
    expect(legacy.current_schedule?.timezone_abbreviation).toBe("CT");
    expect(legacy.current_schedule?.days.every((day) => day.clock_label.endsWith(" CT"))).toBe(true);

    const phoenix = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now({
        paused: "indefinite",
        timezone: "America/Phoenix",
        seen: {
          weekly_schedule: week(420),
          schedule_timezone: "America/Phoenix",
          pause_until: null,
          pause_indefinite: true,
          cadence_override: null,
          weekend_send_policy: null,
        },
      }),
      receipt: null,
    });
    expect(phoenix.current_schedule?.timezone_abbreviation).toBe("MST");
    expect(phoenix.current_schedule?.days[0]?.clock_label).toBe("7 AM MST");

    const honolulu = writerFactFromPlan({
      plan: { version: "text_schedule_plan_v1", inquiry: "read", commit: null, withheld: null },
      current: now({
        paused: "indefinite",
        timezone: "Pacific/Honolulu",
        seen: {
          weekly_schedule: week(420),
          schedule_timezone: "Pacific/Honolulu",
          pause_until: null,
          pause_indefinite: true,
          cadence_override: null,
          weekend_send_policy: null,
        },
      }),
      receipt: null,
    });
    expect(honolulu.current_schedule?.timezone_abbreviation).toBe("HST");
  });

  it("does not relabel a spring-forward minute that does not exist", () => {
    const sundayOnly = week(null);
    sundayOnly.sunday = 2 * 60 + 30;
    const gap = writerFactFromPlan({
      plan: null,
      current: now({ timezone: "America/New_York", timezone_known: true }),
      receipt: receipt({
        savedZone: "America/New_York",
        week: sundayOnly,
        anchoredAt: "2026-03-07T22:00:00.000Z",
      }),
    });
    const sunday = gap.confirmed_schedule?.days.find((day) => day.weekday === "sunday");
    expect(sunday?.local_minute).toBe(150);
    expect(sunday?.clock_label).toBe("2:30 AM ET");
    expect(gap.confirmed_schedule?.timezone_abbreviation).toBe("ET");
    expect(sunday?.clock_label).not.toContain("3:30");
  });
});

function receipt(args: {
  timezone?: TextScheduleExecutionReceipt["outcomes"]["timezone"];
  savedZone?: string | null;
  week?: SmsWeeklySchedule | null;
  pauseUntil?: string | null;
  pause?: TextScheduleExecutionReceipt["outcomes"]["pause"];
  anchoredAt?: string;
}): TextScheduleExecutionReceipt {
  return {
    version: "text_schedule_result_v1",
    message_sid: "SMzone",
    anchored_at: args.anchoredAt ?? "2026-01-15T18:00:00.000Z",
    outcomes: {
      schedule: "saved",
      pause: args.pause ?? "none",
      timezone: args.timezone ?? "none",
      cadence: "none",
    },
    saved: {
      weekly_schedule: args.week ?? unequalWeek(),
      schedule_timezone: args.savedZone ?? "America/Chicago",
      pause_until: args.pauseUntil ?? null,
      pause_indefinite: false,
      cadence_override: null,
      weekend_send_policy: null,
    },
  };
}
