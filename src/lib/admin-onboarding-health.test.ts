import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  classifyFirstTextEvidence,
  classifyOnboardingCommunicationState,
  classifyOnboardingSetupState,
  resolveFirstScheduledOpportunity,
} from "@/lib/admin-onboarding-health";

const scheduled = {
  kind: "scheduled" as const,
  memberLocalDate: "2026-12-21",
  selectedLocalMinute: 420,
  effectiveLocalMinute: 420,
  timeZone: "America/Chicago",
  timeZoneSource: "audience" as const,
  utcInstant: "2026-12-21T13:00:00.000Z",
  easternDate: "2026-12-21",
  easternMinute: 480,
  owner: "morning" as const,
  batchDate: "2026-12-21",
};

describe("onboarding health classification", () => {
  it("does not treat missing records as abandonment", () => {
    expect(
      classifyOnboardingSetupState({
        hasIdentity: false,
        hasGoal: false,
        onboardingCompleted: false,
        receipt: "absent",
        lastRecoveryOutcome: null,
      }),
    ).toBe("no_saved_setup");
  });

  it("distinguishes identity-only setup from a saved goal that is not accepted", () => {
    expect(
      classifyOnboardingSetupState({
        hasIdentity: true,
        hasGoal: false,
        onboardingCompleted: false,
        receipt: "absent",
        lastRecoveryOutcome: null,
      }),
    ).toBe("identity_saved");
    expect(
      classifyOnboardingSetupState({
        hasIdentity: true,
        hasGoal: true,
        onboardingCompleted: false,
        receipt: "absent",
        lastRecoveryOutcome: null,
      }),
    ).toBe("goal_saved_not_accepted");
  });

  it("keeps a completed zero-goal historical member accessible", () => {
    expect(
      classifyOnboardingSetupState({
        hasIdentity: true,
        hasGoal: false,
        onboardingCompleted: true,
        receipt: "absent",
        lastRecoveryOutcome: null,
      }),
    ).toBe("historical_completed_without_receipt");
  });

  it("does not collapse verified setup into an SMS pause or STOP classification", () => {
    expect(
      classifyOnboardingSetupState({
        hasIdentity: true,
        hasGoal: true,
        onboardingCompleted: true,
        receipt: "verified",
        lastRecoveryOutcome: null,
      }),
    ).toBe("verified_setup");
    expect(
      classifyOnboardingCommunicationState({
        smsEnabled: true,
        stoppedAt: null,
        paused: true,
      }),
    ).toBe("texts_paused");
    expect(
      classifyOnboardingCommunicationState({
        smsEnabled: false,
        stoppedAt: "2026-12-21T12:00:00.000Z",
        paused: false,
      }),
    ).toBe("explicit_stop");
    expect(
      classifyOnboardingCommunicationState({
        smsEnabled: false,
        stoppedAt: null,
        paused: false,
      }),
    ).toBe("sms_disabled");
    expect(
      classifyOnboardingCommunicationState({
        smsEnabled: true,
        stoppedAt: null,
        paused: false,
      }),
    ).toBe("sms_enabled");
    expect(
      classifyOnboardingCommunicationState({
        smsEnabled: null,
        stoppedAt: null,
        paused: false,
      }),
    ).toBe("communication_unavailable");
  });

  it("labels NULL delivery_state with a populated SID as provider acceptance, not confirmed delivery", () => {
    const result = classifyFirstTextEvidence({
      schedule: scheduled,
      originalExpectationGrounded: true,
      occurrence: { state: "sent" },
      draft: { status: "sent", body: "hello", messageSid: "SM123" },
      send: { status: "sent", messageSid: "SM123", deliveryState: null },
      now: new Date("2026-12-21T14:00:00.000Z"),
      smsEligible: true,
    });
    expect(result.outcome).toBe("provider_acceptance");
    expect(result.detail).toContain("Confirmed delivery is not recorded");
    expect(result.outcome).not.toBe("confirmed_delivery");
  });

  it("does not treat status sent or accepted without a SID as provider acceptance", () => {
    for (const status of ["sent", "accepted"] as const) {
      const result = classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: null,
        draft: null,
        send: { status, messageSid: null, deliveryState: null },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      });
      expect(result.outcome).not.toBe("provider_acceptance");
      expect(result.outcome).toBe("unavailable_delivery_evidence");
    }
  });

  it("requires matching delivered, undelivered, and failed evidence", () => {
    expect(
      classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: { state: "sent" },
        draft: { status: "sent", body: "hello", messageSid: "SM123" },
        send: { status: "sent", messageSid: "SM123", deliveryState: "delivered" },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      }).outcome,
    ).toBe("confirmed_delivery");
    expect(
      classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: { state: "sent" },
        draft: { status: "sent", body: "hello", messageSid: "SM123" },
        send: { status: "sent", messageSid: "SM123", deliveryState: "undelivered" },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      }).outcome,
    ).toBe("explicit_undelivered_delivery");
    expect(
      classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: { state: "sent" },
        draft: { status: "sent", body: "hello", messageSid: "SM123" },
        send: { status: "sent", messageSid: "SM123", deliveryState: "undelivered" },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      }).detail,
    ).toBe("The matching send is recorded as undelivered.");
    expect(
      classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: { state: "sent" },
        draft: { status: "sent", body: "hello", messageSid: "SM123" },
        send: { status: "sent", messageSid: "SM123", deliveryState: "failed" },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      }).outcome,
    ).toBe("explicit_failed_delivery");
    expect(
      classifyFirstTextEvidence({
        schedule: scheduled,
        originalExpectationGrounded: true,
        occurrence: { state: "sent" },
        draft: { status: "sent", body: "hello", messageSid: "SM123" },
        send: { status: "sent", messageSid: "SM123", deliveryState: "failed" },
        now: new Date("2026-12-21T14:00:00.000Z"),
        smsEligible: true,
      }).detail,
    ).toBe("The matching send is recorded as failed.");
  });

  it("labels a current draft as generated rather than sent", () => {
    const result = classifyFirstTextEvidence({
      schedule: scheduled,
      originalExpectationGrounded: true,
      occurrence: { state: "generated" },
      draft: { status: "current", body: "hello", messageSid: null },
      send: null,
      now: new Date("2026-12-21T14:00:00.000Z"),
      smsEligible: true,
    });
    expect(result.outcome).toBe("draft_generated_or_protected");
    expect(result.detail).toContain("draft was generated");
  });

  it("labels a Tyler-protected draft separately from a generated draft", () => {
    const result = classifyFirstTextEvidence({
      schedule: scheduled,
      originalExpectationGrounded: true,
      occurrence: { state: "protected" },
      draft: { status: "current", body: "hello", messageSid: null },
      send: null,
      now: new Date("2026-12-21T14:00:00.000Z"),
      smsEligible: true,
    });
    expect(result.outcome).toBe("draft_generated_or_protected");
    expect(result.detail).toContain("Tyler-protected");
  });

  it("labels a reservation without provider evidence as reserved", () => {
    const result = classifyFirstTextEvidence({
      schedule: scheduled,
      originalExpectationGrounded: true,
      occurrence: null,
      draft: null,
      send: { status: "reserved", messageSid: null, deliveryState: null },
      now: new Date("2026-12-21T14:00:00.000Z"),
      smsEligible: true,
    });
    expect(result.outcome).toBe("delivery_reserved");
  });

  it("does not infer an original first opportunity after later preference changes", () => {
    const result = classifyFirstTextEvidence({
      schedule: null,
      originalExpectationGrounded: false,
      occurrence: null,
      draft: null,
      send: null,
      now: new Date("2026-12-21T14:00:00.000Z"),
      smsEligible: true,
    });
    expect(result.originalExpectation).toBe("insufficient_evidence");
    expect(result.outcome).toBe("insufficient_evidence");
  });

  it("uses canonical legacy cadence when the historical input is available", () => {
    const opportunity = resolveFirstScheduledOpportunity({
      acceptedAt: "2026-12-21T12:00:00.000Z",
      preferenceRead: {
        ok: true,
        row: {
          weekly_schedule: null,
          schedule_timezone: "America/Chicago",
          pause_indefinite: false,
          pause_until: null,
          cadence_override: "every_other_day",
          weekend_send_policy: "all",
        },
      },
      clerkTimezone: "America/Chicago",
      audienceTimezone: "America/Chicago",
      smsEligible: true,
      preferencesChangedAfterAcceptance: false,
      legacyCadenceEligibleForDate: () => true,
    });
    expect(opportunity.grounded).toBe(true);
    expect(opportunity.schedule?.kind).toBe("scheduled");
  });

  it("shows insufficient evidence when legacy cadence cannot be determined", () => {
    const opportunity = resolveFirstScheduledOpportunity({
      acceptedAt: "2026-12-21T12:00:00.000Z",
      preferenceRead: {
        ok: true,
        row: {
          weekly_schedule: null,
          schedule_timezone: "America/Chicago",
          pause_indefinite: false,
          pause_until: null,
          cadence_override: "every_other_day",
          weekend_send_policy: "all",
        },
      },
      clerkTimezone: "America/Chicago",
      audienceTimezone: "America/Chicago",
      smsEligible: true,
      preferencesChangedAfterAcceptance: false,
    });
    expect(opportunity.grounded).toBe(false);
    const classified = classifyFirstTextEvidence({
      schedule: opportunity.schedule,
      originalExpectationGrounded: opportunity.grounded,
      occurrence: null,
      draft: null,
      send: null,
      now: new Date("2026-12-21T18:00:00.000Z"),
      smsEligible: true,
    });
    expect(classified.originalExpectation).toBe("insufficient_evidence");
    expect(classified.detail).toBe(
      "Historical cadence eligibility cannot be reconstructed from available facts.",
    );
  });

  it("does not let a later successful send rewrite an earlier cadence opportunity", () => {
    const classified = classifyFirstTextEvidence({
      schedule: {
        kind: "unresolved",
        reason: "cadence_eligibility_required",
        memberLocalDate: "2026-12-21",
      },
      originalExpectationGrounded: false,
      occurrence: null,
      draft: null,
      send: null,
      now: new Date("2026-12-23T18:00:00.000Z"),
      smsEligible: true,
    });
    expect(classified.originalExpectation).toBe("insufficient_evidence");
    expect(classified.outcome).toBe("insufficient_evidence");
    expect(classified.outcome).not.toBe("overdue");
    expect(classified.outcome).not.toBe("not_yet_due");
  });

  it("keeps the client health section off the server classification module", () => {
    const client = readFileSync(join(process.cwd(), "src/app/admin/onboarding-health-section.tsx"), "utf8");
    const display = readFileSync(join(process.cwd(), "src/lib/admin-onboarding-health-display.ts"), "utf8");
    expect(client).toContain("@/lib/admin-onboarding-health-display");
    expect(client).not.toContain("@/lib/admin-onboarding-health\"");
    expect(client).not.toContain("daily-sms-scheduling");
    expect(client).not.toContain("supabase-server");
    expect(display).not.toContain("daily-sms-scheduling");
    expect(display).not.toContain("sms-proactive-schedule");
    expect(display).not.toContain("supabase-server");
    expect(display).not.toContain("server-only");
  });
});
