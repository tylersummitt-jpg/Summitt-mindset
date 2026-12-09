/**
 * Paid-membership retention. No Stripe or database reads.
 * A missing fact stays unknown. It is not counted as retained or churned.
 */

import { contentProductionLabel } from "@/lib/content-production";
import { formatChurnSurveyLines, type ChurnSurveyFacts } from "@/lib/churn-survey-facts";
import {
  formatDeletionReasonLines,
  type DeletionReasonReport,
} from "@/lib/account-deletion/deletion-reason-facts";
import {
  buildMemberActivity,
  emptyMemberActivity,
  formatMemberActivity,
  unavailableActivitySignals,
  type MemberActivity,
} from "@/lib/retention-activity-periods";
import {
  buildMobilePopulationFacts,
  formatMobilePopulation,
  mobileFactsNotInReport,
  type MobileActivityRow,
  type MobilePopulationFacts,
  type MobileTimingRow,
} from "@/lib/mobile-measurement";
import {
  achievementNotInReport,
  buildAchievementRetention,
  buildBehaviorRetention,
  emptyAchievementRetention,
  emptyBehaviorRetention,
  formatAchievementRetention,
  formatBehaviorRetention,
  type AchievementFact,
  type AchievementRetention,
  type BehaviorMembership,
  type BehaviorRetention,
} from "@/lib/retention-behavior-retention";
import {
  formatYoureInVideoEngagement,
  youreInVideoNotInReport,
  type YoureInVideoEngagement,
} from "@/lib/youre-in-video";
import {
  buildDerivedRetentionFacts,
  derivedFactsFailed,
  formatCurrentScheduleLines,
  formatDerivedRetentionFacts,
  type CurrentPreferenceClass,
  type CurrentScheduleFacts,
  type DerivedMembership,
  type DerivedRetentionFacts,
  type EnteredSpendFacts,
  type FeedbackCountFacts,
} from "@/lib/retention-derived-facts";
import {
  buildCustomerJourney,
  customerJourneyNotInReport,
  formatCustomerJourney,
  type CustomerJourney,
  type JourneyHit,
  type JourneyMember,
  type JourneySmsDelivery,
} from "@/lib/retention-journey";

export const RETENTION_DAY_MS = 86_400_000;
const CONTINUITY_SLACK_MS = RETENTION_DAY_MS;
const SMALL_SAMPLE = 15;
const MIN_GROUP_MATURE = 5;
const MAX_GROUPS = 8;

export const RETENTION_MILESTONES = [
  { label: "D14", days: 14 },
  { label: "D30", days: 30 },
  { label: "D60", days: 60 },
  { label: "D90", days: 90 },
  { label: "D120", days: 120 },
  { label: "D180", days: 180 },
  { label: "D365", days: 365 },
] as const;

export type RetentionInterval = "month" | "year" | "other";

/**
 * Today's product access. This is not the historical checkpoint.
 * `entitled` is Stripe active without billing pause, including cancel-at-period-end.
 * Past due and billing pause are open subscriptions that do not grant access.
 */
export type RetentionAccessNow =
  | "entitled"
  | "trialing"
  | "past_due"
  | "billing_paused"
  | "ended"
  | "unknown";

export type RetentionSpell = {
  id: string;
  clerkUserId: string | null;
  paidStartMs: number;
  endedAtMs: number | null;
  endKnown: boolean;
  open: boolean;
  interval: RetentionInterval;
  cancellationReason: string | null;
  trialStartMs: number | null;
  /** Omitted on an older in-memory spell. An open spell then counts as entitled. */
  accessNow?: RetentionAccessNow;
  cancelAtPeriodEnd?: boolean;
};

export type CurrentMembershipAccess = {
  status: "ready" | "not_in_report";
  entitledMonthly: number | null;
  entitledAnnual: number | null;
  entitledUnclassified: number | null;
  pastDue: number | null;
  billingPaused: number | null;
  /** Included in pastDue. No confirmed paid invoice, so not in survival. */
  pastDueWithoutPaidInvoice: number | null;
  /** Included in billingPaused. No confirmed paid invoice, so not in survival. */
  billingPausedWithoutPaidInvoice: number | null;
  cancellationIntentStillEntitled: number | null;
  trialingWithPaidInvoice: number | null;
};

export type RetentionHit = {
  clerkUserId: string;
  atMs: number;
  signal: string;
  /** Present when the source row names one goal. Older hits omit it. */
  commitmentId?: string | null;
};

export type RetentionAcquisition = {
  clerkUserId: string;
  source: string | null;
  campaign: string | null;
  content: string | null;
  landing: string | null;
  experiment: string | null;
  channel?: string | null;
  production?: string | null;
};

export type CohortCounts = {
  retained: number;
  ended: number;
  rejoined: number;
  unknown: number;
  immature: number;
};

export type AcquisitionCohortBucket = {
  channel: string;
  campaign: string;
  content: string;
  production: string;
  d30: CohortCounts;
  d60: CohortCounts;
  d90: CohortCounts;
};

export type RetentionIntelligenceInput = {
  nowMs: number;
  partial: boolean;
  partialReason: string | null;
  withheld: string | null;
  spells: RetentionSpell[];
  activeWithoutPayment: number;
  appleRows: number | null;
  customerFeedbackCount: number;
  engagementReadable: boolean;
  engagementGaps?: string[];
  hits: RetentionHit[];
  /** Null when the win read did not finish. Omitted means the same thing. */
  achievementFacts?: AchievementFact[] | null;
  measuredSignals: Array<{ id: string; label: string }>;
  /** Undefined: this read did not ask. Null: the read failed. */
  mobileActivity?: MobileActivityRow[] | null;
  mobileTiming?: MobileTimingRow[] | null;
  acquisitionReadable: boolean;
  landingReadable: boolean;
  experimentReadable: boolean;
  acquisition: RetentionAcquisition[];
  churnSurvey?: ChurnSurveyFacts;
  deletionReasons?: DeletionReasonReport;
  youreInVideo?: YoureInVideoEngagement;
  /** Null when completed deletions could not be read. */
  historyRemovedClerkIds?: string[] | null;
  /** Members left out of behavior comparisons because a product read stopped. */
  unreadableHistoryClerkIds?: string[];
  /** Paid invoices whose date is invoice creation because Stripe paid_at was missing. */
  invoicesWithoutPaidAt?: number;
  productFacts?: RetentionProductFacts;
  accessSupplements?: AccessSupplement[];
  trialJourneyMembers?: JourneyMember[];
  journeySms?: JourneySmsDelivery;
  journeyWithheldSignals?: string[];
  trialOmittedByCeiling?: number;
  /** Undefined: not asked. Null: the preference read failed. */
  currentPreferences?: CurrentPreferenceClass[] | null;
  feedbackCounts?: FeedbackCountFacts | null;
  enteredSpend?: EnteredSpendFacts | null;
  instrument?: import("@/lib/retention-instrument").InstrumentRead | null;
  onboardingFriction?: import("@/lib/retention-instrument").OnboardingFriction | null;
  storedWins?: import("@/lib/retention-derived-facts").StoredWinFacts | null;
  coachingOutcomes?: import("@/lib/retention-derived-facts").CoachingOutcomeFacts | null;
  deliveryEvidence?: {
    status: "ready" | "unavailable";
    note: string;
    accepted: number | null;
    delivered: number | null;
    undelivered: number | null;
    failed: number | null;
    withoutEvidence: number | null;
  } | null;
  /** Undefined: this calculation did not ask. Null: the goal-event read stopped. */
  goalTransitions?: import("@/lib/retention-goal-count").GoalCountEvent[] | null;
};

export type AccessSupplement = {
  kind: "past_due" | "billing_paused";
  clerkUserId: string | null;
  subscriptionId: string;
};

export type RetentionMilestone = {
  label: string;
  days: number;
  retained: number;
  ended: number;
  rejoined: number;
  unknown: number;
  immature: number;
  rate: string;
  coverage: string;
};

export type RetentionBand = { label: string; count: number };

export type RetentionMember = {
  clerkUserId: string;
  days: number;
  plan: string;
  state: "active" | "completed";
};

export type RetentionComparison = {
  label: string;
  window: "First 7 paid days" | "Free trial";
  usedRetained: number;
  usedMature: number;
  unusedRetained: number;
  unusedMature: number;
  usedRate: string;
  unusedRate: string;
  small: boolean;
};

export type RetentionGroup = {
  label: string;
  retained: number;
  ended: number;
  rejoined: number;
  unknown: number;
  immature: number;
  rate: string;
};

export type RetentionReadStatus = "not_loaded" | "unreadable" | "ready";

export type AnnualCohortCounts = {
  members: number;
  continuing: number;
  ended: number;
  unknown: number;
};

export type RetentionIntelligence = {
  status: RetentionReadStatus;
  partial: boolean;
  withheld: string | null;
  definition: string;
  milestones: RetentionMilestone[];
  completedCount: number;
  averageCompletedDays: string;
  medianCompletedDays: string;
  longestCompletedDays: string;
  longestActiveDays: string;
  activeCount: number;
  activeByBand: RetentionBand[];
  longestMembers: RetentionMember[];
  memberRequested: number;
  paymentFailure: number;
  otherKnown: number;
  unknownReason: number;
  endTimeUnknown: number;
  customerFeedbackCount: number;
  churnNote: string;
  engagementReadable: boolean;
  engagement: RetentionComparison[];
  trialEngagement: RetentionComparison[];
  engagementNote: string;
  engagementGaps: string[];
  monthlyActivity: MemberActivity;
  annualActivity: MemberActivity;
  monthlyBehavior: BehaviorRetention;
  annualBehavior: BehaviorRetention;
  monthlyAchievement: AchievementRetention;
  annualAchievement: AchievementRetention;
  monthlyMobile: MobilePopulationFacts;
  annualMobile: MobilePopulationFacts;
  acquisitionReadable: boolean;
  landingReadable: boolean;
  experimentReadable: boolean;
  sources: RetentionGroup[];
  campaigns: RetentionGroup[];
  content: RetentionGroup[];
  landings: RetentionGroup[];
  experiments: RetentionGroup[];
  cohortBuckets: AcquisitionCohortBucket[];
  sourceHiddenSmall: number;
  appleNote: string;
  currentAccess: CurrentMembershipAccess;
  annual: AnnualCohortCounts;
  unclassifiedMembers: number;
  limitations: string[];
  recommendedStep: string;
  bridge: string;
  churnSurvey?: ChurnSurveyFacts;
  deletionReasons?: DeletionReasonReport;
  /** Undefined on an older saved report. That is not a measured zero. */
  youreInVideo?: YoureInVideoEngagement;
  /** Count only. Deleted member ids are not stored in the report. */
  historyRemovedMembers?: number | null;
  productFacts?: RetentionProductFacts;
  customerJourney?: CustomerJourney;
  /** Undefined on an older saved report. That is not a measured zero. */
  derivedFacts?: DerivedRetentionFacts;
};

