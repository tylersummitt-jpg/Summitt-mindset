import { describe, expect, it } from "vitest";

import {
  MULTI_GOAL_INDEX_MIGRATION_MS,
  assessCompoundEvent,
  replacementRoleFromEvidence,
  buildGoalCountTimelines,
  canonicalGoalOpKey,
  describeGoalCounts,
  goalCountKind,
  parseCompoundGoalRequest,
  pgCharLength,
  replayGoalCount,
  type GoalCountEvent,
  type GoalCountMember,
} from "@/lib/retention-goal-count";

const DAY = 86_400_000;
const START = MULTI_GOAL_INDEX_MIGRATION_MS + 10 * DAY;
const NOW = START + 200 * DAY;

function member(clerkUserId: string, overrides: Partial<GoalCountMember> = {}): GoalCountMember {
  return {
    clerkUserId,
    startMs: START,
    endMs: null,
    endKnown: true,
    open: true,
    hasLater: false,
    reason: null,
    anyOpen: true,
    anyUnknown: false,
    activityEligible: true,
    ...overrides,
  };
}

function transition(
  clerkUserId: string,
  commitmentId: string | null,
  atMs: number,
  kind: GoalCountEvent["kind"],
  eventId = `${clerkUserId}:${kind}:${atMs}:${commitmentId ?? "none"}`
): GoalCountEvent {
  return { clerkUserId, commitmentId, atMs, kind, eventId };
}

