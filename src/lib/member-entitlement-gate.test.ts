import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const clerkMock = vi.hoisted(() => vi.fn());
const currentMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/clerk-rest", () => ({
  getClerkUserOrNull: (...args: unknown[]) => clerkMock(...args),
}));

vi.mock("@clerk/nextjs/server", () => ({
  currentUser: () => currentMock(),
}));

import {
  readClerkMembershipProjection,
  readSessionMembershipEntitlement,
} from "@/lib/member-entitlement-gate";

describe("membership projection", () => {
  beforeEach(() => {
    clerkMock.mockReset();
    currentMock.mockReset();
  });

  it("keeps the existing entitled metadata representations", async () => {
    for (const public_metadata of [
      { summittSubscribed: true },
      { summittSubscribed: "true" },
      { summittSubscribed: false, summittPlan: "monthly" },
      { summittPlan: "annual" },
    ]) {
      clerkMock.mockResolvedValueOnce({ id: "user_1", public_metadata });
      await expect(readClerkMembershipProjection("user_1")).resolves.toMatchObject({
        status: "entitled",
      });
    }
  });

  it("treats paused and expired projections as unentitled without a write", async () => {
    clerkMock.mockResolvedValueOnce({
      id: "user_1",
      public_metadata: { summittSubscribed: false, summittPlan: "paused" },
    });
    await expect(readClerkMembershipProjection("user_1")).resolves.toEqual({
      status: "unentitled",
    });
    clerkMock.mockResolvedValueOnce(null);
    await expect(readClerkMembershipProjection("user_1")).resolves.toEqual({
      status: "unentitled",
    });
  });

  it("does not treat a Clerk lookup failure as cancellation", async () => {
    clerkMock.mockRejectedValueOnce(new Error("clerk_down"));
    await expect(readClerkMembershipProjection("user_1")).resolves.toEqual({
      status: "lookup_failed",
    });
    expect(clerkMock).toHaveBeenCalledTimes(1);
  });

  it("uses the same rule for the signed-in session", async () => {
    currentMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false, summittPlan: "monthly" },
    });
    await expect(readSessionMembershipEntitlement("user_1")).resolves.toEqual({
      status: "entitled",
    });
    currentMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false },
    });
    await expect(readSessionMembershipEntitlement("user_1")).resolves.toEqual({
      status: "unentitled",
    });
    currentMock.mockRejectedValue(new Error("clerk_down"));
    await expect(readSessionMembershipEntitlement("user_1")).resolves.toEqual({
      status: "lookup_failed",
    });
  });
});

describe("delivery boundaries", () => {
  const root = process.cwd();

  it("confirms Clerk before scheduled delivery and does not let a false replica skip that only when already blocked", () => {
    const send = readFileSync(join(root, "src/lib/tyler-text-overview-send.ts"), "utf8");
    const prepare = send.slice(send.indexOf("async function prepareScheduledDailyDelivery"));
    const replica = prepare.indexOf("summitt_subscribed !== true");
    const projection = prepare.indexOf("readClerkMembershipProjection");
    expect(replica).toBeGreaterThan(0);
    expect(projection).toBeGreaterThan(replica);
    expect(prepare).toContain('reason: "membership_unresolved"');
    expect(prepare).not.toContain("syncSmsAudience");
  });

  it("self-heals a missing or false replica with the shared entitlement rule", () => {
    const route = readFileSync(join(root, "src/app/api/cron/daily-sms/route.ts"), "utf8");
    const heal = route.slice(route.indexOf("async function mergeEligibleAudienceFromIdentities"));
    expect(heal).toContain("isSubscribedFromPublicMetadata");
    expect(heal).not.toContain("summittSubscribed !== true");
    expect(heal).toContain("summittSubscribed: true");
  });

  it("leaves safety replies on the existing consent gate", () => {
    const src = readFileSync(
      join(root, "src/app/api/cron/sms-inbound-coach/route.ts"),
      "utf8"
    );
    const safetyStart = src.indexOf("async function processInboundSmsSafetyShortCircuit");
    const safetyEnd = src.indexOf("async function ", safetyStart + 40);
    const safety = src.slice(safetyStart, safetyEnd);
    expect(safety).toContain("checkInboundCoachSmsEligibility");
    expect(safety).not.toContain("readClerkMembershipProjection");
    expect(safety).not.toContain("isSubscribedFromPublicMetadata");
  });
});