export type RetentionProductFacts = {
  status: "ready" | "unavailable" | "not_in_report";
  reason: string | null;
  notes: string[];
  activeGoalMembers: {
    zero: number | null;
    one: number | null;
    two: number | null;
    three: number | null;
    more: number | null;
  } | null;
  pausedGoalMembers: number | null;
  completedGoalMembers: number | null;
  goalEvents: Array<{ label: string; members: number; events: number }>;
  yesMembers: number | null;
  yesEvents: number | null;
  noMembers: number | null;
  noEvents: number | null;
  partialMembers: number | null;
  partialEvents: number | null;
  membersWithOutcomesOnSeveralGoals: number | null;
  medianDaysToFirstYes: string;
  medianDaysToFirstAcceptedText: string;
  medianDaysToFirstCoachingReply: string;
  medianDaysToFirstGoalWin: string;
  medianDaysToFirstProudMoment: string;
  pausedPreferenceMembers: number | null;
  savedScheduleMembers: number | null;
  defaultScheduleMembers: number | null;
  /** Open chains with no preference row. The product uses the default schedule. */
  noPreferenceRowMembers: number | null;
  preferenceOpenChains: number | null;
  /** Present when first-event times use the first hit on or after paid start. */
  timingRule?: "on_or_after_paid_start";
  acceptedSendsWithLifetimeEvidence: number | null;
  acceptedSendsWithoutLifetimeRecord: number | null;
  lifetimeReplyNote: string;
  /** Undefined on an older saved report. Null when this read could not classify schedules. */
  currentSchedule?: CurrentScheduleFacts | null;
};

export function productFactsNotInReport(): RetentionProductFacts {
  return {
    status: "not_in_report",
    reason: "This saved report was generated before these member-success counts. That is not zero.",
    notes: [],
    activeGoalMembers: null,
    pausedGoalMembers: null,
    completedGoalMembers: null,
    goalEvents: [],
    yesMembers: null,
    yesEvents: null,
    noMembers: null,
    noEvents: null,
    partialMembers: null,
    partialEvents: null,
    membersWithOutcomesOnSeveralGoals: null,
    medianDaysToFirstYes: "Not in this saved report.",
    medianDaysToFirstAcceptedText: "Not in this saved report.",
    medianDaysToFirstCoachingReply: "Not in this saved report.",
    medianDaysToFirstGoalWin: "Not in this saved report.",
    medianDaysToFirstProudMoment: "Not in this saved report.",
    pausedPreferenceMembers: null,
    savedScheduleMembers: null,
    defaultScheduleMembers: null,
    noPreferenceRowMembers: null,
    preferenceOpenChains: null,
    acceptedSendsWithLifetimeEvidence: null,
    acceptedSendsWithoutLifetimeRecord: null,
    lifetimeReplyNote: "Not in this saved report. That is not zero.",
  };
}

const UNMEASURED_HISTORY =
  "Victory Room visits and Film Room plays are recorded from October 28, 2026. They are not in these comparisons. Earlier time is unmeasured, not zero use. Account deletion removes stored SMS, Ask Pat, wins, and those events for that member. Missing history after deletion is not confirmed inactivity.";

const DEFINITION =
  "Monthly subscription survival. Entry is the first confirmed Stripe invoice with amount greater than zero for a Clerk member whose paid subscriptions are all monthly. Trial time is not counted. A member is continuously retained when that monthly subscription, or a later monthly subscription with no gap longer than one day, had not ended in Stripe at the milestone. Retained means the subscription had not ended. It does not prove product access was on that day, because Stripe status history is not stored. A current past-due or billing pause is not an ending and is not current product access. Today's status is not written backward onto an earlier day. Someone who canceled and paid again later is not counted as continuously retained. Members who are not old enough are left out. Annual subscribers are not in these rates. A member with both intervals, or with a missing interval, is unclassified and is not in these rates. Interval is the current Stripe price interval, not an older price on the same subscription.";

export function currentAccessNotInReport(): CurrentMembershipAccess {
  return {
    status: "not_in_report",
    entitledMonthly: null,
    entitledAnnual: null,
    entitledUnclassified: null,
    pastDue: null,
    billingPaused: null,
    pastDueWithoutPaidInvoice: null,
    billingPausedWithoutPaidInvoice: null,
    cancellationIntentStillEntitled: null,
    trialingWithPaidInvoice: null,
  };
}

const EMPTY_ANNUAL: AnnualCohortCounts = { members: 0, continuing: 0, ended: 0, unknown: 0 };

export const RETENTION_NOT_LOADED: RetentionIntelligence = emptyIntelligence({
  status: "not_loaded",
  definition: "Paid membership cohorts were not calculated in this snapshot.",
  bridge: "Long-term paid retention is calculated on Retention, not in this date range.",
  recommendedStep: "",
  limitations: [],
});

export function unreadableRetentionIntelligence(reason: string): RetentionIntelligence {
  return emptyIntelligence({
    status: "unreadable",
    definition: reason,
    bridge:
      "Long-term paid retention could not be read. Do not treat that as zero. Distribution totals on this page are unchanged.",
    recommendedStep: "Reload Retention after Stripe subscriptions and paid invoices can be read.",
    limitations: [`${reason} Do not treat that as zero retention.`],
  });
}

const ENTITLED_WITHOUT_END = new Set(["active", "past_due", "trialing"]);

/** Current Stripe price interval only. Dollar amount is ignored. */
export function retentionIntervalFromPrice(
  price:
    | { recurring?: { interval?: string | null } | null; unit_amount?: number | null }
    | string
    | null
    | undefined
): RetentionInterval {
  if (!price || typeof price === "string") return "other";
  const intervalRaw = price.recurring?.interval;
  if (intervalRaw === "year") return "year";
  if (intervalRaw === "month") return "month";
  return "other";
}

/**
 * Provider-accepted send rows. Evening is not a separate comparison:
 * `evening_checkin` stays inside the generic accepted-send signal.
 */
export function acceptedSendSignalIds(slot: string | null): string[] {
  if (slot === "morning") return ["coaching", "morning"];
  return ["coaching"];
}

export function partitionRetentionSpells(spells: RetentionSpell[]): {
  monthly: RetentionSpell[];
  annual: RetentionSpell[];
  unclassifiedMembers: number;
} {
  const byClerk = new Map<string, RetentionSpell[]>();
  for (const spell of spells) {
    if (!spell.clerkUserId) continue;
    const list = byClerk.get(spell.clerkUserId) ?? [];
    list.push(spell);
    byClerk.set(spell.clerkUserId, list);
  }
  const monthly: RetentionSpell[] = [];
  const annual: RetentionSpell[] = [];
  let unclassifiedMembers = 0;
  for (const list of byClerk.values()) {
    const intervals = new Set(list.map((spell) => spell.interval));
    if (intervals.size === 1 && intervals.has("month")) monthly.push(...list);
    else if (intervals.size === 1 && intervals.has("year")) annual.push(...list);
    else unclassifiedMembers += 1;
  }
  return { monthly, annual, unclassifiedMembers };
}

export function spellFromSubscription(input: {
  id: string;
  clerkUserId: string | null;
  paidAtMs: number[];
  status: string;
  endedAtMs: number | null;
  paused: boolean;
  interval: RetentionInterval;
  cancellationReason: string | null;
  trialStartMs: number | null;
  cancelAtPeriodEnd?: boolean;
}): RetentionSpell | null {
  const paid = input.paidAtMs.filter((value) => Number.isFinite(value));
  if (paid.length === 0) return null;
  const endedAtMs =
    input.endedAtMs != null && Number.isFinite(input.endedAtMs) ? input.endedAtMs : null;
  const openWithoutEnd = input.paused || ENTITLED_WITHOUT_END.has(input.status);
  const endKnown = endedAtMs != null || openWithoutEnd;
  const open = endedAtMs == null && openWithoutEnd;
  const accessNow = accessNowFromStatus({
    status: input.status,
    paused: input.paused,
    open,
    endKnown,
  });
  return {
    id: input.id,
    clerkUserId: input.clerkUserId?.trim() || null,
    paidStartMs: Math.min(...paid),
    endedAtMs: endKnown && !open ? endedAtMs : null,
    endKnown,
    open,
    interval: input.interval,
    cancellationReason: endKnown && !open ? input.cancellationReason : null,
    trialStartMs:
      input.trialStartMs != null && Number.isFinite(input.trialStartMs)
        ? input.trialStartMs
        : null,
    accessNow,
    cancelAtPeriodEnd: input.cancelAtPeriodEnd === true && accessNow === "entitled",
  };
}

function accessNowFromStatus(input: {
  status: string;
  paused: boolean;
  open: boolean;
  endKnown: boolean;
}): RetentionAccessNow {
  if (!input.open && !input.endKnown) return "unknown";
  if (!input.open) return "ended";
  if (input.paused) return "billing_paused";
  if (input.status === "past_due") return "past_due";
  if (input.status === "trialing") return "trialing";
  if (input.status === "active") return "entitled";
  return "unknown";
}

type Chain = {
  clerkUserId: string;
  startMs: number;
  endMs: number | null;
  endKnown: boolean;
  open: boolean;
  rejoined: boolean;
  interval: RetentionInterval;
  reason: string | null;
  trialStartMs: number | null;
};

type MilestoneOutcome = "immature" | "unknown" | "retained" | "ended" | "rejoined";

