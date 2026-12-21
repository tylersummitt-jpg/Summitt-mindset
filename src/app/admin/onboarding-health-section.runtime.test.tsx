import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { OnboardingHealthSection } from "@/app/admin/onboarding-health-section";
import type { OnboardingHealthMember, OnboardingHealthView } from "@/lib/admin-onboarding-health-display";

function member(
  index: number,
  setupState: OnboardingHealthMember["setupState"] = "identity_saved",
  identity: Partial<Pick<OnboardingHealthMember, "displayName" | "email" | "clerkUserId">> = {},
): OnboardingHealthMember {
  const clerkUserId = identity.clerkUserId ?? `user_${String(index).padStart(3, "0")}`;
  return {
    clerkUserId,
    displayName: identity.displayName ?? clerkUserId,
    email: identity.email ?? null,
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
    expect(screen.getByText("Clerk ID user_001")).toBeTruthy();
    expect(screen.queryByText("Clerk ID user_041")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Next members" }));
    expect(screen.getByText("Showing 41–45 of 45 matching members. 45 relevant members in total.")).toBeTruthy();
    expect(screen.getByText("Clerk ID user_041")).toBeTruthy();
    expect(screen.queryByText("Clerk ID user_001")).toBeNull();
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

  it("shows preferred name, email, and Clerk ID without changing Recheck identity", () => {
    const view: OnboardingHealthView = {
      status: "ready",
      clerkListAvailable: true,
      members: [
        member(1, "attention_required", {
          clerkUserId: "user_shannon",
          displayName: "Shannon",
          email: "shannon@example.test",
        }),
      ],
    };
    render(<OnboardingHealthSection view={view} />);
    expect(screen.getByText("Shannon")).toBeTruthy();
    expect(screen.getByText("shannon@example.test")).toBeTruthy();
    expect(screen.getByText("Clerk ID user_shannon")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recheck pending setup" })).toBeTruthy();
  });

  it("searches by name, email, and Clerk ID and combines search with the setup-state filter", async () => {
    const members = [
      member(1, "goal_saved_not_accepted", {
        clerkUserId: "user_shannon",
        displayName: "Shannon",
        email: "shannon@example.test",
      }),
      member(2, "verified_setup", {
        clerkUserId: "user_hop",
        displayName: "Hop",
        email: "hop@example.test",
      }),
      member(3, "goal_saved_not_accepted", {
        clerkUserId: "user_other",
        displayName: "Other",
        email: "other@example.test",
      }),
    ];
    render(<OnboardingHealthSection view={{ status: "ready", clerkListAvailable: true, members }} />);

    await userEvent.type(screen.getByPlaceholderText("Name, email, or Clerk ID"), "SHANNON");
    expect(screen.getByText("Shannon")).toBeTruthy();
    expect(screen.queryByText("Hop")).toBeNull();
    expect(screen.getByText("Showing 1–1 of 1 matching members. 3 relevant members in total.")).toBeTruthy();

    await userEvent.clear(screen.getByPlaceholderText("Name, email, or Clerk ID"));
    await userEvent.type(screen.getByPlaceholderText("Name, email, or Clerk ID"), "hop@example");
    expect(screen.getByText("Hop")).toBeTruthy();
    expect(screen.queryByText("Shannon")).toBeNull();

    await userEvent.clear(screen.getByPlaceholderText("Name, email, or Clerk ID"));
    await userEvent.type(screen.getByPlaceholderText("Name, email, or Clerk ID"), "user_other");
    expect(screen.getByText("Other")).toBeTruthy();
    expect(screen.queryByText("Shannon")).toBeNull();

    await userEvent.clear(screen.getByPlaceholderText("Name, email, or Clerk ID"));
    await userEvent.selectOptions(screen.getByRole("combobox"), "goal_saved_not_accepted");
    await userEvent.type(screen.getByPlaceholderText("Name, email, or Clerk ID"), "shannon");
    expect(screen.getByText("Shannon")).toBeTruthy();
    expect(screen.queryByText("Other")).toBeNull();
    expect(screen.queryByText("Hop")).toBeNull();
    expect(screen.getByText("Showing 1–1 of 1 matching members. 3 relevant members in total.")).toBeTruthy();
  });

  it("resets pagination when search or filter changes", async () => {
    const members = Array.from({ length: 45 }, (_, index) =>
      member(index + 1, index < 42 ? "identity_saved" : "verified_setup", {
        displayName: `Member ${String(index + 1).padStart(3, "0")}`,
        email: `member${index + 1}@example.test`,
      }),
    );
    render(<OnboardingHealthSection view={{ status: "ready", clerkListAvailable: true, members }} />);
    await userEvent.click(screen.getByRole("button", { name: "Next members" }));
    expect(screen.getByText("Showing 41–45 of 45 matching members. 45 relevant members in total.")).toBeTruthy();

    await userEvent.type(screen.getByPlaceholderText("Name, email, or Clerk ID"), "Member 001");
    expect(screen.getByText("Showing 1–1 of 1 matching members. 45 relevant members in total.")).toBeTruthy();
    expect(screen.getByText("Member 001")).toBeTruthy();

    await userEvent.clear(screen.getByPlaceholderText("Name, email, or Clerk ID"));
    await userEvent.click(screen.getByRole("button", { name: "Next members" }));
    expect(screen.getByText("Showing 41–45 of 45 matching members. 45 relevant members in total.")).toBeTruthy();

    await userEvent.selectOptions(screen.getByRole("combobox"), "verified_setup");
    expect(screen.getByText("Showing 1–3 of 3 matching members. 45 relevant members in total.")).toBeTruthy();
    expect(screen.getByText("Member 043")).toBeTruthy();
    expect(screen.queryByText("Member 001")).toBeNull();
  });
});
