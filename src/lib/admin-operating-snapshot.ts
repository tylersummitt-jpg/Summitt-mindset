/**
 * Shared Distribution and Retention view.
 * Numbers come from the existing subscriber-growth snapshot. Null stays unknown.
 */

import {
  conversionRate,
  formatUnknownableCount,
  formatStripeOpeningChurn,
  formatUnknownablePercent,
  formatUnknownableUsdFromCents,
  type GrowthDateRange,
  type SubscriberGrowthDashboardData,
  type TrafficSourceRow,
} from "@/lib/admin-subscriber-growth-pure";
import type { AccountDeletionAdminSummary } from "@/lib/account-deletion/admin-observability";
import {
  CHECKOUT_TRACKING_VERSION,
  emptyCheckoutMeasurement,
  type CheckoutMeasurement,
} from "@/lib/checkout-tracking";
import {
  emptyNonmemberCensus,
  NONMEMBER_CATEGORY_LABEL,
  NONMEMBER_CATEGORIES,
  type NonmemberCensusData,
} from "@/lib/nonmember-census";

import {
  EMPTY_LANDING_PERFORMANCE,
  formatLandingPageReport,
  type LandingPagePerformance,
} from "@/lib/landing-page-performance";
import {
  EMPTY_PROUD_TEST_REPORT,
  formatProudTestReport,
  type ProudTestReport,
} from "@/lib/landing-experiment";
import {
  EMPTY_EXPERIMENT_REGISTRY,
  experimentDecisionLines,
  formatExperimentReport,
  NO_CONTROLLED_EXPERIMENTS,
  type ExperimentRegistry,
} from "@/lib/operating-experiments";
import {
  buildDistributionIntelligence,
  formatDistributionIntelligence,
  type DistributionIntelligence,
} from "@/lib/distribution-intelligence";
import {
  unreadablePersonalVideoDistribution,
  type PersonalVideoDistribution,
} from "@/lib/personal-videos/analytics";
import {
  emptyAcquisitionDashboard,
  formatAcquisitionReport,
  type AcquisitionDashboard,
} from "@/lib/acquisition/dashboard";
import {
  formatInstantlyBlockVisibility,
  presentInstantlyBlockVisibility,
  unavailableInstantlyBlockVisibility,
  type InstantlyBlockVisibility,
  type InstantlyBlockVisibilityView,
} from "@/lib/acquisition/instantly-block-visibility";
import {
  formatExperimentSections,
  unavailableEligibility,
  unavailableExperimentActivity,
  type EligibilityReport,
  type ExperimentActivity,
} from "@/lib/acquisition/experiment-activity";
import {
  buildNonmemberRecovery,
  formatNonmemberRecovery,
  type NonmemberRecovery,
} from "@/lib/nonmember-recovery";
import {
  emptyRecoveryAttention,
  formatRecoveryOperations,
  type RecoveryAttention,
} from "@/lib/recovery-report";
import {
  formatRetentionIntelligence,
  RETENTION_NOT_LOADED,
  type RetentionIntelligence,
} from "@/lib/retention-intelligence";

export { NO_CONTROLLED_EXPERIMENTS };

export const DAILY_NEW_TRIAL_GOAL = 25;

export type OperatingArea = "distribution" | "retention";

export type OperatingActionKind = "recorded" | "limitation";

export type OperatingAction = {
  id: string;
  title: string;
  category: OperatingArea;
  priority: "high" | "medium";
  kind: OperatingActionKind;
  evidence: string;
  nextStep: string;
};

export type OperatingSnapshot = {
  asOfLabel: string;
  range: GrowthDateRange;
  rangeLabel: string;
  timezone: string;
  distribution: {
    visitors: string;
    trialClicks: string;
    checkoutSessions: string;
    stripeFirstCheckouts: string;
    clerkFirstCheckouts: string;
    trialStarts: string;
    stripeFirstTrials: string;
    visitorToTrial: string;
    trialToPaid: string;
    newPayingMembers: string;
    accountsCreated: string;
    trialsPerDay: string;
    goal: string;
    checkoutNote: string;
  };
  checkout: {
    joinClicks: string;
    sessions: string;
    completedTrial: string;
    pending: string;
    expired: string;
    incomplete: string;
    unknown: string;
    creationFailed: string;
    withVisitor: string;
    accountWithoutVisitor: string;
    noVisitorMatch: string;
    unknownSource: string;
    stepRate: string;
    cutover: string;
    definitions: string;
  };
  census: {
    coverage: string;
    examined: string;
    clerkTotal: string;
    members: string;
    nonmembers: string;
    unknown: string;
    categories: Array<{ label: string; value: string }>;
    recovery: string;
    emailFact: string;
    permission: string;
    rows: Array<{ clerkUserId: string; createdLabel: string; category: string }>;
  };
  retention: {
    payingMembers: string;
    payingMonthly: string;
    payingAnnual: string;
    trialsConverted: string;
    firstEverPaying: string;
    directPaid: string;
    trialPaidByPayment: string;
    reactivatedPaying: string;
    cancelledDuringTrial: string;
    finishedTrialWithoutPaid: string;
    unresolvedTrialPayments: string;
    paidMembershipsEnded: string;
    churn: string;
    churnVoluntary: string;
    churnInvoluntary: string;
    churnUnknownReason: string;
    pastDueNow: string;
    billingPausedNow: string;
    cancelIntentStillPaid: string;
    paymentFailedInRange: string;
    freeWeekNow: string;
    stripeRevenue: string;
    stripeMrr: string;
    stripeArpu: string;
    paymentHistoryNote: string;
  };
  sources: Array<{
    label: string;
    visitors: string;
    trialClicks: string;
    checkouts: string;
    trials: string;
    paid: string;
  }>;
  actions: OperatingAction[];
  experiments: ExperimentRegistry;
  landingPages: LandingPagePerformance;
  landingExperiments: ProudTestReport[];
  retentionIntelligence: RetentionIntelligence;
  retentionCohortCalculatedAt: string | null;
  retentionCohortCalculatedAtIso: string | null;
  retentionGenerationNote: string | null;
  distributionIntelligence: DistributionIntelligence;
  personalVideos: PersonalVideoDistribution;
  acquisition: AcquisitionDashboard;
  instantlyBlocks: InstantlyBlockVisibilityView;
  experimentActivity: ExperimentActivity;
  eligibility: EligibilityReport;
  nonmemberRecovery: NonmemberRecovery;
  recoveryAutomation: RecoveryAttention;
  limitations: string[];
  report: string;
};