export function buildRetentionIntelligence(
  input: RetentionIntelligenceInput
): RetentionIntelligence {
  if (input.withheld) {
    return emptyIntelligence({
      status: "ready",
      partial: true,
      withheld: input.withheld,
      definition: DEFINITION,
      bridge:
        "Long-term paid retention is not measurable from this read. Do not treat that as zero. Open Retention for the coverage note.",
      recommendedStep:
        "Do not quote paid retention until the Stripe history read finishes. This is a data limit, not a churn incident.",
      limitations: [input.withheld],
      appleNote: appleNote(input.appleRows),
      churnSurvey: input.churnSurvey,
      deletionReasons: input.deletionReasons,
    });
  }

  const missingClerk = input.spells.filter((spell) => !spell.clerkUserId).length;
  const partition = partitionRetentionSpells(input.spells);
  const chainsByClerk = chainsByClerkFromSpells(partition.monthly);
  const annualChains = chainsByClerkFromSpells(partition.annual);
  const annual = summarizeAnnualCohort(partition.annual);
  const removalKnown = input.historyRemovedClerkIds != null;
  const removed = new Set(input.historyRemovedClerkIds ?? []);
  const unreadable = new Set(input.unreadableHistoryClerkIds ?? []);
  const keepForBehavior = (clerkUserId: string) =>
    !unreadable.has(clerkUserId) && (!removalKnown || !removed.has(clerkUserId));
  const behaviorChains = new Map([...chainsByClerk].filter(([clerkUserId]) => keepForBehavior(clerkUserId)));
  const annualBehaviorChains = new Map(
    [...annualChains].filter(([clerkUserId]) => keepForBehavior(clerkUserId))
  );
  const historyRemovedMembers = removalKnown
    ? new Set(
        [...chainsByClerk.keys(), ...annualChains.keys()].filter((clerkUserId) => removed.has(clerkUserId))
      ).size
    : null;
  const measuredSignals = input.measuredSignals.filter((signal) => signal.id !== "evening");
  const engagementGaps = input.engagementGaps ?? [];

  const milestones = RETENTION_MILESTONES.map((milestone) =>
    summarizeMilestone(milestone, chainsByClerk, input.nowMs)
  );
  const completed = completedDurations(chainsByClerk);
  const active = activeTenures(chainsByClerk, input.nowMs);
  const longest = longestMembers(chainsByClerk, input.nowMs);
  const churn = countChurn(chainsByClerk);
  const outcomes = new Map<string, MilestoneOutcome>();
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (first) outcomes.set(clerkUserId, outcomeAt(first, chains.length > 1, input.nowMs, 30));
  }
  const behaviorOutcomes = new Map<string, MilestoneOutcome>();
  for (const [clerkUserId, chains] of behaviorChains) {
    const first = chains[0];
    if (first) behaviorOutcomes.set(clerkUserId, outcomeAt(first, chains.length > 1, input.nowMs, 30));
  }
  const engagement = buildComparisons({
    chainsByClerk: behaviorChains,
    outcomes: behaviorOutcomes,
    hits: input.hits,
    signals: measuredSignals,
    readable: input.engagementReadable,
    window: "paid",
  });
  const trialEngagement = buildComparisons({
    chainsByClerk: behaviorChains,
    outcomes: behaviorOutcomes,
    hits: input.hits,
    signals: measuredSignals,
    readable: input.engagementReadable,
    window: "trial",
  });
  const grouped = groupAcquisition(chainsByClerk, outcomes, input);
  const endTimeUnknown = [...chainsByClerk.values()].filter((chains) => chains[0] && !chains[0].endKnown)
    .length;
  const limitations = buildLimitations({
    input,
    missingClerk,
    endTimeUnknown,
    activeWithoutPayment: input.activeWithoutPayment,
  });
  const d30 = milestones.find((milestone) => milestone.days === 30);
  const mature = d30 ? d30.retained + d30.ended + d30.rejoined : 0;
  const recommendedStep = input.partial
    ? "Do not quote these retention rates as the whole business. The Stripe read was partial."
    : mature === 0
      ? "No monthly member is old enough for day 30. Keep measuring. That is not an incident."
      : "Use monthly retention before changing acquisition. A higher rate in one source is an observation, not proof that the source is better.";
  const bridge = input.partial
    ? `Monthly retention in this read is partial. ${d30?.rate ?? "Not available"}. Do not treat it as the whole business. Open Retention for coverage.`
    : mature === 0
      ? "No monthly member is old enough for a 30-day retention rate. Annual subscribers are counted separately. Open Retention for the cohort rules."
      : `Monthly retention, day 30: ${d30?.rate ?? "Not available"}. Annual subscribers are not in this rate. Source detail is on Retention.`;
  const derivedFacts = deriveFacts(input, chainsByClerk, annualChains, keepForBehavior);

  return {
    status: "ready",
    partial: input.partial,
    withheld: null,
    definition: DEFINITION,
    milestones,
    completedCount: completed.length,
    averageCompletedDays: averageText(completed),
    medianCompletedDays: medianText(completed),
    longestCompletedDays: longestCompletedText(chainsByClerk),
    longestActiveDays: active.length === 0 ? "Not available" : `${Math.max(...active)} days`,
    activeCount: active.length,
    activeByBand: bands(active),
    longestMembers: longest,
    memberRequested: churn.memberRequested,
    paymentFailure: churn.paymentFailure,
    otherKnown: churn.otherKnown,
    unknownReason: churn.unknownReason,
    endTimeUnknown,
    customerFeedbackCount: input.customerFeedbackCount,
    churnNote:
      "A canceled subscription is not counted as a member request unless Stripe recorded cancellation_requested. A failed payment is an ending only when the paid membership has an end time. A current past-due or billing pause is not current product access and is not an ending. Stripe does not store the day access stopped, so those checkpoints stay with subscription survival and are not rewritten from today's status. The average of completed periods is not an expected lifetime.",
    engagementReadable: input.engagementReadable,
    engagement,
    trialEngagement,
    engagementNote: engagementNote(input.engagementReadable, engagementGaps),
    engagementGaps,
    monthlyActivity: buildMemberActivity({
      population: "Monthly",
      nowMs: input.nowMs,
      memberships: firstMemberships(behaviorChains),
      hits: input.hits,
      unavailableSignalIds: unavailableActivitySignals(engagementGaps, input.engagementReadable),
    }),
    annualActivity: buildMemberActivity({
      population: "Annual",
      nowMs: input.nowMs,
      memberships: firstMemberships(annualBehaviorChains),
      hits: input.hits,
      unavailableSignalIds: unavailableActivitySignals(engagementGaps, input.engagementReadable),
    }),
    monthlyBehavior: buildBehaviorRetention({
      population: "Monthly",
      nowMs: input.nowMs,
      memberships: behaviorMemberships(behaviorChains),
      hits: input.hits,
      unavailableSignalIds: unavailableActivitySignals(engagementGaps, input.engagementReadable),
    }),
    annualBehavior: buildBehaviorRetention({
      population: "Annual",
      nowMs: input.nowMs,
      memberships: behaviorMemberships(annualBehaviorChains),
      hits: input.hits,
      unavailableSignalIds: unavailableActivitySignals(engagementGaps, input.engagementReadable),
    }),
    monthlyAchievement: buildAchievementRetention({
      population: "Monthly",
      nowMs: input.nowMs,
      memberships: behaviorMemberships(behaviorChains),
      facts: input.achievementFacts ?? null,
    }),
    annualAchievement: buildAchievementRetention({
      population: "Annual",
      nowMs: input.nowMs,
      memberships: behaviorMemberships(annualBehaviorChains),
      facts: input.achievementFacts ?? null,
    }),
    monthlyMobile: buildMobilePopulationFacts({
      population: "Monthly",
      nowMs: input.nowMs,
      spells: partition.monthly,
      activity: input.mobileActivity,
      timing: input.mobileTiming,
    }),
    annualMobile: buildMobilePopulationFacts({
      population: "Annual",
      nowMs: input.nowMs,
      spells: partition.annual,
      activity: input.mobileActivity,
      timing: input.mobileTiming,
    }),
    acquisitionReadable: input.acquisitionReadable,
    landingReadable: input.landingReadable,
    experimentReadable: input.experimentReadable,
    sources: grouped.sources.rows,
    campaigns: grouped.campaigns.rows,
    content: grouped.content.rows,
    landings: grouped.landings.rows,
    experiments: grouped.experiments.rows,
    cohortBuckets: input.acquisitionReadable ? cohortBuckets(chainsByClerk, input) : [],
    sourceHiddenSmall: grouped.sources.hiddenSmall,
    appleNote: appleNote(input.appleRows),
    currentAccess: applyAccessSupplements(
      summarizeCurrentAccess(input.spells),
      input.spells,
      input.accessSupplements ?? []
    ),
    annual,
    unclassifiedMembers: partition.unclassifiedMembers,
    limitations,
    recommendedStep,
    bridge,
    churnSurvey: input.churnSurvey,
    deletionReasons: input.deletionReasons,
    youreInVideo: input.youreInVideo ?? youreInVideoNotInReport(),
    historyRemovedMembers,
    productFacts: withFirstTimes(input.productFacts ?? productFactsNotInReport(), behaviorChains, input.hits),
    customerJourney: buildCustomerJourney({
      nowMs: input.nowMs,
      members: [
        ...paidJourneyMembers("monthly_paid", behaviorChains, removed, unreadable),
        ...paidJourneyMembers("annual_paid", annualBehaviorChains, removed, unreadable),
        ...(input.trialJourneyMembers ?? []),
      ],
      hits: journeyHits(input.hits, input.achievementFacts),
      sms: input.journeySms ?? {
        accepted: null,
        delivered: null,
        failedOrUndelivered: null,
        nonComplianceInbound: null,
      },
      trialOmittedByCeiling: input.trialOmittedByCeiling ?? 0,
      withheldSignals: [
        ...(input.journeyWithheldSignals ?? []),
        ...(input.achievementFacts == null ? ["goal_win", "proud_moment", "onboarding_proud"] : []),
      ],
    }),
    derivedFacts,
  };
}

function withFirstTimes(
  facts: RetentionProductFacts,
  chainsByClerk: Map<string, Chain[]>,
  hits: RetentionHit[]
): RetentionProductFacts {
  return {
    ...facts,
    medianDaysToFirstAcceptedText: medianDaysToFirst(chainsByClerk, hits, "coaching"),
    medianDaysToFirstCoachingReply: medianDaysToFirst(chainsByClerk, hits, "coaching_reply"),
    medianDaysToFirstGoalWin: medianDaysToFirst(chainsByClerk, hits, "goal_win"),
    medianDaysToFirstProudMoment: medianDaysToFirst(chainsByClerk, hits, "proud_moment"),
    timingRule: "on_or_after_paid_start",
  };
}

