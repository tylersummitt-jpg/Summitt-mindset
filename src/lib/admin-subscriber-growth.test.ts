import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  aggregateTrafficSourceRows,
  assemblePagedRows,
  adSpendDisplayStatus,
  blendedCostPerPaidCents,
  blendedCostPerTrialCents,
  buildLatestTrialRows,
  computeGrowthSnapshot,
  computeVisitorCohortTable,
  computeTrialOnboardingFunnel,
  conversionRate,
  checkoutOpenFields,
  classifyPayingCustomersInRange,
  clerkUserIdFromStripeSub,
  emptyUnknownTrialOnboardingFunnel,
  uniqueClerksWithFirstMeaningfulReply,
  uniqueClerksWithIdentityV1,
  uniqueClerksWithOnboardingGoal,
  uniqueTrialClerkIds,
  setupCompletedAtMsByClerk,
  ONBOARDING_V2_COMMITMENT_SOURCE,
  countActivePaidMembers,
  countCurrentFreeTrials,
  countDistinctPaidAdTrialsStarted,
  collectRecentActivityEvents,
  attachRecentActivityDetails,
  countStripeWeekMovement,
  formatAdvertisingSpendDisplay,
  formatCostPerPaidDisplay,
  formatTrafficCostDisplay,
  formatTrafficSpendDisplay,
  formatCostPerTrialDisplay,
  formatLatestTrialSignedUp,
  formatPersonFlag,
  formatRecentActivityWhen,
  formatSignedNet,
  formatUnknownableCount,
  formatStripeOpeningChurn,
  formatUnknownablePercent,
  formatUnknownableUsdFromCents,
  growthPeriodUtcMs,
  visitorCohortWindowUtcMs,
  humanFirstTouchLabel,
  isStripePaidActive,
  LATEST_TRIALS_LIMIT,
  latestTrialFirstTouchLabel,
  mondayDateKeyFromDateKey,
  mrrCentsFromStripePriceAmount,
  organicSocialPlatformLabel,
  remainingInclusiveCalendarWeeks,
  computeGrowthGoal,
  RECENT_ACTIVITY_LIMIT,
  ROAD_TO_2500_DEADLINE_DATE_KEY,
  ROAD_TO_2500_TARGET,
  ROAD_TO_500_DEADLINE_DATE_KEY,
  ROAD_TO_500_TARGET,
  selectLatestTrialSeeds,
  summarizeCheckoutOpens,
  addDaysToDateKey,
  isStripeFreeWeekRunning,
  SUBSCRIBER_GROWTH_TZ,
  NO_LABEL,
  NOT_AVAILABLE,
  SPEND_NOT_ENTERED,
  SPEND_NOT_RECORDED,
  UNKNOWN_METRIC,
  YES_LABEL,
  type GrowthAppleRow,
  type GrowthStripeSubscription,
  type MarketingAttributionRow,
  type MarketingEventRow,
} from "@/lib/admin-subscriber-growth-pure";
import { APPLE_IAP_MONTHLY_PRODUCT_ID } from "@/lib/summitt-membership-entitlement";
import { getDateKeyInTimezone, utcInstantForLocalMidnight } from "@/lib/timezone";
import { isLikelySmsComplianceOrOptOutTurn } from "@/lib/v2-sms-conversation-brain-eligibility";

const NOW = new Date("2026-09-01T16:00:00.000Z");
const NOW_UNIX = Math.floor(NOW.getTime() / 1000);
const RECOGNIZED = new Set(["price_monthly_current", "price_annual_current"]);

function stripeSub(
  partial: Partial<GrowthStripeSubscription> & { id: string; status: string }
): GrowthStripeSubscription {
  return {
    customer: `cus_${partial.id}`,
    metadata: { userId: `user_${partial.id}` },
    items: {
      data: [
        {
          price: {
            id: "price_monthly_current",
            unit_amount: 2900,
            recurring: { interval: "month" },
          },
        },
      ],
    },
    ...partial,
  };
}

function appleGranting(
  partial: Partial<GrowthAppleRow> & { clerk_user_id: string }
): GrowthAppleRow {
  return {
    product_id: APPLE_IAP_MONTHLY_PRODUCT_ID,
    status: "active",
    expires_at: "2026-10-01T00:00:00.000Z",
    auto_renew_enabled: true,
    ...partial,
  };
}

function snapshot(args: {
  stripeSubs?: GrowthStripeSubscription[];
  appleGranting?: GrowthAppleRow[];
  appleCancel?: GrowthAppleRow[];
  startMs?: number | null;
  endMs?: number;
  accountsCreated?: number | null;
  stripeRevenueCents?: number | null;
  stripeListComplete?: boolean;
  appleQueryComplete?: boolean;
  paidInvoiceSubIds?: readonly string[];
}) {
  return computeGrowthSnapshot({
    stripeSubs: args.stripeSubs ?? [],
    appleGranting: args.appleGranting ?? [],
    appleCancelRequestedStillActive: args.appleCancel ?? [],
    recognizedPriceIds: RECOGNIZED,
    nowUnix: NOW_UNIX,
    startMs: args.startMs ?? 0,
    endMs: args.endMs ?? NOW.getTime() + 86_400_000,
    accountsCreated: args.accountsCreated ?? null,
    stripeRevenueCents: args.stripeRevenueCents ?? null,
    stripeListComplete: args.stripeListComplete ?? true,
    appleQueryComplete: args.appleQueryComplete ?? true,
    paidInvoiceSubIds: new Set(args.paidInvoiceSubIds ?? []),
  });
}

describe("unknown metrics render as em dash, not 0", () => {
  it("formats null as — and measured zero as 0", () => {
    expect(formatUnknownableCount(null)).toBe(UNKNOWN_METRIC);
    expect(formatUnknownableCount(0)).toBe("0");
    expect(formatUnknownablePercent(null)).toBe(UNKNOWN_METRIC);
    expect(formatUnknownablePercent(0)).toBe("0.0%");
    expect(formatUnknownableUsdFromCents(null)).toBe(UNKNOWN_METRIC);
    expect(formatUnknownableUsdFromCents(0)).toBe("$0.00");
    expect(UNKNOWN_METRIC).toBe("—");
  });

  it("conversion rate is — when either side is unknown or denominator is 0", () => {
    expect(conversionRate(null, 10)).toBeNull();
    expect(conversionRate(4, null)).toBeNull();
    expect(conversionRate(0, 0)).toBeNull();
    expect(conversionRate(2, 4)).toBe(0.5);
  });
});

describe("slice 1 display language", () => {
  it("uses Yes/No for person flags, not —", () => {
    expect(formatPersonFlag(true)).toBe(YES_LABEL);
    expect(formatPersonFlag(false)).toBe(NO_LABEL);
    expect(formatPersonFlag(false)).not.toBe(UNKNOWN_METRIC);
  });

  it("shows Spend not entered only when the spend list is complete and empty", () => {
    expect(adSpendDisplayStatus({ queryComplete: true, entryCount: 0 })).toBe("empty");
    expect(adSpendDisplayStatus({ queryComplete: false, entryCount: 0 })).toBe(
      "unavailable"
    );
    expect(adSpendDisplayStatus({ queryComplete: true, entryCount: 2 })).toBe("entered");
    expect(formatAdvertisingSpendDisplay(0, "empty")).toBe(SPEND_NOT_ENTERED);
    expect(formatAdvertisingSpendDisplay(0, "unavailable")).toBe(NOT_AVAILABLE);
    expect(formatAdvertisingSpendDisplay(1250, "entered")).toBe("$12.50");
    expect(formatCostPerPaidDisplay(5000, "empty")).toBe(UNKNOWN_METRIC);
    expect(formatCostPerPaidDisplay(5000, "unavailable")).toBe(NOT_AVAILABLE);
    expect(formatCostPerPaidDisplay(5000, "entered")).toBe("$50.00");
    expect(formatTrafficSpendDisplay(null, "entered")).toBe(SPEND_NOT_RECORDED);
    expect(formatTrafficSpendDisplay(0, "entered")).toBe("$0.00");
    expect(formatTrafficSpendDisplay(null, "empty")).toBe(SPEND_NOT_ENTERED);
    expect(formatTrafficSpendDisplay(null, "unavailable")).toBe(NOT_AVAILABLE);
    expect(formatTrafficCostDisplay(null, 5000, "entered")).toBe(NOT_AVAILABLE);
    expect(formatTrafficCostDisplay(5000, 2500, "entered")).toBe("$25.00");
  });

  it("does not change blended cost-per-paid math", () => {
    expect(blendedCostPerPaidCents(10000, 2)).toBe(5000);
    expect(blendedCostPerPaidCents(0, 2)).toBe(0);
    expect(blendedCostPerPaidCents(10000, 0)).toBeNull();
  });
});

describe("global active paid helper", () => {
  it("counts Stripe paid + Apple granting and ignores trials", () => {
    expect(
      countActivePaidMembers({
        stripeSubs: [
          stripeSub({ id: "paid", status: "active" }),
          stripeSub({ id: "trial", status: "trialing" }),
        ],
        appleGranting: [appleGranting({ clerk_user_id: "apple_user" })],
        recognizedPriceIds: RECOGNIZED,
        stripeListComplete: true,
        appleQueryComplete: true,
      })
    ).toBe(2);
  });

  it("returns null when Stripe or Apple lists are incomplete", () => {
    expect(
      countActivePaidMembers({
        stripeSubs: [stripeSub({ id: "paid", status: "active" })],
        appleGranting: [],
        recognizedPriceIds: RECOGNIZED,
        stripeListComplete: false,
        appleQueryComplete: true,
      })
    ).toBeNull();
  });

  it("stays global even when a source-filtered snapshot is smaller", () => {
    const all = [
      stripeSub({ id: "paid", status: "active", metadata: { userId: "a" } }),
      stripeSub({ id: "other", status: "active", metadata: { userId: "b" } }),
    ];
    const filtered = [all[0]!];
    const filteredSnap = snapshot({ stripeSubs: filtered });
    expect(filteredSnap.asOfNow.activePaid).toBe(1);
    expect(
      countActivePaidMembers({
        stripeSubs: all,
        appleGranting: [],
        recognizedPriceIds: RECOGNIZED,
        stripeListComplete: true,
        appleQueryComplete: true,
      })
    ).toBe(2);
  });
});

describe("active paid classification", () => {
  it("excludes Stripe trialing", () => {
    expect(
      isStripePaidActive(stripeSub({ id: "trial", status: "trialing" }))
    ).toBe(false);
    const result = snapshot({
      stripeSubs: [stripeSub({ id: "trial", status: "trialing" })],
    });
    expect(result.asOfNow.activePaid).toBe(0);
  });

  it("includes Stripe active and excludes paused", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({ id: "paid", status: "active" }),
        stripeSub({
          id: "paused",
          status: "active",
          pause_collection: { behavior: "void" },
        }),
      ],
    });
    expect(result.asOfNow.activePaid).toBe(1);
    expect(result.asOfNow.activeMonthly).toBe(1);
  });

  it("includes Apple granting identities in active paid", () => {
    const result = snapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      appleGranting: [appleGranting({ clerk_user_id: "apple_user" })],
    });
    expect(result.asOfNow.activePaid).toBe(2);
  });

  it("does not double-count the same Clerk identity across Stripe and Apple", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "paid",
          status: "active",
          metadata: { userId: "same_user" },
        }),
      ],
      appleGranting: [appleGranting({ clerk_user_id: "same_user" })],
    });
    expect(result.asOfNow.activePaid).toBe(1);
    expect(result.asOfNow.activeMonthly).toBe(1);
    expect(result.asOfNow.activeAnnual).toBe(0);
  });
});

describe("plan mix", () => {
  it("counts Stripe monthly and annual from live interval, Apple as monthly only", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({ id: "m", status: "active" }),
        stripeSub({
          id: "y",
          status: "active",
          metadata: { userId: "user_y", plan: "annual" },
          items: {
            data: [
              {
                price: {
                  id: "price_annual_current",
                  unit_amount: 24900,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        }),
      ],
      appleGranting: [appleGranting({ clerk_user_id: "apple_only" })],
    });
    expect(result.asOfNow.activeMonthly).toBe(2);
    expect(result.asOfNow.activeAnnual).toBe(1);
    expect(result.asOfNow.monthlyShare).toBeCloseTo(2 / 3);
    expect(result.asOfNow.annualShare).toBeCloseTo(1 / 3);
  });
});

describe("MRR from live Stripe Price amounts", () => {
  it("uses $19.99 monthly, $29 monthly, $120 annual / 12, and $249 annual / 12", () => {
    expect(
      mrrCentsFromStripePriceAmount(
        stripeSub({
          id: "legacy_m",
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: "price_legacy_m",
                  unit_amount: 1999,
                  recurring: { interval: "month" },
                },
              },
            ],
          },
        })
      )
    ).toBe(1999);
    expect(
      mrrCentsFromStripePriceAmount(
        stripeSub({
          id: "current_m",
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: "price_monthly_current",
                  unit_amount: 2900,
                  recurring: { interval: "month" },
                },
              },
            ],
          },
        })
      )
    ).toBe(2900);
    expect(
      mrrCentsFromStripePriceAmount(
        stripeSub({
          id: "legacy_y",
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: "price_legacy_y",
                  unit_amount: 12000,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        })
      )
    ).toBe(1000);
    expect(
      mrrCentsFromStripePriceAmount(
        stripeSub({
          id: "current_y",
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: "price_annual_current",
                  unit_amount: 24900,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        })
      )
    ).toBe(2075);
  });

  it("sums live amounts and does not invent Apple MRR", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "m",
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: "price_monthly_current",
                  unit_amount: 1999,
                  recurring: { interval: "month" },
                },
              },
            ],
          },
        }),
      ],
      appleGranting: [appleGranting({ clerk_user_id: "apple_only" })],
    });
    expect(result.asOfNow.stripeMrrCents).toBe(1999);
    expect(result.notes.appleMrrUnavailable).toBe(true);
  });
});

describe("period vs snapshot", () => {
  it("does not change as-of-now paid counts when the period changes", () => {
    const subs = [stripeSub({ id: "paid", status: "active" })];
    const apple = [appleGranting({ clerk_user_id: "apple_user" })];
    const today = snapshot({
      stripeSubs: subs,
      appleGranting: apple,
      startMs: NOW.getTime() - 3_600_000,
      endMs: NOW.getTime() + 3_600_000,
    });
    const last30 = snapshot({
      stripeSubs: subs,
      appleGranting: apple,
      startMs: NOW.getTime() - 30 * 86_400_000,
      endMs: NOW.getTime() + 86_400_000,
    });
    expect(today.asOfNow.activePaid).toBe(2);
    expect(last30.asOfNow.activePaid).toBe(2);
    expect(today.asOfNow.activeMonthly).toBe(last30.asOfNow.activeMonthly);
  });

  it("uses America/New_York calendar-day last-7 bounds", () => {
    const todayKey = getDateKeyInTimezone(NOW, "America/New_York");
    const period = growthPeriodUtcMs("last_7", todayKey);
    expect(period).not.toBeNull();
    const spanDays = (period!.endMs - period!.startMs!) / 86_400_000;
    expect(spanDays).toBeGreaterThan(6.5);
    expect(spanDays).toBeLessThan(8.5);
  });
});

