import { describe, expect, it } from "vitest";

import {
  buildDerivedRetentionFacts,
  classifyOpenTextingPreferences,
  formatDerivedRetentionFacts,
  type DerivedMembership,
  type DerivedRetentionInput,
  type DerivedHit,
} from "@/lib/retention-derived-facts";
import {
  buildRetentionIntelligence,
  formatRetentionIntelligence,
  summarizeTextingPreferences,
  type RetentionSpell,
} from "@/lib/retention-intelligence";
import { defaultWeeklySchedule } from "@/lib/sms-account-schedule";
import { V2_EVENT_TRACKING_START_MS } from "@/lib/retention-activity-periods";
import { SURFACE_TRACKING_START_MS } from "@/lib/mobile-measurement";

const NOW = Date.parse("2027-02-01T00:00:00.000Z");
const DAY = 86_400_000;

function member(patch: Partial<DerivedMembership> & Pick<DerivedMembership, "clerkUserId" | "startMs">): DerivedMembership {
  return {
    endMs: null,
    endKnown: true,
    open: true,
    hasLater: false,
    reason: null,
    anyOpen: true,
    anyUnknown: false,
    activityEligible: true,
    ...patch,
  };
}

function base(patch: Partial<DerivedRetentionInput> = {}): DerivedRetentionInput {
  return {
    nowMs: NOW,
    monthly: [],
    annual: [],
    hits: [],
    trials: [],
    acquisitionReadable: true,
    landingReadable: true,
    acquisition: [],
    engagementReadable: true,
    productReady: true,
    withheldSignals: [],
    platformStatus: "not_in_calculation",
    platformRows: [],
    preferenceStatus: "not_in_calculation",
    preferences: [],
    feedback: null,
    spend: null,
    sms: null,
    ...patch,
  };
}

function section(id: string, input: DerivedRetentionInput): string {
  const facts = buildDerivedRetentionFacts(input);
  const block = facts.sections.find((item) => item.id === id);
  return (block?.lines ?? []).join("\n");
}

describe("calendar cohorts", () => {
  it("keeps immature, unknown, ended, rejoined, and retained apart", () => {
    const text = section(
      "cohorts",
      base({
        monthly: [
          member({ clerkUserId: "retained", startMs: Date.parse("2026-11-01T00:00:00.000Z") }),
          member({
            clerkUserId: "ended",
            startMs: Date.parse("2026-11-02T00:00:00.000Z"),
            open: false,
            anyOpen: false,
            endMs: Date.parse("2026-11-10T00:00:00.000Z"),
            reason: "cancellation_requested",
          }),
          member({ clerkUserId: "young", startMs: NOW - 10 * DAY }),
          member({ clerkUserId: "unknown", startMs: Date.parse("2026-10-01T00:00:00.000Z"), endKnown: false, open: false, anyUnknown: true }),
          member({
            clerkUserId: "rejoined",
            startMs: Date.parse("2026-10-02T00:00:00.000Z"),
            open: false,
            anyOpen: false,
            hasLater: true,
            endMs: Date.parse("2026-10-20T00:00:00.000Z"),
            reason: "cancellation_requested",
          }),
        ],
        annual: [
          member({ clerkUserId: "annual", startMs: Date.parse("2026-11-01T00:00:00.000Z") }),
        ],
      })
    );
    expect(text).toContain("Monthly 2026-11: 2 starts.");
    expect(text).toContain("Continuously retained 1. Ended 1.");
    expect(text).toContain("Not old enough 1");
    expect(text).toContain("Unknown 1");
    expect(text).toContain("Rejoined 1");
    expect(text).toContain("Continuing is not a renewal");
    expect(text).toContain("D540 and D730 appear only when a month has a member old enough");
    expect(text).not.toContain("D540 Not available");
  });

  it("splits capability eras without calling the split a cause", () => {
    const text = section(
      "cohorts",
      base({
        monthly: [
          member({ clerkUserId: "before", startMs: V2_EVENT_TRACKING_START_MS - DAY }),
          member({ clerkUserId: "middle", startMs: V2_EVENT_TRACKING_START_MS + DAY }),
          member({ clerkUserId: "memory", startMs: Date.parse("2026-12-15T00:00:00.000Z") }),
        ],
      })
    );
    expect(text).toContain("before 2026-10-28: 1 monthly members");
    expect(text).toContain("lifetime-memory index: 1 monthly members");
    expect(text).toContain("not proof that a capability caused retention to change");
  });
});

