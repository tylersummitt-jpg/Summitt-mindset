import { describe, expect, it } from "vitest";

import {
  buildCustomerJourney,
  formatCustomerJourney,
  goalEstablishmentHits,
  type JourneyMember,
} from "@/lib/retention-journey";

const DAY = 86_400_000;
const START = Date.parse("2026-11-01T00:00:00.000Z");
const NOW = START + 40 * DAY;

function paid(patch: Partial<JourneyMember> = {}): JourneyMember {
  return {
    key: "user_paid",
    clerkUserId: "user_paid",
    clockMs: START,
    population: "monthly_paid",
    endMs: null,
    endKnown: true,
    open: true,
    deleted: false,
    unreadable: false,
    ...patch,
  };
}

describe("customer journey clocks", () => {
  it("separates cumulative reach from activity inside a period and keeps an early cancellation out of the non-use count", () => {
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [
        paid(),
        paid({
          key: "user_left",
          clerkUserId: "user_left",
          open: false,
          endMs: START + 2 * DAY,
        }),
      ],
      hits: [
        { clerkUserId: "user_paid", atMs: START + 3 * DAY, signal: "onboarding" },
        { clerkUserId: "user_left", atMs: START + DAY, signal: "onboarding" },
      ],
      sms: { accepted: 2, delivered: 1, failedOrUndelivered: 1, nonComplianceInbound: 0 },
      trialOmittedByCeiling: 0,
    });
    const text = report.lines.join("\n");
    const cumulative = report.lines.filter((line) => line.startsWith("Onboarding completion. Day")).join(" ");
    expect(cumulative).toContain("1 of 1");
    expect(cumulative).toContain("had the event before ending");
    expect(cumulative).not.toContain("before the checkpoint ");
    const during = report.lines.find((line) => line.startsWith("Onboarding completion, during"));
    expect(during).toBeDefined();
    expect(text).toContain("Confirmed delivered 1");
    expect(text).toContain("do not show that a feature caused someone to stay or to pay");
    expect(text).not.toContain("user_paid");
  });

  it("keeps an unsuccessful trial in the trial cohort and out of the conversion denominator when the outcome is unresolved", () => {
    const trial = (outcome: JourneyMember["trialOutcome"], id: string): JourneyMember => ({
      key: id,
      clerkUserId: id,
      clockMs: START,
      population: "trial",
      endMs: outcome === "canceled" ? START + 3 * DAY : null,
      endKnown: outcome !== "unresolved",
      open: outcome === "converted" || outcome === "running",
      deleted: false,
      unreadable: false,
      trialOutcome: outcome,
      convertedAtMs: outcome === "converted" ? START + 10 * DAY : null,
    });
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [
        trial("converted", "paid_trial"),
        trial("canceled", "canceled_trial"),
        trial("unresolved", "open_trial"),
      ],
      hits: [{ clerkUserId: "paid_trial", atMs: START + 2 * 60 * 60 * 1000, signal: "onboarding" }],
      sms: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      trialOmittedByCeiling: 0,
    });
    const text = report.lines.join("\n");
    expect(text).toContain("Converted 1. Canceled during the trial 1. Ended unpaid 0. Unresolved 1.");
    const comparison = report.lines.find((line) =>
      line.startsWith("Onboarding completion during the first 24 hours")
    );
    expect(comparison).toContain("1 of 1");
    expect(comparison).toContain("0 of 1");
    expect(comparison).toContain("not proof the event caused payment");
    expect(comparison).toContain("Converted before 24 hours: 0");
  });

  it("does not treat payment or a short trial as an early cancellation", () => {
    const canceledEarly = paid({
      key: "early_cancel",
      clerkUserId: "early_cancel",
      population: "trial",
      open: false,
      endMs: START + 2 * 60 * 60 * 1000,
      trialOutcome: "canceled",
    });
    const converted = paid({
      key: "paid_soon",
      clerkUserId: "paid_soon",
      population: "trial",
      trialOutcome: "converted",
      convertedAtMs: START + 3 * 60 * 60 * 1000,
    });
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [canceledEarly, converted],
      hits: [
        { clerkUserId: "paid_soon", atMs: START + 4 * 60 * 60 * 1000, signal: "onboarding" },
        { clerkUserId: "early_cancel", atMs: START + 30 * 60 * 1000, signal: "onboarding" },
      ],
      sms: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      trialOmittedByCeiling: 0,
    });
    const comparison = report.lines.find((line) =>
      line.startsWith("Onboarding completion during the first 24 hours")
    );
    expect(comparison).toContain("then converted: 0 of 0");
    expect(comparison).toContain("Converted before 24 hours: 1");
    expect(comparison).toContain("Ended before 24 hours: 1");
    const cumulative = report.lines.filter((line) => line.startsWith("Onboarding completion. Day")).join(" ");
    expect(cumulative).toContain("not an early cancellation");
    expect(cumulative).not.toContain("before the checkpoint ");
  });

  it("keeps an earlier unsuccessful trial separate from a later conversion", () => {
    const person = "user_repeat";
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [
        paid({
          key: "sub_old",
          clerkUserId: person,
          population: "trial",
          open: false,
          endMs: START + 2 * DAY,
          attemptEndMs: START + 2 * DAY,
          trialOutcome: "canceled",
        }),
        paid({
          key: "sub_new",
          clerkUserId: person,
          population: "trial",
          trialOutcome: "converted",
          convertedAtMs: START + 27 * DAY,
          attemptEndMs: START + 27 * DAY,
          clockMs: START + 20 * DAY,
        }),
        paid({
          key: "sub_overlap_a",
          clerkUserId: "user_overlap",
          population: "trial",
          open: false,
          endMs: START + 5 * DAY,
          attemptEndMs: START + 5 * DAY,
          trialOutcome: "canceled",
        }),
        paid({
          key: "sub_overlap_b",
          clerkUserId: "user_overlap",
          population: "trial",
          open: false,
          endMs: START + 6 * DAY,
          attemptEndMs: START + 6 * DAY,
          clockMs: START + DAY,
          trialOutcome: "canceled",
        }),
      ],
      hits: [
        { clerkUserId: person, atMs: START + 2 * 60 * 60 * 1000, signal: "onboarding" },
        { clerkUserId: person, atMs: START + 10 * DAY, signal: "onboarding" },
        { clerkUserId: person, atMs: START + 20 * DAY + 2 * 60 * 60 * 1000, signal: "onboarding" },
        { clerkUserId: "user_overlap", atMs: START + 2 * DAY, signal: "onboarding" },
      ],
      sms: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      trialOmittedByCeiling: 0,
    });
    const text = report.lines.join("\n");
    expect(text).toContain("Trial attempts in this read: 4. Unique people: 2.");
    expect(text).toContain("Converted 1. Canceled during the trial 3.");
    expect(text).toContain("does not inherit a later payment");
    const comparison = report.lines.find((line) =>
      line.startsWith("Onboarding completion during the first 24 hours")
    );
    expect(comparison).toContain("then converted: 1 of 2");
    expect(comparison).toContain("Without that event: 0 of 2");
    const feature = report.lines.find((line) => line.startsWith("Trial-start, Onboarding completion:"));
    expect(feature).toContain("2 members, 2 events");
    expect(text).toContain("1 events fell during more than one trial attempt");
  });

  it("separates onboarding completion from activation and the two goal-created events", () => {
    const activatedAt = START - DAY;
    const createdActiveAt = START + 2 * DAY;
    const savedAt = START + 3 * DAY;
    const hits = goalEstablishmentHits([
      { clerkUserId: "user_paid", atMs: activatedAt, eventType: "created", commitmentId: "draft" },
      { clerkUserId: "user_paid", atMs: activatedAt, eventType: "activated", commitmentId: "first" },
      { clerkUserId: "user_paid", atMs: createdActiveAt, eventType: "goal_created_active", commitmentId: "second" },
      { clerkUserId: "user_paid", atMs: savedAt, eventType: "goal_created_saved", commitmentId: "saved" },
      { clerkUserId: "user_paid", atMs: savedAt, eventType: "goal_refined", commitmentId: "first" },
      { clerkUserId: "user_paid", atMs: START + 4 * DAY, eventType: "activated", commitmentId: "later" },
    ]);
    expect(hits.filter((hit) => hit.signal === "first_recorded_activation")).toEqual([
      { clerkUserId: "user_paid", atMs: activatedAt, signal: "first_recorded_activation", commitmentId: "first" },
    ]);
    expect(hits.filter((hit) => hit.signal === "new_active_goal")).toHaveLength(1);
    expect(hits.filter((hit) => hit.signal === "new_saved_goal")).toHaveLength(1);
    expect(hits.filter((hit) => hit.signal === "initial_goal")).toHaveLength(2);
    expect(hits.some((hit) => hit.signal === "onboarding")).toBe(false);
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [paid()],
      hits,
      sms: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      trialOmittedByCeiling: 0,
    });
    const text = report.lines.join("\n");
    expect(text).toContain("Onboarding completion is the recorded intake time");
    expect(text).toContain("not proof that event was onboarding");
    expect(text).toContain("not as a new paid-period activation");
    const first = report.lines.find((line) => line.startsWith("First recorded goal activation. Day 0 cumulative:"));
    const created = report.lines.find((line) => line.startsWith("New active goal creation. Day 0 cumulative:"));
    expect(first).toContain("0 of 1");
    expect(created).toContain("0 of 1");
    const createdLater = report.lines.find((line) => line.startsWith("New active goal creation. Day 7 cumulative:"));
    expect(createdLater).toContain("1 of 1");
    expect(text).not.toContain("Recorded goal created");
  });

  it("reports each checkpoint separately and withholds an old summed coverage line", () => {
    const report = buildCustomerJourney({
      nowMs: NOW,
      members: [paid()],
      hits: [],
      sms: { accepted: 0, delivered: 0, failedOrUndelivered: 0, nonComplianceInbound: 0 },
      trialOmittedByCeiling: 0,
    });
    const days = report.lines.filter((line) => line.startsWith("Onboarding completion. Day "));
    expect(days).toHaveLength(7);
    expect(days.map((line) => line.match(/Ended before this checkpoint (\d+)/)?.[1])).toEqual([
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
    expect(report.lines.some((line) => line.startsWith("Ask Pat question. Day 30 "))).toBe(true);
    const saved = formatCustomerJourney({
      status: "ready",
      notes: [],
      lines: [
        "CUSTOMER JOURNEY",
        "Onboarding completion, cumulative by day 0/1/7: 1 of 1. Ended before the checkpoint 3. Converted before the checkpoint 4.",
      ],
    });
    expect(saved.join(" ")).toContain("not a count of people");
    expect(saved.join(" ")).not.toContain("Converted before the checkpoint 4");
  });
});