describe("goal-count history", () => {
  it("keeps an atomic replacement at one active goal", () => {
    const timeline = replayGoalCount("user", [
      transition("user", "goal-a", START, "activate", "a"),
      transition("user", "goal-a", START + DAY, "replace", "out"),
      transition("user", "goal-b", START + DAY, "replace", "in"),
    ]);
    expect(timeline.status).toBe("known");
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1]);
    expect(timeline.replacements).toBe(1);
    expect(timeline.countChanges).toBe(0);
    expect(timeline.samples.some((sample) => sample.count === 0)).toBe(false);
  });

  it("does not turn a missing activation into zero active goals", () => {
    const timeline = replayGoalCount("user", [transition("user", "goal-a", START, "pause")]);
    expect(timeline.status).toBe("unknown");
    expect(timeline.samples).toEqual([]);
    expect(timeline.reason).toContain("not zero");
  });

  it("stops a second active goal before the one-active index was dropped", () => {
    const timeline = replayGoalCount("user", [
      transition("user", "goal-a", MULTI_GOAL_INDEX_MIGRATION_MS - 5 * DAY, "activate", "a"),
      transition("user", "goal-b", MULTI_GOAL_INDEX_MIGRATION_MS - DAY, "activate", "b"),
    ]);
    expect(timeline.status).toBe("partial");
    expect(timeline.maxCount).toBe(1);
    expect(timeline.reason).toContain("one-active");
  });

  it("pauses, resumes, completes, and activates the next goal", () => {
    const timeline = replayGoalCount("user", [
      transition("user", "goal-a", START, "activate", "a"),
      transition("user", "goal-a", START + DAY, "pause", "p"),
      transition("user", "goal-a", START + 2 * DAY, "reactivate", "r"),
      transition("user", "goal-a", START + 3 * DAY, "complete", "c"),
      transition("user", "goal-b", START + 4 * DAY, "activate", "b"),
    ]);
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1, 0, 1, 0, 1]);
    expect(timeline.reactivations).toBe(1);
    expect(timeline.completions).toBe(1);
    expect(timeline.distinctActivated).toBe(2);
  });

  it("does not let a saved goal or a resume without history start the count", () => {
    expect(replayGoalCount("saved", [transition("saved", "goal-a", START, "saved")]).status).toBe("unknown");
    expect(replayGoalCount("resume", [transition("resume", "goal-a", START, "reactivate")]).status).toBe("unknown");
    expect(replayGoalCount("blank", [transition("blank", null, START, "activate")]).status).toBe("unknown");
  });

  it("reports comparable windows without using later goal changes or missing history", () => {
    const one = "user-one";
    const transitions = [
      transition(one, "a", START, "activate"),
      transition(one, "a", START + 20 * DAY, "replace", "out"),
      transition(one, "b", START + 20 * DAY, "replace", "in"),
      transition(one, "c", START + 40 * DAY, "activate", "later"),
      transition("user-two", "a", START - DAY, "activate", "two-a"),
      transition("user-two", "b", START - DAY, "activate", "two-b"),
      transition("user-three", "a", START - DAY, "activate", "three-a"),
      transition("user-three", "b", START - DAY, "activate", "three-b"),
      transition("user-three", "c", START - DAY, "activate", "three-c"),
      transition("user-zero", "a", START - 2 * DAY, "activate", "zero-a"),
      transition("user-zero", "a", START - DAY, "pause", "zero-p"),
      transition("user-change", "a", START, "activate", "change-a"),
      transition("user-change", "b", START + 10 * DAY, "activate", "change-b"),
      transition("user-frequent", "a", START, "activate", "freq-a"),
      transition("user-frequent", "a", START + 2 * DAY, "pause", "freq-p1"),
      transition("user-frequent", "a", START + 4 * DAY, "reactivate", "freq-r1"),
      transition("user-frequent", "a", START + 6 * DAY, "pause", "freq-p2"),
      transition("user-frequent", "a", START + 8 * DAY, "reactivate", "freq-r2"),
      transition("user-cycle", "a", START, "activate", "cycle-a"),
      transition("user-cycle", "a", START + 15 * DAY, "complete", "cycle-c"),
      transition("user-cycle", "b", START + 20 * DAY, "activate", "cycle-b"),
      transition("user-late", "a", START + 5 * DAY, "activate", "late"),
      transition("user-missing", "a", START, "pause", "missing"),
      transition("user-early", "a", START, "activate", "early"),
      transition("user-old", "a", MULTI_GOAL_INDEX_MIGRATION_MS - 40 * DAY, "activate", "old"),
      transition("user-removed", "a", START - DAY, "activate", "removed-a"),
      transition("user-removed", "b", START - DAY, "activate", "removed-b"),
    ];
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [
        member(one),
        member("user-two"),
        member("user-three"),
        member("user-zero"),
        member("user-change"),
        member("user-frequent"),
        member("user-cycle"),
        member("user-late"),
        member("user-missing"),
        member("user-early", { open: false, endMs: START + 10 * DAY, reason: "cancellation_requested", anyOpen: false }),
        member("user-old", { startMs: MULTI_GOAL_INDEX_MIGRATION_MS - 40 * DAY }),
        member("user-removed", { activityEligible: false }),
      ],
      annual: [],
      hits: [
        { clerkUserId: one, atMs: START + DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: one, atMs: START + 2 * DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: one, atMs: START + 3 * DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: one, atMs: START + 4 * DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: one, atMs: START + 35 * DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: one, atMs: START + 45 * DAY, signal: "goal_win", commitmentId: "c" },
        { clerkUserId: one, atMs: START + DAY, signal: "accountability_yes", commitmentId: "a" },
        { clerkUserId: "user-zero", atMs: START + DAY, signal: "accountability_yes", commitmentId: "a" },
        { clerkUserId: "user-two", atMs: START + DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: "user-two", atMs: START + 2 * DAY, signal: "goal_win", commitmentId: "b" },
      ],
      transitions,
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Monthly timelines: known 10, partial 0, unknown 1.");
    expect(text).toContain("Unknown is not zero active goals.");
    expect(text).toContain("Consistently one: members 1. Wins/member-week 0.93. Wins/active-goal-week 0.93.");
    expect(text).toContain("Consistently two: members 1.");
    expect(text).toContain("Consistently three: members 1.");
    expect(text).toContain("First 7 paid days versus later D30");
    expect(text).toContain("Consistently three: members 1. D30");
    expect(text).toContain("Consistently zero: members 1.");
    expect(text).toContain("Frequently changing: members 1.");
    expect(text).toContain("Changed count: members 2.");
    expect(text).toContain("Started before multiple goals could be stored: monthly 1.");
    expect(text).toContain("Ended before day 30: monthly 1.");
    expect(text).toContain("First 30 days not fully known: monthly 2.");
    expect(text).toContain("D60 retained 1 of 1 mature.");
    expect(text).toContain("1 to 2: observations 2, members 2. Usable 14-day windows 1. Mean Goal Wins before 1.00, after 1.00.");
    expect(text).toContain("days 8–14: members 1.");
    expect(text).toContain("Still one at day 30: members 1.");
    expect(text).toContain("That is not a prerequisite.");
    expect(text).toContain("A yes is not a Goal Win.");
    expect(text).toContain("wins on two or more goals: 2 of 4");
    expect(text).toContain("Completed a goal and later raised the active count: 1.");
    expect(text).toContain("A count of wins is not a completed goal.");
    expect(text).toContain("Silence is not a miss.");
    expect(report.limit).toContain("Daily and non-daily goals are not separated.");
    expect(report.limit).toContain("20,000-row cap is unchanged.");
    expect(text).not.toContain("did not use");

    const timelines = buildGoalCountTimelines(transitions);
    expect(timelines.get("user-removed")?.maxCount).toBe(2);
    expect(text).not.toContain("Consistently two: members 2.");
  });

  it("keeps an ended member out of the mature retention denominator", () => {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [
        member("gone", {
          open: false,
          endMs: START + 10 * DAY,
          reason: "cancellation_requested",
          anyOpen: false,
        }),
      ],
      annual: [],
      hits: [{ clerkUserId: "gone", atMs: START + DAY, signal: "goal_win" }],
      transitions: [transition("gone", "a", START, "activate")],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Ended before day 30: monthly 1.");
    expect(text).toContain("Consistently one: members 0.");
    expect(text).toContain("They are not in the rows above and are not counted as zero wins.");
  });

  it("does not give a pre-boundary member a multi-goal retention row", () => {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("old", { startMs: MULTI_GOAL_INDEX_MIGRATION_MS - 20 * DAY })],
      annual: [],
      hits: [],
      transitions: [transition("old", "a", MULTI_GOAL_INDEX_MIGRATION_MS - 20 * DAY, "activate")],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Started before multiple goals could be stored: monthly 1.");
    expect(text).toContain("Consistently one: members 0.");
  });

  it("reports a known final 14 days before voluntary cancellation without a score", () => {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [
        member("left", {
          open: false,
          endMs: START + 40 * DAY,
          reason: "cancellation_requested",
          anyOpen: false,
        }),
        member("stayed"),
        member("paid", {
          open: false,
          endMs: START + 40 * DAY,
          reason: "payment_failed",
          anyOpen: false,
        }),
      ],
      annual: [],
      hits: [],
      transitions: [
        transition("left", "a", START, "activate"),
        transition("left", "a", START + 35 * DAY, "pause"),
        transition("stayed", "a", START, "activate"),
        transition("paid", "a", START, "activate"),
      ],
    });
    const text = report.cancellation.join("\n");
    expect(text).toContain("Members 1.");
    expect(text).toContain("Active count fell 1.");
    expect(text).toContain("Payment-failure endings are not in these rows.");
    expect(text).toContain("This is not a churn score.");
    expect(text).toContain("members,");
  });

  it("includes ordinary onboarding and a trial activation without inventing zero goals", () => {
    const minutesLater = START + 10 * 60 * 1000;
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("minutes"), member("trial"), member("day-five")],
      annual: [],
      hits: [
        { clerkUserId: "minutes", atMs: minutesLater + 60_000, signal: "coaching_reply" },
        { clerkUserId: "minutes", atMs: minutesLater + 60_000, signal: "reply" },
        { clerkUserId: "minutes", atMs: minutesLater + DAY, signal: "reply" },
        { clerkUserId: "minutes", atMs: minutesLater + 2 * DAY, signal: "accountability_yes", commitmentId: "a" },
        { clerkUserId: "minutes", atMs: minutesLater + 2 * DAY, signal: "goal_win", commitmentId: "a" },
      ],
      transitions: [
        transition("minutes", "a", minutesLater, "activate"),
        transition("trial", "a", START - 2 * DAY, "activate"),
        transition("day-five", "a", START + 5 * DAY, "activate"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("not an independently verified production deployment instant");
    expect(text).toContain("Consistently one: members 2.");
    expect(text).toContain("First 30 days not fully known: monthly 1.");
    expect(text).toContain("Consistently one: members 2. D30");
    expect(text).toContain("Attributed replies 1. Independent inbound 1. Accountability events 1. Active days 3.");
    expect(text).not.toContain("Consistently zero: members 2.");
  });

  it("includes consistently three in the first seven days and flags four active goals", () => {
    const at = START + 5 * 60 * 1000;
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("three"), member("four")],
      annual: [],
      hits: [],
      transitions: [
        transition("three", "a", at, "activate", "3a"),
        transition("three", "b", at, "activate", "3b"),
        transition("three", "c", at, "activate", "3c"),
        transition("four", "a", at, "activate", "4a"),
        transition("four", "b", at, "activate", "4b"),
        transition("four", "c", at, "activate", "4c"),
        transition("four", "d", at, "activate", "4d"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Consistently three: members 1.");
    expect(text).toContain("Outside the three-goal limit: members 1.");
    expect(text).not.toContain("Consistently four");
  });

  it("uses the replacement role and refuses event order when the pair is ambiguous", () => {
    const matched = replayGoalCount("matched", [
      transition("matched", "old", START, "activate", "start"),
      transition("matched", "old", START + DAY, "replace", "out"),
      { ...transition("matched", "new", START + DAY, "replace", "in"), replacementRole: "incoming" },
    ]);
    expect(matched.status).toBe("known");
    expect(matched.samples.map((sample) => sample.count)).toEqual([1]);
    expect(matched.replacements).toBe(1);

    const disagreed = replayGoalCount("disagreed", [
      transition("disagreed", "old", START, "activate", "start"),
      { ...transition("disagreed", "old", START + DAY, "replace", "marked"), replacementRole: "incoming" },
      transition("disagreed", "new", START + DAY, "replace", "other"),
    ]);
    expect(disagreed.status).toBe("partial");
    expect(disagreed.reason).toContain("event order");

    const unordered = replayGoalCount("unordered", [
      { ...transition("unordered", "new", START, "replace", "a"), replacementRole: "incoming" },
      transition("unordered", "old", START, "replace", "b"),
    ]);
    expect(unordered.status).toBe("unknown");
    expect(unordered.samples).toEqual([]);
  });

  it("measures time and wins before a third goal without a late-add survival advantage", () => {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("adds"), member("stays")],
      annual: [],
      hits: [
        { clerkUserId: "adds", atMs: START + DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: "adds", atMs: START + 2 * DAY, signal: "goal_win", commitmentId: "a" },
        { clerkUserId: "adds", atMs: START + 15 * DAY, signal: "goal_win", commitmentId: "b" },
        { clerkUserId: "adds", atMs: START + 25 * DAY, signal: "goal_win", commitmentId: "c" },
      ],
      transitions: [
        transition("adds", "a", START, "activate", "a"),
        transition("adds", "b", START + 10 * DAY, "activate", "b"),
        transition("adds", "c", START + 20 * DAY, "activate", "c"),
        transition("stays", "a", START, "activate", "stay"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Median membership days to first reach two: 10.0.");
    expect(text).toContain("Median Goal Wins while one goal was active, before that second goal: 2.0.");
    expect(text).toContain("Median membership days to first reach three: 20.0.");
    expect(text).toContain("Median Goal Wins before that third goal: 3.0.");
    expect(text).toContain("Reached three during the first 30 paid days: members 1.");
    expect(text).toContain("Still below three at day 30: members 1.");
    expect(text).toContain("already reached day 30");
  });

  it("reconstructs the clean recent two-goal history and leaves a non-paying person out", () => {
    const activatedAt = Date.parse("2026-12-09T00:41:20.000Z");
    const secondAt = Date.parse("2026-12-09T17:48:30.000Z");
    expect(goalCountKind("created")).toBeNull();
    expect(goalCountKind("goal_refined")).toBeNull();
    expect(goalCountKind("activated")).toBe("activate");
    expect(goalCountKind("goal_created_active")).toBe("activate");
    expect(goalCountKind("goal_created_saved")).toBe("saved");
    expect(goalCountKind("goal_reactivated")).toBe("reactivate");
    expect(goalCountKind("goal_completed_by_member")).toBe("complete");
    expect(goalCountKind("goal_soft_deleted")).toBe("delete");
    expect(goalCountKind("goal_replaced")).toBe("replace");
    expect(secondAt).toBeGreaterThanOrEqual(MULTI_GOAL_INDEX_MIGRATION_MS);
    const timeline = replayGoalCount("clean", [
      transition("clean", "first", activatedAt, "activate", "activated"),
      transition("clean", "second", secondAt, "activate", "created-active"),
    ]);
    expect(timeline.status).toBe("known");
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1, 2]);
    const report = describeGoalCounts({
      nowMs: activatedAt + 10 * DAY,
      monthly: [member("clean", { startMs: activatedAt })],
      annual: [],
      hits: [],
      transitions: [
        transition("clean", "first", activatedAt, "activate", "activated"),
        transition("clean", "second", secondAt, "activate", "created-active"),
        transition("unpaid", "first", activatedAt, "activate", "unpaid-a"),
        transition("unpaid", "second", secondAt, "activate", "unpaid-b"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Reached two simultaneous 1.");
    expect(text).toContain("1 goals 0.7 days");
    expect(text).toContain("2 goals 9.3 days");
    expect(text).toContain("not in these paid cohorts");
  });

  it("carries a valid trial activation into the paid window without treating it as a new paid creation", () => {
    const paidStart = MULTI_GOAL_INDEX_MIGRATION_MS + 20 * DAY;
    const report = describeGoalCounts({
      nowMs: paidStart + 30 * DAY,
      monthly: [member("entered", { startMs: paidStart })],
      annual: [],
      hits: [],
      transitions: [
        transition("entered", "a", paidStart - 2 * DAY, "activate", "trial"),
        transition("entered", "b", paidStart - DAY, "activate", "second"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("already known at paid start");
    expect(text).toContain("Consistently two: members 1.");
    expect(text).toContain("2 goals 30.0 days");
  });

  it("keeps later valid events out of a timeline that already stopped on a missing deactivation", () => {
    const may = Date.parse("2026-05-25T12:00:00.000Z");
    const august = Date.parse("2026-08-08T12:00:00.000Z");
    const september = Date.parse("2026-09-16T12:00:00.000Z");
    const october = Date.parse("2026-10-31T12:00:00.000Z");
    const december = Date.parse("2026-12-07T18:00:00.000Z");
    const timeline = replayGoalCount("older", [
      transition("older", "a", may, "activate", "may"),
      transition("older", "b", august, "activate", "aug"),
      transition("older", "c", september, "activate", "sep"),
      transition("older", "d", october, "activate", "oct"),
      transition("older", "e", december, "activate", "dec-active"),
      transition("older", "e", december + DAY, "pause", "pause"),
      transition("older", "e", december + 2 * DAY, "reactivate", "resume"),
      transition("older", "a", december + 3 * DAY, "replace", "out"),
      { ...transition("older", "f", december + 3 * DAY, "replace", "in"), replacementRole: "incoming" },
      transition("older", "e", december + 4 * DAY, "complete", "done"),
      transition("older", "f", december + 5 * DAY, "delete", "deleted"),
      transition("older", "g", december + 6 * DAY, "saved", "saved"),
    ]);
    expect(timeline.status).toBe("partial");
    expect(timeline.maxCount).toBe(1);
    expect(timeline.replacements).toBe(0);
    expect(timeline.knownFromMs).toBe(may);
    expect(timeline.knownUntilMs).toBe(august);
    expect(timeline.samples).toEqual([{ atMs: may, count: 1 }]);
    const report = describeGoalCounts({
      nowMs: december + 30 * DAY,
      monthly: [member("older", { startMs: may })],
      annual: [],
      hits: [],
      transitions: [
        transition("older", "a", may, "activate", "may"),
        transition("older", "b", august, "activate", "aug"),
      ],
    });
    const text = report.behavior.join("\n");
    expect(text).toContain("Monthly timelines: known 0, partial 1, unknown 0.");
    expect(text).toContain("Reached two simultaneous 0.");
    expect(text).toContain("stops at the inconsistent event");
    expect(text).toContain("Later events for that member are not reconstructed");
    expect(text).toContain("not written backward");
  });

  it("applies production lifecycle names and a replacement role in either order", () => {
    const base = START;
    const timeline = replayGoalCount("life", [
      transition("life", "a", base, "activate", "a"),
      transition("life", "b", base + DAY, "activate", "b"),
      transition("life", "b", base + 2 * DAY, "pause", "pause"),
      transition("life", "b", base + 3 * DAY, "reactivate", "resume"),
      transition("life", "a", base + 4 * DAY, "replace", "out"),
      { ...transition("life", "c", base + 4 * DAY, "replace", "in"), replacementRole: "incoming" },
      transition("life", "b", base + 5 * DAY, "complete", "done"),
      transition("life", "c", base + 6 * DAY, "delete", "deleted"),
      transition("life", "d", base + 7 * DAY, "saved", "saved"),
    ]);
    expect(timeline.status).toBe("known");
    expect(timeline.maxCount).toBe(2);
    expect(timeline.replacements).toBe(1);
    expect(timeline.completions).toBe(1);
    expect(timeline.distinctSaved).toBe(1);
    expect(timeline.distinctActivated).toBe(3);
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1, 2, 1, 2, 1, 0]);
    for (const incomingId of ["aaa", "zzz"]) {
      const ordered = replayGoalCount("order", [
        transition("order", "old", base, "activate", "start"),
        { ...transition("order", "new", base + DAY, "replace", incomingId), replacementRole: "incoming" },
        transition("order", "old", base + DAY, "replace", incomingId === "aaa" ? "zzz" : "aaa"),
      ]);
      expect(ordered.status).toBe("known");
      expect(ordered.samples.map((sample) => sample.count)).toEqual([1]);
      expect(ordered.replacements).toBe(1);
    }
  });

  it("does not put an ineligible member's second goal into the paid comparison", () => {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("hidden", { activityEligible: false })],
      annual: [],
      hits: [],
      transitions: [
        transition("hidden", "a", START, "activate", "a"),
        transition("hidden", "b", START + DAY, "activate", "b"),
      ],
    });
    expect(report.behavior.join("\n")).toContain("Reached two simultaneous 0.");
  });

  it("states when the read was not supplied or did not finish", () => {
    const missing = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("user")],
      annual: [],
      hits: [],
      transitions: undefined,
    });
    const stopped = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("user")],
      annual: [],
      hits: [],
      transitions: null,
    });
    expect(missing.behavior[0]).toContain("not supplied");
    expect(missing.behavior[0]).toContain("not zero");
    expect(stopped.behavior[0]).toContain("unavailable");
    expect(stopped.limit).toContain("20,000-row");
  });

  it("reads one committed compound plan as one roster transition", () => {
    const plan = "11111111-1111-4111-8111-111111111111";
    const base = START + DAY;
    const event = (
      ordinal: number,
      size: number,
      pair: 0 | 1,
      opId: string,
      commitmentId: string,
      kind: GoalCountEvent["kind"],
      atMs: number,
      incoming = false
    ): GoalCountEvent => ({
      clerkUserId: "compound",
      commitmentId,
      atMs,
      kind,
      eventId: `${opId}-${incoming ? "in" : "out"}`,
      replacementRole: incoming ? "incoming" : null,
      compound: { planId: plan, ordinal, groupSize: size, pair, opId, incoming },
    });
    const zeroToThree = replayGoalCount("compound", [
      event(1, 3, 0, "a", "g1", "activate", base),
      event(2, 3, 0, "b", "g2", "activate", base + 5_000),
      event(3, 3, 0, "c", "g3", "activate", base + 9_000),
    ]);
    expect(zeroToThree.status).toBe("known");
    expect(zeroToThree.samples.map((sample) => sample.count)).toEqual([3]);
    expect(zeroToThree.samples[0]?.atMs).toBe(base + 9_000);
    expect(zeroToThree.countChanges).toBe(0);

    const twoToThree = replayGoalCount("compound", [
      transition("compound", "old-a", base, "activate", "old-a"),
      transition("compound", "old-b", base, "activate", "old-b"),
      event(1, 5, 0, "p1", "old-a", "pause", base + DAY),
      event(2, 5, 0, "p2", "old-b", "pause", base + DAY + 1_000),
      event(3, 5, 0, "n1", "new-a", "activate", base + DAY + 2_000),
      event(4, 5, 0, "n2", "new-b", "activate", base + DAY + 3_000),
      event(5, 5, 0, "n3", "new-c", "activate", base + DAY + 4_000),
    ]);
    expect(twoToThree.samples.map((sample) => sample.count)).toEqual([2, 3]);
    expect(twoToThree.samples[1]?.atMs).toBe(base + DAY + 4_000);
    expect(twoToThree.countChanges).toBe(1);

    const refined = replayGoalCount("compound", [
      transition("compound", "goal", base, "activate", "start"),
      event(1, 3, 0, "r1", "goal", "refine", base + DAY),
      { ...event(2, 3, 0, "u1", "goal", "pause", base + DAY + 1_000), countNeutral: true },
      { ...event(3, 3, 0, "u2", "goal", "refine", base + DAY + 2_000), countNeutral: true },
    ]);
    expect(refined.samples.map((sample) => sample.count)).toEqual([1]);
    expect(refined.countChanges).toBe(0);

    const neutral = replayGoalCount("compound", [
      { ...event(1, 1, 0, "u1", "goal", "pause", base), countNeutral: true },
    ]);
    expect(neutral.status).toBe("unknown");
    expect(neutral.samples).toEqual([]);

    const replaced = replayGoalCount("compound", [
      transition("compound", "old", base, "activate", "start"),
      event(1, 1, 1, "n1", "old", "replace", base + DAY, false),
      event(1, 1, 1, "n1", "new", "replace", base + DAY + 1_000, true),
    ]);
    expect(replaced.samples.map((sample) => sample.count)).toEqual([1]);
    expect(replaced.replacements).toBe(1);
    expect(replaced.countChanges).toBe(0);
  });

  it("stops at incomplete compound evidence without inventing the missing roster", () => {
    const plan = "22222222-2222-4222-8222-222222222222";
    const base = START + DAY;
    const event = (
      ordinal: number,
      size: number,
      commitmentId: string,
      kind: GoalCountEvent["kind"],
      atMs: number,
      pair: 0 | 1 = 0,
      incoming = false
    ): GoalCountEvent => ({
      clerkUserId: "gap",
      commitmentId,
      atMs,
      kind,
      eventId: `${ordinal}-${incoming ? "in" : commitmentId}`,
      replacementRole: incoming ? "incoming" : null,
      compound: { planId: plan, ordinal, groupSize: size, pair, opId: `op${ordinal}`, incoming },
    });
    const started = transition("gap", "kept", base, "activate", "kept");
    const missingOrdinal = replayGoalCount("gap", [
      started,
      event(1, 3, "a", "activate", base + DAY),
      event(3, 3, "c", "activate", base + DAY + 2_000),
    ]);
    expect(missingOrdinal.status).toBe("partial");
    expect(missingOrdinal.samples.map((sample) => sample.count)).toEqual([1]);
    expect(missingOrdinal.knownUntilMs).toBe(base + DAY);

    const missingIncoming = replayGoalCount("gap", [
      started,
      event(1, 1, "old", "replace", base + DAY, 1, false),
    ]);
    expect(missingIncoming.status).toBe("partial");
    expect(missingIncoming.replacements).toBe(0);

    const missingPrimary = replayGoalCount("gap", [
      started,
      event(1, 1, "new", "replace", base + DAY, 1, true),
    ]);
    expect(missingPrimary.status).toBe("partial");

    const conflicting = replayGoalCount("gap", [
      started,
      event(1, 1, "a", "activate", base + DAY),
      { ...event(1, 1, "b", "activate", base + DAY + 1), eventId: "dup" },
    ]);
    expect(conflicting.status).toBe("partial");

    const inconsistentSize = replayGoalCount("gap", [
      started,
      event(1, 2, "a", "activate", base + DAY),
      { ...event(2, 1, "b", "activate", base + DAY + 1), eventId: "size" },
    ]);
    expect(inconsistentSize.status).toBe("partial");

    const malformed = replayGoalCount("gap", [
      started,
      {
        ...transition("gap", "later", base + DAY, "activate", "bad"),
        malformedCompound: true,
        compound: null,
      },
    ]);
    expect(malformed.status).toBe("partial");
    expect(malformed.samples.map((sample) => sample.count)).toEqual([1]);

    const otherMember = buildGoalCountTimelines([
      { ...event(1, 1, "a", "activate", base), clerkUserId: "one" },
      { ...event(1, 1, "b", "activate", base), clerkUserId: "two", eventId: "two" },
    ]);
    expect(otherMember.get("one")?.status).toBe("known");
    expect(otherMember.get("two")?.status).toBe("known");
    expect(otherMember.get("one")?.samples.map((sample) => sample.count)).toEqual([1]);

    const pageBoundary = replayGoalCount("gap", [
      started,
      event(1, 2, "a", "pause", base + DAY),
    ]);
    expect(pageBoundary.status).toBe("partial");
    expect(pageBoundary.samples.map((sample) => sample.count)).toEqual([1]);

    const windowBoundary = replayGoalCount("gap", [
      started,
      event(2, 2, "b", "activate", base + 40 * DAY),
    ]);
    expect(windowBoundary.status).toBe("partial");
    expect(windowBoundary.knownUntilMs).toBe(base + 40 * DAY);

    const sameGoal = replayGoalCount("gap", [
      started,
      event(1, 2, "kept", "pause", base + DAY),
      event(2, 2, "kept", "reactivate", base + DAY + 1_000),
    ]);
    expect(sameGoal.status).toBe("known");
    expect(sameGoal.samples.map((sample) => sample.count)).toEqual([1]);
    expect(sameGoal.countChanges).toBe(0);

    expect(parseCompoundGoalRequest(`gp2:${plan}:1/2:0:op1`)).toMatchObject({ ordinal: 1, groupSize: 2, pair: 0 });
    expect(parseCompoundGoalRequest("goal_op:v1:plain")).toBeNull();
    expect(parseCompoundGoalRequest("gp2:not-a-plan:1/1:0:op1")).toBe("malformed");
    expect(parseCompoundGoalRequest(null)).toBeNull();

    const purposeOnly = replayGoalCount("purpose", []);
    expect(purposeOnly.status).toBe("unknown");
    expect(purposeOnly.reason).toContain("not zero");
    expect(purposeOnly.samples).toEqual([]);

    const inside = replayGoalCount("gap", [
      started,
      event(1, 2, "kept", "pause", base + DAY),
      event(2, 2, "kept", "reactivate", base + 3 * DAY),
      transition("gap", "other", base + 2 * DAY, "activate", "between"),
    ]);
    expect(inside.status).toBe("partial");
    expect(inside.knownUntilMs).toBe(base + DAY);
    expect(inside.samples.map((sample) => sample.count)).toEqual([1]);

    const standaloneUnchanged = replayGoalCount("gap", [
      { ...transition("gap", "missing", base, "pause", "old-pause"), countNeutral: true },
    ]);
    expect(standaloneUnchanged.status).toBe("unknown");
    expect(standaloneUnchanged.reason).toContain("not recorded as active");
  });

  it("rejects a repeated operation id and a replacement that is not a pair", () => {
    const plan = "33333333-3333-4333-8333-333333333333";
    const base = START + DAY;
    const event = (
      ordinal: number,
      size: number,
      pair: 0 | 1,
      opId: string,
      commitmentId: string,
      kind: GoalCountEvent["kind"],
      atMs: number,
      incoming = false
    ): GoalCountEvent => ({
      clerkUserId: "repeat",
      commitmentId,
      atMs,
      kind,
      eventId: `${opId}-${ordinal}-${incoming ? "in" : "out"}`,
      replacementRole: incoming ? "incoming" : null,
      compound: { planId: plan, ordinal, groupSize: size, pair, opId, incoming },
    });
    const repeated = replayGoalCount("repeat", [
      transition("repeat", "old-a", base, "activate", "old-a"),
      transition("repeat", "old-b", base, "activate", "old-b"),
      event(1, 2, 0, "p1", "old-a", "pause", base + DAY),
      event(2, 2, 0, "p1", "new-a", "activate", base + DAY + 1_000),
    ]);
    expect(repeated.status).toBe("partial");
    expect(repeated.samples.map((sample) => sample.count)).toEqual([2]);
    expect(repeated.knownUntilMs).toBe(base + DAY);

    const notAPair = replayGoalCount("repeat", [
      transition("repeat", "old", base, "activate", "start"),
      event(1, 1, 1, "n1", "old", "pause", base + DAY, false),
      { ...event(1, 1, 1, "n1", "new", "activate", base + DAY + 1_000, true), eventId: "not-replace" },
    ]);
    expect(notAPair.status).toBe("partial");
    expect(notAPair.replacements).toBe(0);
    expect(notAPair.samples.map((sample) => sample.count)).toEqual([1]);

    const bothIncoming = replayGoalCount("repeat", [
      transition("repeat", "old", base, "activate", "start"),
      event(1, 1, 1, "n1", "old", "replace", base + DAY, true),
      { ...event(1, 1, 1, "n1", "new", "replace", base + DAY + 1_000, true), eventId: "both-in" },
    ]);
    expect(bothIncoming.status).toBe("partial");
    expect(bothIncoming.replacements).toBe(0);
    expect(bothIncoming.samples.map((sample) => sample.count)).toEqual([1]);
  });

  it("treats the first reactivation of a saved goal as its first activation", () => {
    const saved = replayGoalCount("saved-first", [
      transition("saved-first", "walk", START, "saved", "saved"),
      transition("saved-first", "walk", START + DAY, "reactivate", "first"),
    ]);
    expect(saved.status).toBe("known");
    expect(saved.samples.map((sample) => sample.count)).toEqual([1]);
    expect(saved.reactivations).toBe(0);
    expect(saved.distinctActivated).toBe(1);
    expect(saved.distinctSaved).toBe(1);
    expect(saved.samples.some((sample) => sample.count === 0)).toBe(false);

    const returned = replayGoalCount("saved-return", [
      transition("saved-return", "walk", START, "saved", "saved"),
      transition("saved-return", "walk", START + DAY, "reactivate", "first"),
      transition("saved-return", "walk", START + 2 * DAY, "pause", "pause"),
      transition("saved-return", "walk", START + 3 * DAY, "reactivate", "return"),
    ]);
    expect(returned.samples.map((sample) => sample.count)).toEqual([1, 0, 1]);
    expect(returned.reactivations).toBe(1);
  });

  it("does not reduce the active count when a known inactive goal is completed or deleted", () => {
    const completed = replayGoalCount("inactive-complete", [
      transition("inactive-complete", "read", START, "activate", "read"),
      transition("inactive-complete", "saved", START, "saved", "saved"),
      transition("inactive-complete", "saved", START + DAY, "complete", "done"),
    ]);
    expect(completed.status).toBe("known");
    expect(completed.samples.map((sample) => sample.count)).toEqual([1]);
    expect(completed.completions).toBe(1);

    const deleted = replayGoalCount("inactive-delete", [
      transition("inactive-delete", "read", START, "activate", "read"),
      transition("inactive-delete", "read", START + DAY, "pause", "pause"),
      transition("inactive-delete", "read", START + 2 * DAY, "delete", "delete"),
    ]);
    expect(deleted.status).toBe("known");
    expect(deleted.samples.map((sample) => sample.count)).toEqual([1, 0]);
    expect(deleted.reason).toBeNull();
  });

  it("does not publish a compound ordinal that fails after an earlier ordinal", () => {
    const plan = "33333333-3333-4333-8333-333333333333";
    const base = START + DAY;
    const event = (ordinal: number, id: string, kind: GoalCountEvent["kind"]): GoalCountEvent => ({
      clerkUserId: "rollback",
      commitmentId: id,
      atMs: base + ordinal * 1000,
      kind,
      eventId: `${ordinal}-${id}`,
      compound: { planId: plan, ordinal, groupSize: 2, pair: 0, opId: `op${ordinal}`, incoming: false },
    });
    const timeline = replayGoalCount("rollback", [
      transition("rollback", "kept", START, "activate", "kept"),
      event(1, "extra", "activate"),
      event(2, "missing", "reactivate"),
    ]);
    expect(timeline.status).toBe("partial");
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1]);
    expect(timeline.distinctActivated).toBe(1);
    expect(timeline.distinctSaved).toBe(0);
  });

  it("keeps an unchanged lifecycle event inside a complete compound group", () => {
    const plan = "44444444-4444-4444-8444-444444444444";
    const base = START + DAY;
    const timeline = replayGoalCount("unchanged-group", [
      transition("unchanged-group", "read", START, "activate", "read"),
      {
        clerkUserId: "unchanged-group",
        commitmentId: "read",
        atMs: base,
        kind: "refine",
        eventId: "unchanged",
        countNeutral: true,
        compound: { planId: plan, ordinal: 1, groupSize: 2, pair: 0, opId: "u1", incoming: false },
      },
      {
        clerkUserId: "unchanged-group",
        commitmentId: "walk",
        atMs: base + 1000,
        kind: "activate",
        eventId: "walk",
        compound: { planId: plan, ordinal: 2, groupSize: 2, pair: 0, opId: "c1", incoming: false },
      },
    ]);
    expect(timeline.status).toBe("known");
    expect(timeline.samples.map((sample) => sample.count)).toEqual([1, 2]);
    expect(timeline.samples[1]?.atMs).toBe(base + 1000);
  });
});