describe("feature depth and goal cycle", () => {
  it("counts a second use and leaves a pre-recording window out of both sides", () => {
    const start = Date.parse("2026-11-01T00:00:00.000Z");
    const early = V2_EVENT_TRACKING_START_MS - 40 * DAY;
    const hits: DerivedHit[] = [
      { clerkUserId: "pat", atMs: start + DAY, signal: "coaching" },
      { clerkUserId: "pat", atMs: start + 3 * DAY, signal: "coaching" },
    ];
    const text = section(
      "accomplishments",
      base({
        monthly: [
          member({ clerkUserId: "pat", startMs: start }),
          member({ clerkUserId: "early", startMs: early }),
        ],
        hits,
      })
    );
    expect(text).toContain("Accepted coaching text: members 1. Repeat 1.");
    expect(text).toContain("Median days to second 3 among 1.");
    expect(text).toContain("It is not confirmed delivery.");
    expect(text).toContain("First 30 days began before recording: 1.");
    expect(text).toContain("A play is not minutes watched");
    expect(text).not.toContain("did not use");
  });

  it("links a goal's yes, miss, completion, and a later goal", () => {
    const start = NOW - 100 * DAY;
    const at = (day: number) => start + day * DAY;
    const text = section(
      "accomplishments",
      base({
        monthly: [member({ clerkUserId: "goal", startMs: start })],
        hits: [
          { clerkUserId: "goal", atMs: at(1), signal: "initial_goal", commitmentId: "a" },
          { clerkUserId: "goal", atMs: at(2), signal: "accountability_yes", commitmentId: "a" },
          { clerkUserId: "goal", atMs: at(3), signal: "accountability_no", commitmentId: "a" },
          { clerkUserId: "goal", atMs: at(4), signal: "accountability_yes", commitmentId: "a" },
          { clerkUserId: "goal", atMs: at(5), signal: "goal_completed", commitmentId: "a" },
          { clerkUserId: "goal", atMs: at(6), signal: "initial_goal", commitmentId: "b" },
          { clerkUserId: "quiet", atMs: at(1), signal: "initial_goal", commitmentId: "c" },
        ],
      })
    );
    expect(text).toContain("Established a goal during the first paid period: 1.");
    expect(text).toContain("Later yes on that same goal: 1. Second yes on that same goal: 1.");
    expect(text).toContain("Recorded no and a later yes on that same goal: 1.");
    expect(text).toContain("Completed-goal event: 1. A different goal established after that completion: 1.");
    expect(text).toContain("Silence is not a miss");
    expect(text).toContain("A yes is a recorded action, not a completed goal");
  });
});