const RANGE_LABEL: Record<GrowthDateRange, string> = {
  today: "Today",
  last_7: "Last 7 days",
  last_30: "Last 30 days",
  all_time: "All time",
};

function daysInRange(range: GrowthDateRange): number | null {
  if (range === "today") return 1;
  if (range === "last_7") return 7;
  if (range === "last_30") return 30;
  return null;
}

function countText(value: number | null): string {
  return formatUnknownableCount(value);
}

function percentText(value: number | null): string {
  return formatUnknownablePercent(value);
}

function topSources(rows: TrafficSourceRow[]) {
  return [...rows]
    .filter(
      (row) =>
        (row.trialsStarted ?? 0) > 0 ||
        (row.visitors ?? 0) > 0 ||
        (row.trialClicks ?? 0) > 0 ||
        (row.checkoutSessions ?? 0) > 0 ||
        (row.paidConversions ?? 0) > 0
    )
    .sort((a, b) => (b.trialsStarted ?? -1) - (a.trialsStarted ?? -1))
    .slice(0, 8)
    .map((row) => ({
      label: row.firstTouchLabel || "Unknown",
      visitors: countText(row.visitors),
      trialClicks: countText(row.trialClicks),
      checkouts: countText(row.checkoutSessions),
      trials: countText(row.trialsStarted),
      paid: countText(row.paidConversions),
    }));
}