describe("trial cohort metrics", () => {
  it("counts mature converted trials and cancelled-during-trial in period", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "converted",
          status: "active",
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
        stripeSub({
          id: "canceled_trial",
          status: "canceled",
          trial_start: trialStart,
          trial_end: trialEnd,
          canceled_at: trialEnd - 86_400,
        }),
        stripeSub({
          id: "finished_unpaid",
          status: "incomplete_expired",
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
      ],
      paidInvoiceSubIds: ["converted"],
    });
    expect(result.period.freeTrialsStarted).toBe(3);
    expect(result.period.trialsConvertedToPaid).toBe(1);
    expect(result.period.trialToPaidRate).toBeCloseTo(1 / 3);
    expect(result.period.cancelledDuringTrial).toBe(1);
    expect(result.period.finishedTrialWithoutPaid).toBe(1);
    expect(result.period.paidFullyEnded).toBe(0);
    expect(result.period.funnelConversions[3]).toBeNull();
  });

  it("still counts trial-to-paid when the user later canceled", () => {
    const trialEnd = NOW_UNIX - 10 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "converted_then_canceled",
          status: "canceled",
          trial_start: trialStart,
          trial_end: trialEnd,
          canceled_at: trialEnd + 2 * 86_400,
          ended_at: trialEnd + 2 * 86_400,
        }),
      ],
      paidInvoiceSubIds: ["converted_then_canceled"],
    });
    expect(result.period.trialsConvertedToPaid).toBe(1);
    expect(result.period.cancelledDuringTrial).toBe(0);
    expect(result.period.finishedTrialWithoutPaid).toBe(0);
    expect(result.period.paidFullyEnded).toBe(1);
  });

  it("does not treat status, pause, or cancellation as a first payment", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const base = { trial_start: trialStart, trial_end: trialEnd };
    for (const sub of [
      stripeSub({ id: "due", status: "past_due", ...base }),
      stripeSub({ id: "unpaid", status: "unpaid", ...base }),
      stripeSub({
        id: "paused",
        status: "active",
        pause_collection: { behavior: "void" },
        ...base,
      }),
      stripeSub({
        id: "ended",
        status: "canceled",
        canceled_at: trialEnd + 86_400,
        ended_at: trialEnd + 86_400,
        ...base,
      }),
    ]) {
      const result = snapshot({ stripeSubs: [sub] });
      expect(result.period.trialsConvertedToPaid).toBe(0);
      expect(result.period.paidFullyEnded).toBe(0);
      expect(result.period.freeTrialsStarted).toBe(1);
    }
  });

  it("leaves payment metrics unavailable when invoices are truncated", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const result = computeGrowthSnapshot({
      stripeSubs: [
        stripeSub({
          id: "converted",
          status: "active",
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
        }),
      ],
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs: 0,
      endMs: NOW.getTime() + 86_400_000,
      accountsCreated: 2,
      stripeRevenueCents: null,
      stripeListComplete: true,
      appleQueryComplete: true,
      paidInvoiceSubIds: new Set(["converted"]),
      invoiceListComplete: false,
      uniqueVisitors: 8,
      newPaidAttributedToAds: 1,
      advertisingSpend: 5000,
    });
    expect(result.period.freeTrialsStarted).toBe(1);
    expect(result.period.uniqueVisitors).toBe(8);
    expect(result.period.trialsConvertedToPaid).toBeNull();
    expect(result.period.trialToPaidRate).toBeNull();
    expect(result.period.finishedTrialWithoutPaid).toBeNull();
    expect(result.period.newPaidAttributedToAds).toBeNull();
    expect(result.period.costPerPaid).toBeNull();
    expect(result.period.funnelConversions[3]).toBeNull();
    expect(result.period.paidChurnRate).toBeNull();
  });

  it("excludes immature trials from conversion", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "immature",
          status: "trialing",
          trial_start: NOW_UNIX - 86_400,
          trial_end: NOW_UNIX + 6 * 86_400,
        }),
      ],
    });
    expect(result.period.freeTrialsStarted).toBe(1);
    expect(result.period.trialsConvertedToPaid).toBe(0);
    expect(result.period.trialToPaidRate).toBeNull();
  });
});

describe("slice 1 unknowns stay unknown until measured", () => {
  it("leaves ads, activation, and visitors as null when not supplied", () => {
    const result = snapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      accountsCreated: 4,
    });
    expect(result.period.costPerPaid).toBeNull();
    expect(result.period.advertisingSpend).toBeNull();
    expect(result.period.newPaidAttributedToAds).toBeNull();
    expect(result.period.uniqueVisitors).toBeNull();
    expect(result.period.freeTrialButtonClicks).toBeNull();
    expect(result.period.activatedWithin24h).toBeNull();
    expect(result.period.accountsCreated).toBe(4);
    expect(result.period.reactivated).toBe(0);
  });

  it("returns — snapshot metrics when Stripe or Apple queries are incomplete", () => {
    const incomplete = snapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      stripeListComplete: false,
    });
    expect(incomplete.asOfNow.activePaid).toBeNull();
    expect(incomplete.period.freeTrialsStarted).toBeNull();
    expect(incomplete.period.paidChurnRate).toBeNull();
  });
});

describe("paid churn and reactivation", () => {
  it("computes Stripe opening-book churn and excludes trial-only cancel", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "ended",
          status: "canceled",
          start_date: periodStartUnix - 30 * 86_400,
          created: periodStartUnix - 30 * 86_400,
          canceled_at: periodStartUnix + 86_400,
          ended_at: periodStartUnix + 86_400,
        }),
        stripeSub({
          id: "still_paid",
          status: "active",
          start_date: periodStartUnix - 10 * 86_400,
          created: periodStartUnix - 10 * 86_400,
        }),
        stripeSub({
          id: "trial_cancel",
          status: "canceled",
          trial_start: periodStartUnix - 3 * 86_400,
          trial_end: periodStartUnix + 4 * 86_400,
          canceled_at: periodStartUnix + 86_400,
        }),
      ],
    });
    expect(result.period.paidChurnRate).toBeCloseTo(0.5);
    expect(result.period.paidChurnEnded).toBe(1);
    expect(result.period.paidChurnOpening).toBe(2);
    expect(formatStripeOpeningChurn(result.period.paidChurnEnded, result.period.paidChurnOpening)).toBe(
      "50.0% (1 of 2)"
    );
    expect(result.period.cancelledDuringTrial).toBe(1);
    expect(result.notes.stripeChurnOnly).toBe(true);
  });

  it("does not count an end unless that person was paid at the start of the range", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "opened_and_ended",
          status: "canceled",
          start_date: periodStartUnix - 30 * 86_400,
          created: periodStartUnix - 30 * 86_400,
          canceled_at: periodStartUnix + 86_400,
          ended_at: periodStartUnix + 86_400,
        }),
        stripeSub({
          id: "started_inside",
          status: "canceled",
          start_date: periodStartUnix + 86_400,
          created: periodStartUnix + 86_400,
          canceled_at: periodStartUnix + 2 * 86_400,
          ended_at: periodStartUnix + 2 * 86_400,
        }),
        stripeSub({
          id: "still_paid",
          status: "active",
          start_date: periodStartUnix - 10 * 86_400,
          created: periodStartUnix - 10 * 86_400,
        }),
      ],
    });
    expect(result.period.paidChurnEnded).toBe(1);
    expect(result.period.paidChurnOpening).toBe(2);
    expect(result.period.paidChurnRate).toBeCloseTo(0.5);
    expect(result.period.paidFullyEnded).toBe(2);
  });

  it("leaves opening-subscriber churn unavailable when nobody was paid at the range start", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "started_inside",
          status: "canceled",
          start_date: periodStartUnix + 86_400,
          created: periodStartUnix + 86_400,
          canceled_at: periodStartUnix + 2 * 86_400,
          ended_at: periodStartUnix + 2 * 86_400,
        }),
      ],
    });
    expect(result.period.paidChurnOpening).toBe(0);
    expect(result.period.paidChurnRate).toBeNull();
    expect(formatStripeOpeningChurn(result.period.paidChurnEnded, result.period.paidChurnOpening)).toBe(
      "—"
    );
  });

  it("does not treat pause as churn", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "paused",
          status: "active",
          start_date: periodStartUnix - 20 * 86_400,
          created: periodStartUnix - 20 * 86_400,
          pause_collection: { behavior: "void" },
        }),
      ],
    });
    expect(result.period.paidFullyEnded).toBe(0);
    expect(result.period.paidChurnRate).toBe(0);
  });

  it("counts reactivation after a prior paid terminal end", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "old",
          status: "canceled",
          metadata: { userId: "same_user" },
          start_date: periodStartUnix - 40 * 86_400,
          created: periodStartUnix - 40 * 86_400,
          canceled_at: periodStartUnix - 10 * 86_400,
          ended_at: periodStartUnix - 10 * 86_400,
        }),
        stripeSub({
          id: "new",
          status: "active",
          metadata: { userId: "same_user" },
          start_date: periodStartUnix + 86_400,
          created: periodStartUnix + 86_400,
        }),
      ],
    });
    expect(result.period.reactivated).toBe(1);
  });

  it("does not count past_due recovery or trial retry without prior paid", () => {
    const periodStartUnix = NOW_UNIX - 7 * 86_400;
    const result = snapshot({
      startMs: periodStartUnix * 1000,
      stripeSubs: [
        stripeSub({
          id: "past_due",
          status: "past_due",
          start_date: periodStartUnix - 20 * 86_400,
          created: periodStartUnix - 20 * 86_400,
        }),
        stripeSub({
          id: "trial_retry_a",
          status: "canceled",
          metadata: { userId: "trial_user" },
          trial_start: periodStartUnix - 20 * 86_400,
          trial_end: periodStartUnix - 13 * 86_400,
          canceled_at: periodStartUnix - 14 * 86_400,
        }),
        stripeSub({
          id: "trial_retry_b",
          status: "trialing",
          metadata: { userId: "trial_user" },
          trial_start: periodStartUnix + 86_400,
          trial_end: periodStartUnix + 8 * 86_400,
        }),
      ],
    });
    expect(result.period.reactivated).toBe(0);
    expect(result.period.paidFullyEnded).toBe(0);
  });
});