describe("patterns and cancellation windows", () => {
  it("places each member in one recorded pattern", () => {
    const start = NOW - 40 * DAY;
    const hit = (clerkUserId: string, signal: string): DerivedHit => ({
      clerkUserId,
      atMs: start + DAY,
      signal,
    });
    const text = section(
      "behaviors",
      base({
        monthly: ["multi", "learn", "account", "talk", "text", "quiet"].map((clerkUserId) =>
          member({ clerkUserId, startMs: start })
        ),
        hits: [
          hit("multi", "coaching_reply"),
          hit("multi", "goal_win"),
          hit("multi", "program_start"),
          hit("learn", "welcome_video"),
          hit("account", "accountability_yes"),
          hit("talk", "reply"),
          hit("text", "coaching"),
        ],
      })
    );
    expect(text).toContain("Multi-feature participation: 1.");
    expect(text).toContain("Learning-oriented participation: 1.");
    expect(text).toContain("Accountability-oriented participation: 1.");
    expect(text).toContain("Other non-compliance inbound: 1.");
    expect(text).toContain("Accepted coaching text only: 1.");
    expect(text).toContain("No recorded participation: 1.");
    expect(text).toContain("An accepted text is exposure, not participation.");
    expect(text).toContain("not a proven minimum");
    expect(text).toContain("not the earlier Day-30 comparison");
  });

  it("does not let a day-31 event change the first 30 days", () => {
    const start = NOW - 40 * DAY;
    const text = section(
      "behaviors",
      base({
        monthly: [member({ clerkUserId: "late", startMs: start })],
        hits: [{ clerkUserId: "late", atMs: start + 31 * DAY, signal: "goal_win" }],
      })
    );
    expect(text).toContain("Accountability-oriented participation: 0.");
    expect(text).toContain("No recorded participation: 1.");
  });

  it("keeps an ending after day 180 on the still-subscribed side", () => {
    const start = NOW - 400 * DAY;
    const text = section(
      "behaviors",
      base({
        monthly: [
          member({
            clerkUserId: "after",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: start + 200 * DAY,
          }),
          member({
            clerkUserId: "before",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: start + 100 * DAY,
          }),
        ],
      })
    );
    expect(text).toContain("Still subscribed at day 180: 1,");
    expect(text).toContain("ended before day 180: 1,");
  });

  it("does not call a pre-recording window non-use", () => {
    const start = V2_EVENT_TRACKING_START_MS - 40 * DAY;
    const end = start + 20 * DAY;
    const text = section(
      "cancellation",
      base({
        nowMs: V2_EVENT_TRACKING_START_MS + 5 * DAY,
        monthly: [
          member({
            clerkUserId: "left",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: end,
            reason: "cancellation_requested",
          }),
        ],
      })
    );
    expect(text).toContain("Film Room play: leavers 0 of 0.");
    expect(text).toContain("Left out because the window began before recording: leavers 1");
  });

  it("matches a voluntary ending to a continuing member of the same duration", () => {
    const start = NOW - 80 * DAY;
    const end = start + 40 * DAY;
    const text = section(
      "cancellation",
      base({
        monthly: [
          member({
            clerkUserId: "left",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: end,
            reason: "cancellation_requested",
          }),
          member({ clerkUserId: "stayed", startMs: start }),
          member({
            clerkUserId: "paid",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: end,
            reason: "payment_failed",
          }),
        ],
        hits: [{ clerkUserId: "stayed", atMs: start + 35 * DAY, signal: "coaching_reply" }],
      })
    );
    expect(text).toContain("Voluntary endings: 1.");
    expect(text).toContain("Payment-failure endings: 1.");
    expect(text).toContain("Attributed coaching reply: leavers 0 of 1.");
    expect(text).toContain("Observations 1 of 1.");
    expect(text).toContain("Goal Win: leavers 0 of 1.");
    expect(text).toContain("Unique continuing members: 1.");
    expect(text).toContain("No recorded reply is not dissatisfaction");
    expect(text).toContain("does not invent one");
  });
});