function buildActions(args: {
  growth: SubscriberGrowthDashboardData;
  challengeAttention: number | null;
  deletions: AccountDeletionAdminSummary | null;
  checkout: CheckoutMeasurement;
  census: NonmemberCensusData;
  experiments: ExperimentRegistry;
  landingPages: LandingPagePerformance;
  landingExperiments: ProudTestReport[];
  retentionIntelligence: RetentionIntelligence;
}): OperatingAction[] {
  const actions: OperatingAction[] = [];
  const period = args.growth.snapshot.period;
  const now = args.growth.snapshot.asOfNow;

  if (!args.landingPages.available) {
    actions.push({
      id: "landing-page-analytics-unreadable",
      title: "Landing-page analytics could not be read",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "Distribution could not read page views for the homepage and Become Proud.",
      nextStep: "Reload Distribution after the marketing events read succeeds. Do not guess a winning page.",
    });
  } else if (args.landingPages.journeyUnreadable) {
    actions.push({
      id: "landing-page-journey-unreadable",
      title: "Landing-page trials could not be tied to visitors",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "The landing-page history or the visitor-to-account link could not be read completely.",
      nextStep: "Reload Distribution after the marketing read succeeds. Do not assign trials to a page.",
    });
  } else if (args.landingPages.billingUnreadable) {
    actions.push({
      id: "landing-page-billing-unreadable",
      title: "Landing-page trials could not be tied to billing",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "Stripe subscriptions could not be read for landing-page trial credit.",
      nextStep: "Reload Distribution after the Stripe read succeeds. Do not treat missing trials as zero.",
    });
  } else if (args.landingPages.paymentsUnreadable) {
    actions.push({
      id: "landing-page-payments-unreadable",
      title: "Landing-page payments could not be confirmed",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "Stripe invoices could not be read, so paid conversions were not assigned to a page.",
      nextStep: "Reload Distribution after the invoice read succeeds. Do not call a trial paid.",
    });
  }

  if (args.retentionIntelligence.status === "unreadable") {
    actions.push({
      id: "retention-unreadable",
      title: "Paid retention could not be read",
      category: "retention",
      priority: "high",
      kind: "limitation",
      evidence: args.retentionIntelligence.definition,
      nextStep: args.retentionIntelligence.recommendedStep,
    });
  }

  if (args.landingExperiments.some((test) => test.loaded && test.exposuresUnreadable)) {
    actions.push({
      id: "proud-test-exposures-unreadable",
      title: "The controlled landing test exposures could not be read",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "Distribution could not read who actually saw a proud-test variant.",
      nextStep: "Reload Distribution after the exposure read succeeds. Do not compare the variants.",
    });
  }

  if (!args.experiments.available) {
    actions.push({
      id: "experiment-registry-unreadable",
      title: "The experiment registry could not be read",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "Distribution and Retention share one experiment table, and that read failed.",
      nextStep: "Apply the operating experiments migration, then reload both pages.",
    });
  }

  if (args.challengeAttention != null && args.challengeAttention > 0) {
    actions.push({
      id: "challenge-attention",
      title: "Challenge lesson deliveries need attention",
      category: "distribution",
      priority: "high",
      kind: "recorded",
      evidence: `${args.challengeAttention} unfinished challenge participants have a recorded send problem.`,
      nextStep:
        "Use the internal challenge alert already sent to the coach inbox. Do not resend an uncertain lesson from this page.",
    });
  }

  if (
    args.checkout.creationFailed != null &&
    args.checkout.creationFailed > 0
  ) {
    actions.push({
      id: "checkout-creation-failed",
      title: "Stripe could not create some Checkout Sessions",
      category: "distribution",
      priority: "high",
      kind: "recorded",
      evidence: `${args.checkout.creationFailed} checkout creation failures were recorded in this range. Those attempts never became a Checkout Session.`,
      nextStep:
        "Read the checkout-tracking server log for the Stripe error. Do not treat unfinished checkouts as this failure.",
    });
  }

  if (!args.checkout.listComplete) {
    actions.push({
      id: "checkout-outcomes-unreadable",
      title: "Checkout outcomes could not be read",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence:
        "Instrumented Checkout Sessions could not be listed for this range, so pending, expired, incomplete, and completed trial counts are unavailable.",
      nextStep:
        "Do not decide where checkout loses people until the Stripe session list can be read.",
    });
  } else if (
    args.checkout.openedEvents != null &&
    args.checkout.sessions != null &&
    args.checkout.openedEvents > args.checkout.sessions
  ) {
    actions.push({
      id: "checkout-marker-gap",
      title: "Some recorded checkout starts are missing the Stripe marker",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence: `${args.checkout.openedEvents} local checkout_opened records and ${args.checkout.sessions} marked Checkout Sessions are in this range.`,
      nextStep:
        "Do not treat the local event count as the funnel total. The page uses marked Stripe sessions.",
    });
  }

  if (args.census.coverage === "failed") {
    actions.push({
      id: "clerk-census-failed",
      title: "Clerk accounts could not be listed",
      category: "distribution",
      priority: "high",
      kind: "limitation",
      evidence: "The nonmember census did not receive a Clerk account list.",
      nextStep: "Do not treat a missing census as zero nonmembers. Retry this page later.",
    });
  } else if (args.census.coverage === "partial") {
    actions.push({
      id: "clerk-census-partial",
      title: "The account census is only a partial scan",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence: `${args.census.examined ?? "Some"} Clerk accounts were examined. This is not every account.`,
      nextStep: "Do not quote these nonmember counts as the full customer list.",
    });
  }

  if ((args.census.unknownEntitlement ?? 0) > 0) {
    actions.push({
      id: "census-verification-incomplete",
      title: "Some account membership checks could not be finished",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence: `${args.census.unknownEntitlement} examined accounts have unknown entitlement. They are not counted as nonmembers.`,
      nextStep: "Do not email or text those accounts. Unknown is not the same as no membership.",
    });
  }

  if ((args.census.unverifiedTrial ?? 0) > 0) {
    actions.push({
      id: "census-unverified-trial",
      title: "A checkout record could not be matched to membership",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence: `${args.census.unverifiedTrial} examined accounts have checkout evidence whose current membership could not be verified.`,
      nextStep: "Do not call those accounts nonmembers until the subscription can be read.",
    });
  }

  if (args.growth.snapshot.notes.sourceTrackingUnavailable) {
    const note = args.growth.snapshot.notes.trackingFromNote;
    actions.push({
      id: "source-tracking",
      title: "Acquisition source is not reliable for this range",
      category: "distribution",
      priority: "medium",
      kind: "limitation",
      evidence:
        note ??
        "Marketing attribution was not recorded for part or all of this range.",
      nextStep:
        "Do not pick a winning channel from this range. Unknown source stays unknown.",
    });
  }

  if (period.paymentFailed != null && period.paymentFailed > 0) {
    actions.push({
      id: "stripe-payment-failed-period",
      title: "Stripe payments failed in this range",
      category: "retention",
      priority: "high",
      kind: "recorded",
      evidence: `${period.paymentFailed} Stripe invoice failures were counted in the selected range.`,
      nextStep:
        "Review those invoices in Stripe. This page does not list customer emails or card details.",
    });
  }

  if (now.paymentFailed != null && now.paymentFailed > 0) {
    actions.push({
      id: "stripe-past-due-now",
      title: "Some Stripe memberships are past due now",
      category: "retention",
      priority: "high",
      kind: "recorded",
      evidence: `${now.paymentFailed} Stripe members are past due in the existing membership count.`,
      nextStep:
        "Review past-due subscriptions in Stripe before changing access by hand.",
    });
  }

  if (args.deletions) {
    const failed =
      args.deletions.failedRetryable +
      args.deletions.failedTerminal +
      args.deletions.structurallyInconsistent;
    if (failed > 0) {
      actions.push({
        id: "account-deletion-failures",
        title: "Account deletions need review",
        category: "retention",
        priority: "high",
        kind: "recorded",
        evidence: `${failed} failed or inconsistent account-deletion records are in the latest admin list. That list is not a full historical count.`,
        nextStep: "Open Account Deletions and review the failed or inconsistent rows.",
      });
    }
    if (args.deletions.inProgress > 0) {
      actions.push({
        id: "account-deletion-in-progress",
        title: "Account deletions are still in progress",
        category: "retention",
        priority: "medium",
        kind: "recorded",
        evidence: `${args.deletions.inProgress} account deletions are in progress in the latest admin list.`,
        nextStep: "Open Account Deletions. Do not unlock access from this page.",
      });
    }
  }

  const rank = { high: 0, medium: 1 };
  return actions.sort(
    (a, b) => rank[a.priority] - rank[b.priority] || a.title.localeCompare(b.title)
  );
}