describe("payment-dated acquisition", () => {
  const startMs = (NOW_UNIX - 7 * 86_400) * 1000;
  const endMs = (NOW_UNIX + 1) * 1000;

  function withPayments(args: {
    stripeSubs: GrowthStripeSubscription[];
    invoices: { subscriptionId: string; paidAtUnix: number; paidAtKnown?: boolean }[];
  }) {
    return computeGrowthSnapshot({
      stripeSubs: args.stripeSubs,
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs,
      endMs,
      accountsCreated: null,
      stripeRevenueCents: 0,
      stripeListComplete: true,
      appleQueryComplete: true,
      invoiceListComplete: true,
      qualifyingInvoiceListComplete: true,
      qualifyingPaidInvoices: args.invoices,
    });
  }

  it("dates a direct payment and a trial conversion by the invoice, and dedupes one identity", () => {
    const directAt = NOW_UNIX - 2 * 86_400;
    const trialPaidAt = NOW_UNIX - 86_400;
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "direct",
          status: "active",
          metadata: { userId: "direct_user" },
          start_date: directAt,
          created: directAt,
        }),
        stripeSub({
          id: "trial_a",
          status: "active",
          metadata: { userId: "trial_user" },
          trial_start: NOW_UNIX - 20 * 86_400,
          trial_end: NOW_UNIX - 13 * 86_400,
          start_date: NOW_UNIX - 20 * 86_400,
        }),
        stripeSub({
          id: "trial_b",
          status: "canceled",
          metadata: { userId: "trial_user" },
          trial_start: NOW_UNIX - 40 * 86_400,
          trial_end: NOW_UNIX - 33 * 86_400,
          canceled_at: NOW_UNIX - 34 * 86_400,
          ended_at: NOW_UNIX - 34 * 86_400,
        }),
      ],
      invoices: [
        { subscriptionId: "direct", paidAtUnix: directAt },
        { subscriptionId: "trial_a", paidAtUnix: trialPaidAt },
      ],
    });
    expect(result.period.firstEverPayingCustomers).toBe(2);
    expect(result.period.directPaidCustomers).toBe(1);
    expect(result.period.trialConvertedByPayment).toBe(1);
    expect(result.period.reactivated).toBe(0);
    expect(result.notes.payingAcquisitionStripeOnly).toBe(true);
  });

  it("does not count a renewal or a zero-invoice active subscription as a new payer", () => {
    const first = NOW_UNIX - 40 * 86_400;
    const renewal = NOW_UNIX - 2 * 86_400;
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "renewed",
          status: "active",
          start_date: first,
          created: first,
        }),
        stripeSub({
          id: "status_only",
          status: "active",
          metadata: { userId: "no_invoice" },
          start_date: NOW_UNIX - 86_400,
        }),
      ],
      invoices: [
        { subscriptionId: "renewed", paidAtUnix: first },
        { subscriptionId: "renewed", paidAtUnix: renewal },
      ],
    });
    expect(result.period.firstEverPayingCustomers).toBe(0);
    expect(result.period.directPaidCustomers).toBe(0);
    expect(result.period.reactivated).toBe(0);
  });

  it("does not churn or reactivate a member when one overlapping subscription ends", () => {
    const periodStart = NOW_UNIX - 7 * 86_400;
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "ended_overlap",
          status: "canceled",
          metadata: { userId: "overlap_user" },
          start_date: periodStart - 80 * 86_400,
          canceled_at: periodStart + 2 * 86_400,
          ended_at: periodStart + 2 * 86_400,
          cancellation_reason: "cancellation_requested",
        }),
        stripeSub({
          id: "still_open",
          status: "active",
          metadata: { userId: "overlap_user" },
          start_date: periodStart - 40 * 86_400,
        }),
      ],
      invoices: [
        { subscriptionId: "ended_overlap", paidAtUnix: periodStart - 80 * 86_400 },
        { subscriptionId: "still_open", paidAtUnix: periodStart - 40 * 86_400 },
        { subscriptionId: "still_open", paidAtUnix: NOW_UNIX - 86_400 },
      ],
    });
    expect(result.period.firstEverPayingCustomers).toBe(0);
    expect(result.period.reactivated).toBe(0);
    expect(result.period.paidChurnOpening).toBe(1);
    expect(result.period.paidChurnEnded).toBe(0);
    expect(result.asOfNow.activePaid).toBe(1);
  });

  it("keeps an unresolved trial payment out of the conversion rate", () => {
    const trialEnd = NOW_UNIX - 3 * 86_400;
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "converted",
          status: "active",
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
        }),
        stripeSub({
          id: "terminal_unpaid",
          status: "canceled",
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
          canceled_at: trialEnd + 86_400,
          ended_at: trialEnd + 86_400,
        }),
        stripeSub({
          id: "active_unpaid",
          status: "active",
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
        }),
        stripeSub({
          id: "past_due_unpaid",
          status: "past_due",
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
        }),
      ],
      invoices: [{ subscriptionId: "converted", paidAtUnix: trialEnd + 3600 }],
    });
    expect(result.period.trialsConvertedToPaid).toBe(1);
    expect(result.period.finishedTrialWithoutPaid).toBe(1);
    expect(result.period.unresolvedTrialPayments).toBe(2);
    expect(result.period.trialToPaidRate).toBeCloseTo(0.5);
  });

  it("does not describe invoice creation time as a confirmed payment time", () => {
    const paidAt = NOW_UNIX - 2 * 86_400;
    const known = withPayments({
      stripeSubs: [stripeSub({ id: "known", status: "active", start_date: paidAt })],
      invoices: [{ subscriptionId: "known", paidAtUnix: paidAt, paidAtKnown: true }],
    });
    expect(known.notes.paymentTimeNote).toBe("Payment dates use Stripe paid_at.");
    const fallback = withPayments({
      stripeSubs: [stripeSub({ id: "fallback", status: "active", start_date: paidAt })],
      invoices: [{ subscriptionId: "fallback", paidAtUnix: paidAt, paidAtKnown: false }],
    });
    expect(fallback.period.firstEverPayingCustomers).toBe(1);
    expect(fallback.notes.paymentTimeNote).toContain("invoice creation time");
    expect(fallback.notes.paymentTimeNote).toContain("not a confirmed payment time");
    expect(fallback.notes.paymentTimeNote).not.toContain("Payment dates use Stripe paid_at.");
  });

  it("counts one identity once when monthly and annual subscriptions are both active", () => {
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "month_side",
          status: "active",
          metadata: { userId: "both_plans" },
        }),
        stripeSub({
          id: "year_side",
          status: "active",
          metadata: { userId: "both_plans" },
          items: {
            data: [
              {
                price: {
                  id: "price_annual_current",
                  unit_amount: 12000,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        }),
      ],
      invoices: [
        { subscriptionId: "month_side", paidAtUnix: NOW_UNIX - 40 * 86_400 },
        { subscriptionId: "year_side", paidAtUnix: NOW_UNIX - 30 * 86_400 },
      ],
    });
    expect(result.asOfNow.activePaid).toBe(1);
    expect((result.asOfNow.activeMonthly ?? 0) + (result.asOfNow.activeAnnual ?? 0)).toBe(1);
    expect(result.asOfNow.activeAnnual).toBe(1);
    expect(result.asOfNow.stripeMrrCents).toBe(1000);
  });

  it("does not count past due or pause for a member who is also active", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({ id: "active_side", status: "active", metadata: { userId: "both" } }),
        stripeSub({ id: "due_side", status: "past_due", metadata: { userId: "both" } }),
        stripeSub({
          id: "pause_side",
          status: "active",
          metadata: { userId: "both" },
          pause_collection: { behavior: "void" },
        }),
        stripeSub({
          id: "ended_pause",
          status: "canceled",
          metadata: { userId: "ended_only" },
          pause_collection: { behavior: "void" },
          ended_at: NOW_UNIX - 86_400,
        }),
      ],
    });
    expect(result.asOfNow.activePaid).toBe(1);
    expect(result.asOfNow.paymentFailed).toBe(0);
    expect(result.asOfNow.billingPaused).toBe(0);
  });

  it("counts reactivation only after a paid subscription fully ended", () => {
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "old",
          status: "canceled",
          metadata: { userId: "same_user" },
          start_date: NOW_UNIX - 80 * 86_400,
          canceled_at: NOW_UNIX - 40 * 86_400,
          ended_at: NOW_UNIX - 40 * 86_400,
          cancellation_reason: "cancellation_requested",
        }),
        stripeSub({
          id: "new",
          status: "active",
          metadata: { userId: "same_user" },
          start_date: NOW_UNIX - 2 * 86_400,
        }),
      ],
      invoices: [
        { subscriptionId: "old", paidAtUnix: NOW_UNIX - 80 * 86_400 },
        { subscriptionId: "new", paidAtUnix: NOW_UNIX - 2 * 86_400 },
      ],
    });
    expect(result.period.firstEverPayingCustomers).toBe(0);
    expect(result.period.reactivated).toBe(1);
    expect(result.period.paidChurnEnded).toBe(0);
  });

  it("keeps a running trial out of the conversion rate and a past-due member out of churn", () => {
    const trialEnd = NOW_UNIX - 3 * 86_400;
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "mature_paid",
          status: "active",
          metadata: { userId: "paid_trial" },
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
        }),
        stripeSub({
          id: "running",
          status: "trialing",
          metadata: { userId: "running_trial" },
          trial_start: NOW_UNIX - 86_400,
          trial_end: NOW_UNIX + 6 * 86_400,
        }),
        stripeSub({
          id: "unpaid_mature",
          status: "canceled",
          metadata: { userId: "unpaid_trial" },
          trial_start: trialEnd - 7 * 86_400,
          trial_end: trialEnd,
          canceled_at: trialEnd + 86_400,
          ended_at: trialEnd + 86_400,
        }),
        stripeSub({
          id: "delinquent",
          status: "past_due",
          metadata: { userId: "due_user" },
          start_date: NOW_UNIX - 60 * 86_400,
        }),
      ],
      invoices: [
        { subscriptionId: "mature_paid", paidAtUnix: trialEnd + 3600 },
        { subscriptionId: "delinquent", paidAtUnix: NOW_UNIX - 60 * 86_400 },
      ],
    });
    expect(result.period.trialsConvertedToPaid).toBe(1);
    expect(result.period.finishedTrialWithoutPaid).toBe(1);
    expect(result.period.trialToPaidRate).toBeCloseTo(0.5);
    expect(result.period.freeTrialsStarted).toBe(1);
    expect(result.period.paidChurnEnded).toBe(0);
    expect(result.period.paidChurnOpening).toBe(1);
    expect(result.asOfNow.paymentFailed).toBe(1);
    expect(result.asOfNow.activePaid).toBe(1);
  });

  it("leaves payment-dated counts unknown when the invoice history did not finish", () => {
    const result = computeGrowthSnapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs,
      endMs,
      accountsCreated: null,
      stripeRevenueCents: null,
      stripeListComplete: true,
      appleQueryComplete: true,
      invoiceListComplete: true,
      qualifyingInvoiceListComplete: false,
      qualifyingPaidInvoices: [{ subscriptionId: "paid", paidAtUnix: NOW_UNIX - 86_400 }],
      paidInvoiceSubIds: new Set(["paid"]),
    });
    expect(result.period.firstEverPayingCustomers).toBeNull();
    expect(result.period.trialToPaidRate).toBeNull();
    expect(result.period.paidChurnRate).toBeNull();
    expect(result.period.reactivated).toBeNull();
  });

  it("uses list price for monthly value and does not invent a coupon", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "annual",
          status: "active",
          metadata: { plan: "annual" },
          items: {
            data: [
              {
                price: {
                  id: "price_annual_current",
                  unit_amount: 12000,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        }),
      ],
    });
    expect(result.asOfNow.stripeMrrCents).toBe(1000);
    expect(result.asOfNow.stripeArpuCents).toBe(1000);
    expect(result.asOfNow.activeAnnual).toBe(1);
    expect(result.notes.mrrListPriceOnly).toBe(true);
    expect(result.period.stripeRevenueCents).toBeNull();
  });

  it("classifies an opening ending without treating pause as churn", () => {
    const periodStart = NOW_UNIX - 7 * 86_400;
    const classified = classifyPayingCustomersInRange({
      subs: [],
      recognizedPriceIds: RECOGNIZED,
      paidInvoices: [],
      startMs: periodStart * 1000,
      endMs: NOW_UNIX * 1000,
    });
    expect(classified.firstEver).toBe(0);
    const result = withPayments({
      stripeSubs: [
        stripeSub({
          id: "left",
          status: "canceled",
          start_date: periodStart - 30 * 86_400,
          canceled_at: periodStart + 86_400,
          ended_at: periodStart + 86_400,
          cancellation_reason: "cancellation_requested",
        }),
        stripeSub({
          id: "paused",
          status: "active",
          metadata: { userId: "paused_user" },
          start_date: periodStart - 20 * 86_400,
          pause_collection: { behavior: "void" },
        }),
        stripeSub({
          id: "stays",
          status: "active",
          metadata: { userId: "stays_user" },
          start_date: periodStart - 15 * 86_400,
          cancel_at_period_end: true,
        }),
      ],
      invoices: [
        { subscriptionId: "left", paidAtUnix: periodStart - 30 * 86_400 },
        { subscriptionId: "paused", paidAtUnix: periodStart - 20 * 86_400 },
        { subscriptionId: "stays", paidAtUnix: periodStart - 15 * 86_400 },
      ],
    });
    expect(result.period.paidChurnOpening).toBe(3);
    expect(result.period.paidChurnEnded).toBe(1);
    expect(result.period.paidChurnVoluntary).toBe(1);
    expect(result.period.paidChurnInvoluntary).toBe(0);
    expect(result.period.paidFullyEnded).toBe(1);
    expect(result.asOfNow.billingPaused).toBe(1);
    expect(result.asOfNow.stripeCancelIntentStillActive).toBe(1);
    expect(result.asOfNow.activePaid).toBe(1);
  });
});

describe("CPS and traffic rows", () => {
  it("blended CPS is spend / paid-attributed and never Infinity", () => {
    expect(blendedCostPerPaidCents(10000, 2)).toBe(5000);
    expect(blendedCostPerPaidCents(10000, 0)).toBeNull();
    expect(blendedCostPerPaidCents(null, 2)).toBeNull();
  });

  it("does not distribute campaign spend onto content-specific rows", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v1",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "meta",
          is_paid_acquisition: true,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
          clerk_user_id: null,
          referrer_host: null,
        },
      ],
      attributions: [
        {
          clerk_user_id: "u1",
          visitor_id: "v1",
          source_normalized: "meta",
          is_paid_acquisition: true,
          source_detail: null,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
          referrer_host: null,
        },
      ],
      trialClerkIds: ["u1"],
      activatedClerkIds: ["u1"],
      paidConversionClerkIds: ["u1"],
      adSpend: [{ source_normalized: "meta", utm_campaign: "spring", amount_cents: 5000 }],
      sourceFilter: "all",
    });
    const content = rows.find((r) => r.utmContent === "ad1");
    const campaign = rows.find((r) => r.utmContent === "" && r.utmCampaign === "spring");
    expect(content?.platform).toBe("");
    expect(content?.advertisingSpendCents).toBeNull();
    expect(content?.costPerPaidCents).toBeNull();
    expect(campaign?.advertisingSpendCents).toBe(5000);
    expect(campaign?.paidConversions).toBe(0);
  });

  it("does not report Infinity CPS when attributed paid conversions are 0", () => {
    const result = snapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
    });
    const withSpend = computeGrowthSnapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs: 0,
      endMs: NOW.getTime() + 86_400_000,
      accountsCreated: null,
      stripeRevenueCents: 0,
      stripeListComplete: true,
      appleQueryComplete: true,
      advertisingSpend: 9900,
      newPaidAttributedToAds: 0,
    });
    expect(result.period.costPerPaid).toBeNull();
    expect(withSpend.period.costPerPaid).toBeNull();
    expect(withSpend.period.advertisingSpend).toBe(9900);
  });
});

describe("privacy of dashboard snapshot output", () => {
  it("does not include email, name, phone, or message bodies", () => {
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "paid",
          status: "active",
          metadata: { userId: "user_paid" },
        }),
      ],
      appleGranting: [appleGranting({ clerk_user_id: "apple_user" })],
    });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/@/);
    expect(json).not.toMatch(/email/i);
    expect(json).not.toMatch(/phone/i);
    expect(json).not.toMatch(/sms/i);
    expect(json).not.toMatch(/Victory Room/i);
  });
});

