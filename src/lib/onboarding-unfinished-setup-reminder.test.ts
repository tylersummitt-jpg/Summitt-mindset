import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { adminIdentityIsComplete, classifyOnboardingSetupState } from "@/lib/admin-onboarding-health";
import {
  ONBOARDING_DIAGNOSTIC_ERROR_CODES,
  ONBOARDING_DIAGNOSTIC_OUTCOMES,
  ONBOARDING_DIAGNOSTIC_STEPS,
} from "@/lib/onboarding-journey-diagnostics";
import {
  UNFINISHED_SETUP_REMINDER_BATCH,
  UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO,
  UNFINISHED_SETUP_REMINDER_EXAMINE_CAP,
  UNFINISHED_SETUP_REMINDER_FROM,
  UNFINISHED_SETUP_REMINDER_MAX_ATTEMPTS,
  UNFINISHED_SETUP_REMINDER_SUBJECT,
  decideUnfinishedSetupReminderClaim,
  reminderEmailsMatch,
  unfinishedSetupReminderCopy,
  unfinishedSetupReminderHoldDecision,
  unfinishedSetupReminderIdempotencyKey,
  unfinishedSetupReminderWindow,
} from "@/lib/onboarding-unfinished-setup-reminder";

const migration = readFileSync(
  "supabase/migrations/20261221204200_onboarding_diagnostics_and_unfinished_setup_reminders.sql",
  "utf8"
);

const holdBase = {
  sessionStarted: false,
  holdConfirmed: true,
  holdReleased: false,
  trialConfirmed: true,
  storedHoldCancelAtUnix: 1_800_000_000,
  status: "trialing",
  cancelAt: 1_800_000_000,
  cancelAtPeriodEnd: false,
  trialEnd: 1_800_000_000,
  paused: false,
};

describe("unfinished setup reminder rules", () => {
  it("uses the immutable cutoff and a two-hour to 24-hour window", () => {
    expect(UNFINISHED_SETUP_REMINDER_ELIGIBILITY_CUTOFF_ISO).toBe("2026-12-21T20:42:00Z");
    const now = Date.parse("2026-12-22T00:00:00Z");
    expect(unfinishedSetupReminderWindow("2026-12-21T20:00:00Z", now)).toBe("before_cutoff");
    expect(unfinishedSetupReminderWindow("2026-12-21T22:30:00Z", now)).toBe("too_soon");
    expect(unfinishedSetupReminderWindow("2026-12-21T21:30:00Z", now)).toBe("eligible");
    expect(unfinishedSetupReminderWindow("2026-12-21T21:30:00Z", Date.parse("2026-12-23T00:00:00Z"))).toBe(
      "expired"
    );
  });

  it("does not treat a system hold as customer cancellation", () => {
    expect(unfinishedSetupReminderHoldDecision(holdBase)).toBe("sendable_hold");
    expect(
      unfinishedSetupReminderHoldDecision({
        ...holdBase,
        cancelAtPeriodEnd: true,
      })
    ).toBe("customer_canceled");
    expect(
      unfinishedSetupReminderHoldDecision({
        ...holdBase,
        status: "canceled",
      })
    ).toBe("customer_canceled");
  });

  it("keeps one idempotency key and refuses a stale claim resend", () => {
    const key = unfinishedSetupReminderIdempotencyKey("sub_1");
    expect(key).toBe("unfinished-setup-reminder:sub_1");
    const existing = {
      status: "claimed" as const,
      attemptCount: 1,
      claimExpiresAtMs: 1,
      nextAttemptAtMs: null,
      clerkUserId: "user_1",
      checkoutIntentId: "intent_1",
      idempotencyKey: key,
    };
    expect(
      decideUnfinishedSetupReminderClaim({
        existing,
        clerkUserId: "user_1",
        checkoutIntentId: "intent_1",
        idempotencyKey: key,
        nowMs: 2,
        maxAttempts: 3,
      })
    ).toEqual({ action: "stale_uncertain" });
    expect(
      decideUnfinishedSetupReminderClaim({
        existing: { ...existing, status: "accepted", claimExpiresAtMs: null },
        clerkUserId: "user_1",
        checkoutIntentId: "intent_1",
        idempotencyKey: key,
        nowMs: 2,
        maxAttempts: 3,
      })
    ).toEqual({ action: "terminal", status: "accepted" });
    expect(
      decideUnfinishedSetupReminderClaim({
        existing: { ...existing, status: "failed", attemptCount: 1, claimExpiresAtMs: null, nextAttemptAtMs: 1 },
        clerkUserId: "user_1",
        checkoutIntentId: "intent_1",
        idempotencyKey: key,
        nowMs: 2,
        maxAttempts: 3,
      })
    ).toEqual({ action: "retry_failed" });
    expect(
      decideUnfinishedSetupReminderClaim({
        existing: { ...existing, status: "uncertain", claimExpiresAtMs: null },
        clerkUserId: "user_1",
        checkoutIntentId: "intent_1",
        idempotencyKey: key,
        nowMs: 2,
        maxAttempts: 3,
      })
    ).toEqual({ action: "terminal", status: "uncertain" });
    expect(UNFINISHED_SETUP_REMINDER_MAX_ATTEMPTS).toBe(3);
    expect(UNFINISHED_SETUP_REMINDER_BATCH).toBeLessThanOrEqual(8);
    expect(UNFINISHED_SETUP_REMINDER_EXAMINE_CAP).toBeLessThanOrEqual(40);
  });

  it("preserves the approved email sentences and matching emails", () => {
    const copy = unfinishedSetupReminderCopy();
    expect(UNFINISHED_SETUP_REMINDER_SUBJECT).toBe("Finish setting up Coach Pat");
    expect(UNFINISHED_SETUP_REMINDER_FROM).toContain("challenge@summittmindset.com");
    expect(copy.text).toContain(
      "Simply sign in at https://summittmindset.com using the email address you used to join, and pick up where you left off."
    );
    expect(copy.text).toContain("— The Summitt Mindset Team");
    expect(copy.text.split("\n\n")).toHaveLength(6);
    expect(
      reminderEmailsMatch({
        checkoutEmail: "Pat@Example.com",
        clerkEmail: "pat@example.com",
        stripeEmail: " pat@example.com ",
      })
    ).toBe(true);
    expect(
      reminderEmailsMatch({
        checkoutEmail: "pat@example.com",
        clerkEmail: "other@example.com",
        stripeEmail: "pat@example.com",
      })
    ).toBe(false);
  });
});