function buildLimitations(args: {
  growth: SubscriberGrowthDashboardData;
  challengeAttention: number | null;
  deletionsAvailable: boolean;
  checkout: CheckoutMeasurement;
  census: NonmemberCensusData;
  experiments: ExperimentRegistry;
  landingPages: LandingPagePerformance;
  landingExperiments: ProudTestReport[];
  retentionIntelligence: RetentionIntelligence;
}): string[] {
  const notes = args.growth.snapshot.notes;
  const lines = [
    args.retentionIntelligence.status === "not_loaded"
      ? "D30, D60, and D90 retention cohorts are not available. This page does not estimate them."
      : null,
    `Checkout measurement is instrumentation version ${CHECKOUT_TRACKING_VERSION}. Only Stripe Checkout Sessions marked summittCheckoutTrack=${CHECKOUT_TRACKING_VERSION} are counted. Earlier sessions are not backfilled.`,
    "A checkout count is sessions, not unique people. One person can start more than one checkout.",
    "Pending means the session is still open and less than 24 hours old. Expired means Stripe marked the session expired. Incomplete means it is still open after 24 hours. Expired sessions are not also counted as incomplete.",
    "Completed trial means the session is complete and the subscription has a trial start. The trial-start number elsewhere on this page is still the existing subscription count.",
    "A completed checkout without a verified trial start is unknown. This page does not guess why someone left.",
    "Technical creation failures never became a session, so they are not inside the session total.",
    "Visitors, Start Free Trial clicks, Checkout Sessions, trial starts, and paying members are different counts. A Checkout Session is not a trial. A Clerk account is not a trial.",
    "A Stripe customer id is not proof that someone paid or started a trial.",
    "Cancellation reasons written by members are not on this page. Weekly Feedback has their words. Observed cancellations are counts, not reasons.",
    "Historical Stripe webhook completion is unverified. Older event rows are kept so they are not processed again. A row from before the completion marker is not proof the event finished successfully.",
    "Apple revenue is not included. Stripe revenue is the existing Stripe total and is gross of refunds.",
    notes.appleCancelRequestedNote,
    notes.paymentHistoryComplete
      ? "Stripe opening-subscriber churn uses qualifying paid invoices, amount greater than zero. The opening set had paid before the range started and had not fully ended. An ending in the range is a terminated paid subscription. Past due and billing pause are not endings. Voluntary is Stripe cancellation_requested. Involuntary is payment_failed or payment_disputed. Other endings are unknown. Apple is not included. This is not the Day 30, Day 60, or Day 90 survival rate."
      : "The full paid-invoice history was not used for opening-subscriber churn. A missing number is not zero. This is not the Day 30 survival rate.",
    "First-ever paying customers are Stripe identities whose first amount-greater-than-zero invoice falls in the selected range. Direct paid had no trial. Trial-to-paid by payment date is the rest of that first-ever count. Neither number is the trial-cohort rate. Apple payments are not included.",
    "The trial-to-paid rate is trials whose trial end is in the range and is already in the past, divided into those with a qualifying paid invoice and those without. A trial that is still running is not a failure. The numerator is not every payment that happened to fall in the range.",
    "Stripe monthly value is the current list price. Annual prices are divided by 12. Coupons are not on this read, so they are not subtracted. This is not cash collected and it is not Apple revenue. Average value divides that total by Stripe members who have a price.",
    ...args.retentionIntelligence.limitations,
  ].filter((line): line is string => Boolean(line));
  if (notes.sourceTrackingUnavailable) {
    lines.push(
      notes.trackingFromNote ??
        "Some marketing attribution for this range is unknown."
    );
  }
  if (args.challengeAttention == null) {
    lines.push("Challenge delivery health could not be read.");
  }
  if (!args.deletionsAvailable) {
    lines.push("The account-deletion summary could not be read.");
  }
  if (!args.checkout.listComplete) {
    lines.push("Checkout session outcomes could not be read for this range.");
  }
  if (!args.checkout.eventsComplete) {
    lines.push("Checkout creation-failure records could not be read for this range.");
  }
  lines.push(
    "The account census examines the newest Clerk accounts, at most 200. A partial scan is not a complete census."
  );
  lines.push(
    "U.S. commercial email does not require advance marketing opt-in. Marketing suppression records are not connected, so a missing list is not zero unsubscribes. Coaching SMS rules are separate. This page does not send anything."
  );
  lines.push(
    "Checkout categories use instrumentation version 1 only. Accounts created before that tracking are not called checkout abandoners."
  );
  if (args.census.coverage === "partial") {
    lines.push("This census did not examine every Clerk account.");
  }
  if (args.census.coverage === "failed") {
    lines.push("The Clerk account list could not be read.");
  }
  if (!args.experiments.available) {
    lines.push(
      "The experiment registry could not be read. Do not treat that as zero experiments."
    );
  }
  if (!args.landingPages.available) {
    lines.push(
      "Landing-page analytics could not be read. Do not treat that as zero visitors."
    );
  } else if (args.landingPages.billingUnreadable || args.landingPages.journeyUnreadable) {
    lines.push(
      "Landing-page trials could not be assigned. Do not treat that as zero trials."
    );
  } else if (!args.landingPages.billingConnected) {
    lines.push(
      "Landing-page visitor-to-trial and paying-member counts are not available. A page view, a button click, an account, and a checkout start are different events."
    );
  } else if (args.landingPages.paymentsUnreadable) {
    lines.push(
      "Landing-page trial starts are counted. Paid conversions could not be confirmed from invoices."
    );
  } else {
    lines.push(
      "Landing-page trial credit is the first page on or after October 10, 2026. It does not replace first-touch source. Apple memberships are not included. past_due is not paid. Trials still running are excluded from the trial-to-paid rate."
    );
  }
  if (args.landingExperiments.some((test) => test.loaded)) {
    lines.push(
      "A landing experiment compares only visitors assigned at its /go entry. Direct visits are separate. A higher rate is not a winner. Paid results follow that exposure cohort and stay the same when the dashboard date range changes."
    );
  }
  if (args.experiments.available && args.experiments.records.length >= 200) {
    lines.push(
      "The experiment list stopped at 200 rows. Older experiments may be missing from this page."
    );
  }
  return lines;
}