describe("current preferences and missing spend", () => {
  it("splits the product default from an explicit copy and a customized schedule", () => {
    const custom = defaultWeeklySchedule();
    for (const day of Object.keys(custom) as Array<keyof typeof custom>) custom[day] = 18 * 60;
    const off = defaultWeeklySchedule();
    for (const day of Object.keys(off) as Array<keyof typeof off>) off[day] = null;
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    const rows = [
      { clerkUserId: "explicit", pauseUntil: null, pauseIndefinite: false, weeklySchedule: defaultWeeklySchedule(), scheduleTimezone: "America/New_York" },
      { clerkUserId: "custom", pauseUntil: null, pauseIndefinite: false, weeklySchedule: custom, scheduleTimezone: "America/New_York" },
      { clerkUserId: "blank", pauseUntil: null, pauseIndefinite: false, weeklySchedule: null, scheduleTimezone: null },
      { clerkUserId: "paused", pauseUntil: null, pauseIndefinite: true, weeklySchedule: custom, scheduleTimezone: "America/New_York" },
      { clerkUserId: "off", pauseUntil: null, pauseIndefinite: false, weeklySchedule: off, scheduleTimezone: "America/New_York" },
    ];
    const ids = ["explicit", "custom", "blank", "paused", "off", "missing"];
    const classified = classifyOpenTextingPreferences(ids, rows, now);
    const summary = summarizeTextingPreferences(
      ids,
      rows.map((row) => ({
        ...row,
        hasSchedule: row.weeklySchedule != null,
      })),
      now
    );
    expect(classified.schedule.explicitDefault).toBe(1);
    expect(classified.schedule.customized).toBe(2);
    expect(classified.schedule.allDaysOff).toBe(1);
    expect(classified.schedule.morningOwner).toBe(1);
    expect(classified.schedule.eveningOwner).toBe(1);
    expect(classified.schedule.ownerUnresolved).toBe(0);
    expect(classified.schedule.note).toContain("not noon");
    expect(classified.schedule.note).toContain("not provider STOP");
    expect(summary.paused).toBe(1);
    expect(summary.savedSchedule).toBe(3);
    expect(summary.storedDefault).toBe(1);
    expect(summary.noRow).toBe(1);
    expect(
      (classified.schedule.explicitDefault ?? 0) +
        (classified.schedule.customized ?? 0) +
        (classified.schedule.invalidStored ?? 0)
    ).toBe(summary.savedSchedule);
    expect(classified.schedule.note).toContain("not the preference on an earlier day");
  });

  it("uses the Eastern owner boundary rather than noon", () => {
    const at = (minute: number) => {
      const schedule = defaultWeeklySchedule();
      for (const day of Object.keys(schedule) as Array<keyof typeof schedule>) schedule[day] = minute;
      return schedule;
    };
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    const row = (clerkUserId: string, minute: number, scheduleTimezone: string) => ({
      clerkUserId,
      pauseUntil: null,
      pauseIndefinite: false,
      weeklySchedule: at(minute),
      scheduleTimezone,
    });
    const classified = classifyOpenTextingPreferences(
      ["nine", "eleven", "twentyone", "chicago"],
      [
        row("nine", 9 * 60, "America/New_York"),
        row("eleven", 11 * 60, "America/New_York"),
        row("twentyone", 21 * 60, "America/New_York"),
        row("chicago", 11 * 60, "America/Chicago"),
      ],
      now
    );
    const clock = (id: string) => classified.classes.find((item) => item.clerkUserId === id)?.clock;
    expect(clock("nine")).toBe("morning_owner");
    expect(clock("eleven")).toBe("evening_owner");
    expect(clock("twentyone")).toBe("morning_owner");
    expect(clock("chicago")).toBe("evening_owner");
    const winter = classifyOpenTextingPreferences(
      ["phoenix"],
      [row("phoenix", 7 * 60, "America/Phoenix")],
      Date.parse("2026-12-01T16:00:00.000Z")
    );
    const summer = classifyOpenTextingPreferences(
      ["phoenix"],
      [row("phoenix", 7 * 60, "America/Phoenix")],
      Date.parse("2026-07-01T16:00:00.000Z")
    );
    expect(winter.classes[0]?.clock).toBe("morning_owner");
    expect(summer.classes[0]?.clock).toBe("evening_owner");
  });

  it("does not treat missing spend as zero", () => {
    const text = section(
      "acquisition",
      base({
        spend: {
          status: "unavailable",
          metaCents: null,
          googleCents: null,
          rows: null,
          note: "Entered ad spend could not be read. Missing spend is unavailable, not zero.",
        },
      })
    );
    expect(text).toContain("Missing spend is unavailable, not zero");
    expect(text).not.toContain("projected lifetime value: $0");
  });
});

describe("report wiring", () => {
  it("adds the facts to a built report and keeps an older report from looking like zero", () => {
    const start = Date.parse("2026-08-01T00:00:00.000Z");
    const spell: RetentionSpell = {
      id: "s1",
      clerkUserId: "user_old",
      paidStartMs: start,
      endedAtMs: null,
      endKnown: true,
      open: true,
      interval: "month",
      cancellationReason: null,
      trialStartMs: null,
    };
    const report = buildRetentionIntelligence({
      nowMs: NOW,
      partial: false,
      partialReason: null,
      withheld: null,
      spells: [spell],
      activeWithoutPayment: 0,
      appleRows: 0,
      customerFeedbackCount: 0,
      engagementReadable: true,
      hits: [],
      measuredSignals: [],
      acquisitionReadable: true,
      landingReadable: true,
      experimentReadable: true,
      acquisition: [],
    });
    const text = formatRetentionIntelligence(report).join("\n");
    expect(text).toContain("ADDITIONAL MEASURED FACTS");
    expect(text).toContain("Calendar-month cohorts");
    expect(text).toContain("Reserved for later instrumentation");
    expect(text).not.toContain("did not use");
    expect(text).not.toContain("Replied to coaching");
    expect(text).not.toContain("Coaching text delivered");
    const older = formatRetentionIntelligence({ ...report, derivedFacts: undefined }).join("\n");
    expect(older).toContain("Additional measured facts are not in this saved report. That is not zero.");
    expect(formatDerivedRetentionFacts(undefined).join("\n")).toContain("not in this saved report");
  });
});