describe("admin identity completeness and historical completion", () => {
  it("requires name, anchor, and active identity version", () => {
    expect(
      adminIdentityIsComplete({
        preferred_name: "Pat",
        identity_anchor_text: "I keep my word",
        active_identity_version_id: null,
      })
    ).toBe(false);
    expect(
      adminIdentityIsComplete({
        preferred_name: "Pat",
        identity_anchor_text: "I keep my word",
        active_identity_version_id: "ver_1",
      })
    ).toBe(true);
  });

  it("does not mark a historical completed member incomplete when the receipt is absent", () => {
    expect(
      classifyOnboardingSetupState({
        hasIdentity: false,
        hasGoal: false,
        onboardingCompleted: true,
        receipt: "absent",
        lastRecoveryOutcome: null,
      })
    ).toBe("historical_completed_without_receipt");
  });
});

describe("diagnostic vocabulary stays aligned with the draft migration", () => {
  it("keeps every code value in the drafted constraint", () => {
    for (const step of ONBOARDING_DIAGNOSTIC_STEPS) expect(migration).toContain(`'${step}'`);
    for (const outcome of ONBOARDING_DIAGNOSTIC_OUTCOMES) expect(migration).toContain(`'${outcome}'`);
    for (const code of ONBOARDING_DIAGNOSTIC_ERROR_CODES) expect(migration).toContain(`'${code}'`);
    expect(migration).toContain("onboarding_unfinished_setup_reminders");
    expect(migration).not.toMatch(/references\s+/i);
  });
});

describe("customer recovery copy", () => {
  it("sends unbound checkout return to sign-in without using the session id as authentication", () => {
    const page = readFileSync("src/app/checkout/return/page.tsx", "utf8");
    const recovery = readFileSync("src/app/checkout/checkout-sign-in-recovery.tsx", "utf8");
    expect(page).toContain("CheckoutSignInRecovery");
    expect(page).not.toContain("notFound");
    expect(recovery).toContain("/sign-in");
    expect(recovery).not.toContain("session_id");
    expect(recovery).not.toContain("activate");
  });

  it("shows Write my own without waiting for generation", () => {
    const identity = readFileSync("src/components/IdentityBuilderClient.tsx", "utf8");
    expect(identity).toContain("Write my own");
    expect(identity).toContain("continueRequirement");
    expect(identity).toContain("generation_timed_out");
    const goal = readFileSync("src/components/GoalBuilderClient.tsx", "utf8");
    expect(goal).toContain("continueRequirement");
    expect(goal).toContain("Make it your own");
  });
});