export function formatOperatingReport(snapshot: Omit<OperatingSnapshot, "report">): string {
  const actionLines =
    snapshot.actions.length === 0
      ? ["None. Nothing recorded needs action in this view."]
      : snapshot.actions.map(
          (action) =>
            `- [${action.priority}] ${action.category}: ${action.title} (${action.kind})\n  Evidence: ${action.evidence}\n  Next: ${action.nextStep}`
        );
  const sourceLines =
    snapshot.sources.length === 0
      ? ["No source rows for this range."]
      : snapshot.sources.map(
          (source) =>
            `- ${source.label}: visitors ${source.visitors}, trial clicks ${source.trialClicks}, checkout started ${source.checkouts}, trials ${source.trials}, paid ${source.paid}`
        );
  const nextSteps = [
    ...snapshot.actions.map((action) => `- ${action.nextStep}`),
    ...experimentDecisionLines(snapshot.experiments).map((line) => `- ${line}`),
  ];
  if (snapshot.retentionIntelligence.recommendedStep) {
    nextSteps.push(`- ${snapshot.retentionIntelligence.recommendedStep}`);
  }
  if (nextSteps.length === 0) {
    nextSteps.push("No next step is recommended from recorded exceptions in this view.");
  }

  return [
    "Summitt business report",
    `As of: ${snapshot.asOfLabel}`,
    `Range: ${snapshot.rangeLabel} (${snapshot.timezone})`,
    snapshot.distribution.goal,
    "",
    "DISTRIBUTION",
    `Unique visitors: ${snapshot.distribution.visitors}`,
    `Start Free Trial clicks: ${snapshot.distribution.trialClicks}`,
    `Checkout sessions created: ${snapshot.distribution.checkoutSessions}`,
    snapshot.distribution.checkoutNote,
    `Trial starts: ${snapshot.distribution.trialStarts}`,
    `Visitor-to-trial: ${snapshot.distribution.visitorToTrial}`,
    `Trial-to-paid: ${snapshot.distribution.trialToPaid}`,
    `First-ever Stripe paying customers: ${snapshot.distribution.newPayingMembers}. Stripe invoices only. Not the trial-cohort conversion count. Apple is not included.`,
    `Accounts created: ${snapshot.distribution.accountsCreated}`,
    `Trials per day in this range: ${snapshot.distribution.trialsPerDay}`,
    "",
    ...formatExperimentSections({
      rangeLabel: snapshot.rangeLabel,
      timezone: snapshot.timezone,
      companyTrialStarts: snapshot.distribution.trialStarts,
      activity: snapshot.experimentActivity,
      eligibility: snapshot.eligibility,
    }),
    "",
    ...formatAcquisitionReport(snapshot.acquisition),
    "",
    ...formatInstantlyBlockVisibility(snapshot.instantlyBlocks),
    "",
    "Known acquisition sources",
    ...sourceLines,
    "",
    ...formatDistributionIntelligence(snapshot.distributionIntelligence),
    "",
    "CHECKOUT FUNNEL",
    snapshot.checkout.cutover,
    snapshot.checkout.definitions,
    snapshot.checkout.stepRate,
    `Start Free Trial clicks: ${snapshot.checkout.joinClicks}`,
    `Stamped sessions in this outcome list: ${snapshot.checkout.sessions}`,
    `Completed trial: ${snapshot.checkout.completedTrial}`,
    `Still pending: ${snapshot.checkout.pending}`,
    `Expired: ${snapshot.checkout.expired}`,
    `Technical creation failures: ${snapshot.checkout.creationFailed}`,
    `Incomplete after 24 hours: ${snapshot.checkout.incomplete}`,
    `Unknown outcome: ${snapshot.checkout.unknown}`,
    `Sessions with a visitor id: ${snapshot.checkout.withVisitor}`,
    `Known account, no visitor id: ${snapshot.checkout.accountWithoutVisitor}`,
    `No visitor match: ${snapshot.checkout.noVisitorMatch}`,
    `Unknown source: ${snapshot.checkout.unknownSource}`,
    "",
    "ACCOUNTS WITHOUT MEMBERSHIP",
    snapshot.census.coverage,
    `Clerk accounts examined: ${snapshot.census.examined}`,
    `Clerk accounts in total, when the count could be read: ${snapshot.census.clerkTotal}`,
    `Confirmed current members in this scan: ${snapshot.census.members}`,
    `Confirmed nonmembers in this scan: ${snapshot.census.nonmembers}`,
    `Membership status unknown: ${snapshot.census.unknown}`,
    ...snapshot.census.categories.map((row) => `- ${row.label}: ${row.value}`),
    snapshot.census.recovery,
    snapshot.census.emailFact,
    snapshot.census.permission,
    "",
    ...formatNonmemberRecovery(snapshot.nonmemberRecovery),
    "",
    ...formatRecoveryOperations(snapshot.recoveryAutomation),
    "",
    "RETENTION",
    `Live membership facts observed at: ${snapshot.asOfLabel}`,
    `Date range for the lines that say this range: ${snapshot.rangeLabel}. Current membership lines do not follow that range.`,
    `Current paying members: ${snapshot.retention.payingMembers}. Stripe active without billing pause, plus an Apple grant that is currently valid. Past due, billing pause, and a running trial are not included.`,
    `Paying monthly: ${snapshot.retention.payingMonthly}. Stripe monthly plus Apple. One identity is counted once. Two active Stripe prices use the last listed price. Apple has no annual plan.`,
    `Paying annual: ${snapshot.retention.payingAnnual}. Stripe annual list price. Not an Apple count.`,
    `Stripe monthly value: ${snapshot.retention.stripeMrr}. List price. Annual divided by 12. Not cash collected. Coupons are not applied. Apple is not included.`,
    `Average Stripe monthly value: ${snapshot.retention.stripeArpu}. Stripe members with a price only.`,
    `Stripe past due now: ${snapshot.retention.pastDueNow}. Not entitled. Not an ending.`,
    `Stripe billing paused now: ${snapshot.retention.billingPausedNow}. Not entitled. Not an ending.`,
    `Stripe cancellation requested, access remains: ${snapshot.retention.cancelIntentStillPaid}.`,
    `First-ever Stripe paying customers in this range: ${snapshot.retention.firstEverPaying}. First amount-greater-than-zero invoice. Not Apple.`,
    `Direct paid, no trial: ${snapshot.retention.directPaid}.`,
    `Trial-to-paid by payment date: ${snapshot.retention.trialPaidByPayment}. This is part of the first-ever count. It is not the trial-cohort rate.`,
    `Trial cohort that converted: ${snapshot.retention.trialsConverted}. Numerator and denominator are the same mature trials with a resolved payment result. A running trial is not a failure. An unresolved payment is not a failure.`,
    `Reactivated after a paid membership ended: ${snapshot.retention.reactivatedPaying}. A renewal on an open subscription is not this.`,
    `Cancelled during trial: ${snapshot.retention.cancelledDuringTrial}`,
    `Finished trial without paying: ${snapshot.retention.finishedTrialWithoutPaid}. Terminal unpaid only.`,
    `Trials with an unresolved payment: ${snapshot.retention.unresolvedTrialPayments}. Not a conversion failure.`,
    `Paid memberships ended: ${snapshot.retention.paidMembershipsEnded}`,
    `Stripe opening-subscriber churn: ${snapshot.retention.churn}. Not the Day 30 survival rate.`,
    `Opening endings, voluntary: ${snapshot.retention.churnVoluntary}. Involuntary: ${snapshot.retention.churnInvoluntary}. Unknown reason: ${snapshot.retention.churnUnknownReason}.`,
    `Stripe payment failures in range: ${snapshot.retention.paymentFailedInRange}`,
    `Free week running now: ${snapshot.retention.freeWeekNow}`,
    `Stripe cash collected: ${snapshot.retention.stripeRevenue}. Gross of refunds. Not monthly value. Apple is not included.`,
    snapshot.retention.paymentHistoryNote,
    `Retention cohorts calculated at: ${snapshot.retentionCohortCalculatedAt ?? "Not calculated."}`,
    snapshot.retentionGenerationNote ?? "",
    "",
    ...formatRetentionIntelligence(snapshot.retentionIntelligence),
    "",
    "TODAY'S ACTIONS",
    ...actionLines,
    "",
    ...formatLandingPageReport(snapshot.landingPages),
    "",
    ...snapshot.landingExperiments.flatMap((report) => [...formatProudTestReport(report), ""]),
    "",
    "EXPERIMENTS",
    ...formatExperimentReport(snapshot.experiments),
    "",
    "UNKNOWNS AND DATA QUALITY",
    ...snapshot.limitations.map((line) => `- ${line}`),
    "",
    "RECOMMENDED NEXT STEPS",
    ...nextSteps,
    "",
  ].join("\n");
}