describe("replacement role evidence", () => {
  it("keeps a standalone incoming role and does not recover one from a malformed compound event", () => {
    expect(replacementRoleFromEvidence({
      role: "incoming",
      compoundIncoming: null,
      malformed: false,
    })).toBe("incoming");
    expect(replacementRoleFromEvidence({
      role: "incoming",
      compoundIncoming: false,
      malformed: false,
    })).toBeNull();
    expect(replacementRoleFromEvidence({
      role: "incoming",
      compoundIncoming: true,
      malformed: false,
    })).toBe("incoming");
    expect(replacementRoleFromEvidence({
      role: "incoming",
      compoundIncoming: null,
      malformed: true,
    })).toBeNull();
  });
});

describe("compound event identity", () => {
  it("accepts the canonical key and rejects a loose or empty key", () => {
    const clerk = "member_é";
    const request = "gp2:55555555-5555-4555-8555-555555555555:1/1:0:p1";
    const key = canonicalGoalOpKey(clerk, request, false);
    expect(pgCharLength(clerk)).toBe(8);
    expect(key).toBe(`goal_op:v1:${pgCharLength(clerk)}:${clerk}:${pgCharLength(request)}:${request}`);
    const accepted = assessCompoundEvent({
      clerkUserId: clerk,
      requestId: request,
      idempotencyKey: key,
      role: null,
      eventType: "goal_paused",
      operation: "pause",
    });
    expect(accepted.malformed).toBe(false);
    expect(accepted.compound?.opId).toBe("p1");
    expect(accepted.kind).toBe("pause");

    const emoji = "a😀";
    const emojiRequest = "gp2:55555555-5555-4555-8555-555555555555:1/1:1:n1";
    const loose = `goal_op:v1:${emoji.length}:${emoji}:${emojiRequest.length}:${emojiRequest}:incoming`;
    const rejected = assessCompoundEvent({
      clerkUserId: emoji,
      requestId: emojiRequest,
      idempotencyKey: loose,
      role: "incoming",
      eventType: "goal_replaced",
      operation: "replace",
    });
    expect(rejected.malformed).toBe(true);
    expect(emoji.length).not.toBe(pgCharLength(emoji));
    const exact = assessCompoundEvent({
      clerkUserId: emoji,
      requestId: emojiRequest,
      idempotencyKey: canonicalGoalOpKey(emoji, emojiRequest, true),
      role: "incoming",
      eventType: "goal_replaced",
      operation: "replace",
    });
    expect(exact.malformed).toBe(false);
    expect(exact.compound?.incoming).toBe(true);

    const empty = assessCompoundEvent({
      clerkUserId: clerk,
      requestId: request,
      idempotencyKey: "",
      role: null,
      eventType: "goal_operation_unchanged",
      operation: "pause",
    });
    expect(empty.malformed).toBe(true);
    expect(empty.countNeutral).toBe(true);
    expect(empty.kind).toBe("refine");
  });
});