function medianDaysToFirst(
  chainsByClerk: Map<string, Chain[]>,
  hits: RetentionHit[],
  signal: string
): string {
  const hitsByMember = new Map<string, number[]>();
  for (const hit of hits) {
    if (hit.signal !== signal) continue;
    const list = hitsByMember.get(hit.clerkUserId) ?? [];
    list.push(hit.atMs);
    hitsByMember.set(hit.clerkUserId, list);
  }
  const days: number[] = [];
  let onlyBeforePaidStart = 0;
  let onlyAfterMembership = 0;
  for (const [clerkUserId, chains] of chainsByClerk) {
    const start = chains[0]?.startMs;
    if (start == null) continue;
    const times = hitsByMember.get(clerkUserId) ?? [];
    let firstAfter: number | null = null;
    let sawBefore = false;
    let sawAfterEnd = false;
    for (const at of times) {
      if (at < start) {
        sawBefore = true;
        continue;
      }
      if (!eventDuringFirstChain(at, chains[0])) {
        sawAfterEnd = true;
        continue;
      }
      if (firstAfter == null || at < firstAfter) firstAfter = at;
    }
    if (sawBefore && firstAfter == null && !sawAfterEnd) onlyBeforePaidStart += 1;
    if (sawAfterEnd && firstAfter == null) onlyAfterMembership += 1;
    if (firstAfter == null) continue;
    days.push(Math.floor((firstAfter - start) / RETENTION_DAY_MS));
  }
  const afterEnd = `${onlyAfterMembership} members have a recorded event only after the paid membership ended and are not in this median.`;
  if (days.length === 0) {
    return `Not available. No recorded event during the first continuous paid period. ${onlyBeforePaidStart} members have a recorded event only before paid start. ${afterEnd} A later rejoin is not included. That is not zero and they are not slow.`;
  }
  return `${medianText(days)} among ${days.length} members whose first recorded event is on or after paid start and before that first continuous paid period ended. ${onlyBeforePaidStart} members have a recorded event only before paid start and are not in this median. ${afterEnd} A later rejoin is not included. Members with no recorded event are not counted as slow.`;
}

function eventDuringFirstChain(atMs: number, chain: Chain | undefined): boolean {
  if (!chain || atMs < chain.startMs) return false;
  if (chain.open || !chain.endKnown || chain.endMs == null) return true;
  return atMs < chain.endMs;
}

/** Windows for the first continuous paid period only. A later rejoin is outside this window. */
export function firstContinuousPaidWindows(
  spells: RetentionSpell[]
): Map<string, Array<{ startMs: number; endMs: number | null; open: boolean; endKnown: boolean }>> {
  const windows = new Map<
    string,
    Array<{ startMs: number; endMs: number | null; open: boolean; endKnown: boolean }>
  >();
  for (const [clerkUserId, chains] of chainsByClerkFromSpells(spells)) {
    const first = chains[0];
    if (!first) continue;
    windows.set(clerkUserId, [
      { startMs: first.startMs, endMs: first.endMs, open: first.open, endKnown: first.endKnown },
    ]);
  }
  return windows;
}

export type RetentionFactsContext = {
  asOfLabel: string;
  rangeLabel: string;
  cohortCalculatedAt: string | null;
  generationNote: string | null;
  payingMembers: string;
  trialsConverted: string;
  cancelledDuringTrial: string;
  finishedTrialWithoutPaid: string;
  unresolvedTrialPayments?: string;
  paidMembershipsEnded: string;
  churn: string;
  pastDueNow: string;
  paymentFailedInRange: string;
  freeWeekNow: string;
  stripeRevenue: string;
  payingMonthly?: string;
  payingAnnual?: string;
  stripeMrr?: string;
  stripeArpu?: string;
  billingPausedNow?: string;
  cancelIntentStillPaid?: string;
  firstEverPaying?: string;
  directPaid?: string;
  trialPaidByPayment?: string;
  reactivatedPaying?: string;
  churnVoluntary?: string;
  churnInvoluntary?: string;
  churnUnknownReason?: string;
  paymentHistoryNote?: string;
};

export function formatCompleteRetentionFacts(
  intel: RetentionIntelligence,
  context: RetentionFactsContext
): string {
  const cohortClock = context.cohortCalculatedAt ?? "Not calculated.";
  const clocks = [
    "COMPLETE RETENTION FACTS",
    `Current counts observed at: ${context.asOfLabel}`,
    `Date range: ${context.rangeLabel}. That range applies only to the current-count lines below. Milestones, activity, and later retention use the full paid history.`,
    `Retention cohorts calculated at: ${cohortClock}`,
  ];
  if (context.generationNote) clocks.push(context.generationNote);
  return [
    ...clocks,
    "Monthly members and annual members are separate. They are not added together.",
    "Missing data stays unavailable or unknown. It is not written as zero.",
    "",
    "CURRENT PAID COUNTS",
    "These are the counts already shown at the top of Retention. They are not the milestone denominators.",
    "Current paying members are Stripe active without billing pause, plus an Apple grant that is currently valid. Past due, billing pause, and a running trial are not included.",
    `Current paying members: ${context.payingMembers}`,
    `Paying monthly: ${context.payingMonthly ?? "Not in this copy."} Stripe monthly plus Apple. One identity is counted once. Two active Stripe prices use the last listed price.`,
    `Paying annual: ${context.payingAnnual ?? "Not in this copy."} Stripe annual. Not Apple.`,
    `Stripe monthly value: ${context.stripeMrr ?? "Not in this copy."} List price. Annual divided by 12. Not cash collected. Coupons are not applied. Apple is not included.`,
    `Average Stripe monthly value: ${context.stripeArpu ?? "Not in this copy."} Stripe members with a price only.`,
    `Stripe past due now: ${context.pastDueNow}. Not entitled. Not an ending.`,
    `Stripe billing paused now: ${context.billingPausedNow ?? "Not in this copy."} Not entitled. Not an ending.`,
    `Stripe cancellation requested, access remains: ${context.cancelIntentStillPaid ?? "Not in this copy."}`,
    `First-ever Stripe paying customers in this range: ${context.firstEverPaying ?? "Not in this copy."} First amount-greater-than-zero invoice. Not Apple. Not the trial-cohort rate.`,
    `Direct paid, no trial: ${context.directPaid ?? "Not in this copy."}`,
    `Trial-to-paid by payment date: ${context.trialPaidByPayment ?? "Not in this copy."} Part of the first-ever count.`,
    `Trial cohort that converted: ${context.trialsConverted}. Numerator and denominator are the same mature trials with a resolved payment result. A running trial is not a failure. An unresolved payment is not a failure.`,
    `Reactivated after a paid membership ended: ${context.reactivatedPaying ?? "Not in this copy."} A renewal on an open subscription is not this.`,
    `Cancelled during trial: ${context.cancelledDuringTrial}`,
    `Finished trial without paying: ${context.finishedTrialWithoutPaid}. Terminal unpaid only.`,
    `Trials with an unresolved payment: ${context.unresolvedTrialPayments ?? "Not in this copy."} Not a conversion failure.`,
    `Paid memberships ended: ${context.paidMembershipsEnded}`,
    `Stripe opening-subscriber churn: ${context.churn}. This is not the Day 30 survival rate.`,
    `Opening endings, voluntary: ${context.churnVoluntary ?? "Not in this copy."} Involuntary: ${context.churnInvoluntary ?? "Not in this copy."} Unknown reason: ${context.churnUnknownReason ?? "Not in this copy."}`,
    `Stripe payment failures in range: ${context.paymentFailedInRange}`,
    `Free week running now: ${context.freeWeekNow}`,
    `Stripe cash collected: ${context.stripeRevenue}. Gross of refunds. Not monthly value. Apple revenue is not in this number.`,
    context.paymentHistoryNote ?? "Payment-dated counts follow the live grid.",
    "",
    ...formatRetentionIntelligence(intel),
  ].join("\n");
}