describe("organic social platform grain", () => {
  function pageView(partial: Partial<MarketingEventRow> & { visitor_id: string }): MarketingEventRow {
    return {
      event_type: "page_viewed",
      occurred_at: "2026-09-01T00:00:00.000Z",
      source_normalized: "organic_social",
      is_paid_acquisition: false,
      utm_source: null,
      utm_campaign: "organic",
      utm_content: "bio",
      clerk_user_id: null,
      referrer_host: null,
      ...partial,
    };
  }

  function accountCreated(
    partial: Partial<MarketingEventRow> & { visitor_id: string; clerk_user_id: string }
  ): MarketingEventRow {
    return {
      event_type: "account_created",
      occurred_at: "2026-09-01T01:00:00.000Z",
      source_normalized: "organic_social",
      is_paid_acquisition: false,
      utm_source: null,
      utm_campaign: "organic",
      utm_content: "bio",
      referrer_host: null,
      ...partial,
    };
  }

  function attr(
    partial: Partial<MarketingAttributionRow> & { clerk_user_id: string; visitor_id: string }
  ): MarketingAttributionRow {
    return {
      source_normalized: "organic_social",
      is_paid_acquisition: false,
      source_detail: null,
      referrer_host: null,
      utm_source: null,
      utm_campaign: "organic",
      utm_content: "bio",
      ...partial,
    };
  }

  it("maps organic aliases to display platforms only", () => {
    expect(organicSocialPlatformLabel("organic_social", "instagram")).toBe("Instagram");
    expect(organicSocialPlatformLabel("organic_social", "ig")).toBe("Instagram");
    expect(organicSocialPlatformLabel("organic_social", "facebook")).toBe("Facebook");
    expect(organicSocialPlatformLabel("organic_social", "fb")).toBe("Facebook");
    expect(organicSocialPlatformLabel("organic_social", "tiktok")).toBe("TikTok");
    expect(organicSocialPlatformLabel("organic_social", "x")).toBe("X");
    expect(organicSocialPlatformLabel("organic_social", "twitter")).toBe("X");
    expect(organicSocialPlatformLabel("organic_social", null)).toBe("");
    expect(organicSocialPlatformLabel("organic_social", "<script>")).toBe("");
    expect(organicSocialPlatformLabel("meta", "facebook")).toBe("");
    expect(organicSocialPlatformLabel("google", "google")).toBe("");
    expect(organicSocialPlatformLabel("direct", null)).toBe("");
    expect(organicSocialPlatformLabel("referral", "instagram")).toBe("");
  });

  it("keeps Instagram and Facebook organic bio as separate rows", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        pageView({ visitor_id: "v_ig", utm_source: "instagram" }),
        pageView({ visitor_id: "v_fb", utm_source: "facebook" }),
        pageView({
          visitor_id: "v_ig_story",
          utm_source: "instagram",
          utm_content: "story_psm047",
        }),
        pageView({ visitor_id: "v_tt", utm_source: "tiktok" }),
        pageView({ visitor_id: "v_x", utm_source: "x" }),
        pageView({ visitor_id: "v_tw", utm_source: "twitter" }),
        pageView({ visitor_id: "v_ig_alias", utm_source: "ig" }),
        pageView({ visitor_id: "v_fb_alias", utm_source: "fb" }),
        pageView({ visitor_id: "v_old", utm_source: null }),
        accountCreated({
          visitor_id: "v_ig",
          clerk_user_id: "u_ig",
          utm_source: "instagram",
        }),
        accountCreated({
          visitor_id: "v_ig2",
          clerk_user_id: "u_ig2",
          utm_source: "instagram",
        }),
        accountCreated({
          visitor_id: "v_fb",
          clerk_user_id: "u_fb",
          utm_source: "facebook",
        }),
        accountCreated({
          visitor_id: "v_ig",
          clerk_user_id: "u_ig",
          utm_source: "instagram",
        }),
      ],
      attributions: [
        attr({ clerk_user_id: "u_ig", visitor_id: "v_ig", utm_source: "instagram" }),
        attr({ clerk_user_id: "u_ig2", visitor_id: "v_ig2", utm_source: "instagram" }),
        attr({ clerk_user_id: "u_fb", visitor_id: "v_fb", utm_source: "facebook" }),
        attr({
          clerk_user_id: "u_ig_story",
          visitor_id: "v_ig_story",
          utm_source: "instagram",
          utm_content: "story_psm047",
        }),
        attr({ clerk_user_id: "u_tt", visitor_id: "v_tt", utm_source: "tiktok" }),
        attr({ clerk_user_id: "u_x", visitor_id: "v_x", utm_source: "x" }),
        attr({ clerk_user_id: "u_old", visitor_id: "v_old", utm_source: null }),
      ],
      trialClerkIds: ["u_ig", "u_fb", "u_ig_story"],
      activatedClerkIds: ["u_ig", "u_fb"],
      paidConversionClerkIds: ["u_ig"],
      adSpend: [],
      sourceFilter: "all",
    });

    const igBio = rows.find(
      (r) => r.platform === "Instagram" && r.utmContent === "bio"
    );
    const fbBio = rows.find(
      (r) => r.platform === "Facebook" && r.utmContent === "bio"
    );
    const igStory = rows.find(
      (r) => r.platform === "Instagram" && r.utmContent === "story_psm047"
    );
    const tiktok = rows.find((r) => r.platform === "TikTok");
    const xRow = rows.find((r) => r.platform === "X" && r.utmContent === "bio");
    const oldOrganic = rows.find(
      (r) => r.sourceNormalized === "organic_social" && r.platform === "" && r.utmContent === "bio"
    );

    expect(igBio).toMatchObject({
      sourceNormalized: "organic_social",
      platform: "Instagram",
      utmCampaign: "organic",
      utmContent: "bio",
      visitors: 2,
      accounts: 2,
      trialsStarted: 1,
      activated: 1,
      paidConversions: 1,
    });
    expect(fbBio).toMatchObject({
      sourceNormalized: "organic_social",
      platform: "Facebook",
      utmCampaign: "organic",
      utmContent: "bio",
      visitors: 2,
      accounts: 1,
      trialsStarted: 1,
      activated: 1,
      paidConversions: 0,
    });
    expect(igStory).toMatchObject({
      platform: "Instagram",
      utmCampaign: "organic",
      utmContent: "story_psm047",
      visitors: 1,
      accounts: 0,
      trialsStarted: 1,
    });
    expect(tiktok).toMatchObject({
      platform: "TikTok",
      utmCampaign: "organic",
      utmContent: "bio",
      visitors: 1,
    });
    expect(xRow).toMatchObject({
      platform: "X",
      utmCampaign: "organic",
      utmContent: "bio",
      visitors: 2,
    });
    expect(oldOrganic).toMatchObject({
      sourceNormalized: "organic_social",
      platform: "",
      utmCampaign: "organic",
      utmContent: "bio",
      visitors: 1,
      accounts: 0,
    });
    expect(igBio).not.toEqual(fbBio);
  });

  it("leaves paid Meta, Google, and Direct platform blank and does not reclassify them", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        pageView({
          visitor_id: "v_meta",
          source_normalized: "meta",
          is_paid_acquisition: true,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
        }),
        pageView({
          visitor_id: "v_google",
          source_normalized: "google",
          is_paid_acquisition: true,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "ad-a",
        }),
        pageView({
          visitor_id: "v_direct",
          source_normalized: "direct",
          utm_source: null,
          utm_campaign: null,
          utm_content: null,
        }),
        pageView({
          visitor_id: "v_coach",
          source_normalized: "referral",
          utm_source: "instagram",
          utm_campaign: null,
          utm_content: null,
        }),
        accountCreated({
          visitor_id: "v_meta",
          clerk_user_id: "u_meta",
          source_normalized: "meta",
          is_paid_acquisition: true,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
        }),
      ],
      attributions: [
        attr({
          clerk_user_id: "u_meta",
          visitor_id: "v_meta",
          source_normalized: "meta",
          is_paid_acquisition: true,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
        }),
        attr({
          clerk_user_id: "u_google",
          visitor_id: "v_google",
          source_normalized: "google",
          is_paid_acquisition: true,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "ad-a",
        }),
        attr({
          clerk_user_id: "u_direct",
          visitor_id: "v_direct",
          source_normalized: "direct",
          is_paid_acquisition: false,
          utm_source: null,
          utm_campaign: null,
          utm_content: null,
        }),
        attr({
          clerk_user_id: "u_coach",
          visitor_id: "v_coach",
          source_normalized: "referral",
          source_detail: "coach",
          utm_source: "instagram",
          utm_campaign: null,
          utm_content: null,
        }),
      ],
      trialClerkIds: ["u_meta", "u_google", "u_direct", "u_coach"],
      activatedClerkIds: ["u_meta", "u_google"],
      paidConversionClerkIds: ["u_meta"],
      adSpend: [],
      sourceFilter: "all",
    });

    const meta = rows.find((r) => r.sourceNormalized === "meta" && r.utmContent === "ad1");
    const google = rows.find((r) => r.sourceNormalized === "google");
    const direct = rows.find((r) => r.sourceNormalized === "direct");
    const coach = rows.find((r) => r.firstTouchLabel === "Coach referral");
    const unknownReferral = rows.find(
      (r) => r.firstTouchLabel === "Referral · unknown site"
    );

    expect(meta).toMatchObject({
      sourceNormalized: "meta",
      platform: "",
      firstTouchLabel: "Meta ads",
      utmCampaign: "spring",
      utmContent: "ad1",
      visitors: 1,
      accounts: 1,
      trialsStarted: 1,
      activated: 1,
      paidConversions: 1,
    });
    expect(google).toMatchObject({
      sourceNormalized: "google",
      platform: "",
      firstTouchLabel: "Google ads",
      utmCampaign: "brand",
      visitors: 1,
      trialsStarted: 1,
      activated: 1,
    });
    expect(direct).toMatchObject({
      sourceNormalized: "direct",
      platform: "",
      firstTouchLabel: "Direct",
      visitors: 1,
      trialsStarted: 1,
    });
    expect(coach).toMatchObject({
      sourceNormalized: "referral",
      firstTouchLabel: "Coach referral",
      trialsStarted: 1,
    });
    expect(unknownReferral).toMatchObject({
      sourceNormalized: "referral",
      firstTouchLabel: "Referral · unknown site",
      visitors: 1,
    });
  });

  it("counts distinct visitors and clerk accounts on first-touch grain only", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        pageView({ visitor_id: "same", utm_source: "instagram" }),
        pageView({ visitor_id: "same", utm_source: "instagram" }),
        accountCreated({
          visitor_id: "v1",
          clerk_user_id: "u_ig",
          utm_source: "instagram",
        }),
        accountCreated({
          visitor_id: "v1b",
          clerk_user_id: "u_ig",
          utm_source: "instagram",
        }),
        accountCreated({
          visitor_id: "orphan",
          clerk_user_id: "u_missing",
          utm_source: "instagram",
        }),
      ],
      attributions: [
        attr({ clerk_user_id: "u_ig", visitor_id: "v1", utm_source: "instagram" }),
      ],
      trialClerkIds: ["u_ig", "u_missing"],
      activatedClerkIds: ["u_ig"],
      paidConversionClerkIds: ["u_ig"],
      adSpend: [],
      sourceFilter: "all",
    });
    const ig = rows.find((r) => r.platform === "Instagram");
    expect(ig?.visitors).toBe(1);
    expect(ig?.accounts).toBe(1);
    expect(ig?.trialsStarted).toBe(1);
    expect(ig?.activated).toBe(1);
    expect(ig?.paidConversions).toBe(1);
  });
});

describe("latest trial seeds and rows", () => {
  const recognized = RECOGNIZED;

  it("keeps the 20 newest unique people and newest-first order", () => {
    const subs = Array.from({ length: 21 }, (_, i) =>
      stripeSub({
        id: `sub_${i}`,
        status: "trialing",
        metadata: { userId: `user_${i}` },
        trial_start: 1_700_000_000 + i,
        trial_end: 1_700_000_000 + i + 7 * 86_400,
      })
    );
    const seeds = selectLatestTrialSeeds(subs, recognized);
    expect(LATEST_TRIALS_LIMIT).toBe(20);
    expect(seeds).toHaveLength(20);
    expect(seeds.map((s) => s.clerkUserId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `user_${20 - i}`)
    );
    expect(seeds[0]?.trialStartUnix).toBeGreaterThan(seeds[19]?.trialStartUnix ?? 0);
  });

  it("shows a repeated Clerk user once using the newest trial_start", () => {
    const seeds = selectLatestTrialSeeds(
      [
        stripeSub({
          id: "older",
          status: "canceled",
          metadata: { userId: "user_same" },
          trial_start: 1_700_000_100,
          trial_end: 1_700_600_100,
        }),
        stripeSub({
          id: "newer",
          status: "trialing",
          metadata: { userId: "user_same" },
          trial_start: 1_700_900_100,
          trial_end: 1_701_500_100,
        }),
        stripeSub({
          id: "other",
          status: "trialing",
          metadata: { userId: "user_other" },
          trial_start: 1_700_800_100,
          trial_end: 1_701_400_100,
        }),
      ],
      recognized
    );
    expect(seeds).toHaveLength(2);
    expect(seeds[0]).toMatchObject({
      clerkUserId: "user_same",
      trialStartUnix: 1_700_900_100,
      sub: expect.objectContaining({ id: "newer" }),
    });
    expect(seeds[1]?.clerkUserId).toBe("user_other");
  });

  it("skips Apple-only people, missing Clerk ids, and subscriptions without trial_start", () => {
    const seeds = selectLatestTrialSeeds(
      [
        stripeSub({
          id: "no_trial",
          status: "active",
          metadata: { userId: "user_paid" },
        }),
        stripeSub({
          id: "no_clerk",
          status: "trialing",
          metadata: {},
          trial_start: NOW_UNIX,
          trial_end: NOW_UNIX + 7 * 86_400,
        }),
      ],
      recognized
    );
    expect(seeds).toEqual([]);
  });

  it("does not apply a date or source filter", () => {
    const oldStart = NOW_UNIX - 400 * 86_400;
    const seeds = selectLatestTrialSeeds(
      [
        stripeSub({
          id: "ancient",
          status: "trialing",
          metadata: { userId: "user_old" },
          trial_start: oldStart,
          trial_end: oldStart + 7 * 86_400,
        }),
      ],
      recognized
    );
    expect(seeds).toHaveLength(1);
    expect(seeds[0]?.clerkUserId).toBe("user_old");
  });

  it("maps first-touch attribution, emails, 24h activation set, and person-level paid", () => {
    const trialing = stripeSub({
      id: "still_trial",
      status: "trialing",
      metadata: { userId: "user_ig" },
      trial_start: NOW_UNIX - 3600,
      trial_end: NOW_UNIX + 6 * 86_400,
    });
    const converted = stripeSub({
      id: "converted",
      status: "active",
      metadata: { userId: "user_paid" },
      trial_start: NOW_UNIX - 10 * 86_400,
      trial_end: NOW_UNIX - 3 * 86_400,
    });
    const canceledTrial = stripeSub({
      id: "canceled_trial",
      status: "canceled",
      metadata: { userId: "user_cancel" },
      trial_start: NOW_UNIX - 5 * 86_400,
      trial_end: NOW_UNIX + 2 * 86_400,
      canceled_at: NOW_UNIX - 86_400,
    });
    const unattributed = stripeSub({
      id: "unknown",
      status: "trialing",
      metadata: { userId: "user_none" },
      trial_start: NOW_UNIX - 120,
      trial_end: NOW_UNIX + 7 * 86_400,
    });
    const seeds = selectLatestTrialSeeds(
      [trialing, converted, canceledTrial, unattributed],
      recognized
    );
    const rows = buildLatestTrialRows({
      seeds,
      attributionsByClerkId: new Map([
        [
          "user_ig",
          {
            clerk_user_id: "user_ig",
            visitor_id: "v_ig",
            source_normalized: "organic_social",
            is_paid_acquisition: false,
            source_detail: null,
            utm_source: "instagram",
            utm_campaign: "organic",
            utm_content: "story_psm047",
            referrer_host: null,
          },
        ],
      ]),
      emailsByClerkId: new Map([
        ["user_ig", "jane@example.com"],
        ["user_paid", "paid@example.com"],
        ["user_cancel", "cancel@example.com"],
      ]),
      activatedClerkIds: new Set(["user_ig"]),
      paidInvoiceSubIds: new Set(["converted"]),
    });

    const ig = rows.find((r) => r.personEmail === "jane@example.com");
    expect(ig).toMatchObject({
      sourceNormalized: "organic_social",
      utmSource: "instagram",
      utmCampaign: "organic",
      utmContent: "story_psm047",
      activated: true,
      paid: false,
    });
    expect(organicSocialPlatformLabel(ig?.sourceNormalized, ig?.utmSource)).toBe(
      "Instagram"
    );
    expect(ig && latestTrialFirstTouchLabel(ig)).toBe("Instagram");

    const paid = rows.find((r) => r.personEmail === "paid@example.com");
    expect(paid?.activated).toBe(false);
    expect(paid?.paid).toBe(true);

    const canceled = rows.find((r) => r.personEmail === "cancel@example.com");
    expect(canceled?.paid).toBe(false);

    const missing = rows.find((r) => r.trialStartUnix === NOW_UNIX - 120);
    expect(missing).toMatchObject({
      personEmail: null,
      sourceNormalized: null,
      utmSource: null,
      utmCampaign: null,
      utmContent: null,
      activated: false,
      paid: false,
    });
  });

  it("formats Signed Up in America/New_York", () => {
    const unix = Math.floor(Date.parse("2026-09-10T00:43:00.000Z") / 1000);
    const label = formatLatestTrialSignedUp(unix);
    expect(label).toContain("Sep 9, 2026");
    expect(label).toContain("8:43 PM");
  });
});

