import { describe, expect, it } from "vitest";

import {
  classifyFinishSetupRecoveryResult,
  isFinishSetupAutomaticRetryableOutcome,
  isFinishSetupPermanentHoldOutcome,
} from "@/lib/onboarding-finish-setup-recovery-outcomes";
import {
  FINISH_SETUP_RECOVERY_BATCH,
  FINISH_SETUP_RECOVERY_HORIZON_MS,
  FINISH_SETUP_RECOVERY_MIN_AGE_MS,
  FINISH_SETUP_RECOVERY_RETRY_MS,
  selectFinishSetupRecoveryCandidates,
  type PendingRecoveryReceipt,
} from "@/lib/onboarding-finish-setup-recovery.server";

const NOW = new Date("2026-12-21T16:00:00.000Z");

function receipt(partial: Partial<PendingRecoveryReceipt> & { clerkUserId: string }): PendingRecoveryReceipt {
  return {
    operationId: "33333333-3333-4333-8333-333333333333",
    acceptedAt: "2026-12-21T15:00:00.000Z",
    lastRecoveryOutcome: null,
    lastRecoveryAt: null,
    ...partial,
  };
}

describe("finish setup recovery selection", () => {
  it("does not let older permanent holds starve later retryable members", () => {
    const receipts: PendingRecoveryReceipt[] = [];
    for (let index = 0; index < 12; index += 1) {
      receipts.push(
        receipt({
          clerkUserId: `user_hold_${index}`,
          acceptedAt: `2026-12-21T14:${String(index).padStart(2, "0")}:00.000Z`,
          lastRecoveryOutcome: "consent_conflict",
          lastRecoveryAt: "2026-12-21T14:30:00.000Z",
        }),
      );
    }
    receipts.push(
      receipt({
        clerkUserId: "user_fresh",
        acceptedAt: "2026-12-21T15:40:00.000Z",
      }),
    );
    receipts.push(
      receipt({
        clerkUserId: "user_retry",
        acceptedAt: "2026-12-21T14:50:00.000Z",
        lastRecoveryOutcome: "stripe_unavailable",
        lastRecoveryAt: "2026-12-21T15:20:00.000Z",
      }),
    );

    const selected = selectFinishSetupRecoveryCandidates({ receipts, now: NOW });
    expect(selected.map((item) => item.clerkUserId)).toEqual(["user_fresh", "user_retry"]);
    expect(selected).toHaveLength(2);
    expect(FINISH_SETUP_RECOVERY_BATCH).toBe(10);
  });

  it("enforces the five-minute age, thirty-minute retry pace, and twenty-four-hour horizon", () => {
    const tooNew = receipt({
      clerkUserId: "user_new",
      acceptedAt: new Date(NOW.getTime() - FINISH_SETUP_RECOVERY_MIN_AGE_MS + 1000).toISOString(),
    });
    const tooOld = receipt({
      clerkUserId: "user_old",
      acceptedAt: new Date(NOW.getTime() - FINISH_SETUP_RECOVERY_HORIZON_MS - 1000).toISOString(),
    });
    const retryTooSoon = receipt({
      clerkUserId: "user_soon",
      lastRecoveryOutcome: "clerk_unconfirmed",
      lastRecoveryAt: new Date(NOW.getTime() - FINISH_SETUP_RECOVERY_RETRY_MS + 1000).toISOString(),
    });
    const retryDue = receipt({
      clerkUserId: "user_due",
      lastRecoveryOutcome: "clerk_unconfirmed",
      lastRecoveryAt: new Date(NOW.getTime() - FINISH_SETUP_RECOVERY_RETRY_MS).toISOString(),
    });
    const selected = selectFinishSetupRecoveryCandidates({
      receipts: [tooNew, tooOld, retryTooSoon, retryDue],
      now: NOW,
    });
    expect(selected.map((item) => item.clerkUserId)).toEqual(["user_due"]);
  });

  it("classifies coordinator outcomes by explicit discriminators", () => {
    expect(classifyFinishSetupRecoveryResult({ status: "verified_enrolled", operationId: "x" })).toBe("success");
    expect(classifyFinishSetupRecoveryResult({ status: "hold", reason: "stripe_unavailable" })).toBe("temporary");
    expect(classifyFinishSetupRecoveryResult({ status: "hold", reason: "consent_time_unconfirmed" })).toBe("hold");
    expect(classifyFinishSetupRecoveryResult({ status: "hold", reason: "consent_time_unreadable" })).toBe("temporary");
    expect(classifyFinishSetupRecoveryResult({ status: "hold", reason: "conflict" })).toBe("attention");
    expect(classifyFinishSetupRecoveryResult({ status: "hold", reason: "mystery_unconfirmed" })).toBe("attention");
    expect(isFinishSetupPermanentHoldOutcome("consent_conflict")).toBe(true);
    expect(isFinishSetupPermanentHoldOutcome("consent_time_unconfirmed")).toBe(true);
    expect(isFinishSetupAutomaticRetryableOutcome("consent_time_unreadable")).toBe(true);
    expect(isFinishSetupAutomaticRetryableOutcome("in_progress")).toBe(true);
    expect(isFinishSetupAutomaticRetryableOutcome("attention")).toBe(false);
    expect(isFinishSetupAutomaticRetryableOutcome("conflict")).toBe(false);
  });
});