function censusCreatedLabel(ms: number | null): string {
  if (ms == null) return "Created date unknown";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    dateStyle: "medium",
  }).format(new Date(ms));
}

function censusText(census: NonmemberCensusData): OperatingSnapshot["census"] {
  const coverage =
    census.coverage === "complete"
      ? "Coverage: complete for the accounts examined."
      : census.coverage === "partial"
        ? "Coverage: partial. This is not a complete census."
        : "Coverage: the Clerk list could not be read. Counts below are unavailable.";
  return {
    coverage,
    examined: countText(census.examined),
    clerkTotal: countText(census.clerkTotal),
    members: countText(census.members),
    nonmembers: countText(census.nonmembers),
    unknown: countText(census.unknownEntitlement),
    categories: NONMEMBER_CATEGORIES.map((category) => ({
      label: NONMEMBER_CATEGORY_LABEL[category],
      value: countText(
        census.coverage === "failed" ? null : census.categories[category]
      ),
    })),
    recovery: `Verified nonmembers in this scan: ${countText(census.nonmembers)}. Former members are excluded from potential recovery prospects. This scan is not a send.`,
    emailFact: `Examined accounts with an email address: ${countText(census.withEmail)}. An email address is not permission to write.`,
    permission:
      "U.S. commercial email uses an opt-out model. Advance marketing opt-in is not required. Marketing suppression status is not verified. An unsubscribe still blocks email. Coaching SMS rules are separate.",
    rows: census.rows.map((row) => ({
      clerkUserId: row.clerkUserId,
      createdLabel: censusCreatedLabel(row.createdAtMs),
      category: NONMEMBER_CATEGORY_LABEL[row.category],
    })),
  };
}