describe("growth goal pacing", () => {
  it("uses Dec 31 2026 and Dec 31 2027 deadlines", () => {
    expect(ROAD_TO_500_TARGET).toBe(500);
    expect(ROAD_TO_500_DEADLINE_DATE_KEY).toBe("2026-12-31");
    expect(ROAD_TO_2500_TARGET).toBe(2500);
    expect(ROAD_TO_2500_DEADLINE_DATE_KEY).toBe("2027-12-31");
  });

  it("treats the Monday of a Thursday as the current week start", () => {
    expect(mondayDateKeyFromDateKey("2026-09-10")).toBe("2026-09-07");
  });

  it("counts the current partial week and the deadline week", () => {
    expect(
      remainingInclusiveCalendarWeeks({
        todayDateKey: "2026-09-10",
        deadlineDateKey: "2026-12-31",
      })
    ).toBe(17);
    expect(
      remainingInclusiveCalendarWeeks({
        todayDateKey: "2026-12-31",
        deadlineDateKey: "2026-12-31",
      })
    ).toBe(1);
    expect(
      remainingInclusiveCalendarWeeks({
        todayDateKey: "2026-12-28",
        deadlineDateKey: "2026-12-31",
      })
    ).toBe(1);
  });

  it("returns 0 weeks the day after the deadline", () => {
    expect(
      remainingInclusiveCalendarWeeks({
        todayDateKey: "2027-01-01",
        deadlineDateKey: "2026-12-31",
      })
    ).toBe(0);
  });

  it("computes remaining, never-negative remaining, capped progress, and ceil weekly pace", () => {
    const goal = computeGrowthGoal({
      current: 42,
      target: 500,
      todayDateKey: "2026-09-10",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(goal.remaining).toBe(458);
    expect(goal.progress).toBe(42 / 500);
    expect(goal.neededPerWeek).toBe(Math.ceil(458 / 17));
    expect(Number.isFinite(goal.neededPerWeek ?? NaN)).toBe(true);
    expect(goal.neededPerWeek).not.toBe(Infinity);
  });

  it("clamps remaining at 0 and progress at 100% when the target is exceeded", () => {
    const goal = computeGrowthGoal({
      current: 600,
      target: 500,
      todayDateKey: "2026-09-10",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(goal.remaining).toBe(0);
    expect(goal.progress).toBe(1);
    expect(goal.reached).toBe(true);
    expect(goal.neededPerWeek).toBe(0);
  });

  it("marks Goal reached when current equals the target", () => {
    const goal = computeGrowthGoal({
      current: 500,
      target: 500,
      todayDateKey: "2026-09-10",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(goal.reached).toBe(true);
    expect(goal.remaining).toBe(0);
    expect(goal.neededPerWeek).toBe(0);
  });

  it("does not divide after the deadline", () => {
    const goal = computeGrowthGoal({
      current: 100,
      target: 500,
      todayDateKey: "2027-01-01",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(goal.deadlinePassed).toBe(true);
    expect(goal.remaining).toBe(400);
    expect(goal.neededPerWeek).toBeNull();
    expect(goal.remainingCalendarWeeks).toBe(0);
  });

  it("does not invent progress when the current count is unavailable", () => {
    const goal = computeGrowthGoal({
      current: null,
      target: 500,
      todayDateKey: "2026-09-10",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(goal.current).toBeNull();
    expect(goal.remaining).toBeNull();
    expect(goal.progress).toBeNull();
    expect(goal.neededPerWeek).toBeNull();
    expect(goal.reached).toBe(false);
  });

  it("uses the same global paying-member count as Company right now", () => {
    const current = countActivePaidMembers({
      stripeSubs: [
        stripeSub({ id: "paid", status: "active" }),
        stripeSub({ id: "trial", status: "trialing" }),
      ],
      appleGranting: [appleGranting({ clerk_user_id: "apple_user" })],
      recognizedPriceIds: RECOGNIZED,
      stripeListComplete: true,
      appleQueryComplete: true,
    });
    const goal = computeGrowthGoal({
      current,
      target: ROAD_TO_500_TARGET,
      todayDateKey: "2026-09-10",
      deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
    });
    expect(current).toBe(2);
    expect(goal.current).toBe(2);
  });
});

describe("this week on Stripe movement", () => {
  const mondayMs = Date.parse("2026-09-07T04:00:00.000Z");
  const nowMs = Date.parse("2026-09-10T16:00:00.000Z");

  it("counts distinct new paid and ended identities from Monday through now", () => {
    const result = countStripeWeekMovement({
      stripeSubs: [
        stripeSub({
          id: "new",
          status: "active",
          trial_end: Math.floor(Date.parse("2026-09-08T12:00:00.000Z") / 1000),
          trial_start: Math.floor(Date.parse("2026-09-01T12:00:00.000Z") / 1000),
        }),
        stripeSub({
          id: "ended",
          status: "canceled",
          trial_end: Math.floor(Date.parse("2026-08-01T12:00:00.000Z") / 1000),
          canceled_at: Math.floor(Date.parse("2026-09-09T12:00:00.000Z") / 1000),
          ended_at: Math.floor(Date.parse("2026-09-09T12:00:00.000Z") / 1000),
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      paidInvoiceSubIds: new Set(["new", "ended"]),
      startMs: mondayMs,
      endMs: nowMs + 1,
      stripeListComplete: true,
    });
    expect(result.newPaid).toBe(1);
    expect(result.ended).toBe(1);
    expect(result.net).toBe(0);
  });

  it("does not treat cancel_at_period_end alone as ended", () => {
    const result = countStripeWeekMovement({
      stripeSubs: [
        stripeSub({
          id: "scheduled",
          status: "active",
          cancel_at_period_end: true,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      startMs: mondayMs,
      endMs: nowMs + 1,
      stripeListComplete: true,
    });
    expect(result.ended).toBe(0);
    expect(result.newPaid).toBe(0);
  });

  it("does not count a still-running free trial as new paid", () => {
    const result = countStripeWeekMovement({
      stripeSubs: [
        stripeSub({
          id: "trial",
          status: "trialing",
          trial_start: Math.floor(Date.parse("2026-09-08T12:00:00.000Z") / 1000),
          trial_end: Math.floor(Date.parse("2026-09-15T12:00:00.000Z") / 1000),
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      startMs: mondayMs,
      endMs: nowMs + 1,
      stripeListComplete: true,
    });
    expect(result.newPaid).toBe(0);
  });

  it("returns unavailable when the Stripe list is incomplete", () => {
    const result = countStripeWeekMovement({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      recognizedPriceIds: RECOGNIZED,
      startMs: mondayMs,
      endMs: nowMs + 1,
      stripeListComplete: false,
    });
    expect(result).toEqual({ newPaid: null, ended: null, net: null });
  });

  it("does not add Apple identities into the weekly Stripe counts", () => {
    const result = countStripeWeekMovement({
      stripeSubs: [],
      recognizedPriceIds: RECOGNIZED,
      startMs: mondayMs,
      endMs: nowMs + 1,
      stripeListComplete: true,
    });
    expect(result).toEqual({ newPaid: 0, ended: 0, net: 0 });
  });

  it("formats net with +, 0, minus, and Not available", () => {
    expect(formatSignedNet(4)).toBe("+4");
    expect(formatSignedNet(0)).toBe("0");
    expect(formatSignedNet(-2)).toBe("-2");
    expect(formatSignedNet(null)).toBe("Not available");
  });
});

describe("current free trial pipeline", () => {
  const todayKey = "2026-09-01";

  function easternBounds(dateKey: string) {
    const todayStart = utcInstantForLocalMidnight(dateKey, SUBSCRIBER_GROWTH_TZ);
    const tomorrowStart = utcInstantForLocalMidnight(
      addDaysToDateKey(dateKey, 1),
      SUBSCRIBER_GROWTH_TZ
    );
    const next7End = utcInstantForLocalMidnight(
      addDaysToDateKey(dateKey, 7),
      SUBSCRIBER_GROWTH_TZ
    );
    if (!todayStart || !tomorrowStart || !next7End) {
      throw new Error("could not resolve Eastern bounds");
    }
    return {
      todayStartMs: todayStart.getTime(),
      tomorrowStartMs: tomorrowStart.getTime(),
      next7EndMs: next7End.getTime(),
    };
  }

  function countTrials(
    subs: GrowthStripeSubscription[],
    extra?: Partial<Parameters<typeof countCurrentFreeTrials>[0]>
  ) {
    return countCurrentFreeTrials({
      stripeSubs: subs,
      recognizedPriceIds: RECOGNIZED,
      stripeListComplete: true,
      nowUnix: NOW_UNIX,
      ...easternBounds(todayKey),
      ...extra,
    });
  }

  function runningTrial(
    partial: Partial<GrowthStripeSubscription> & { id: string }
  ): GrowthStripeSubscription {
    const bounds = easternBounds(todayKey);
    return stripeSub({
      status: "trialing",
      trial_start: Math.floor(bounds.todayStartMs / 1000) - 2 * 86_400,
      trial_end: NOW_UNIX + 3 * 86_400,
      ...partial,
    });
  }

  it("counts a live trialing subscription", () => {
    expect(countTrials([runningTrial({ id: "t1" })]).onFreeWeekNow).toBe(1);
  });

  it("requires trial_end after now", () => {
    expect(
      isStripeFreeWeekRunning(
        runningTrial({ id: "ended", trial_end: NOW_UNIX }),
        NOW_UNIX
      )
    ).toBe(false);
    expect(
      countTrials([runningTrial({ id: "ended", trial_end: NOW_UNIX })]).onFreeWeekNow
    ).toBe(0);
  });

  it("excludes paused, incomplete, incomplete_expired, and canceled", () => {
    expect(
      countTrials([
        runningTrial({
          id: "paused",
          pause_collection: { behavior: "void" },
        }),
        runningTrial({ id: "inc", status: "incomplete" }),
        runningTrial({ id: "exp", status: "incomplete_expired" }),
        runningTrial({ id: "can", status: "canceled" }),
      ]).onFreeWeekNow
    ).toBe(0);
  });

  it("still counts cancel_at_period_end while status is trialing", () => {
    expect(
      countTrials([
        runningTrial({ id: "cap", cancel_at_period_end: true }),
      ]).onFreeWeekNow
    ).toBe(1);
  });

  it("uses Eastern midnight bounds for started today", () => {
    const { todayStartMs, tomorrowStartMs } = easternBounds(todayKey);
    const justBefore = stripeSub({
      id: "before",
      status: "trialing",
      trial_start: Math.floor(todayStartMs / 1000) - 1,
      trial_end: NOW_UNIX + 86_400,
    });
    const onMidnight = stripeSub({
      id: "on",
      status: "trialing",
      trial_start: Math.floor(todayStartMs / 1000),
      trial_end: NOW_UNIX + 86_400,
    });
    const justBeforeTomorrow = stripeSub({
      id: "end",
      status: "trialing",
      trial_start: Math.floor(tomorrowStartMs / 1000) - 1,
      trial_end: NOW_UNIX + 86_400,
    });
    const atTomorrow = stripeSub({
      id: "after",
      status: "trialing",
      trial_start: Math.floor(tomorrowStartMs / 1000),
      trial_end: NOW_UNIX + 2 * 86_400,
    });
    expect(countTrials([justBefore]).startedToday).toBe(0);
    expect(countTrials([onMidnight]).startedToday).toBe(1);
    expect(countTrials([justBeforeTomorrow]).startedToday).toBe(1);
    expect(countTrials([atTomorrow]).startedToday).toBe(0);
  });

  it("uses Eastern midnight bounds for ends today", () => {
    const { todayStartMs, tomorrowStartMs } = easternBounds(todayKey);
    const laterToday = runningTrial({
      id: "today",
      trial_end: NOW_UNIX + 3600,
    });
    const yesterday = runningTrial({
      id: "yday",
      trial_end: Math.floor(todayStartMs / 1000) - 1,
    });
    const tomorrow = runningTrial({
      id: "tmw",
      trial_end: Math.floor(tomorrowStartMs / 1000),
    });
    expect(countTrials([laterToday]).endsToday).toBe(1);
    expect(countTrials([yesterday]).endsToday).toBe(0);
    expect(countTrials([tomorrow]).endsToday).toBe(0);
  });

  it("includes today in the next 7 days and excludes day 8", () => {
    const { next7EndMs } = easternBounds(todayKey);
    const laterToday = runningTrial({
      id: "today",
      trial_end: NOW_UNIX + 3600,
    });
    const lastIncluded = runningTrial({
      id: "day7",
      trial_end: Math.floor(next7EndMs / 1000) - 1,
    });
    const day8 = runningTrial({
      id: "day8",
      trial_end: Math.floor(next7EndMs / 1000),
    });
    expect(countTrials([laterToday]).endsNext7Days).toBe(1);
    expect(countTrials([lastIncluded]).endsNext7Days).toBe(1);
    expect(countTrials([day8]).endsNext7Days).toBe(0);
  });

  it("uses DST-safe Eastern civil-day windows, not 24-hour multiples", () => {
    const spring = easternBounds("2026-03-08");
    const fall = easternBounds("2026-11-01");
    expect((spring.next7EndMs - spring.todayStartMs) / 3_600_000).toBe(167);
    expect((fall.next7EndMs - fall.todayStartMs) / 3_600_000).toBe(169);
    const dstNow = Math.floor((spring.todayStartMs + 12 * 3_600_000) / 1000);
    const duringSpring = countCurrentFreeTrials({
      stripeSubs: [
        stripeSub({
          id: "dst",
          status: "trialing",
          trial_start: Math.floor(spring.todayStartMs / 1000),
          trial_end: dstNow + 6 * 3600,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      stripeListComplete: true,
      nowUnix: dstNow,
      ...spring,
    });
    expect(duringSpring.startedToday).toBe(1);
    expect(duringSpring.endsToday).toBe(1);
    expect(duringSpring.endsNext7Days).toBe(1);
  });

  it("counts a duplicate Clerk person once", () => {
    const result = countTrials([
      runningTrial({ id: "a", metadata: { userId: "same_person" } }),
      runningTrial({ id: "b", metadata: { userId: "same_person" } }),
    ]);
    expect(result.onFreeWeekNow).toBe(1);
  });

  it("does not drop a live trial that is missing Clerk metadata", () => {
    const noClerk = runningTrial({
      id: "noclerk",
      metadata: {},
    });
    expect(countTrials([noClerk]).onFreeWeekNow).toBe(1);
  });

  it("does not take date or source filters as inputs", () => {
    const src = countCurrentFreeTrials.toString();
    expect(src).not.toMatch(/sourceFilter|sourceFiltered|GrowthDateRange/);
  });

  it("returns Not available for all four cards when the Stripe list is incomplete", () => {
    expect(
      countTrials([runningTrial({ id: "t1" })], { stripeListComplete: false })
    ).toEqual({
      onFreeWeekNow: null,
      startedToday: null,
      endsToday: null,
      endsNext7Days: null,
    });
  });

  it("returns 0, not null, when the complete list has no trials", () => {
    expect(countTrials([])).toEqual({
      onFreeWeekNow: 0,
      startedToday: 0,
      endsToday: 0,
      endsNext7Days: 0,
    });
  });

  it("returns Not available for day-bound cards when Eastern midnight cannot be resolved", () => {
    const result = countTrials([runningTrial({ id: "t1" })], {
      todayStartMs: null,
      tomorrowStartMs: null,
      next7EndMs: null,
    });
    expect(result.onFreeWeekNow).toBe(1);
    expect(result.startedToday).toBeNull();
    expect(result.endsToday).toBeNull();
    expect(result.endsNext7Days).toBeNull();
  });
});

describe("recent activity events", () => {
  const trialStart = NOW_UNIX - 3 * 86_400;
  const trialEnd = NOW_UNIX - 86_400;

  it("creates trial_started from trial_start", () => {
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_trial",
          status: "trialing",
          trial_start: trialStart,
          trial_end: NOW_UNIX + 86_400,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "trial_started",
          timestampUnix: trialStart,
          clerkUserId: "user_sub_trial",
          stableKey: "trial_started:sub_trial",
        }),
      ])
    );
  });

  it("creates became_paid using paidConversionUnix (trial_end for trials)", () => {
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_paid",
          status: "active",
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      paidInvoiceSubIds: new Set(["sub_paid"]),
    });
    const paid = events.find((e) => e.type === "became_paid");
    expect(paid?.timestampUnix).toBe(trialEnd);
    expect(paid?.stableKey).toBe("became_paid:sub_paid");
  });

  it("creates trial_cancelled from cancelledDuringFreeTrial", () => {
    const canceledAt = trialStart + 3600;
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_cancel",
          status: "canceled",
          trial_start: trialStart,
          trial_end: trialEnd,
          canceled_at: canceledAt,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    const cancelled = events.find((e) => e.type === "trial_cancelled");
    expect(cancelled?.timestampUnix).toBe(canceledAt);
    expect(cancelled?.stableKey).toBe("trial_cancelled:sub_cancel");
    expect(events.some((e) => e.type === "membership_ended")).toBe(false);
  });

  it("creates payment_failed from loaded invoices and dedupes by invoice id", () => {
    const sub = stripeSub({
      id: "sub_fail",
      status: "past_due",
      trial_start: trialStart,
      trial_end: trialEnd,
    });
    const events = collectRecentActivityEvents({
      stripeSubs: [sub],
      recognizedPriceIds: RECOGNIZED,
      failedInvoices: [
        {
          invoiceId: "in_1",
          createdUnix: NOW_UNIX - 60,
          subscriptionId: "sub_fail",
        },
        {
          invoiceId: "in_1",
          createdUnix: NOW_UNIX - 30,
          subscriptionId: "sub_fail",
        },
      ],
    });
    const failed = events.filter((e) => e.type === "payment_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.timestampUnix).toBe(NOW_UNIX - 30);
    expect(failed[0]?.stableKey).toBe("payment_failed:in_1");
  });

  it("creates membership_ended from paid terminal end and ignores cancel_at_period_end", () => {
    const endedAt = NOW_UNIX - 120;
    const ended = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_ended",
          status: "canceled",
          trial_start: trialStart,
          trial_end: trialEnd,
          canceled_at: endedAt,
          ended_at: endedAt,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      paidInvoiceSubIds: new Set(["sub_ended"]),
    });
    expect(ended.some((e) => e.type === "membership_ended")).toBe(true);
    const stillActive = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_cap",
          status: "active",
          cancel_at_period_end: true,
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    expect(stillActive.some((e) => e.type === "membership_ended")).toBe(false);
  });

  it("sorts newest first, caps at 25, and keeps multiple event types for one person", () => {
    const subs = Array.from({ length: 30 }, (_, i) =>
      stripeSub({
        id: `sub_${String(i).padStart(2, "0")}`,
        status: "trialing",
        metadata: { userId: "same_person" },
        trial_start: NOW_UNIX - i,
        trial_end: NOW_UNIX + 86_400,
      })
    );
    const events = collectRecentActivityEvents({
      stripeSubs: subs,
      recognizedPriceIds: RECOGNIZED,
    });
    expect(events).toHaveLength(RECENT_ACTIVITY_LIMIT);
    expect(events[0]?.timestampUnix).toBe(NOW_UNIX);
    expect(events[24]?.timestampUnix).toBe(NOW_UNIX - 24);

    const onePerson = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_both",
          status: "canceled",
          trial_start: trialStart,
          trial_end: trialEnd,
          canceled_at: trialStart + 100,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    const types = onePerson.map((e) => e.type);
    expect(types).toContain("trial_started");
    expect(types).toContain("trial_cancelled");
  });

  it("skips events without Clerk userId and does not take date/source filters", () => {
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_noclerk",
          status: "trialing",
          metadata: {},
          trial_start: NOW_UNIX,
          trial_end: NOW_UNIX + 86_400,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    expect(events).toHaveLength(0);
    expect(collectRecentActivityEvents.toString()).not.toMatch(
      /sourceFilter|sourceFiltered|GrowthDateRange/
    );
  });

  it("omits payment failed when invoices are not trustworthy", () => {
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_fail",
          status: "past_due",
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
      failedInvoices: [
        {
          invoiceId: "in_1",
          createdUnix: NOW_UNIX,
          subscriptionId: "sub_fail",
        },
      ],
      includePaymentFailed: false,
    });
    expect(events.some((e) => e.type === "payment_failed")).toBe(false);
  });

  it("leaves Person empty when Clerk emails are missing and maps first touch", () => {
    const events = collectRecentActivityEvents({
      stripeSubs: [
        stripeSub({
          id: "sub_trial",
          status: "trialing",
          trial_start: trialStart,
          trial_end: NOW_UNIX + 86_400,
        }),
      ],
      recognizedPriceIds: RECOGNIZED,
    });
    const attached = attachRecentActivityDetails({
      events,
      emailsByClerkId: new Map(),
      attributionsByClerkId: new Map([
        ["user_sub_trial", { source_normalized: "meta" }],
      ]),
    });
    expect(attached[0]?.personEmail).toBeNull();
    expect(attached[0]?.firstTouchLabel).toBe("Meta ads");
  });

  it("formats Today / Yesterday / calendar day in Eastern Time", () => {
    const todayUnix = Math.floor(Date.parse("2026-09-09T12:14:00.000Z") / 1000);
    expect(formatRecentActivityWhen(todayUnix, "2026-09-09")).toBe("Today, 8:14 AM");
    const yesterdayUnix = Math.floor(Date.parse("2026-09-08T22:32:00.000Z") / 1000);
    expect(formatRecentActivityWhen(yesterdayUnix, "2026-09-09")).toBe(
      "Yesterday, 6:32 PM"
    );
    const olderUnix = Math.floor(Date.parse("2026-09-08T18:05:00.000Z") / 1000);
    expect(formatRecentActivityWhen(olderUnix, "2026-09-10")).toBe("Sep 8, 2:05 PM");
  });
});

describe("human first-touch labels", () => {
  it("covers the Brooke-facing first-touch cases without inventing Meta platforms", () => {
    expect(humanFirstTouchLabel(null)).toBe("Unknown");
    expect(humanFirstTouchLabel({ source_normalized: "direct" })).toBe("Direct");
    expect(
      humanFirstTouchLabel({ source_normalized: "meta", is_paid_acquisition: true, utm_source: "instagram" })
    ).toBe("Meta ads");
    expect(
      humanFirstTouchLabel({ source_normalized: "google", is_paid_acquisition: true })
    ).toBe("Google ads");
    expect(
      humanFirstTouchLabel({ source_normalized: "google", is_paid_acquisition: false })
    ).toBe("Google search");
    expect(
      humanFirstTouchLabel({ source_normalized: "referral", source_detail: "coach" })
    ).toBe("Coach referral");
    expect(
      humanFirstTouchLabel({
        source_normalized: "referral",
        referrer_host: "www.example.com",
      })
    ).toBe("Website referral · example.com");
    expect(humanFirstTouchLabel({ source_normalized: "referral" })).toBe(
      "Referral · unknown site"
    );
    expect(
      humanFirstTouchLabel({
        source_normalized: "organic_social",
        utm_source: "instagram",
      })
    ).toBe("Instagram");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "ig" })
    ).toBe("Instagram");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "facebook" })
    ).toBe("Facebook");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "fb" })
    ).toBe("Facebook");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "tiktok" })
    ).toBe("TikTok");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "x" })
    ).toBe("X");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", utm_source: "twitter" })
    ).toBe("X");
    expect(
      humanFirstTouchLabel({
        source_normalized: "organic_social",
        referrer_host: "m.facebook.com",
      })
    ).toBe("Facebook");
    expect(
      humanFirstTouchLabel({
        source_normalized: "organic_social",
        referrer_host: "www.instagram.com",
      })
    ).toBe("Instagram");
    expect(
      humanFirstTouchLabel({
        source_normalized: "organic_social",
        referrer_host: "vm.tiktok.com",
      })
    ).toBe("TikTok");
    expect(
      humanFirstTouchLabel({ source_normalized: "organic_social", referrer_host: "t.co" })
    ).toBe("X");
    expect(humanFirstTouchLabel({ source_normalized: "organic_social" })).toBe(
      "Organic social"
    );
    expect(
      humanFirstTouchLabel({
        source_normalized: "meta",
        is_paid_acquisition: true,
        utm_source: "facebook",
        referrer_host: "instagram.com",
      })
    ).toBe("Meta ads");
  });
});