export function formatRetentionIntelligence(intel: RetentionIntelligence): string[] {
  if (intel.status === "not_loaded") {
    return [
      "RETENTION INTELLIGENCE",
      "Paid membership cohorts were not calculated in this snapshot.",
    ];
  }
  if (intel.status === "unreadable") {
    return ["RETENTION INTELLIGENCE", intel.definition, "Do not treat that as zero retention."];
  }
  const lines = [
    "RETENTION INTELLIGENCE",
    intel.definition,
    intel.partial
      ? "PARTIAL. Do not quote this as the whole business."
      : "The Stripe subscription and paid-invoice reads finished.",
  ];
  if (intel.withheld) {
    lines.push(intel.withheld);
    lines.push(intel.appleNote);
    lines.push(...formatChurnSurveyLines(intel.churnSurvey));
    lines.push(...formatDeletionReasonLines(intel.deletionReasons));
    return lines;
  }
  lines.push("SUBSCRIPTION RETENTION");
  lines.push("Monthly survival is separate from annual membership. Unknown is not churn. Not old enough is not churn.");
  lines.push(
    "Retained means the paid subscription had not ended. It is not proof that product access was on that day. Opening-subscriber churn on the live grid is a different window and is not this Day-30 rate."
  );
  lines.push(...formatCurrentAccess(intel.currentAccess));
  for (const milestone of intel.milestones) {
    lines.push(
      `Monthly ${milestone.label}: ${milestone.rate}. Continuously retained ${milestone.retained}. Ended ${milestone.ended}. Rejoined ${milestone.rejoined}. Unknown ${milestone.unknown}. Not old enough ${milestone.immature}.`
    );
    lines.push(`Monthly ${milestone.label} coverage: ${milestone.coverage}`);
  }
  lines.push(
    `Annual members: ${intel.annual.members}. Continuing ${intel.annual.continuing}. Ended ${intel.annual.ended}. Unknown outcome ${intel.annual.unknown}. Not in the monthly rates. Not a renewal rate.`
  );
  lines.push(
    `Unclassified members: ${intel.unclassifiedMembers}. Mixed or unknown billing interval. Not in the monthly or annual counts.`
  );
  lines.push(
    `Completed monthly paid periods: ${intel.completedCount}. Average ${intel.averageCompletedDays}. Median ${intel.medianCompletedDays}. Longest completed ${intel.longestCompletedDays}. Longest active ${intel.longestActiveDays}.`
  );
  lines.push(
    "The average and median are completed monthly periods only. They are not the expected lifetime of a current member. Longest active is the longest open monthly subscription in this read, not a forecast."
  );
  lines.push(
    `Open monthly memberships in this read: ${intel.activeCount}. Tenure: ${intel.activeByBand
      .map((band) => `${band.label} ${band.count}`)
      .join(", ")}.`
  );
  lines.push(
    `Ended monthly periods: member-requested ${intel.memberRequested}, payment failure ${intel.paymentFailure}, other known ${intel.otherKnown}, unknown reason ${intel.unknownReason}. End time unknown ${intel.endTimeUnknown}.`
  );
  lines.push(intel.churnNote);
  lines.push(...formatChurnSurveyLines(intel.churnSurvey));
  lines.push(...formatDeletionReasonLines(intel.deletionReasons));
  lines.push(
    intel.customerFeedbackCount > 0
      ? `Stripe stored a feedback value on ${intel.customerFeedbackCount} ended memberships. Those words are not copied here.`
      : "No customer-written cancellation reason is stored on these ended memberships."
  );
  lines.push("MEMBER ACTIVITY OVER TIME");
  lines.push(...formatMemberActivity(intel.monthlyActivity));
  lines.push(...formatMemberActivity(intel.annualActivity));
  lines.push("BEHAVIOR VERSUS FUTURE RETENTION");
  lines.push(...formatBehaviorRetention(intel.monthlyBehavior));
  lines.push(...formatBehaviorRetention(intel.annualBehavior));
  lines.push("RECORDED WINS IN THE FIRST 30 PAID DAYS");
  lines.push(...formatAchievementRetention(intel.monthlyAchievement ?? achievementNotInReport("Monthly")));
  lines.push(...formatAchievementRetention(intel.annualAchievement ?? achievementNotInReport("Annual")));
  lines.push("MOBILE APP FACTS");
  lines.push(...formatMobilePopulation(intel.monthlyMobile ?? mobileFactsNotInReport("Monthly")));
  lines.push(...formatMobilePopulation(intel.annualMobile ?? mobileFactsNotInReport("Annual")));
  lines.push(...formatYoureInVideoEngagement(intel.youreInVideo));
  lines.push("EARLIER DAY-30 COMPARISONS");
  lines.push(intel.engagementNote);
  for (const gap of intel.engagementGaps) lines.push(gap);
  if (intel.engagement.length === 0) {
    lines.push("No first-paid-week comparison is available.");
  }
  for (const row of intel.engagement) {
    lines.push(
      `${row.window}, ${row.label}: day-30 survival if recorded ${row.usedRate}; day-30 survival if not recorded ${row.unusedRate}.${row.small ? " Small sample." : ""}`
    );
  }
  for (const row of intel.trialEngagement) {
    lines.push(
      `${row.window}, ${row.label}: day-30 survival if recorded ${row.usedRate}; day-30 survival if not recorded ${row.unusedRate}.${row.small ? " Small sample." : ""}`
    );
  }
  lines.push("ACQUISITION OBSERVATIONS");
  lines.push(
    intel.acquisitionReadable
      ? "Retention by first-touch source is an observation, not an experiment."
      : "Acquisition source could not be joined. Unknown is not filled in."
  );
  lines.push(...groupFactLines("Source", intel.sources, intel.acquisitionReadable ? "No source rows in this read." : "Acquisition source could not be joined."));
  if (intel.sourceHiddenSmall > 0) {
    lines.push(`${intel.sourceHiddenSmall} smaller source groups are not listed.`);
  }
  lines.push(...groupFactLines("Campaign", intel.campaigns, intel.acquisitionReadable ? "No campaign rows in this read." : "Campaigns could not be joined."));
  lines.push(...groupFactLines("Content", intel.content, intel.acquisitionReadable ? "No content rows in this read." : "Content could not be joined."));
  lines.push(...groupFactLines("Landing page", intel.landings, intel.landingReadable ? "No landing-page rows in this read." : "Landing page could not be joined."));
  lines.push(...groupFactLines("Controlled experiment", intel.experiments, intel.experimentReadable ? "No experiment rows in this read." : "Experiment exposure could not be joined."));
  lines.push(...formatStoredProductFacts(intel.productFacts));
  lines.push(...formatCustomerJourney(intel.customerJourney));
  lines.push(...formatDerivedRetentionFacts(intel.derivedFacts));
  lines.push("KNOWN MEASUREMENT GAPS");
  for (const limitation of intel.limitations) lines.push(limitation);
  lines.push(intel.appleNote);
  lines.push(intel.recommendedStep);
  return lines;
}

function groupFactLines(title: string, rows: RetentionGroup[], empty: string): string[] {
  if (rows.length === 0) return [`${title}: ${empty}`];
  return rows.map((row) => {
    const mature = row.retained + row.ended + row.rejoined;
    return `${title} ${row.label}: ${row.rate}. Continuously retained ${row.retained}. Ended ${row.ended}. Rejoined ${row.rejoined}. Unknown history ${row.unknown}. Not old enough ${row.immature}.${mature > 0 && mature < 15 ? " Small sample." : ""}`;
  });
}

function firstMemberships(chainsByClerk: Map<string, Chain[]>) {
  const memberships = [];
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (!first) continue;
    memberships.push({
      clerkUserId,
      startMs: first.startMs,
      endMs: first.endMs,
      endKnown: first.endKnown,
      open: first.open,
    });
  }
  return memberships;
}

function paidJourneyMembers(
  population: "monthly_paid" | "annual_paid",
  chainsByClerk: Map<string, Chain[]>,
  removed: Set<string>,
  unreadable: Set<string>
): JourneyMember[] {
  const members: JourneyMember[] = [];
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (!first) continue;
    members.push({
      key: clerkUserId,
      clerkUserId,
      clockMs: first.startMs,
      population,
      endMs: first.endMs,
      endKnown: first.endKnown,
      open: first.open,
      deleted: removed.has(clerkUserId),
      unreadable: unreadable.has(clerkUserId),
    });
  }
  return members;
}

function journeyHits(
  hits: RetentionHit[],
  facts: AchievementFact[] | null | undefined
): JourneyHit[] {
  const kept: JourneyHit[] = hits.filter((hit) => hit.signal !== "goal_win" && hit.signal !== "proud_moment");
  if (facts == null) return kept;
  for (const fact of facts) {
    if (fact.kind === "goal_win") {
      kept.push({ clerkUserId: fact.clerkUserId, atMs: fact.atMs, signal: "goal_win" });
    } else if (fact.milestone) {
      kept.push({ clerkUserId: fact.clerkUserId, atMs: fact.atMs, signal: "onboarding_proud" });
    } else {
      kept.push({ clerkUserId: fact.clerkUserId, atMs: fact.atMs, signal: "proud_moment" });
    }
  }
  return kept;
}

function applyAccessSupplements(
  access: CurrentMembershipAccess,
  spells: RetentionSpell[],
  supplements: AccessSupplement[]
): CurrentMembershipAccess {
  if (access.status !== "ready") return access;
  const entitled = new Set<string>();
  for (const spell of spells) {
    if (!spell.open || spellAccess(spell) !== "entitled") continue;
    entitled.add(spell.clerkUserId ?? `subscription:${spell.id}`);
  }
  const seen = new Set<string>();
  let pastDueWithoutPaidInvoice = 0;
  let billingPausedWithoutPaidInvoice = 0;
  let pastDue = access.pastDue ?? 0;
  let billingPaused = access.billingPaused ?? 0;
  for (const row of supplements) {
    const key = row.clerkUserId ?? `subscription:${row.subscriptionId}`;
    if (entitled.has(key) || seen.has(key)) continue;
    seen.add(key);
    if (row.kind === "past_due") {
      pastDue += 1;
      pastDueWithoutPaidInvoice += 1;
    } else {
      billingPaused += 1;
      billingPausedWithoutPaidInvoice += 1;
    }
  }
  return { ...access, pastDue, billingPaused, pastDueWithoutPaidInvoice, billingPausedWithoutPaidInvoice };
}

export function summarizeTextingPreferences(
  openClerkIds: readonly string[],
  rows: ReadonlyArray<{
    clerkUserId: string | null;
    pauseUntil: string | null;
    pauseIndefinite: boolean;
    hasSchedule: boolean;
  }>,
  nowMs: number
): {
  paused: number;
  savedSchedule: number;
  storedDefault: number;
  noRow: number;
  openChains: number;
} {
  const open = [...new Set(openClerkIds.filter((id) => id.trim().length > 0))];
  const byClerk = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!row.clerkUserId || byClerk.has(row.clerkUserId)) continue;
    byClerk.set(row.clerkUserId, row);
  }
  let paused = 0;
  let savedSchedule = 0;
  let storedDefault = 0;
  let noRow = 0;
  for (const clerk of open) {
    const row = byClerk.get(clerk);
    if (!row) {
      noRow += 1;
      continue;
    }
    const until = row.pauseUntil == null ? Number.NaN : Date.parse(row.pauseUntil);
    const timed = Number.isFinite(until) && until > nowMs;
    if (row.pauseIndefinite || timed) paused += 1;
    else if (row.hasSchedule) savedSchedule += 1;
    else storedDefault += 1;
  }
  return { paused, savedSchedule, storedDefault, noRow, openChains: open.length };
}

function behaviorMemberships(chainsByClerk: Map<string, Chain[]>): BehaviorMembership[] {
  const memberships: BehaviorMembership[] = [];
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (!first) continue;
    memberships.push({
      clerkUserId,
      startMs: first.startMs,
      endMs: first.endMs,
      endKnown: first.endKnown,
      open: first.open,
      hasLater: chains.length > 1,
      endReason: first.open ? null : first.reason,
    });
  }
  return memberships;
}