describe("platform day-60 window and attribution qualification", () => {
  it("keeps a later platform event out of the first-30-day class", () => {
    const start = Date.parse("2026-11-15T00:00:00.000Z");
    const now = start + 120 * DAY;
    const text = section(
      "accomplishments",
      base({
        nowMs: now,
        platformStatus: "ready",
        monthly: [
          member({ clerkUserId: "later", startMs: start }),
          member({ clerkUserId: "during", startMs: start }),
          member({ clerkUserId: "boundary", startMs: start }),
          member({ clerkUserId: "none", startMs: start }),
          member({ clerkUserId: "early", startMs: Date.parse("2026-10-01T00:00:00.000Z") }),
          member({ clerkUserId: "young", startMs: now - 40 * DAY }),
          member({
            clerkUserId: "ended",
            startMs: start,
            open: false,
            anyOpen: false,
            endMs: start + 10 * DAY,
          }),
          member({ clerkUserId: "removed", startMs: start, activityEligible: false }),
          member({
            clerkUserId: "unknown-end",
            startMs: start,
            endKnown: false,
            open: false,
            anyUnknown: true,
          }),
        ],
        annual: [member({ clerkUserId: "annual", startMs: start })],
        platformRows: [
          { clerkUserId: "later", atMs: start + 10 * DAY, signal: "film_play", platform: "web" },
          { clerkUserId: "later", atMs: start + 100 * DAY, signal: "film_play", platform: "ios" },
          { clerkUserId: "during", atMs: start + 10 * DAY, signal: "film_play", platform: "web" },
          { clerkUserId: "during", atMs: start + 25 * DAY, signal: "victory_room", platform: "ios" },
          { clerkUserId: "boundary", atMs: start + 10 * DAY, signal: "film_play", platform: "web" },
          { clerkUserId: "boundary", atMs: start + 30 * DAY, signal: "film_play", platform: "ios" },
          {
            clerkUserId: "early",
            atMs: Date.parse("2026-10-01T00:00:00.000Z") + 10 * DAY,
            signal: "film_play",
            platform: "web",
          },
          { clerkUserId: "removed", atMs: start + DAY, signal: "film_play", platform: "ios" },
          { clerkUserId: "annual", atMs: start + DAY, signal: "film_play", platform: "android" },
          { clerkUserId: "ended", atMs: start + DAY, signal: "film_play", platform: "web" },
        ],
      })
    );
    expect(start).toBeGreaterThanOrEqual(SURFACE_TRACKING_START_MS);
    expect(text).toContain("two or more known platforms 3");
    expect(text).toContain("web only 1,");
    expect(text).toContain("Web only 2 reached day 30.");
    expect(text).toContain("Two or more 1 reached day 30.");
    expect(text).toContain("iOS only 0 reached day 30.");
    expect(text).toContain("No recorded platform event in that covered window: 1.");
    expect(text).toContain("That is not web-only.");
    expect(text).toContain("Insufficient platform coverage: 1.");
    expect(text).toContain("Not yet day 60: 1.");
    expect(text).toContain("Unknown end: 1.");
    expect(text).toContain("Ended before day 30: 1.");
    expect(text).toContain("Annual members are not in these rates.");
    expect(text).toContain("An event on day 30 or later does not change the class.");
  });

  it("says recorded source conversion is not every attempt from that source", () => {
    const text = section(
      "acquisition",
      base({
        trials: [{ clerkUserId: "meta", clockMs: Date.parse("2026-11-01T00:00:00.000Z"), outcome: "converted" }],
        acquisition: [{ clerkUserId: "meta", source: "meta", campaign: null, content: null, landing: null }],
      })
    );
    expect(text).toContain("meta: attempts 1. Converted 1.");
    expect(text).toContain("Conversion rates by source describe attempts with recorded attribution.");
    expect(text).toContain("attribution coverage may differ by trial outcome.");
    expect(text).toContain("not proof that every attempt from that source converted.");
  });
});