describe("cost per trial", () => {
  it("uses trial_start paid-acquisition people and never Infinity", () => {
    expect(blendedCostPerTrialCents(10000, 2)).toBe(5000);
    expect(blendedCostPerTrialCents(10000, 0)).toBeNull();
    expect(blendedCostPerTrialCents(null, 2)).toBeNull();
    expect(formatCostPerTrialDisplay({
      cents: 5000,
      spendStatus: "empty",
      paidAdTrialsStarted: 0,
    })).toBe(UNKNOWN_METRIC);
    expect(formatCostPerTrialDisplay({
      cents: 5000,
      spendStatus: "entered",
      paidAdTrialsStarted: 0,
    })).toBe(UNKNOWN_METRIC);
    expect(formatCostPerTrialDisplay({
      cents: 5000,
      spendStatus: "unavailable",
      paidAdTrialsStarted: 2,
    })).toBe(NOT_AVAILABLE);
    expect(formatCostPerTrialDisplay({
      cents: 5000,
      spendStatus: "entered",
      paidAdTrialsStarted: 2,
    })).toBe("$50.00");

    const count = countDistinctPaidAdTrialsStarted({
      trialClerkIds: ["u1", "u1", "u2", "u3", "u4"],
      attributions: [
        {
          clerk_user_id: "u1",
          visitor_id: "v1",
          source_normalized: "meta",
          is_paid_acquisition: true,
          source_detail: null,
          referrer_host: null,
          utm_source: "facebook",
          utm_campaign: "spring",
          utm_content: "ad1",
        },
        {
          clerk_user_id: "u2",
          visitor_id: "v2",
          source_normalized: "google",
          is_paid_acquisition: true,
          source_detail: null,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: null,
        },
        {
          clerk_user_id: "u3",
          visitor_id: "v3",
          source_normalized: "google",
          is_paid_acquisition: false,
          source_detail: null,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: null,
          utm_content: null,
        },
        {
          clerk_user_id: "u4",
          visitor_id: "v4",
          source_normalized: "organic_social",
          is_paid_acquisition: false,
          source_detail: null,
          referrer_host: null,
          utm_source: "instagram",
          utm_campaign: "organic",
          utm_content: "bio",
        },
      ],
      sourceFilter: "all",
    });
    expect(count).toBe(2);
  });

  it("keeps CPS formula unchanged while adding CPT on the snapshot", () => {
    const result = computeGrowthSnapshot({
      stripeSubs: [stripeSub({ id: "paid", status: "active" })],
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs: 0,
      endMs: NOW.getTime() + 86_400_000,
      accountsCreated: null,
      stripeRevenueCents: 0,
      stripeListComplete: true,
      appleQueryComplete: true,
      advertisingSpend: 9900,
      newPaidAttributedToAds: 2,
      paidAdTrialsStarted: 3,
    });
    expect(result.period.costPerPaid).toBe(4950);
    expect(result.period.costPerTrial).toBe(3300);
    expect(result.period.paidAdTrialsStarted).toBe(3);
  });
});

describe("google ads vs search and website referral grains", () => {
  it("splits Google ads from Google search and website referral hosts", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v_ads",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
        {
          event_type: "page_viewed",
          visitor_id: "v_search",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: false,
          referrer_host: "www.google.com",
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
        {
          event_type: "page_viewed",
          visitor_id: "v_site",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "referral",
          is_paid_acquisition: false,
          referrer_host: "partner.example.org",
          utm_source: null,
          utm_campaign: null,
          utm_content: null,
          clerk_user_id: null,
        },
      ],
      attributions: [
        {
          clerk_user_id: "u_ads",
          visitor_id: "v_ads",
          source_normalized: "google",
          is_paid_acquisition: true,
          source_detail: null,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
        },
        {
          clerk_user_id: "u_search",
          visitor_id: "v_search",
          source_normalized: "google",
          is_paid_acquisition: false,
          source_detail: null,
          referrer_host: "www.google.com",
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
        },
        {
          clerk_user_id: "u_site",
          visitor_id: "v_site",
          source_normalized: "referral",
          is_paid_acquisition: false,
          source_detail: null,
          referrer_host: "partner.example.org",
          utm_source: null,
          utm_campaign: null,
          utm_content: null,
        },
      ],
      trialClerkIds: ["u_ads", "u_search", "u_site"],
      activatedClerkIds: [],
      paidConversionClerkIds: ["u_ads"],
      adSpend: [],
      sourceFilter: "all",
    });
    expect(rows.find((r) => r.firstTouchLabel === "Google ads")?.trialsStarted).toBe(1);
    expect(rows.find((r) => r.firstTouchLabel === "Google search")?.trialsStarted).toBe(1);
    expect(
      rows.find((r) => r.firstTouchLabel === "Website referral · partner.example.org")
        ?.visitors
    ).toBe(1);
  });

  it("keeps missing Google ads spend null and does not give it to Google search", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v_ads",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
        {
          event_type: "page_viewed",
          visitor_id: "v_search",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: false,
          referrer_host: "www.google.com",
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
      ],
      attributions: [],
      trialClerkIds: ["u_ads"],
      activatedClerkIds: [],
      paidConversionClerkIds: ["u_ads"],
      adSpend: [
        { source_normalized: "google", utm_campaign: "brand", amount_cents: 8000 },
      ],
      sourceFilter: "all",
    });
    const ads = rows.find((row) => row.firstTouchLabel === "Google ads" && row.utmContent === "");
    const search = rows.find((row) => row.firstTouchLabel === "Google search");
    expect(ads?.advertisingSpendCents).toBe(8000);
    expect(search?.advertisingSpendCents).toBeNull();
    expect(search?.costPerPaidCents).toBeNull();

    const missing = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v_ads",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
      ],
      attributions: [],
      trialClerkIds: [],
      activatedClerkIds: [],
      paidConversionClerkIds: [],
      adSpend: [],
      sourceFilter: "all",
    });
    expect(
      missing.find((row) => row.firstTouchLabel === "Google ads")?.advertisingSpendCents
    ).toBeNull();

    const explicitZero = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v_ads",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
      ],
      attributions: [],
      trialClerkIds: [],
      activatedClerkIds: [],
      paidConversionClerkIds: [],
      adSpend: [{ source_normalized: "google", utm_campaign: "brand", amount_cents: 0 }],
      sourceFilter: "all",
    });
    expect(
      explicitZero.find((row) => row.firstTouchLabel === "Google ads")?.advertisingSpendCents
    ).toBe(0);

    const truncated = aggregateTrafficSourceRows({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v_ads",
          occurred_at: "2026-09-01T00:00:00.000Z",
          source_normalized: "google",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
          clerk_user_id: null,
        },
      ],
      attributions: [
        {
          clerk_user_id: "u_ads",
          visitor_id: "v_ads",
          source_normalized: "google",
          is_paid_acquisition: true,
          source_detail: null,
          referrer_host: null,
          utm_source: "google",
          utm_campaign: "brand",
          utm_content: "",
        },
      ],
      trialClerkIds: ["u_ads"],
      activatedClerkIds: [],
      paidConversionClerkIds: ["u_ads"],
      adSpend: [{ source_normalized: "google", utm_campaign: "brand", amount_cents: 8000 }],
      sourceFilter: "all",
      paidReadable: false,
    });
    const hiddenPaid = truncated.find((row) => row.firstTouchLabel === "Google ads");
    expect(hiddenPaid?.visitors).toBe(1);
    expect(hiddenPaid?.trialsStarted).toBe(1);
    expect(hiddenPaid?.paidConversions).toBeNull();
    expect(hiddenPaid?.advertisingSpendCents).toBe(8000);
    expect(hiddenPaid?.costPerPaidCents).toBeNull();
  });
});