function checkoutText(measurement: CheckoutMeasurement): OperatingSnapshot["checkout"] {
  return {
    joinClicks: "",
    sessions: countText(measurement.sessions),
    completedTrial: countText(measurement.completedTrial),
    pending: countText(measurement.pending),
    expired: countText(measurement.expired),
    incomplete: countText(measurement.incomplete),
    unknown: countText(measurement.unknown),
    creationFailed: countText(measurement.creationFailed),
    withVisitor: countText(measurement.withVisitor),
    accountWithoutVisitor: countText(measurement.accountWithoutVisitor),
    noVisitorMatch: countText(measurement.noVisitorMatch),
    unknownSource: countText(measurement.unknownSource),
    stepRate:
      "Not shown. Visitors, Start Free Trial clicks, Checkout Sessions, trial starts, and paying members are different counts.",
    cutover: `Instrumentation version ${CHECKOUT_TRACKING_VERSION}. The outcome list below is Checkout Sessions stamped summittCheckoutTrack=${CHECKOUT_TRACKING_VERSION}. Public Stripe-first sessions are counted from checkout_opened events, including sessions without that stamp. A session in either list is not a free trial.`,
    definitions:
      "Pending is still open and under 24 hours. Expired is Stripe's expired status. Incomplete is still open after 24 hours. Those are separate. Completed trial requires a subscription trial start. Creation failures are not sessions. This does not say why someone left.",
  };
}