function deriveFacts(
  input: RetentionIntelligenceInput,
  monthlyChains: Map<string, Chain[]>,
  annualChains: Map<string, Chain[]>,
  keepForBehavior: (clerkUserId: string) => boolean
): DerivedRetentionFacts {
  try {
    return buildDerivedRetentionFacts({
      nowMs: input.nowMs,
      monthly: toDerivedMemberships(monthlyChains, keepForBehavior),
      annual: toDerivedMemberships(annualChains, keepForBehavior),
      hits: input.hits,
      trials: (input.trialJourneyMembers ?? [])
        .filter((member) => member.population === "trial" && member.trialOutcome)
        .map((member) => ({
          clerkUserId: member.clerkUserId,
          clockMs: member.clockMs,
          outcome: member.trialOutcome as "running" | "converted" | "canceled" | "ended_unpaid" | "unresolved",
        })),
      acquisitionReadable: input.acquisitionReadable,
      landingReadable: input.landingReadable,
      acquisition: input.acquisition.map((row) => ({
        clerkUserId: row.clerkUserId,
        source: row.source,
        campaign: row.campaign,
        content: row.content,
        landing: row.landing,
      })),
      engagementReadable: input.engagementReadable,
      productReady: input.productFacts?.status === "ready",
      withheldSignals: [
        ...(input.journeyWithheldSignals ?? []),
        ...(input.achievementFacts == null ? ["goal_win", "proud_moment", "onboarding_proud"] : []),
      ],
      platformStatus:
        input.mobileActivity === undefined
          ? "not_in_calculation"
          : input.mobileActivity === null
            ? "unavailable"
            : "ready",
      platformRows: (input.mobileActivity ?? []).map((row) => ({
        clerkUserId: row.clerkUserId,
        atMs: row.atMs,
        signal: row.signal,
        platform: row.platform,
        filmId: row.filmId ?? null,
      })),
      preferenceStatus:
        input.currentPreferences === undefined
          ? "not_in_calculation"
          : input.currentPreferences === null
            ? "unavailable"
            : "ready",
      preferences: input.currentPreferences ?? [],
      feedback: input.feedbackCounts ?? null,
      spend: input.enteredSpend ?? null,
      instrument: input.instrument,
      onboardingFriction: input.onboardingFriction,
      deliveryEvidence: input.deliveryEvidence,
      storedWins: input.storedWins,
      coachingOutcomes: input.coachingOutcomes,
      goalTransitions: input.goalTransitions,
      sms: input.journeySms
        ? {
            accepted: input.journeySms.accepted,
            delivered: input.journeySms.delivered,
            failedOrUndelivered: input.journeySms.failedOrUndelivered,
          }
        : null,
    });
  } catch (err) {
    console.warn("[retention] derived facts failed", {
      message: err instanceof Error ? err.name : "derived_failed",
    });
    return derivedFactsFailed();
  }
}

function toDerivedMemberships(
  chainsByClerk: Map<string, Chain[]>,
  keepForBehavior: (clerkUserId: string) => boolean
): DerivedMembership[] {
  const members: DerivedMembership[] = [];
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (!first) continue;
    members.push({
      clerkUserId,
      startMs: first.startMs,
      endMs: first.endMs,
      endKnown: first.endKnown,
      open: first.open,
      hasLater: chains.length > 1,
      reason: first.open ? null : first.reason,
      anyOpen: chains.some((chain) => chain.open),
      anyUnknown: chains.some((chain) => !chain.endKnown),
      activityEligible: keepForBehavior(clerkUserId),
    });
  }
  return members;
}

function chainsByClerkFromSpells(spells: RetentionSpell[]): Map<string, Chain[]> {
  const byClerk = new Map<string, RetentionSpell[]>();
  for (const spell of spells) {
    if (!spell.clerkUserId) continue;
    const list = byClerk.get(spell.clerkUserId) ?? [];
    list.push(spell);
    byClerk.set(spell.clerkUserId, list);
  }
  const chainsByClerk = new Map<string, Chain[]>();
  for (const [clerkUserId, list] of byClerk) {
    chainsByClerk.set(clerkUserId, chainSpells(clerkUserId, list));
  }
  return chainsByClerk;
}

function summarizeAnnualCohort(spells: RetentionSpell[]): AnnualCohortCounts {
  const counts = { members: 0, continuing: 0, ended: 0, unknown: 0 };
  for (const chains of chainsByClerkFromSpells(spells).values()) {
    counts.members += 1;
    if (chains.some((chain) => !chain.endKnown)) counts.unknown += 1;
    else if (chains.some((chain) => chain.open)) counts.continuing += 1;
    else counts.ended += 1;
  }
  return counts;
}

function chainSpells(clerkUserId: string, spells: RetentionSpell[]): Chain[] {
  const sorted = [...spells].sort(
    (a, b) => a.paidStartMs - b.paidStartMs || a.id.localeCompare(b.id)
  );
  const chains: Chain[] = [];
  let current: Chain | null = null;
  for (const spell of sorted) {
    if (!current) {
      current = startChain(clerkUserId, spell, false);
      continue;
    }
    const continuous =
      current.endKnown &&
      !current.open &&
      current.endMs != null &&
      spell.paidStartMs <= current.endMs + CONTINUITY_SLACK_MS;
    const overlapsOpen = current.open && current.endKnown;
    if (continuous || overlapsOpen) {
      absorb(current, spell);
    } else {
      chains.push(current);
      current = startChain(clerkUserId, spell, true);
    }
  }
  if (current) chains.push(current);
  return chains;
}

function startChain(clerkUserId: string, spell: RetentionSpell, rejoined: boolean): Chain {
  const chain: Chain = {
    clerkUserId,
    startMs: spell.paidStartMs,
    endMs: null,
    endKnown: true,
    open: false,
    rejoined,
    interval: spell.interval,
    reason: null,
    trialStartMs: spell.trialStartMs,
  };
  absorb(chain, spell);
  chain.startMs = spell.paidStartMs;
  chain.rejoined = rejoined;
  chain.trialStartMs = spell.trialStartMs;
  return chain;
}

function absorb(chain: Chain, spell: RetentionSpell) {
  if (spell.interval === "year") chain.interval = "year";
  else if (chain.interval !== "year" && spell.interval === "month") chain.interval = "month";
  if (!spell.endKnown) {
    chain.endKnown = false;
    chain.open = false;
    chain.endMs = null;
    chain.reason = null;
    return;
  }
  if (spell.open) {
    chain.open = true;
    chain.endKnown = true;
    chain.endMs = null;
    chain.reason = null;
    return;
  }
  if (chain.open) return;
  if (spell.endedAtMs != null && (chain.endMs == null || spell.endedAtMs > chain.endMs)) {
    chain.endMs = spell.endedAtMs;
    chain.reason = spell.cancellationReason;
  }
}

function outcomeAt(
  first: Chain,
  hasLater: boolean,
  nowMs: number,
  days: number
): MilestoneOutcome {
  const at = first.startMs + days * RETENTION_DAY_MS;
  if (nowMs < at) return "immature";
  if (!first.endKnown) return "unknown";
  if (first.open || (first.endMs != null && first.endMs >= at)) return "retained";
  return hasLater ? "rejoined" : "ended";
}

function summarizeMilestone(
  milestone: { label: string; days: number },
  chainsByClerk: Map<string, Chain[]>,
  nowMs: number
): RetentionMilestone {
  const counts = { retained: 0, ended: 0, rejoined: 0, unknown: 0, immature: 0 };
  for (const chains of chainsByClerk.values()) {
    const first = chains[0];
    if (!first) continue;
    counts[outcomeAt(first, chains.length > 1, nowMs, milestone.days)] += 1;
  }
  const mature = counts.retained + counts.ended + counts.rejoined;
  return {
    label: milestone.label,
    days: milestone.days,
    ...counts,
    rate: rateText(counts.retained, mature),
    coverage: `${counts.retained} continuously retained of ${mature} mature members. ${counts.unknown} unknown. ${counts.immature} not old enough. ${counts.rejoined} ended and paid again later, and are not continuously retained.`,
  };
}

function completedDurations(chainsByClerk: Map<string, Chain[]>): number[] {
  const days: number[] = [];
  for (const chains of chainsByClerk.values()) {
    for (const chain of chains) {
      if (chain.open || !chain.endKnown || chain.endMs == null) continue;
      days.push(Math.floor((chain.endMs - chain.startMs) / RETENTION_DAY_MS));
    }
  }
  return days;
}

function activeTenures(chainsByClerk: Map<string, Chain[]>, nowMs: number): number[] {
  const days: number[] = [];
  for (const chains of chainsByClerk.values()) {
    const open = chains.filter((chain) => chain.open && chain.endKnown);
    const current = open.sort((a, b) => b.startMs - a.startMs)[0];
    if (!current) continue;
    days.push(Math.max(0, Math.floor((nowMs - current.startMs) / RETENTION_DAY_MS)));
  }
  return days;
}

function longestCompletedText(chainsByClerk: Map<string, Chain[]>): string {
  const days = completedDurations(chainsByClerk);
  if (days.length === 0) return "Not available";
  return `${Math.max(...days)} days`;
}

function longestMembers(chainsByClerk: Map<string, Chain[]>, nowMs: number): RetentionMember[] {
  const rows: RetentionMember[] = [];
  for (const [clerkUserId, chains] of chainsByClerk) {
    let best: RetentionMember | null = null;
    for (const chain of chains) {
      if (!chain.endKnown) continue;
      const state = chain.open ? "active" : "completed";
      const end = chain.open ? nowMs : chain.endMs;
      if (end == null) continue;
      const days = Math.max(0, Math.floor((end - chain.startMs) / RETENTION_DAY_MS));
      if (!best || days > best.days) {
        best = { clerkUserId, days, plan: planLabel(chain.interval), state };
      }
    }
    if (best) rows.push(best);
  }
  return rows.sort((a, b) => b.days - a.days || a.clerkUserId.localeCompare(b.clerkUserId)).slice(0, 8);
}

function countChurn(chainsByClerk: Map<string, Chain[]>) {
  const counts = { memberRequested: 0, paymentFailure: 0, otherKnown: 0, unknownReason: 0 };
  for (const chains of chainsByClerk.values()) {
    for (const chain of chains) {
      if (chain.open || !chain.endKnown || chain.endMs == null) continue;
      const reason = chain.reason;
      if (reason === "cancellation_requested") counts.memberRequested += 1;
      else if (reason === "payment_failed") counts.paymentFailure += 1;
      else if (reason) counts.otherKnown += 1;
      else counts.unknownReason += 1;
    }
  }
  return counts;
}

