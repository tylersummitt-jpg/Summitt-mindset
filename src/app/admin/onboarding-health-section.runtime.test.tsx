import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { OnboardingHealthSection } from "@/app/admin/onboarding-health-section";
import type { OnboardingHealthMember, OnboardingHealthView } from "@/lib/admin-onboarding-health-display";

function member(index: number, setupState: OnboardingHealthMember["setupState"] = "identity_saved"): OnboardingHealthMember {
  return {
    clerkUserId: `user_${String(index).padStart(3, "0")}`,
    setupState,
    communicationState: "sms_enabled",
    pendingOperationId: setupState === "attention_required" ? "33333333-3333-4333-8333-333333333333" : null,
    lastRecoveryOutcome: setupState === "attention_required" ? "consent_conflict" : null,
    lastRecoveryAt: setupState === "attention_required" ? "2026-12-21T15:00:00.000Z" : null,
    firstText: {
      originalExpectation: "insufficient_evidence",
      outcome: "insufficient_evidence",
      memberLocalDate: null,
      sendSlot: null,
      detail: "Original first-text expectation is not grounded.",
    },
    resumeEligible: setupState === "attention_required",
  };
}

describe("OnboardingHealthSection", () => {
  afterEach(() => {
    cleanup();
  });

  it("lets Tyler reach members beyond the first 40 and shows displayed versus total counts", async () => {
    const members = Array.from({ length: 45 }, (_, index) => member(index + 1));
    const view: OnboardingHealthView = { status: "ready", clerkListAvailable: true, members };
    render(<OnboardingHealthSection view={view} />);
    expect(screen.getByText("Showing 1–40 of 45 matching members. 45 relevant members in total.")).toBeTruthy();
    expect(screen.getByText("user_001")).toBeTruthy();
    expect(screen.queryByText("user_041")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Next members" }));
    expect(screen.getByText("Showing 41–45 of 45 matching members. 45 relevant members in total.")).toBeTruthy();
    expect(screen.getByText("user_041")).toBeTruthy();
    expect(screen.queryByText("user_001")).toBeNull();
  });

  it("offers Recheck after a previous hold and explains that reconsideration does not override a conflict", () => {
    const view: OnboardingHealthView = {
      status: "ready",
      clerkListAvailable: true,
      members: [member(1, "attention_required")],
    };
    render(<OnboardingHealthSection view={view} />);
    expect(screen.getByText("Last automatic recovery: consent_conflict at 2026-12-21T15:00:00.000Z")).toBeTruthy();
    expect(screen.getAllByText("Attention-required state").length).toBeGreaterThan(0);
    expect(screen.getByText("SMS enabled")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recheck pending setup" })).toBeTruthy();
    expect(
      screen.getByText(
        "Rechecking does not override a current conflict. The historical automatic recovery outcome stays visible above; the result below is the current operator recheck.",
      ),
    ).toBeTruthy();
  });
});