export function buildOperatingSnapshot(args: {
  growth: SubscriberGrowthDashboardData;
  challengeAttention: number | null;
  deletions: AccountDeletionAdminSummary | null;
  deletionsAvailable: boolean;
  checkout?: CheckoutMeasurement;
  census?: NonmemberCensusData;
  experiments?: ExperimentRegistry;
  landingPages?: LandingPagePerformance;
  landingExperiments?: ProudTestReport[];
  retentionIntelligence?: RetentionIntelligence;
  retentionCohortCalculatedAt?: string | null;
  retentionCohortCalculatedAtIso?: string | null;
  retentionGenerationNote?: string | null;
  recoveryAutomation?: RecoveryAttention;
  personalVideos?: PersonalVideoDistribution;
  acquisition?: AcquisitionDashboard;
  instantlyBlocks?: InstantlyBlockVisibility;
  experimentActivity?: ExperimentActivity;
  eligibility?: EligibilityReport;
  now?: Date;
}): OperatingSnapshot {
  const period = args.growth.snapshot.period;
  const now = args.growth.snapshot.asOfNow;
  const checkout = args.checkout ?? emptyCheckoutMeasurement();
  const census = args.census ?? emptyNonmemberCensus();
  const nonmemberRecovery = buildNonmemberRecovery(census);
  const recoveryAutomation = args.recoveryAutomation ?? emptyRecoveryAttention();
  const experiments = args.experiments ?? EMPTY_EXPERIMENT_REGISTRY;
  const landingPages = args.landingPages ?? EMPTY_LANDING_PERFORMANCE;
  const landingExperiments = args.landingExperiments ?? [EMPTY_PROUD_TEST_REPORT];
  const retentionIntelligence = args.retentionIntelligence ?? RETENTION_NOT_LOADED;
  const retentionCohortCalculatedAt = args.retentionCohortCalculatedAt ?? null;
  const retentionCohortCalculatedAtIso = args.retentionCohortCalculatedAtIso ?? null;
  const retentionGenerationNote = args.retentionGenerationNote ?? null;
  const distributionIntelligence = buildDistributionIntelligence({
    trackingReadable: !args.growth.snapshot.notes.sourceTrackingUnavailable,
    spendReadable: args.growth.adSpendQueryComplete,
    retentionReady: retentionIntelligence.status === "ready" && retentionIntelligence.withheld == null,
    trafficRows: args.growth.snapshot.trafficRows,
    rangeTrials: period.freeTrialsStarted,
    rangePaid: period.firstEverPayingCustomers,
    cohorts: retentionIntelligence.cohortBuckets,
  });
  const days = daysInRange(args.growth.range);
  const trialsPerDay =
    days != null && period.freeTrialsStarted != null
      ? `${(period.freeTrialsStarted / days).toFixed(1)} (trial starts divided by ${days} day${days === 1 ? "" : "s"})`
      : "Not shown. All time has no fixed day count in the existing range.";

  const withoutReport = {
    asOfLabel: args.growth.asOfNowLabel,
    range: args.growth.range,
    rangeLabel: RANGE_LABEL[args.growth.range],
    timezone: args.growth.timezone,
    distribution: {
      visitors: countText(period.uniqueVisitors),
      trialClicks: countText(period.freeTrialButtonClicks),
      checkoutSessions: countText(period.checkoutSessionsCreated),
      stripeFirstCheckouts: countText(period.stripeFirstCheckoutSessions),
      clerkFirstCheckouts: countText(period.clerkFirstCheckoutSessions),
      trialStarts: countText(period.freeTrialsStarted),
      stripeFirstTrials: countText(period.stripeFirstTrialsStarted),
      visitorToTrial: percentText(
        conversionRate(period.freeTrialsStarted, period.uniqueVisitors)
      ),
      trialToPaid: percentText(period.trialToPaidRate),
      newPayingMembers: countText(period.firstEverPayingCustomers),
      accountsCreated: countText(period.accountsCreated),
      trialsPerDay,
      goal: `Goal: ${DAILY_NEW_TRIAL_GOAL} new trials per day. This is a target, not a measured result.`,
      checkoutNote: `Stripe-first checkout sessions: ${countText(period.stripeFirstCheckoutSessions)}. Clerk-first checkout sessions: ${countText(period.clerkFirstCheckoutSessions)}. Stripe-first trials: ${countText(period.stripeFirstTrialsStarted)}. Public signup became Stripe-first in October 2026. Older checkout sessions are not relabeled. The owner canary is excluded.`,
    },
    checkout: {
      ...checkoutText(checkout),
      joinClicks: countText(period.freeTrialButtonClicks),
    },
    census: censusText(census),
    retention: {
      payingMembers: countText(now.activePaid),
      payingMonthly: countText(now.activeMonthly),
      payingAnnual: countText(now.activeAnnual),
      trialsConverted: countText(period.trialsConvertedToPaid),
      firstEverPaying: countText(period.firstEverPayingCustomers),
      directPaid: countText(period.directPaidCustomers),
      trialPaidByPayment: countText(period.trialConvertedByPayment),
      reactivatedPaying: countText(period.reactivated),
      cancelledDuringTrial: countText(period.cancelledDuringTrial),
      finishedTrialWithoutPaid: countText(period.finishedTrialWithoutPaid),
      unresolvedTrialPayments: countText(period.unresolvedTrialPayments),
      paidMembershipsEnded: countText(period.paidFullyEnded),
      churn: formatStripeOpeningChurn(period.paidChurnEnded, period.paidChurnOpening),
      churnVoluntary: countText(period.paidChurnVoluntary),
      churnInvoluntary: countText(period.paidChurnInvoluntary),
      churnUnknownReason: countText(period.paidChurnUnknownReason),
      pastDueNow: countText(now.paymentFailed),
      billingPausedNow: countText(now.billingPaused),
      cancelIntentStillPaid: countText(now.stripeCancelIntentStillActive),
      paymentFailedInRange: countText(period.paymentFailed),
      freeWeekNow: countText(args.growth.currentFreeTrials.onFreeWeekNow),
      stripeRevenue: formatUnknownableUsdFromCents(period.stripeRevenueCents),
      stripeMrr: formatUnknownableUsdFromCents(now.stripeMrrCents),
      stripeArpu: formatUnknownableUsdFromCents(now.stripeArpuCents),
      paymentHistoryNote: [
        args.growth.snapshot.notes.paymentHistoryComplete
          ? "Payment-dated counts use the full Stripe paid-invoice read. A zero-dollar invoice is not a payment. Apple is not included."
          : "The full paid-invoice read did not finish. Payment-dated counts are not shown as zero.",
        args.growth.snapshot.notes.paymentTimeNote,
      ].join(" "),
    },
    sources: topSources(args.growth.snapshot.trafficRows),
    actions: buildActions({
      growth: args.growth,
      challengeAttention: args.challengeAttention,
      deletions: args.deletions,
      checkout,
      census,
      experiments,
      landingPages,
      landingExperiments,
      retentionIntelligence,
    }),
    experiments,
    landingPages,
    landingExperiments,
    retentionIntelligence,
    retentionCohortCalculatedAt,
    retentionCohortCalculatedAtIso,
    retentionGenerationNote,
    distributionIntelligence,
    personalVideos:
      args.personalVideos ??
      unreadablePersonalVideoDistribution(
        "Personal video results could not be read. Do not treat that as zero."
      ),
    acquisition:
      args.acquisition ??
      emptyAcquisitionDashboard(
        "Acquisition counts were not loaded. Do not treat that as zero."
      ),
    instantlyBlocks: presentInstantlyBlockVisibility(
      args.instantlyBlocks ?? unavailableInstantlyBlockVisibility(),
      args.now ?? new Date(),
    ),
    experimentActivity:
      args.experimentActivity ??
      unavailableExperimentActivity("Acquisition events were not loaded. Do not treat that as zero."),
    eligibility:
      args.eligibility ??
      unavailableEligibility("Eligibility was not loaded. Do not treat that as zero."),
    nonmemberRecovery,
    recoveryAutomation,
    limitations: [
      ...buildLimitations({
        growth: args.growth,
        challengeAttention: args.challengeAttention,
        deletionsAvailable: args.deletionsAvailable,
        checkout,
        census,
        experiments,
        landingPages,
        landingExperiments,
        retentionIntelligence,
      }),
      ...distributionIntelligence.limitations,
      ...nonmemberRecovery.limitations,
    ],
  };

  return {
    ...withoutReport,
    report: formatOperatingReport(withoutReport),
  };
}