function buildComparisons(args: {
  chainsByClerk: Map<string, Chain[]>;
  outcomes: Map<string, MilestoneOutcome>;
  hits: RetentionHit[];
  signals: Array<{ id: string; label: string }>;
  readable: boolean;
  window: "paid" | "trial";
}): RetentionComparison[] {
  if (!args.readable) return [];
  const hitsByMember = new Map<string, RetentionHit[]>();
  for (const hit of args.hits) {
    const list = hitsByMember.get(hit.clerkUserId) ?? [];
    list.push(hit);
    hitsByMember.set(hit.clerkUserId, list);
  }
  return args.signals.map((signal) => {
    let usedRetained = 0;
    let usedMature = 0;
    let unusedRetained = 0;
    let unusedMature = 0;
    for (const [clerkUserId, chains] of args.chainsByClerk) {
      const first = chains[0];
      const outcome = args.outcomes.get(clerkUserId);
      if (!first || (outcome !== "retained" && outcome !== "ended" && outcome !== "rejoined")) {
        continue;
      }
      const window = args.window === "paid" ? paidWeek(first) : trialWindow(first);
      if (!window) continue;
      const used = (hitsByMember.get(clerkUserId) ?? []).some(
        (hit) =>
          hit.signal === signal.id &&
          hit.atMs >= window.start &&
          hit.atMs < window.end &&
          (args.window === "trial" || eventDuringFirstChain(hit.atMs, first))
      );
      const retained = outcome === "retained";
      if (used) {
        usedMature += 1;
        if (retained) usedRetained += 1;
      } else {
        unusedMature += 1;
        if (retained) unusedRetained += 1;
      }
    }
    return {
      label: signal.label,
      window: args.window === "paid" ? "First 7 paid days" : "Free trial",
      usedRetained,
      usedMature,
      unusedRetained,
      unusedMature,
      usedRate: rateText(usedRetained, usedMature),
      unusedRate: rateText(unusedRetained, unusedMature),
      small: usedMature < SMALL_SAMPLE || unusedMature < SMALL_SAMPLE,
    };
  });
}

function engagementNote(readable: boolean, gaps: string[]): string {
  const base = readable
    ? "These percentages are monthly day-30 survival among members with and without the record. They are not the share of members who did the activity. They do not show that a feature caused someone to stay. Quiet coaching texts are not a system failure."
    : "First-week product use could not be read. Missing use is not treated as inactivity.";
  const gapClause =
    gaps.length > 0
      ? " A signal that could not be fully read is left out of these percentages."
      : "";
  return `${base}${gapClause} ${UNMEASURED_HISTORY}`;
}

function paidWeek(chain: Chain): { start: number; end: number } {
  return { start: chain.startMs, end: chain.startMs + 7 * RETENTION_DAY_MS };
}

function trialWindow(chain: Chain): { start: number; end: number } | null {
  if (chain.trialStartMs == null || chain.trialStartMs >= chain.startMs) return null;
  return { start: chain.trialStartMs, end: chain.startMs };
}

function cohortBuckets(
  chainsByClerk: Map<string, Chain[]>,
  input: RetentionIntelligenceInput
): AcquisitionCohortBucket[] {
  const acquisition = new Map(input.acquisition.map((row) => [row.clerkUserId, row]));
  const buckets = new Map<string, AcquisitionCohortBucket>();
  for (const [clerkUserId, chains] of chainsByClerk) {
    const first = chains[0];
    if (!first) continue;
    const row = acquisition.get(clerkUserId);
    const channel = row?.channel?.trim() || row?.source?.trim() || "Unknown";
    const campaign = row?.campaign?.trim() || "Unknown";
    const content = row?.content?.trim() || "Unknown";
    const production = contentProductionLabel(row?.production);
    const key = `${channel}\u0000${campaign}\u0000${content}\u0000${production}`;
    const bucket = buckets.get(key) ?? {
      channel,
      campaign,
      content,
      production,
      d30: emptyCohortCounts(),
      d60: emptyCohortCounts(),
      d90: emptyCohortCounts(),
    };
    addCohort(bucket.d30, outcomeAt(first, chains.length > 1, input.nowMs, 30));
    addCohort(bucket.d60, outcomeAt(first, chains.length > 1, input.nowMs, 60));
    addCohort(bucket.d90, outcomeAt(first, chains.length > 1, input.nowMs, 90));
    buckets.set(key, bucket);
  }
  return [...buckets.values()];
}

function emptyCohortCounts(): CohortCounts {
  return { retained: 0, ended: 0, rejoined: 0, unknown: 0, immature: 0 };
}

function addCohort(counts: CohortCounts, outcome: MilestoneOutcome) {
  counts[outcome] += 1;
}

function groupAcquisition(
  chainsByClerk: Map<string, Chain[]>,
  outcomes: Map<string, MilestoneOutcome>,
  input: RetentionIntelligenceInput
) {
  const acquisition = new Map(input.acquisition.map((row) => [row.clerkUserId, row]));
  const members = [...chainsByClerk.keys()].map((clerkUserId) => {
    const row = acquisition.get(clerkUserId);
    return {
      clerkUserId,
      outcome: outcomes.get(clerkUserId) ?? "unknown",
      source: row?.source ?? null,
      campaign: row?.campaign ?? null,
      content: row?.content ?? null,
      landing: row?.landing ?? null,
      experiment: row?.experiment ?? null,
    };
  });
  return {
    sources: groupBy(members, input.acquisitionReadable, (row) => row.source, "Unknown"),
    campaigns: groupBy(members, input.acquisitionReadable, (row) => row.campaign, "Unknown"),
    content: groupBy(members, input.acquisitionReadable, (row) => row.content, "Unknown"),
    landings: groupBy(members, input.landingReadable, (row) => row.landing, "Unknown"),
    experiments: groupBy(
      members,
      input.experimentReadable,
      (row) => row.experiment,
      "Not in a controlled experiment"
    ),
  };
}

function groupBy<T extends { outcome: MilestoneOutcome }>(
  members: T[],
  readable: boolean,
  labelOf: (row: T) => string | null,
  unknownLabel: string
): { rows: RetentionGroup[]; hiddenSmall: number } {
  if (!readable) return { rows: [], hiddenSmall: 0 };
  const buckets = new Map<string, RetentionGroup>();
  for (const member of members) {
    const label = labelOf(member)?.trim() || unknownLabel;
    const bucket = buckets.get(label) ?? {
      label,
      retained: 0,
      ended: 0,
      rejoined: 0,
      unknown: 0,
      immature: 0,
      rate: "Not available",
    };
    if (member.outcome === "retained") bucket.retained += 1;
    else if (member.outcome === "ended") bucket.ended += 1;
    else if (member.outcome === "rejoined") bucket.rejoined += 1;
    else if (member.outcome === "immature") bucket.immature += 1;
    else bucket.unknown += 1;
    buckets.set(label, bucket);
  }
  const rows = [...buckets.values()].map((row) => ({
    ...row,
    rate: rateText(row.retained, row.retained + row.ended + row.rejoined),
  }));
  const visible: RetentionGroup[] = [];
  let hiddenSmall = 0;
  const ranked = rows.sort((a, b) => matureOf(b) - matureOf(a) || a.label.localeCompare(b.label));
  for (const row of ranked) {
    const keep = row.label === unknownLabel || row.label === "Unknown" || matureOf(row) >= MIN_GROUP_MATURE;
    if (!keep) {
      hiddenSmall += 1;
      continue;
    }
    if (visible.length >= MAX_GROUPS && row.label !== unknownLabel && row.label !== "Unknown") {
      hiddenSmall += 1;
      continue;
    }
    visible.push(row);
  }
  return { rows: visible, hiddenSmall };
}

function matureOf(row: RetentionGroup): number {
  return row.retained + row.ended + row.rejoined;
}

function buildLimitations(args: {
  input: RetentionIntelligenceInput;
  missingClerk: number;
  endTimeUnknown: number;
  activeWithoutPayment: number;
}): string[] {
  const lines = [
    "Trial days are not included in paid tenure.",
    "Feature comparisons are observations. They do not show that a feature caused someone to stay.",
    "Source comparisons use the existing first-touch attribution. They are not controlled experiments.",
    "Member-written cancellation reasons are listed in Churn Intelligence. They are not split into monthly and annual, and they are not joined to earlier engagement, because a feedback row has no subscription id.",
    appleNote(args.input.appleRows),
  ];
  if (args.input.partial && args.input.partialReason) lines.push(args.input.partialReason);
  if (args.activeWithoutPayment > 0) {
    lines.push(
      `${args.activeWithoutPayment} active Stripe subscriptions have no confirmed paid invoice. They are not in the paid cohort and are not counted as churned.`
    );
  }
  if (args.endTimeUnknown > 0) {
    lines.push(
      `${args.endTimeUnknown} monthly memberships have no reliable end time. Their milestones are Unknown.`
    );
  }
  if (args.missingClerk > 0) {
    lines.push(
      `${args.missingClerk} paid subscriptions have no Clerk user id. They are unknown and were not matched another way.`
    );
  }
  if ((args.input.unreadableHistoryClerkIds?.length ?? 0) > 0) {
    lines.push(
      "Some members were left out of behavior comparisons because a product read stopped. They are not counted as inactive."
    );
  }
  if (args.input.historyRemovedClerkIds == null) {
    lines.push(
      "Completed account deletions could not be listed. A member whose history was deleted is not counted as inactive, and is also not removed from the behavior comparison, because this read cannot tell those cases apart."
    );
  } else if (args.input.historyRemovedClerkIds.length > 0) {
    lines.push(
      "Members with a completed account deletion are left out of behavior comparisons. Their missing texts and wins are not inactivity. They stay in subscription survival when Stripe still has the membership. Their ids are not copied into this report."
    );
  }
  lines.push(
    "Monthly rates include only members whose paid subscriptions are all monthly. Annual members and unclassified members are not in those denominators."
  );
  lines.push(
    "Billing interval is the current Stripe price interval. An older interval on the same subscription is not reconstructed. A past-due or billing-paused subscription can still be not-ended. That is not current product access, and it is not churn."
  );
  const missingPaidAt = args.input.invoicesWithoutPaidAt ?? 0;
  if (missingPaidAt > 0) {
    lines.push(
      `${missingPaidAt} paid invoices had no Stripe paid_at. Those cohort dates use invoice creation time, which is not a confirmed payment time.`
    );
  }
  if (!args.input.engagementReadable) {
    lines.push("First-week product use could not be read. That is not counted as inactivity.");
  }
  if (!args.input.acquisitionReadable) {
    lines.push("First-touch source could not be joined to paid members.");
  }
  return lines;
}