describe("trial onboarding funnel", () => {
  const SETUP_MS = Date.parse("2026-09-02T12:00:00.000Z");

  function reply(partial: {
    clerkUserId: string;
    receivedAtMs: number;
    rawBody: string;
  }) {
    return partial;
  }

  it("counts one Clerk with two Stripe trial subscriptions as one Trial started person", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const subs = [
      stripeSub({
        id: "first_trial",
        status: "canceled",
        trial_start: trialStart,
        trial_end: trialEnd,
        canceled_at: trialEnd - 86_400,
        metadata: { userId: "user_same" },
      }),
      stripeSub({
        id: "subscribe_again",
        status: "trialing",
        trial_start: trialStart + 86_400,
        trial_end: trialEnd + 86_400,
        metadata: { userId: "user_same" },
      }),
    ];
    const result = snapshot({ stripeSubs: subs });
    expect(result.period.freeTrialsStarted).toBe(2);
    const trialClerkIds = subs.map((sub) => clerkUserIdFromStripeSub(sub));
    const trialStarted = uniqueTrialClerkIds(trialClerkIds).size;
    const identityCompleted = uniqueClerksWithIdentityV1([
      { clerk_user_id: "user_same", version_number: 1 },
    ]).size;
    const funnel = computeTrialOnboardingFunnel({
      trialStarted,
      identityCompleted,
      goalCompleted: 0,
      setupCompleted: 0,
      firstMeaningfulReply: 0,
    });
    expect(funnel.trialStarted).toBe(1);
    expect(funnel.trialStarted).not.toBe(result.period.freeTrialsStarted);
    expect(funnel.identityCompleted).toBe(1);
    expect(funnel.conversions[0]).toBe(1);
    expect(funnel.conversions[0]).toBe(conversionRate(1, 1));
  });

  it("does not put a Stripe trial without Clerk userId into the people funnel", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const subs = [
      stripeSub({
        id: "with_clerk",
        status: "trialing",
        trial_start: trialStart,
        trial_end: trialEnd,
        metadata: { userId: "user_known" },
      }),
      stripeSub({
        id: "missing_clerk",
        status: "trialing",
        trial_start: trialStart,
        trial_end: trialEnd,
        metadata: {},
      }),
    ];
    const result = snapshot({ stripeSubs: subs });
    expect(result.period.freeTrialsStarted).toBe(2);
    const trialClerkIds = subs.map((sub) => clerkUserIdFromStripeSub(sub));
    expect(trialClerkIds).toEqual(["user_known", null]);
    const trialStarted = uniqueTrialClerkIds(trialClerkIds).size;
    const funnel = computeTrialOnboardingFunnel({
      trialStarted,
      identityCompleted: 0,
      goalCompleted: 0,
      setupCompleted: 0,
      firstMeaningfulReply: 0,
    });
    expect(funnel.trialStarted).toBe(1);
    expect(result.period.freeTrialsStarted).toBe(2);
    expect(result.period.funnelConversions).toHaveLength(4);
  });

  it("counts identity v1 once and ignores later versions", () => {
    expect(
      uniqueClerksWithIdentityV1([
        { clerk_user_id: "u1", version_number: 1 },
      ]).size
    ).toBe(1);
    expect(
      uniqueClerksWithIdentityV1([
        { clerk_user_id: "u2", version_number: 2 },
      ]).size
    ).toBe(0);
    expect(
      uniqueClerksWithIdentityV1([
        { clerk_user_id: "u1", version_number: 1 },
        { clerk_user_id: "u1", version_number: 2 },
        { clerk_user_id: "u1", version_number: 3 },
      ])
    ).toEqual(new Set(["u1"]));
  });

  it("counts onboarding_v2 goals once and ignores later sources", () => {
    expect(ONBOARDING_V2_COMMITMENT_SOURCE).toBe("onboarding_v2");
    expect(
      uniqueClerksWithOnboardingGoal([
        { clerk_user_id: "u1", source: "onboarding_v2" },
      ]).size
    ).toBe(1);
    expect(
      uniqueClerksWithOnboardingGoal([
        { clerk_user_id: "u1", source: "sms_inbound" },
        { clerk_user_id: "u2", source: "sms_manual" },
        { clerk_user_id: "u3", source: "commitment_replace" },
      ]).size
    ).toBe(0);
    expect(
      uniqueClerksWithOnboardingGoal([
        { clerk_user_id: "u1", source: "onboarding_v2" },
        { clerk_user_id: "u1", source: "onboarding_v2" },
        { clerk_user_id: "u1", source: "sms_inbound" },
      ])
    ).toEqual(new Set(["u1"]));
  });

  it("counts setup only when identity_intake_completed_at is present", () => {
    const byClerk = setupCompletedAtMsByClerk([
      { clerk_user_id: "u1", identity_intake_completed_at: "2026-09-02T12:00:00.000Z" },
      { clerk_user_id: "u2", identity_intake_completed_at: null },
      { clerk_user_id: "u3", identity_intake_completed_at: "" },
    ]);
    expect(byClerk.has("u1")).toBe(true);
    expect(byClerk.has("u2")).toBe(false);
    expect(byClerk.has("u3")).toBe(false);
    expect(byClerk.size).toBe(1);
  });

  it("counts first meaningful replies after setup and ignores compliance turns", () => {
    const setup = new Map([["u1", SETUP_MS]]);
    const count = (inbounds: Array<{ clerkUserId: string; receivedAtMs: number; rawBody: string }>) =>
      uniqueClerksWithFirstMeaningfulReply({
        setupCompletedAtMsByClerk: setup,
        inbounds,
        isComplianceOrOptOut: isLikelySmsComplianceOrOptOutTurn,
      }).size;

    expect(
      count([reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 1000, rawBody: "I did it" })])
    ).toBe(1);
    expect(
      count([reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS - 1000, rawBody: "I did it" })])
    ).toBe(0);
    expect(
      count([reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 1000, rawBody: "STOP" })])
    ).toBe(0);
    expect(
      count([reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 1000, rawBody: "HELP" })])
    ).toBe(0);
    expect(
      count([
        reply({
          clerkUserId: "u1",
          receivedAtMs: SETUP_MS + 1000,
          rawBody: "stop texting me",
        }),
      ])
    ).toBe(0);
    expect(
      count([reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 1000, rawBody: "ok" })])
    ).toBe(1);
    expect(
      count([
        reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 1000, rawBody: "thanks" }),
        reply({ clerkUserId: "u1", receivedAtMs: SETUP_MS + 2000, rawBody: "yes" }),
      ])
    ).toBe(1);
  });

  it("marks a missing stage unavailable instead of zero", () => {
    const funnel = computeTrialOnboardingFunnel({
      trialStarted: 4,
      identityCompleted: 3,
      goalCompleted: null,
      setupCompleted: 2,
      firstMeaningfulReply: null,
    });
    expect(funnel.goalCompleted).toBeNull();
    expect(funnel.firstMeaningfulReply).toBeNull();
    expect(funnel.goalCompleted).not.toBe(0);
    expect(funnel.firstMeaningfulReply).not.toBe(0);
    expect(funnel.conversions[1]).toBeNull();
    expect(funnel.conversions[3]).toBeNull();
    expect(emptyUnknownTrialOnboardingFunnel().identityCompleted).toBeNull();
  });

  it("uses from-prior conversionRate without a second percentage system", () => {
    const funnel = computeTrialOnboardingFunnel({
      trialStarted: 10,
      identityCompleted: 5,
      goalCompleted: 4,
      setupCompleted: 2,
      firstMeaningfulReply: 1,
    });
    expect(funnel.conversions[0]).toBe(conversionRate(5, 10));
    expect(funnel.conversions[1]).toBe(conversionRate(4, 5));
    expect(funnel.conversions[2]).toBe(conversionRate(2, 4));
    expect(funnel.conversions[3]).toBe(conversionRate(1, 2));
  });

  it("does not change computeGrowthSnapshot acquisition funnel metrics", () => {
    const trialEnd = NOW_UNIX - 2 * 86_400;
    const trialStart = trialEnd - 7 * 86_400;
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "converted",
          status: "active",
          trial_start: trialStart,
          trial_end: trialEnd,
        }),
      ],
      accountsCreated: 2,
      paidInvoiceSubIds: ["converted"],
    });
    expect(result.period.freeTrialsStarted).toBe(1);
    expect(result.period.trialsConvertedToPaid).toBe(1);
    expect(result.period.funnelConversions[3]).toBeNull();
    expect(result.period.funnelConversions).toHaveLength(4);
    expect(result).not.toHaveProperty("trialOnboardingFunnel");
    expect("trialOnboardingFunnel" in result.period).toBe(false);
  });

  it("excludes Apple-only members without Stripe trial_start from Trial started", () => {
    const result = snapshot({
      appleGranting: [appleGranting({ clerk_user_id: "apple_only" })],
      stripeSubs: [],
    });
    expect(result.period.freeTrialsStarted).toBe(0);
    const funnel = computeTrialOnboardingFunnel({
      trialStarted: uniqueTrialClerkIds([]).size,
      identityCompleted: 0,
      goalCompleted: 0,
      setupCompleted: 0,
      firstMeaningfulReply: 0,
    });
    expect(funnel.trialStarted).toBe(0);
  });

  it("reuses the existing source-filtered trial Clerk IDs as distinct people", () => {
    const loader = readFileSync(
      join(process.cwd(), "src/lib/admin-subscriber-growth.ts"),
      "utf8"
    );
    expect(loader).not.toContain("trialStarted: snapshot.period.freeTrialsStarted");
    expect(loader).toContain("uniqueTrialClerkIds(args.trialClerkIds)");
    const fn = loader.slice(
      loader.indexOf("async function loadTrialOnboardingFunnel"),
      loader.indexOf("export async function loadSubscriberGrowthDashboard")
    );
    expect(fn).toContain("trialClerkIds");
    expect(fn).not.toContain("freeTrialsStarted");
    expect(fn).not.toContain("attributionMatchesDashboardSource");
    expect(fn).not.toContain("sourceFilteredSubs");
    expect(fn).not.toContain("loadMarketingAttribution");
    const snapshotFn = readFileSync(
      join(process.cwd(), "src/lib/admin-subscriber-growth-pure.ts"),
      "utf8"
    );
    expect(
      snapshotFn.slice(snapshotFn.indexOf("export function computeGrowthSnapshot"))
    ).not.toContain("computeTrialOnboardingFunnel(");
  });
});