describe("median days between goal-count changes", () => {
  function medianSentence(transitions: GoalCountEvent[]): string {
    const report = describeGoalCounts({
      nowMs: NOW,
      monthly: [member("gap")],
      annual: [],
      hits: [],
      transitions,
    });
    const line = report.behavior.find((row) => row.includes("Median days between count changes"));
    expect(line).toBeDefined();
    return line ?? "";
  }

  it("reports a one-day count change as 1.0 days", () => {
    const line = medianSentence([
      transition("gap", "goal-a", START, "activate"),
      transition("gap", "goal-b", START + DAY, "activate"),
    ]);
    expect(line).toContain("Median days between count changes 1.0 among 1 gaps.");
    expect(line).not.toContain("86400000");
  });

  it("reports a 162686 millisecond count change as 0.0 days", () => {
    const line = medianSentence([
      transition("gap", "goal-a", START, "activate"),
      transition("gap", "goal-a", START + 162_686, "pause"),
    ]);
    expect(line).toContain("Median days between count changes 0.0 among 1 gaps.");
    expect(line).not.toContain("162686");
    expect(line).not.toContain("162,686");
  });

  it("keeps no denominator when no count change qualifies", () => {
    const line = medianSentence([transition("gap", "goal-a", START, "activate")]);
    expect(line).toContain("Median days between count changes no denominator among 0 gaps.");
  });

  it("does not turn an atomic replacement into a count-change interval", () => {
    const line = medianSentence([
      transition("gap", "goal-a", START, "activate"),
      transition("gap", "goal-a", START + 162_686, "replace", "out"),
      transition("gap", "goal-b", START + 162_686, "replace", "in"),
    ]);
    expect(line).toContain("Atomic replacements with no count change 1.");
    expect(line).toContain("Count changes 0.");
    expect(line).toContain("Median days between count changes no denominator among 0 gaps.");
  });

  it("excludes a count change at or after known historical coverage ends", () => {
    const haltAt = START + 2 * DAY;
    const transitions = [
      transition("gap", "goal-a", START, "activate"),
      transition("gap", "goal-a", START + DAY, "pause"),
      transition("gap", "goal-a", haltAt, "replace", "unpaired"),
      transition("gap", "goal-b", START + 3 * DAY, "activate", "after-coverage"),
    ];
    const timeline = replayGoalCount("gap", transitions);
    expect(timeline.status).toBe("partial");
    expect(timeline.knownUntilMs).toBe(haltAt);
    const line = medianSentence(transitions);
    expect(line).toContain("Median days between count changes 1.0 among 1 gaps.");
    expect(line).not.toContain("among 2 gaps");
  });
});