function spellAccess(spell: RetentionSpell): RetentionAccessNow {
  if (spell.accessNow) return spell.accessNow;
  if (!spell.open && !spell.endKnown) return "unknown";
  if (!spell.open) return "ended";
  return "entitled";
}

function summarizeCurrentAccess(spells: RetentionSpell[]): CurrentMembershipAccess {
  const byMember = new Map<string, RetentionSpell[]>();
  for (const spell of spells) {
    const key = spell.clerkUserId ?? `subscription:${spell.id}`;
    const list = byMember.get(key) ?? [];
    list.push(spell);
    byMember.set(key, list);
  }
  const counts = {
    entitledMonthly: 0,
    entitledAnnual: 0,
    entitledUnclassified: 0,
    pastDue: 0,
    billingPaused: 0,
    pastDueWithoutPaidInvoice: 0,
    billingPausedWithoutPaidInvoice: 0,
    cancellationIntentStillEntitled: 0,
    trialingWithPaidInvoice: 0,
  };
  for (const list of byMember.values()) {
    const open = list.filter((spell) => spell.open && spell.endKnown);
    if (open.length === 0) continue;
    const entitled = open.filter((spell) => spellAccess(spell) === "entitled");
    if (entitled.length > 0) {
      const intervals = new Set(entitled.map((spell) => spell.interval));
      if (intervals.size === 1 && intervals.has("month")) counts.entitledMonthly += 1;
      else if (intervals.size === 1 && intervals.has("year")) counts.entitledAnnual += 1;
      else counts.entitledUnclassified += 1;
      if (entitled.some((spell) => spell.cancelAtPeriodEnd === true)) {
        counts.cancellationIntentStillEntitled += 1;
      }
      continue;
    }
    if (open.some((spell) => spellAccess(spell) === "past_due")) {
      counts.pastDue += 1;
      continue;
    }
    if (open.some((spell) => spellAccess(spell) === "billing_paused")) {
      counts.billingPaused += 1;
      continue;
    }
    if (open.some((spell) => spellAccess(spell) === "trialing")) {
      counts.trialingWithPaidInvoice += 1;
    }
  }
  return { status: "ready", ...counts };
}

function formatStoredProductFacts(facts: RetentionProductFacts | undefined): string[] {
  if (!facts || facts.status === "not_in_report") {
    return [
      "MEMBER SUCCESS",
      "Member-success counts are not in this saved report. That is not zero. Generate the report again.",
    ];
  }
  const lines = ["MEMBER SUCCESS", ...(facts.notes ?? [])];
  if (facts.reason) lines.push(facts.reason);
  const goals = facts.activeGoalMembers;
  if (goals) {
    lines.push(
      `Open Stripe paid chains now: none ${goals.zero}, one ${goals.one}, two ${goals.two}, three ${goals.three}, more than three ${goals.more}. This is today's goal count, not the number of goals a member had on an earlier day.`
    );
  }
  lines.push(
    `Yes ${facts.yesMembers ?? "Not available"} members, ${facts.yesEvents ?? "Not available"} events. No ${facts.noMembers ?? "Not available"} members. Partial ${facts.partialMembers ?? "Not available"} members. Outcomes on more than one goal: ${facts.membersWithOutcomesOnSeveralGoals ?? "Not available"}. Silence is not a miss.`
  );
  lines.push(`Time to first yes during the paid membership: ${facts.medianDaysToFirstYes}`);
  if (facts.timingRule !== "on_or_after_paid_start") {
    lines.push(
      "Time to first accepted text, coaching reply, Goal Win, and Proud Moment used an earlier rule in this saved report. Generate the report again before quoting those times."
    );
  } else {
    lines.push(`Time to first accepted coaching text: ${facts.medianDaysToFirstAcceptedText}`);
    lines.push(`Time to first coaching reply: ${facts.medianDaysToFirstCoachingReply}`);
    lines.push(`Time to first Goal Win: ${facts.medianDaysToFirstGoalWin}`);
    lines.push(`Time to first Proud Moment: ${facts.medianDaysToFirstProudMoment}`);
  }
  if (facts.noPreferenceRowMembers == null) {
    lines.push(
      "Texting preferences in this saved report counted only members with a preference row. Members with no row were omitted. Generate the report again."
    );
  } else {
    lines.push(
      `Texting preferences among ${facts.preferenceOpenChains ?? "Not available"} open Stripe paid chains: paused ${facts.pausedPreferenceMembers ?? "Not available"}, saved weekday schedule ${facts.savedScheduleMembers ?? "Not available"}, preference row with no saved weekday schedule ${facts.defaultScheduleMembers ?? "Not available"}, no preference row ${facts.noPreferenceRowMembers}. A null weekday schedule is the product default, not a saved choice and not a pause. A missing row uses that same default. Scheduling behavior is unchanged.`
    );
  }
  lines.push(...formatCurrentScheduleLines(facts.currentSchedule));
  lines.push(
    `Lifetime-memory reference on accepted texts: ${facts.acceptedSendsWithLifetimeEvidence ?? "Not available"}. Unknown association: ${facts.acceptedSendsWithoutLifetimeRecord ?? "Not available"}. ${facts.lifetimeReplyNote}`
  );
  return lines;
}

function formatCurrentAccess(access: CurrentMembershipAccess | undefined): string[] {
  if (!access || access.status !== "ready") {
    return [
      "CURRENT PRODUCT ACCESS",
      "Current product access is not in this saved report. That is not zero. Generate the report again.",
    ];
  }
  return [
    "CURRENT PRODUCT ACCESS",
    "These counts are today's Stripe status. They are not the milestone denominators. A membership with no confirmed paid invoice is included here and is not in survival. Apple is not included. A past-due or billing-paused membership is not entitled and is not an ending.",
    `Entitled now, monthly: ${access.entitledMonthly}. Entitled now, annual: ${access.entitledAnnual}. Entitled now, interval not classified: ${access.entitledUnclassified}.`,
    `Past due now, not entitled, subscription not ended: ${access.pastDue}. Of those, ${access.pastDueWithoutPaidInvoice ?? 0} have no confirmed paid invoice and are not in the survival milestones.`,
    `Billing paused now, not entitled, subscription not ended: ${access.billingPaused}. Of those, ${access.billingPausedWithoutPaidInvoice ?? 0} have no confirmed paid invoice and are not in the survival milestones.`,
    "A member who also has an active subscription is counted as entitled, not as past due or paused. The live grid uses the same rule.",
    `Cancellation requested and paid access remains: ${access.cancellationIntentStillEntitled}.`,
    `Trialing with an earlier paid invoice: ${access.trialingWithPaidInvoice}.`,
  ];
}

function appleNote(appleRows: number | null): string {
  if (appleRows == null) {
    return "Apple memberships could not be counted. They are not in this paid cohort, and they are not counted as churned.";
  }
  return `Apple memberships are not in this paid cohort because a first confirmed Apple payment time is not stored. ${appleRows} Apple rows were seen. They are not counted as churned.`;
}

function bands(days: number[]): RetentionBand[] {
  const labels = [
    { label: "Under 30 days", test: (value: number) => value < 30 },
    { label: "30–59 days", test: (value: number) => value >= 30 && value < 60 },
    { label: "60–89 days", test: (value: number) => value >= 60 && value < 90 },
    { label: "90–179 days", test: (value: number) => value >= 90 && value < 180 },
    { label: "180–364 days", test: (value: number) => value >= 180 && value < 365 },
    { label: "365+ days", test: (value: number) => value >= 365 },
  ];
  return labels.map((band) => ({
    label: band.label,
    count: days.filter((value) => band.test(value)).length,
  }));
}

function rateText(retained: number, mature: number): string {
  if (mature <= 0) return "Not available";
  return `${Math.round((100 * retained) / mature)}% (${retained} of ${mature})`;
}

function averageText(values: number[]): string {
  if (values.length === 0) return "Not available";
  const total = values.reduce((sum, value) => sum + value, 0);
  return `${Math.round(total / values.length)} days`;
}

function medianText(values: number[]): string {
  if (values.length === 0) return "Not available";
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return `${value} days`;
}

function planLabel(interval: RetentionInterval): string {
  if (interval === "year") return "Annual";
  if (interval === "month") return "Monthly";
  return "Plan not specified";
}

function emptyIntelligence(args: {
  status: RetentionReadStatus;
  definition: string;
  bridge: string;
  recommendedStep: string;
  limitations: string[];
  partial?: boolean;
  withheld?: string | null;
  appleNote?: string;
  churnSurvey?: ChurnSurveyFacts;
  deletionReasons?: DeletionReasonReport;
}): RetentionIntelligence {
  return {
    status: args.status,
    partial: args.partial ?? false,
    withheld: args.withheld ?? null,
    definition: args.definition,
    milestones: [],
    completedCount: 0,
    averageCompletedDays: "Not available",
    medianCompletedDays: "Not available",
    longestCompletedDays: "Not available",
    longestActiveDays: "Not available",
    activeCount: 0,
    activeByBand: [],
    longestMembers: [],
    memberRequested: 0,
    paymentFailure: 0,
    otherKnown: 0,
    unknownReason: 0,
    endTimeUnknown: 0,
    customerFeedbackCount: 0,
    churnNote: "",
    engagementReadable: false,
    engagement: [],
    trialEngagement: [],
    engagementNote: "",
    engagementGaps: [],
    monthlyActivity: emptyMemberActivity("Monthly"),
    annualActivity: emptyMemberActivity("Annual"),
    monthlyBehavior: emptyBehaviorRetention("Monthly"),
    annualBehavior: emptyBehaviorRetention("Annual"),
    monthlyAchievement: emptyAchievementRetention("Monthly"),
    annualAchievement: emptyAchievementRetention("Annual"),
    monthlyMobile: mobileFactsNotInReport("Monthly"),
    annualMobile: mobileFactsNotInReport("Annual"),
    acquisitionReadable: false,
    landingReadable: false,
    experimentReadable: false,
    sources: [],
    campaigns: [],
    content: [],
    landings: [],
    experiments: [],
    cohortBuckets: [],
    sourceHiddenSmall: 0,
    appleNote: args.appleNote ?? "",
    currentAccess: currentAccessNotInReport(),
    annual: EMPTY_ANNUAL,
    unclassifiedMembers: 0,
    limitations: args.limitations,
    recommendedStep: args.recommendedStep,
    bridge: args.bridge,
    churnSurvey: args.churnSurvey,
    deletionReasons: args.deletionReasons,
  };
}