describe("visitor cohort acquisition table", () => {
  const todayKey = "2026-09-24";
  const today = visitorCohortWindowUtcMs("today", todayKey)!;
  const last3 = visitorCohortWindowUtcMs("last_3", todayKey)!;
  const last7 = visitorCohortWindowUtcMs("last_7", todayKey)!;
  const last30 = visitorCohortWindowUtcMs("last_30", todayKey)!;

  function iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  function pageView(
    visitorId: string,
    atMs: number,
    source: string | null = "direct"
  ): MarketingEventRow {
    return {
      event_type: "page_viewed",
      visitor_id: visitorId,
      occurred_at: iso(atMs),
      source_normalized: source,
      is_paid_acquisition: false,
      referrer_host: null,
      utm_source: null,
      utm_campaign: null,
      utm_content: null,
      clerk_user_id: null,
    };
  }

  function cta(visitorId: string, atMs: number): MarketingEventRow {
    return { ...pageView(visitorId, atMs), event_type: "trial_cta_clicked" };
  }

  function attr(visitorId: string, clerkId: string): MarketingAttributionRow {
    return {
      clerk_user_id: clerkId,
      visitor_id: visitorId,
      source_normalized: "meta",
      is_paid_acquisition: true,
      source_detail: null,
      referrer_host: null,
      utm_source: "facebook",
      utm_campaign: null,
      utm_content: null,
    };
  }

  function trialSub(
    id: string,
    userId: string | null,
    trialStart: number | null,
    status = "trialing"
  ): GrowthStripeSubscription {
    return stripeSub({
      id,
      status,
      trial_start: trialStart,
      metadata: userId ? { userId } : {},
    });
  }

  function table(partial: {
    events?: MarketingEventRow[];
    attributions?: MarketingAttributionRow[];
    stripeSubs?: GrowthStripeSubscription[];
    onboarded?: Record<string, string | null>;
    sourceFilter?: "all" | "direct" | "meta_ads" | "google" | "organic_social" | "referral";
    marketingEventsComplete?: boolean;
    stripeListComplete?: boolean;
    attributionComplete?: boolean;
    onboardingComplete?: boolean;
  }) {
    return computeVisitorCohortTable({
      events: partial.events ?? [],
      attributions: partial.attributions ?? [],
      stripeSubs: partial.stripeSubs ?? [],
      onboardingCompletedAtByClerkId: new Map(Object.entries(partial.onboarded ?? {})),
      sourceFilter: partial.sourceFilter ?? "all",
      todayDateKey: todayKey,
      marketingEventsComplete: partial.marketingEventsComplete ?? true,
      stripeListComplete: partial.stripeListComplete ?? true,
      attributionComplete: partial.attributionComplete ?? true,
      onboardingComplete: partial.onboardingComplete ?? true,
    });
  }

  function row(span: "today" | "last_3" | "last_7" | "last_30", result: ReturnType<typeof table>) {
    const found = result.rows.find((item) => item.span === span);
    if (!found) throw new Error(span);
    return found;
  }

  it("puts a first page view inside Today into that cohort only once", () => {
    const result = table({
      events: [
        pageView("v1", today.startMs),
        pageView("v1", today.startMs + 60_000),
      ],
    });
    expect(row("today", result).visitors).toBe(1);
    expect(row("last_3", result).visitors).toBe(1);
    expect(row("last_7", result).visitors).toBe(1);
    expect(row("last_30", result).visitors).toBe(1);
  });

  it("does not create a second visitor for a later page view", () => {
    const result = table({
      events: [
        pageView("v1", last3.startMs),
        pageView("v1", today.startMs),
      ],
    });
    expect(row("today", result).visitors).toBe(0);
    expect(row("last_3", result).visitors).toBe(1);
  });

  it("counts two CTA clicks once, including a click after the cohort window", () => {
    const result = table({
      events: [
        pageView("v1", last3.startMs),
        cta("v1", last3.startMs + 1000),
        cta("v1", today.startMs + 86_400_000),
      ],
    });
    expect(row("last_3", result).clickedTrial.count).toBe(1);
    expect(row("today", result).clickedTrial.count).toBe(0);
  });

  it("counts an account, trial, and onboarding that happen after the cohort window", () => {
    const later = today.endMs - 1000;
    const result = table({
      events: [pageView("v1", last30.startMs), cta("v1", later)],
      attributions: [attr("v1", "user_1")],
      stripeSubs: [trialSub("sub_1", "user_1", Math.floor(later / 1000))],
      onboarded: { user_1: iso(later) },
    });
    const cohort = row("last_30", result);
    expect(cohort.visitors).toBe(1);
    expect(row("today", result).visitors).toBe(0);
    expect(cohort.clickedTrial.count).toBe(1);
    expect(cohort.createdAccount.count).toBe(1);
    expect(cohort.startedFreeTrial.count).toBe(1);
    expect(cohort.finishedOnboarding.count).toBe(1);
  });

  it("counts one visitor once when several Clerk users and subscriptions are linked", () => {
    const result = table({
      events: [pageView("v1", today.startMs), cta("v1", today.startMs)],
      attributions: [attr("v1", "user_a"), attr("v1", "user_b")],
      stripeSubs: [
        trialSub("sub_a", "user_a", 1_700_000_000, "canceled"),
        trialSub("sub_a2", "user_a", 1_700_000_100, "active"),
        trialSub("sub_b", "user_b", null, "active"),
      ],
      onboarded: { user_b: "2026-09-24T18:00:00.000Z" },
    });
    const todayRow = row("today", result);
    expect(todayRow.createdAccount.count).toBe(1);
    expect(todayRow.startedFreeTrial.count).toBe(1);
    expect(todayRow.finishedOnboarding.count).toBe(1);
  });

  it("keeps a canceled or ended subscription in Trial when trial_start is set", () => {
    const result = table({
      events: [pageView("v1", today.startMs)],
      attributions: [attr("v1", "user_1")],
      stripeSubs: [trialSub("sub_ended", "user_1", 1_700_000_000, "canceled")],
    });
    expect(row("today", result).startedFreeTrial.count).toBe(1);
  });

  it("does not count a subscription without trial_start", () => {
    const result = table({
      events: [pageView("v1", today.startMs)],
      attributions: [attr("v1", "user_1")],
      stripeSubs: [trialSub("sub_paid", "user_1", null, "active")],
    });
    expect(row("today", result).startedFreeTrial.count).toBe(0);
  });

  it("does not count an Apple-only person as a Stripe trial", () => {
    const result = table({
      events: [pageView("v1", today.startMs)],
      attributions: [attr("v1", "user_apple")],
      stripeSubs: [],
    });
    expect(row("today", result).createdAccount.count).toBe(1);
    expect(row("today", result).startedFreeTrial.count).toBe(0);
  });

  it("keeps the earliest page-view source and does not follow later Meta attribution", () => {
    const events = [
      pageView("v_direct", last7.startMs, "direct"),
      pageView("v_direct", today.startMs, "meta"),
      pageView("v_meta", today.startMs, "meta"),
    ];
    const attributions = [attr("v_direct", "user_direct")];
    const all = table({ events, attributions, sourceFilter: "all" });
    const direct = table({ events, attributions, sourceFilter: "direct" });
    const meta = table({ events, attributions, sourceFilter: "meta_ads" });
    expect(row("last_7", all).visitors).toBe(2);
    expect(row("last_7", direct).visitors).toBe(1);
    expect(row("last_7", direct).createdAccount.count).toBe(1);
    expect(row("today", meta).visitors).toBe(1);
    expect(row("last_7", meta).createdAccount.count).toBe(0);
  });

  it("uses Eastern midnights for today, 3, 7, and 30 day edges", () => {
    const result = table({
      events: [
        pageView("today_edge", today.startMs),
        pageView("before_today", today.startMs - 1),
        pageView("last3_edge", last3.startMs),
        pageView("before_last3", last3.startMs - 1),
        pageView("last7_edge", last7.startMs),
        pageView("before_last7", last7.startMs - 1),
        pageView("last30_edge", last30.startMs),
        pageView("before_last30", last30.startMs - 1),
      ],
    });
    expect(row("today", result).visitors).toBe(1);
    expect(row("last_3", result).visitors).toBe(3);
    expect(row("last_7", result).visitors).toBe(5);
    expect(row("last_30", result).visitors).toBe(7);
  });

  it("leaves a visitor without attribution in Visitors and CTA only", () => {
    const result = table({
      events: [pageView("v1", today.startMs), cta("v1", today.startMs + 5)],
      stripeSubs: [trialSub("sub_orphan", null, 1_700_000_000)],
      onboarded: { user_missing: "2026-09-24T18:00:00.000Z" },
    });
    const todayRow = row("today", result);
    expect(todayRow.visitors).toBe(1);
    expect(todayRow.clickedTrial.count).toBe(1);
    expect(todayRow.createdAccount.count).toBe(0);
    expect(todayRow.startedFreeTrial.count).toBe(0);
    expect(todayRow.finishedOnboarding.count).toBe(0);
  });

  it("does not attach a trial when Stripe metadata has no userId", () => {
    const result = table({
      events: [pageView("v1", today.startMs)],
      attributions: [attr("v1", "user_1")],
      stripeSubs: [trialSub("sub_nometa", null, 1_700_000_000)],
    });
    expect(row("today", result).startedFreeTrial.count).toBe(0);
  });

  it("shows em dashes when the marketing event load is incomplete", () => {
    const result = table({
      events: [pageView("v1", today.startMs)],
      marketingEventsComplete: false,
    });
    for (const item of result.rows) {
      expect(item.visitors).toBeNull();
      expect(item.clickedTrial.count).toBeNull();
      expect(item.createdAccount.count).toBeNull();
      expect(item.startedFreeTrial.count).toBeNull();
      expect(item.finishedOnboarding.count).toBeNull();
    }
  });

  it("shows Trial as unavailable when the Stripe list is incomplete", () => {
    const result = table({
      events: [pageView("v1", today.startMs), cta("v1", today.startMs)],
      attributions: [attr("v1", "user_1")],
      stripeSubs: [trialSub("sub_1", "user_1", 1_700_000_000)],
      onboarded: { user_1: "2026-09-24T18:00:00.000Z" },
      stripeListComplete: false,
    });
    const todayRow = row("today", result);
    expect(todayRow.visitors).toBe(1);
    expect(todayRow.clickedTrial.count).toBe(1);
    expect(todayRow.createdAccount.count).toBe(1);
    expect(todayRow.startedFreeTrial.count).toBeNull();
    expect(todayRow.finishedOnboarding.count).toBe(1);
  });

  it("returns more than 1,000 paged attribution rows and flags a full final page as incomplete", () => {
    const pageSize = 1000;
    const first = Array.from({ length: pageSize }, (_, i) => i);
    const second = [pageSize];
    const complete = assemblePagedRows({
      batches: [first, second],
      pageSize,
      maxPages: 50,
    });
    expect(complete.rows).toHaveLength(1001);
    expect(complete.complete).toBe(true);
    expect(complete.rows[1000]).toBe(1000);

    const fullPages = Array.from({ length: 50 }, () => first);
    const capped = assemblePagedRows({
      batches: fullPages,
      pageSize,
      maxPages: 50,
    });
    expect(capped.rows).toHaveLength(50_000);
    expect(capped.complete).toBe(false);
  });
});

describe("stripe-first acquisition reporting", () => {
  function checkoutEvent(partial: Partial<MarketingEventRow>): MarketingEventRow {
    return {
      event_type: "checkout_opened",
      visitor_id: "visitor_1",
      occurred_at: "2026-10-14T15:00:00.000Z",
      source_normalized: "meta",
      is_paid_acquisition: true,
      referrer_host: null,
      utm_source: "facebook",
      utm_campaign: "fall",
      utm_content: "ad1",
      clerk_user_id: null,
      checkout_session_id: "cs_public",
      checkout_funnel: "stripe_first",
      ...partial,
    };
  }

  it("counts one Checkout Session once and keeps Clerk-first separate from Stripe-first", () => {
    const parsed = checkoutOpenFields({
      checkout_session_id: "cs_marked",
      funnel: "stripe_first",
    });
    expect(parsed.checkout_funnel).toBe("stripe_first");
    expect(checkoutOpenFields({ checkout_session_id: "cs_old" }).checkout_funnel).toBeNull();
    expect(checkoutOpenFields({ summittCanary: "owner", funnel: "stripe_first" }).checkout_funnel).toBe(
      "owner_canary"
    );

    const summary = summarizeCheckoutOpens([
      checkoutEvent({ checkout_session_id: "cs_new", checkout_funnel: "stripe_first" }),
      checkoutEvent({ checkout_session_id: "cs_new", checkout_funnel: "stripe_first" }),
      checkoutEvent({ checkout_session_id: "cs_old", checkout_funnel: null }),
      checkoutEvent({ checkout_session_id: "cs_canary", checkout_funnel: "owner_canary" }),
      checkoutEvent({ checkout_session_id: null, checkout_funnel: "stripe_first" }),
    ]);
    expect(summary).toEqual({ sessions: 2, stripeFirst: 1, clerkFirst: 1 });
  });

  it("does not count a checkout session or a Clerk account as a free trial", () => {
    const result = computeGrowthSnapshot({
      stripeSubs: [],
      appleGranting: [],
      appleCancelRequestedStillActive: [],
      recognizedPriceIds: RECOGNIZED,
      nowUnix: NOW_UNIX,
      startMs: 0,
      endMs: NOW.getTime() + 86_400_000,
      accountsCreated: 6,
      stripeRevenueCents: 0,
      stripeListComplete: true,
      appleQueryComplete: true,
      uniqueVisitors: 10,
      freeTrialButtonClicks: 5,
      checkoutSessionsCreated: 4,
      stripeFirstCheckoutSessions: 3,
      clerkFirstCheckoutSessions: 1,
    });
    expect(result.period.accountsCreated).toBe(6);
    expect(result.period.checkoutSessionsCreated).toBe(4);
    expect(result.period.freeTrialsStarted).toBe(0);
    expect(result.period.trialsConvertedToPaid).toBe(0);
    expect(result.period.funnelConversions[0]).toBe(conversionRate(5, 10));
    expect(result.period.funnelConversions[1]).toBe(conversionRate(4, 5));
    expect(result.period.funnelConversions[2]).toBe(0);
    expect(result.period.funnelConversions[3]).toBeNull();
  });

  it("counts monthly and annual trials and leaves the owner canary out", () => {
    const trialStart = NOW_UNIX - 3_600;
    const result = snapshot({
      stripeSubs: [
        stripeSub({
          id: "monthly",
          status: "trialing",
          trial_start: trialStart,
          metadata: {
            userId: "user_monthly",
            plan: "monthly",
            summittCheckoutFlow: "stripe_first",
          },
        }),
        stripeSub({
          id: "annual",
          status: "trialing",
          trial_start: trialStart,
          metadata: {
            userId: "user_annual",
            plan: "annual",
            summittCheckoutFlow: "stripe_first",
          },
          items: {
            data: [
              {
                price: {
                  id: "price_annual_current",
                  unit_amount: 19900,
                  recurring: { interval: "year" },
                },
              },
            ],
          },
        }),
        stripeSub({
          id: "canary",
          status: "trialing",
          trial_start: trialStart,
          metadata: {
            userId: "user_owner",
            plan: "monthly",
            summittCanary: "owner",
            summittCheckoutFlow: "stripe_first",
          },
        }),
        stripeSub({
          id: "legacy",
          status: "trialing",
          trial_start: trialStart,
          metadata: { userId: "user_legacy", plan: "monthly" },
        }),
      ],
    });
    expect(result.period.freeTrialsStarted).toBe(3);
    expect(result.period.stripeFirstTrialsStarted).toBe(2);
    expect(result.period.freeTrialsStarted).not.toBe(4);
  });

  it("does not assign a checkout with no stored source to Direct", () => {
    const rows = aggregateTrafficSourceRows({
      events: [
        checkoutEvent({
          checkout_session_id: "cs_meta",
          source_normalized: "meta",
        }),
        checkoutEvent({
          checkout_session_id: "cs_meta",
          source_normalized: "google",
        }),
        checkoutEvent({
          checkout_session_id: "cs_unknown",
          source_normalized: null,
          visitor_id: null,
        }),
        {
          event_type: "trial_cta_clicked",
          visitor_id: "visitor_1",
          occurred_at: "2026-10-14T14:00:00.000Z",
          source_normalized: "meta",
          is_paid_acquisition: true,
          referrer_host: null,
          utm_source: "facebook",
          utm_campaign: "fall",
          utm_content: "ad1",
          clerk_user_id: null,
        },
      ],
      attributions: [],
      trialClerkIds: [],
      activatedClerkIds: [],
      paidConversionClerkIds: [],
      adSpend: [],
      sourceFilter: "all",
    });
    const meta = rows.find((row) => row.sourceNormalized === "meta");
    const google = rows.find((row) => row.sourceNormalized === "google");
    const direct = rows.find((row) => row.sourceNormalized === "direct");
    expect(meta?.checkoutSessions).toBe(1);
    expect(meta?.trialClicks).toBe(1);
    expect(google).toBeUndefined();
    expect(direct?.checkoutSessions ?? 0).toBe(0);
  });

  it("counts a visitor checkout once and ignores the owner canary", () => {
    const todayKey = "2026-09-24";
    const window = visitorCohortWindowUtcMs("today", todayKey)!;
    const result = computeVisitorCohortTable({
      events: [
        {
          event_type: "page_viewed",
          visitor_id: "v1",
          occurred_at: new Date(window.startMs).toISOString(),
          source_normalized: "direct",
          is_paid_acquisition: false,
          referrer_host: null,
          utm_source: null,
          utm_campaign: null,
          utm_content: null,
          clerk_user_id: null,
        },
        checkoutEvent({
          visitor_id: "v1",
          checkout_session_id: "cs_v1",
          source_normalized: "direct",
        }),
        checkoutEvent({
          visitor_id: "v1",
          checkout_session_id: "cs_v1",
          source_normalized: "direct",
        }),
        checkoutEvent({
          visitor_id: "v1",
          checkout_session_id: "cs_canary",
          checkout_funnel: "owner_canary",
        }),
      ],
      attributions: [],
      stripeSubs: [],
      onboardingCompletedAtByClerkId: new Map(),
      sourceFilter: "all",
      todayDateKey: todayKey,
      marketingEventsComplete: true,
      stripeListComplete: true,
      attributionComplete: true,
      onboardingComplete: true,
    });
    const today = result.rows.find((row) => row.span === "today");
    expect(today?.startedCheckout.count).toBe(1);
    expect(today?.startedFreeTrial.count).toBe(0);
  });
});

