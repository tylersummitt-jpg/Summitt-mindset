import "server-only";

import Stripe from "stripe";

import {
  becamePaidAfterTrial,
  cancelledDuringFreeTrial,
  humanFirstTouchLabel,
  isLikelySummittStripeSubscription,
  organicSocialPlatformLabel,
  trialPaymentOutcomeUnresolved,
  type GrowthStripeSubscription,
} from "@/lib/admin-subscriber-growth-pure";
import { parseContentProduction } from "@/lib/content-production";
import { earliestQualifyingLandingPath } from "@/lib/landing-page-performance";
import {
  buildRetentionIntelligence,
  partitionRetentionSpells,
  retentionIntervalFromPrice,
  firstContinuousPaidWindows,
  spellFromSubscription,
  unreadableRetentionIntelligence,
  type AccessSupplement,
  type RetentionAcquisition,
  type RetentionHit,
  type RetentionIntelligence,
  type RetentionInterval,
} from "@/lib/retention-intelligence";
import type { JourneyMember, JourneyTrialOutcome } from "@/lib/retention-journey";
import { getRecognizedSummittPriceIds } from "@/lib/stripe-recognized-price-ids";
import {
  classifyActiveAchievement,
  ONBOARDING_WIN_KEY_PREFIX,
  type AchievementFact,
} from "@/lib/retention-behavior-retention";
import {
  activityRowFromEvent,
  timingRowFromEvent,
  ENGAGEMENT_EVENT_TYPES,
  TIMING_EVENT_TYPES,
  type MobileActivityRow,
  type MobileTimingRow,
} from "@/lib/mobile-measurement";
import { smsBehaviorFromRows } from "@/lib/retention-sms-behavior";
import { productFactsNotInReport, type RetentionProductFacts } from "@/lib/retention-intelligence";
import { listAdSpendInRange } from "@/lib/admin-ad-spend";
import type {
  CurrentPreferenceClass,
  EnteredSpendFacts,
  CoachingOutcomeFacts,
  FeedbackCountFacts,
  StoredWinFacts,
} from "@/lib/retention-derived-facts";
import { loadRetentionProductFacts } from "@/lib/retention-product-facts.server";
import {
  INSTRUMENT_COVERAGE_NOTE,
  INSTRUMENT_READ_GROUPS,
  instrumentCapacityWarning,
  type InstrumentGroup,
  type InstrumentRead,
  type OnboardingFriction,
} from "@/lib/retention-instrument";
import { supabaseServer } from "@/lib/supabase-server";
import {
  buildChurnSurveyFacts,
  churnSurveyNotCalculated,
  metadataFlag,
  splitWrittenFeedbackCounts,
  surveyVersionFromMetadata,
  type CancellationFeedbackFact,
  type ChurnSurveyFacts,
} from "@/lib/churn-survey-facts";
import { loadDeletionReasonReport } from "@/lib/account-deletion/account-deletion-reason.server";
import { deletionReasonsUnavailable } from "@/lib/account-deletion/deletion-reason-facts";
import { EXIT_SURVEY_VERSION } from "@/lib/exit-survey";
import { isAppleRowCurrentlyGranting } from "@/lib/summitt-membership-entitlement";
import {
  aggregateYoureInVideoMembers,
  YOURE_IN_VIDEO_EVENT_TYPES,
  youreInVideoUnavailable,
  type YoureInVideoEngagement,
} from "@/lib/youre-in-video";

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const CHUNK = 80;
const ENGAGEMENT_MEMBER_CEILING = 4000;
const ENGAGEMENT_PAGE_ROWS = 500;
const ENGAGEMENT_DEFAULT_MAX_PAGES = 40;
const SMS_HISTORY_MAX_PAGES = 40;

const UNREADABLE = "Stripe subscriptions or paid invoices could not be read.";
const WITHHELD =
  "Paid invoices stopped before the full history, newest first. First payment dates would be unreliable, so cohort rates are not shown. This is not zero retention.";

export async function loadRetentionIntelligence(
  now: Date,
  preloaded: { complete: boolean; subs: GrowthStripeSubscription[] } | null,
  deadlineMs?: number
): Promise<RetentionIntelligence> {
  if (!preloaded || (!preloaded.complete && preloaded.subs.length === 0)) {
    return unreadableRetentionIntelligence(UNREADABLE);
  }
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return unreadableRetentionIntelligence(UNREADABLE);
  try {
    const stripe = new Stripe(key);
    let churnSurvey = churnSurveyNotCalculated(
      "Cancellation survey counts could not be read. That is not zero."
    );
    try {
      churnSurvey = await loadChurnSurveyFacts(deadlineMs);
    } catch (err) {
      console.warn("[retention] cancellation survey read failed", {
        message: err instanceof Error ? err.name : "survey_read_failed",
      });
    }
    let deletionReasons = deletionReasonsUnavailable();
    try {
      deletionReasons = await loadDeletionReasonReport();
    } catch (err) {
      console.warn("[retention] deletion reason report failed", {
        message: err instanceof Error ? err.name : "deletion_reason_report_failed",
      });
    }
    const subscriptions = {
      rows: preloaded.subs.map(fromGrowthSubscription),
      complete: preloaded.complete,
    };
    const invoices = await listPaidInvoices(stripe, deadlineMs);
    const appleRows = await countAppleRows();
    if (!invoices.complete) {
      const withheld = buildRetentionIntelligence({
        nowMs: now.getTime(),
        partial: true,
        partialReason: WITHHELD,
        withheld: WITHHELD,
        spells: [],
        activeWithoutPayment: 0,
        appleRows,
        customerFeedbackCount: 0,
        engagementReadable: false,
        engagementGaps: [],
        hits: [],
        measuredSignals: [],
        acquisitionReadable: false,
        landingReadable: false,
        experimentReadable: false,
        acquisition: [],
        churnSurvey,
        deletionReasons,
        invoicesWithoutPaidAt: invoices.invoicesWithoutPaidAt,
      });
      return withheld;
    }

    const paidAtBySubscription = new Map<string, number[]>();
    for (const invoice of invoices.rows) {
      const list = paidAtBySubscription.get(invoice.subscriptionId) ?? [];
      list.push(invoice.paidAtMs);
      paidAtBySubscription.set(invoice.subscriptionId, list);
    }

    const recognized = new Set(getRecognizedSummittPriceIds());
    const spells = [];
    const feedbackSpellIds = new Set<string>();
    const accessSupplements: AccessSupplement[] = [];
    let activeWithoutPayment = 0;
    for (const row of subscriptions.rows) {
      if (!isLikelySummittStripeSubscription(row.growth, recognized)) continue;
      const paidAtMs = paidAtBySubscription.get(row.id) ?? [];
      const spell = spellFromSubscription({
        id: row.id,
        clerkUserId: row.clerkUserId,
        paidAtMs,
        status: row.growth.status,
        endedAtMs: row.endedAtMs,
        paused: row.paused,
        interval: row.interval,
        cancellationReason: row.cancellationReason,
        trialStartMs: row.trialStartMs,
        cancelAtPeriodEnd: row.growth.cancel_at_period_end === true,
      });
      if (!spell) {
        const ended =
          row.endedAtMs != null ||
          row.growth.status === "canceled" ||
          row.growth.status === "incomplete_expired";
        if (!ended && row.paused) {
          accessSupplements.push({
            kind: "billing_paused",
            clerkUserId: row.clerkUserId,
            subscriptionId: row.id,
          });
        } else if (!ended && row.growth.status === "past_due") {
          accessSupplements.push({
            kind: "past_due",
            clerkUserId: row.clerkUserId,
            subscriptionId: row.id,
          });
        } else if (row.growth.status === "active" && !row.paused) {
          activeWithoutPayment += 1;
        }
        continue;
      }
      spells.push(spell);
      if (spell.endKnown && !spell.open && row.customerFeedback) feedbackSpellIds.add(spell.id);
    }

    const monthlySpellIds = new Set(partitionRetentionSpells(spells).monthly.map((spell) => spell.id));
    const customerFeedbackCount = spells.filter(
      (spell) => monthlySpellIds.has(spell.id) && feedbackSpellIds.has(spell.id)
    ).length;

    const clerkIds = [
      ...new Set(spells.map((spell) => spell.clerkUserId).filter((id): id is string => Boolean(id))),
    ];
    const currentClerkIds = [
      ...new Set(
        spells
          .filter((spell) => spell.open && spell.clerkUserId)
          .map((spell) => spell.clerkUserId as string)
      ),
    ];
    let youreInVideo = youreInVideoUnavailable(
      "You're In! video events could not be read. They are not shown as zero."
    );
    let welcomeVideoHits: RetentionHit[] = [];
    try {
      const video = await loadYoureInVideoEvents(deadlineMs);
      youreInVideo = video.engagement;
      welcomeVideoHits = video.hits;
    } catch (err) {
      console.warn("[retention] you're in video read failed", {
        message: err instanceof Error ? err.name : "youre_in_video_read_failed",
      });
    }
    const trialJourney = trialJourneyMembers({
      rows: subscriptions.rows,
      recognized,
      paidAtBySubscription,
      nowMs: now.getTime(),
    });
    const paidClerkSet = new Set(clerkIds);
    const trialOnlyClerks = [
      ...new Set(
        trialJourney.members
          .map((member) => member.clerkUserId)
          .filter((id): id is string => Boolean(id && !paidClerkSet.has(id)))
      ),
    ];
    const trialRoom = Math.max(0, ENGAGEMENT_MEMBER_CEILING - clerkIds.length);
    const includedTrialClerks = trialOnlyClerks.slice(0, trialRoom);
    const trialOmittedByCeiling = trialOnlyClerks.length - includedTrialClerks.length;
    const includedTrialSet = new Set(includedTrialClerks);
    const engagement = await loadEngagement([...clerkIds, ...includedTrialClerks], deadlineMs);
    const deletedClerkIds = await loadCompletedDeletionClerkIds(deadlineMs);
    const paidStartByClerk = new Map<string, number>();
    for (const spell of spells) {
      if (!spell.clerkUserId) continue;
      const current = paidStartByClerk.get(spell.clerkUserId);
      if (current == null || spell.paidStartMs < current) paidStartByClerk.set(spell.clerkUserId, spell.paidStartMs);
    }
    let productFacts:
      | (RetentionProductFacts & {
          journeyHits: RetentionHit[];
          preferenceClasses: CurrentPreferenceClass[] | null;
          goalTransitions: import("@/lib/retention-goal-count").GoalCountEvent[] | null;
        })
      | undefined;
    try {
      productFacts = await loadRetentionProductFacts({
        currentClerkIds,
        historicalClerkIds: [...new Set([...clerkIds, ...includedTrialClerks])],
        paidStartByClerk,
        paidWindowsByClerk: firstContinuousPaidWindows(spells),
        historyRemovedClerkIds: deletedClerkIds,
        deadlineMs,
      });
    } catch (err) {
      console.warn("[retention] product facts failed", {
        message: err instanceof Error ? err.name : "product_facts_failed",
      });
      productFacts = {
        ...productFactsNotInReport(),
        status: "unavailable",
        reason: "Member-success counts could not be read. They are not shown as zero.",
        journeyHits: [],
        preferenceClasses: null,
        currentSchedule: null,
        goalTransitions: null,
      };
    }
    const acquisition =
      deadlineMs != null && Date.now() >= deadlineMs
        ? { readable: false, landingReadable: false, experimentReadable: false, rows: [] as RetentionAcquisition[] }
        : await loadAcquisition(clerkIds, deadlineMs);

    const removed = new Set(deletedClerkIds ?? []);
    const unreadable = new Set(engagement.unreadableClerkIds);
    const trialMembers = trialJourney.members.map((member) => ({
      ...member,
      deleted: member.clerkUserId != null && removed.has(member.clerkUserId),
      unreadable:
        member.unreadable ||
        (member.clerkUserId != null &&
          (unreadable.has(member.clerkUserId) ||
            (!paidClerkSet.has(member.clerkUserId) && !includedTrialSet.has(member.clerkUserId)))),
    }));
    const journeyWithheld = [
      ...(youreInVideo.status === "ready" ? [] : ["welcome_video"]),
      ...(productFacts.status === "unavailable"
        ? ["initial_goal", "first_recorded_activation", "new_active_goal", "new_saved_goal", "goal_completed"]
        : []),
    ];
    const { journeyHits: productJourneyHits, preferenceClasses, goalTransitions, ...productFactFields } = productFacts;
    const feedbackCounts = await loadFeedbackCountFacts(deadlineMs);
    const enteredSpend = await loadEnteredSpend(deadlineMs);
    const filmIds = (engagement.mobileActivity ?? [])
      .map((row) => row.filmId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const instrument = await loadInstrumentFacts(clerkIds, filmIds, deadlineMs);
    const onboardingFriction = await loadOnboardingFriction(spells, deadlineMs);
    const deliveryEvidence = await loadDeliveryEvidence(deadlineMs);
    const coachingOutcomes = await loadCoachingOutcomes(deadlineMs);
    return buildRetentionIntelligence({
      nowMs: now.getTime(),
      partial: !subscriptions.complete,
      partialReason: subscriptions.complete
        ? null
        : "The Stripe subscription list stopped early. These rates are not the whole business.",
      withheld: null,
      spells,
      activeWithoutPayment,
      appleRows,
      customerFeedbackCount,
      engagementReadable: engagement.readable,
      engagementGaps: engagement.gaps,
      hits: [...engagement.hits, ...welcomeVideoHits, ...productJourneyHits],
      mobileActivity: engagement.mobileActivity,
      mobileTiming: engagement.mobileTiming,
      achievementFacts: engagement.achievementFacts,
      measuredSignals: engagement.signals,
      acquisitionReadable: acquisition.readable,
      landingReadable: acquisition.landingReadable,
      experimentReadable: acquisition.experimentReadable,
      acquisition: acquisition.rows,
      churnSurvey,
      deletionReasons,
      youreInVideo,
      historyRemovedClerkIds: deletedClerkIds,
      unreadableHistoryClerkIds: engagement.unreadableClerkIds,
      productFacts: productFactFields,
      invoicesWithoutPaidAt: invoices.invoicesWithoutPaidAt,
      accessSupplements,
      trialJourneyMembers: trialMembers,
      journeySms: engagement.delivery,
      journeyWithheldSignals: journeyWithheld,
      trialOmittedByCeiling,
      currentPreferences: preferenceClasses,
      feedbackCounts,
      enteredSpend,
      instrument,
      onboardingFriction,
      deliveryEvidence,
      storedWins: engagement.storedWins,
      coachingOutcomes,
      goalTransitions,
    });
  } catch (err) {
    console.warn("[retention] billing read failed", {
      reason: err instanceof Error ? err.message : "retention_read_failed",
    });
    return unreadableRetentionIntelligence(UNREADABLE);
  }
}

type ListedSubscription = {
  id: string;
  growth: GrowthStripeSubscription;
  clerkUserId: string | null;
  endedAtMs: number | null;
  paused: boolean;
  interval: RetentionInterval;
  cancellationReason: string | null;
  customerFeedback: boolean;
  trialStartMs: number | null;
};

function fromGrowthSubscription(sub: GrowthStripeSubscription): ListedSubscription {
  const price = sub.items?.data?.[0]?.price;
  const interval = retentionIntervalFromPrice(price);
  const feedback = sub.cancellation_feedback?.trim() ?? "";
  return {
    id: sub.id,
    growth: sub,
    clerkUserId: sub.metadata?.userId?.trim() || null,
    endedAtMs: typeof sub.ended_at === "number" ? sub.ended_at * 1000 : null,
    paused: Boolean(sub.pause_collection),
    interval,
    cancellationReason: sub.cancellation_reason ?? null,
    customerFeedback: feedback.length > 0,
    trialStartMs: typeof sub.trial_start === "number" ? sub.trial_start * 1000 : null,
  };
}

function trialJourneyMembers(args: {
  rows: ListedSubscription[];
  recognized: ReadonlySet<string>;
  paidAtBySubscription: ReadonlyMap<string, number[]>;
  nowMs: number;
}): { members: JourneyMember[] } {
  const byKey = new Map<string, JourneyMember>();
  for (const row of args.rows) {
    if (!isLikelySummittStripeSubscription(row.growth, args.recognized)) continue;
    if (row.trialStartMs == null) continue;
    const paidAt = args.paidAtBySubscription.get(row.id) ?? [];
    const paid = paidAt.length > 0;
    const outcome = trialOutcome(row, paid, args.nowMs);
    const end = trialEndMs(row, outcome);
    const convertedAtMs = outcome === "converted" && paidAt.length > 0 ? Math.min(...paidAt) : null;
    const next: JourneyMember = {
      key: row.id,
      clerkUserId: row.clerkUserId,
      clockMs: row.trialStartMs,
      population: "trial",
      endMs: end.endMs,
      endKnown: end.endKnown,
      open: end.open,
      deleted: false,
      unreadable: false,
      trialOutcome: outcome,
      convertedAtMs,
      attemptEndMs: attemptEndMs(row, outcome, convertedAtMs),
    };
    const existing = byKey.get(row.id);
    if (
      existing &&
      (existing.clockMs !== next.clockMs ||
        existing.trialOutcome !== next.trialOutcome ||
        existing.convertedAtMs !== next.convertedAtMs ||
        existing.attemptEndMs !== next.attemptEndMs)
    ) {
      byKey.set(row.id, {
        ...existing,
        trialOutcome: "unresolved",
        open: false,
        endMs: null,
        endKnown: false,
        convertedAtMs: null,
        attemptEndMs: null,
      });
      continue;
    }
    byKey.set(row.id, next);
  }
  return { members: [...byKey.values()] };
}

function trialOutcome(row: ListedSubscription, paid: boolean, nowMs: number): JourneyTrialOutcome {
  if (paid || becamePaidAfterTrial(row.growth, paid)) return "converted";
  if (cancelledDuringFreeTrial(row.growth)) return "canceled";
  if (row.growth.status === "trialing" && (row.growth.trial_end == null || row.growth.trial_end * 1000 > nowMs)) {
    return "running";
  }
  if (trialPaymentOutcomeUnresolved(row.growth, paid)) return "unresolved";
  return "ended_unpaid";
}

function trialEndMs(
  row: ListedSubscription,
  outcome: JourneyTrialOutcome
): { endMs: number | null; endKnown: boolean; open: boolean } {
  if (outcome === "converted" || outcome === "running") {
    return { endMs: null, endKnown: true, open: true };
  }
  if (outcome === "unresolved") return { endMs: null, endKnown: false, open: false };
  const bound = trialBoundMs(row);
  if (bound == null) return { endMs: null, endKnown: false, open: false };
  return { endMs: bound, endKnown: true, open: false };
}

function attemptEndMs(
  row: ListedSubscription,
  outcome: JourneyTrialOutcome,
  convertedAtMs: number | null
): number | null {
  const trialEnd = typeof row.growth.trial_end === "number" ? row.growth.trial_end * 1000 : null;
  if (outcome === "converted") {
    if (trialEnd == null || convertedAtMs == null) return null;
    return Math.min(trialEnd, convertedAtMs);
  }
  if (outcome === "running") return trialEnd;
  return trialBoundMs(row);
}

function trialBoundMs(row: ListedSubscription): number | null {
  const canceled = typeof row.growth.canceled_at === "number" ? row.growth.canceled_at * 1000 : null;
  const trialEnd = typeof row.growth.trial_end === "number" ? row.growth.trial_end * 1000 : null;
  const times = [canceled, row.endedAtMs, trialEnd].filter(
    (value): value is number => value != null && Number.isFinite(value)
  );
  if (times.length === 0) return null;
  return Math.min(...times);
}

async function listPaidInvoices(
  stripe: Stripe,
  deadlineMs?: number
): Promise<{
  rows: Array<{ subscriptionId: string; paidAtMs: number }>;
  complete: boolean;
  invoicesWithoutPaidAt: number;
}> {
  const rows: Array<{ subscriptionId: string; paidAtMs: number }> = [];
  let invoicesWithoutPaidAt = 0;
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (deadlineMs != null && Date.now() >= deadlineMs) {
      return { rows, complete: false, invoicesWithoutPaidAt };
    }
    const res = await stripe.invoices.list({
      status: "paid",
      limit: PAGE_SIZE,
      starting_after: startingAfter,
    });
    for (const invoice of res.data) {
      if (!(invoice.amount_paid > 0)) continue;
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (!subscriptionId) continue;
      const paidAt = (
        invoice as { status_transitions?: { paid_at?: number | null } }
      ).status_transitions?.paid_at;
      const paidAtKnown = typeof paidAt === "number";
      const paidAtUnix = paidAtKnown ? paidAt : invoice.created;
      if (typeof paidAtUnix !== "number" || !Number.isFinite(paidAtUnix)) continue;
      if (!paidAtKnown) invoicesWithoutPaidAt += 1;
      rows.push({ subscriptionId, paidAtMs: paidAtUnix * 1000 });
    }
    if (!res.has_more) return { rows, complete: true, invoicesWithoutPaidAt };
    startingAfter = res.data[res.data.length - 1]?.id;
    if (!startingAfter) return { rows, complete: false, invoicesWithoutPaidAt };
  }
  return { rows, complete: false, invoicesWithoutPaidAt };
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof legacy === "string" && legacy) return legacy;
  if (legacy && typeof legacy === "object" && typeof legacy.id === "string") return legacy.id;
  const parent = (
    invoice as {
      parent?: {
        subscription_details?: { subscription?: string | { id?: string } | null } | null;
      } | null;
    }
  ).parent;
  const current = parent?.subscription_details?.subscription;
  if (typeof current === "string" && current) return current;
  if (current && typeof current === "object" && typeof current.id === "string") return current.id;
  return null;
}

async function countAppleRows(): Promise<number | null> {
  const { count, error } = await supabaseServer
    .from("apple_subscriptions")
    .select("id", { count: "exact", head: true });
  if (error || typeof count !== "number") {
    console.warn("[retention] apple count failed", { reason: error?.message ?? "apple_count_failed" });
    return null;
  }
  return count;
}

async function loadChurnSurveyFacts(deadlineMs?: number): Promise<ChurnSurveyFacts> {
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return churnSurveyNotCalculated(
      "The cancellation survey read did not finish. That is not zero."
    );
  }
  const feedback = await loadCancellationFeedbackFacts();
  const apple = await loadAppleChurnCounts();
  const deletions = await loadDeletionStatusCounts();
  const facts = buildChurnSurveyFacts({
    feedbackReadable: feedback.readable,
    feedbackNote: feedback.note,
    rows: feedback.rows,
    appleRenewalOffStillActive: apple.renewalOffStillActive,
    appleExpiredStatus: apple.expiredStatus,
    appleExpiredNotifications: apple.expiredNotifications,
    completedDeletions: deletions.completed,
    openDeletionRequests: deletions.open,
  });
  if (!facts.readable) return facts;
  try {
    const written = await loadWrittenFeedbackCounts();
    facts.legacyWritten = written.legacyWritten;
    facts.version2Written = written.version2Written;
  } catch (err) {
    console.warn("[retention] written feedback count failed", {
      message: err instanceof Error ? err.name : "written_count_failed",
    });
    facts.legacyWritten = null;
    facts.version2Written = null;
  }
  return facts;
}

const INSTRUMENT_PAGE_BUDGET = INSTRUMENT_READ_GROUPS.reduce((sum, group) => sum + group.pages, 0);

async function loadInstrumentFacts(
  clerkIds: string[],
  filmIds: string[],
  deadlineMs?: number
): Promise<InstrumentRead> {
  const note =
    "Instrument events are a separate read from the capped visit read. " +
    INSTRUMENT_COVERAGE_NOTE +
    ` The read is ${INSTRUMENT_PAGE_BUDGET} pages of 500 rows for each 80-member chunk, split by group: preference 2, film progress 2, lessons 1, payments 2, playback failures 1. A group that fills its last page is unavailable, not zero, and does not hide the other groups. That is the threshold for attention. invoice_settled is not in this read.`;
  const groups: Partial<Record<InstrumentGroup, "ready" | "unavailable">> = {};
  const events: InstrumentRead["events"] = [];
  const capacityWarnings: string[] = [];
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return {
      status: "unavailable",
      note: "The instrument read was not started before the time limit. That is not zero. The capped visit read is unchanged.",
      events: [],
      filmTitles: {},
      groups: Object.fromEntries(INSTRUMENT_READ_GROUPS.map((group) => [group.id, "unavailable"])) as Record<
        InstrumentGroup,
        "unavailable"
      >,
    };
  }
  for (const group of INSTRUMENT_READ_GROUPS) {
    if (deadlineMs != null && Date.now() >= deadlineMs) {
      groups[group.id] = "unavailable";
      continue;
    }
    const read = await readChunked("v2_event", "id, clerk_user_id, event_type, occurred_at, payload_json", clerkIds, {
      maxPages: group.pages,
      orderColumn: "occurred_at",
      orderTieBreak: "id",
      eventTypes: [...group.types],
      deadlineMs,
    });
    if (!read.ok || read.uncoveredClerkIds.length > 0) {
      groups[group.id] = "unavailable";
      continue;
    }
    groups[group.id] = "ready";
    const warning = instrumentCapacityWarning(group.pages, read.maxCoveredChunkRows);
    if (warning) {
      capacityWarnings.push(`${group.id}: ${warning}`);
      console.warn("[retention] instrument capacity", { group: group.id, rows: read.maxCoveredChunkRows });
    }
    for (const row of read.rows) {
      const clerkUserId = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
      const eventType = typeof row.event_type === "string" ? row.event_type : "";
      const atMs = Date.parse(typeof row.occurred_at === "string" ? row.occurred_at : "");
      if (!clerkUserId || !eventType || !Number.isFinite(atMs)) continue;
      events.push({ clerkUserId, atMs, eventType, payload: safeInstrumentPayload(row.payload_json) });
    }
  }
  const anyReady = INSTRUMENT_READ_GROUPS.some((group) => groups[group.id] === "ready");
  const titled = new Set(filmIds);
  if (groups.film === "ready") {
    for (const event of events) {
      const filmId = event.payload.filmId;
      if (typeof filmId === "string") titled.add(filmId);
    }
  }
  return {
    status: anyReady ? "ready" : "unavailable",
    note: anyReady
      ? note
      : "Every instrument group stopped or exceeded its page budget. Those measurements are unavailable, not zero. The capped visit read is unchanged.",
    events,
    filmTitles: await loadFilmTitles([...titled], deadlineMs),
    groups,
    capacityWarnings,
  };
}

function safeInstrumentPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    "platform",
    "filmId",
    "milestone",
    "category",
    "invoice_id",
    "subscription_id",
    "billing_reason",
    "interval",
    "program_id",
    "mini_program_id",
    "lesson_id",
    "pause_until",
  ]) {
    if (typeof source[key] === "string" && source[key].length <= 128) out[key] = source[key];
  }
  if (typeof source.attempt_count === "number" && Number.isFinite(source.attempt_count)) {
    out.attempt_count = source.attempt_count;
  }
  if (typeof source.pause_indefinite === "boolean") out.pause_indefinite = source.pause_indefinite;
  if (typeof source.mini_program_completed === "boolean") out.mini_program_completed = source.mini_program_completed;
  if (Array.isArray(source.fields)) {
    out.fields = source.fields.filter((field): field is string => typeof field === "string").slice(0, 12);
  }
  return out;
}

async function loadFilmTitles(ids: string[], deadlineMs?: number): Promise<Record<string, string>> {
  const titles: Record<string, string> = {};
  const unique = [...new Set(ids)].slice(0, 200);
  for (let index = 0; index < unique.length; index += 50) {
    if (deadlineMs != null && Date.now() >= deadlineMs) return titles;
    const group = unique.slice(index, index + 50);
    const { data, error } = await supabaseServer.from("film_videos").select("id, title").in("id", group);
    if (error || !Array.isArray(data)) return titles;
    for (const row of data) {
      if (!row || typeof row !== "object") continue;
      const id = "id" in row && typeof row.id === "string" ? row.id : "";
      const title = "title" in row && typeof row.title === "string" ? row.title.trim() : "";
      if (id && title && title.length <= 160) titles[id] = title;
    }
  }
  return titles;
}

async function loadOnboardingFriction(
  spells: Array<{
    clerkUserId: string | null;
    paidStartMs: number;
    endedAtMs: number | null;
    endKnown: boolean;
    open: boolean;
  }>,
  deadlineMs?: number
): Promise<OnboardingFriction> {
  const unavailable = (note: string): OnboardingFriction => ({
    status: "unavailable",
    note,
    reached: 0,
    saveFailed: 0,
    completionFailed: 0,
    clientError: 0,
    validationBlocked: 0,
    incompleteAttempts: 0,
    matureAfterFailure: 0,
    retainedAfterFailure: 0,
  });
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return unavailable("Onboarding diagnostics were not read before the time limit. That is not zero.");
  }
  const rows: Array<Record<string, unknown>> = [];
  let from = 0;
  for (let page = 0; page < 8; page += 1) {
    if (deadlineMs != null && Date.now() >= deadlineMs) {
      return unavailable("Onboarding diagnostics stopped before the time limit. That is not zero.");
    }
    const { data, error } = await supabaseServer
      .from("onboarding_journey_diagnostics")
      .select("clerk_user_id, step, outcome, journey_id, recorded_at")
      .order("recorded_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + ENGAGEMENT_PAGE_ROWS - 1);
    if (error) {
      return unavailable("Onboarding diagnostics could not be read. That is not zero. User agents are not in this read.");
    }
    const batch = (data ?? []) as unknown as Array<Record<string, unknown>>;
    rows.push(...batch);
    if (batch.length < ENGAGEMENT_PAGE_ROWS) break;
    if (page === 7) {
      return unavailable(
        "Onboarding diagnostics exceeded the bounded read. Counts are unavailable, not zero. User agents are not in this read."
      );
    }
    from += ENGAGEMENT_PAGE_ROWS;
  }
  const journeys = new Map<string, { advanced: boolean; failed: boolean; latest: number }>();
  const firstFailure = new Map<string, number>();
  let reached = 0;
  let saveFailed = 0;
  let completionFailed = 0;
  let clientError = 0;
  let validationBlocked = 0;
  for (const row of rows) {
    const outcome = typeof row.outcome === "string" ? row.outcome : "";
    const journeyId = typeof row.journey_id === "string" ? row.journey_id : "";
    const at = Date.parse(typeof row.recorded_at === "string" ? row.recorded_at : "");
    if (outcome === "step_reached") reached += 1;
    if (outcome === "save_failed") saveFailed += 1;
    if (outcome === "completion_failed") completionFailed += 1;
    if (outcome === "client_error") clientError += 1;
    if (outcome === "validation_blocked") validationBlocked += 1;
    const clerk = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
    if (
      clerk &&
      Number.isFinite(at) &&
      (outcome === "save_failed" || outcome === "completion_failed" || outcome === "client_error")
    ) {
      const prior = firstFailure.get(clerk);
      if (prior == null || at < prior) firstFailure.set(clerk, at);
    }
    if (!journeyId || !Number.isFinite(at)) continue;
    const node = journeys.get(journeyId) ?? { advanced: false, failed: false, latest: at };
    node.latest = Math.max(node.latest, at);
    if (outcome === "step_advanced") node.advanced = true;
    if (outcome === "save_failed" || outcome === "completion_failed" || outcome === "client_error") node.failed = true;
    journeys.set(journeyId, node);
  }
  const pendingBefore = Date.now() - 86_400_000;
  let incompleteAttempts = 0;
  for (const node of journeys.values()) {
    if (!node.advanced && !node.failed && node.latest < pendingBefore) incompleteAttempts += 1;
  }
  const spellsByClerk = new Map<string, typeof spells>();
  for (const spell of spells) {
    if (!spell.clerkUserId) continue;
    const list = spellsByClerk.get(spell.clerkUserId) ?? [];
    list.push(spell);
    spellsByClerk.set(spell.clerkUserId, list);
  }
  const now = Date.now();
  let matureAfterFailure = 0;
  let retainedAfterFailure = 0;
  for (const [clerk, at] of firstFailure) {
    const memberSpells = spellsByClerk.get(clerk);
    if (!memberSpells || now < at + 30 * 86_400_000) continue;
    matureAfterFailure += 1;
    const checkpoint = at + 30 * 86_400_000;
    const still = memberSpells.some(
      (spell) => spell.open || (spell.endKnown && spell.endedAtMs != null && spell.endedAtMs >= checkpoint)
    );
    if (still) retainedAfterFailure += 1;
  }
  return {
    status: "ready",
    note: "Onboarding diagnostics count step and outcome only. A validation block is not a technical failure. A recent step with no failure is pending, not abandonment. Silence, a pause, a disabled weekday, and STOP are not in these rows.",
    reached,
    saveFailed,
    completionFailed,
    clientError,
    validationBlocked,
    incompleteAttempts,
    matureAfterFailure,
    retainedAfterFailure,
  };
}

async function loadDeliveryEvidence(deadlineMs?: number): Promise<{
  status: "ready" | "unavailable";
  note: string;
  accepted: number | null;
  delivered: number | null;
  undelivered: number | null;
  failed: number | null;
  withoutEvidence: number | null;
}> {
  const unavailable = {
    status: "unavailable" as const,
    note: "Delivery evidence could not be read. Historical accepted texts are not confirmed delivered. A missing delivery column is unavailable, not zero.",
    accepted: null,
    delivered: null,
    undelivered: null,
    failed: null,
    withoutEvidence: null,
  };
  if (deadlineMs != null && Date.now() >= deadlineMs) return unavailable;
  const accepted = await deliveryHeadCount("accepted");
  const delivered = await deliveryHeadCount("delivered");
  const undelivered = await deliveryHeadCount("undelivered");
  const failed = await deliveryHeadCount("failed");
  const withoutEvidence = await deliveryHeadCount(null);
  if ([accepted, delivered, undelivered, failed, withoutEvidence].some((count) => count == null)) {
    return unavailable;
  }
  return {
    status: "ready",
    note: "Delivery evidence is separate from sms_send_events.status.",
    accepted,
    delivered,
    undelivered,
    failed,
    withoutEvidence,
  };
}

async function loadCoachingOutcomes(deadlineMs?: number): Promise<CoachingOutcomeFacts> {
  const unavailable = (note: string): CoachingOutcomeFacts => ({
    status: "unavailable",
    note,
    pending: null,
    processing: null,
    sent: null,
    failed: null,
    needsManualReview: null,
  });
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return unavailable("Inbound coaching job counts were not read before the time limit. That is not zero.");
  }
  const [pending, processing, sent, failed, needsManualReview] = await Promise.all([
    coachingStatusCount("pending"),
    coachingStatusCount("processing"),
    coachingStatusCount("sent"),
    coachingStatusCount("failed"),
    coachingStatusCount("needs_manual_review"),
  ]);
  if ([pending, processing, sent, failed, needsManualReview].some((count) => count == null)) {
    return unavailable("Inbound coaching job counts could not be read. That is not zero. Message bodies are not in this count.");
  }
  return {
    status: "ready",
    note: "These are stored inbound coaching jobs, counted by status. They are not expected texts that were never created. Silence, a pause, a disabled weekday, and STOP are not in these counts.",
    pending,
    processing,
    sent,
    failed,
    needsManualReview,
  };
}

async function coachingStatusCount(status: string): Promise<number | null> {
  const { count, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("message_sid", { count: "exact", head: true })
    .eq("status", status);
  if (error || count == null) return null;
  return count;
}

async function deliveryHeadCount(state: string | null): Promise<number | null> {
  let query = supabaseServer.from("sms_send_events").select("id", { count: "exact", head: true });
  query = state == null ? query.is("delivery_state", null) : query.eq("delivery_state", state);
  const { count, error } = await query;
  if (error || count == null) return null;
  return count;
}

async function loadFeedbackCountFacts(deadlineMs?: number): Promise<FeedbackCountFacts> {
  const unavailable = (note: string): FeedbackCountFacts => ({
    status: "unavailable",
    day7Completion: null,
    day7PromoterSeed: null,
    day8Detractor: null,
    day14Completion: null,
    day30StoryPermission: null,
    askPatHelpful: null,
    askPatUnhelpful: null,
    askPatMissing: null,
    frictionRows: null,
    note,
  });
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return unavailable("Optional feedback counts were not read before the time limit. That is not zero. Written answers are not copied.");
  }
  try {
    const [
      day7Completion,
      day7PromoterSeed,
      day8Detractor,
      day14Completion,
      day30StoryPermission,
      askPatHelpful,
      askPatUnhelpful,
      askPatMissing,
      frictionRows,
    ] = await Promise.all([
      feedbackMomentCount("day7_completion"),
      feedbackMomentCount("day7_promoter_seed"),
      feedbackMomentCount("day8_detractor_lever"),
      feedbackMomentCount("day14_completion"),
      feedbackMomentCount("day30_story_permission"),
      feedbackMomentCount("ask_pat_helpfulness", 1),
      feedbackMomentCount("ask_pat_helpfulness", 0),
      feedbackMomentCount("ask_pat_missing"),
      feedbackTypeCount("friction"),
    ]);
    const counts = [
      day7Completion,
      day7PromoterSeed,
      day8Detractor,
      day14Completion,
      day30StoryPermission,
      askPatHelpful,
      askPatUnhelpful,
      askPatMissing,
      frictionRows,
    ];
    if (counts.some((count) => count == null)) {
      return unavailable("Optional feedback counts could not be read. That is not zero. Written answers are not copied.");
    }
    return {
      status: "ready",
      day7Completion,
      day7PromoterSeed,
      day8Detractor,
      day14Completion,
      day30StoryPermission,
      askPatHelpful,
      askPatUnhelpful,
      askPatMissing,
      frictionRows,
      note: "These are stored feedback rows. Written answers are not copied. A row is not joined to a subscription.",
    };
  } catch (err) {
    console.warn("[retention] feedback moment count failed", {
      message: err instanceof Error ? err.name : "feedback_count_failed",
    });
    return unavailable("Optional feedback counts could not be read. That is not zero. Written answers are not copied.");
  }
}

async function feedbackMomentCount(moment: string, rating?: number): Promise<number | null> {
  let query = supabaseServer
    .from("feedback_events")
    .select("id", { count: "exact", head: true })
    .eq("moment", moment);
  if (rating != null) query = query.eq("rating", rating);
  const result = await query;
  if (result.error || typeof result.count !== "number") return null;
  return result.count;
}

async function feedbackTypeCount(type: string): Promise<number | null> {
  const result = await supabaseServer
    .from("feedback_events")
    .select("id", { count: "exact", head: true })
    .eq("type", type);
  if (result.error || typeof result.count !== "number") return null;
  return result.count;
}

async function loadEnteredSpend(deadlineMs?: number): Promise<EnteredSpendFacts> {
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    return {
      status: "unavailable",
      metaCents: null,
      googleCents: null,
      rows: null,
      note: "Entered ad spend was not read before the time limit. Missing spend is unavailable, not zero. It is not observed membership revenue.",
    };
  }
  try {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const listed = await listAdSpendInRange({ startDate: null, endDateExclusive: tomorrow });
    if (!listed.complete) {
      return {
        status: "unavailable",
        metaCents: null,
        googleCents: null,
        rows: null,
        note: "Entered ad spend could not be read. Missing spend is unavailable, not zero. It is not observed membership revenue.",
      };
    }
    let metaCents = 0;
    let googleCents = 0;
    for (const row of listed.rows) {
      if (row.source_normalized === "meta") metaCents += row.amount_cents;
      if (row.source_normalized === "google") googleCents += row.amount_cents;
    }
    const note =
      listed.rows.length === 0
        ? "No hand-entered ad spend rows are stored. That is an empty record, not proof that acquisition was free, and not observed membership revenue or a projected lifetime value."
        : `Entered Meta spend: ${metaCents} cents. Entered Google spend: ${googleCents} cents. Stored rows: ${listed.rows.length}. This is hand-entered spend. A missing row is not allocated as zero. This is not observed membership revenue and not a projected lifetime value.`;
    return { status: "ready", metaCents, googleCents, rows: listed.rows.length, note };
  } catch (err) {
    console.warn("[retention] entered spend read failed", {
      message: err instanceof Error ? err.name : "spend_read_failed",
    });
    return {
      status: "unavailable",
      metaCents: null,
      googleCents: null,
      rows: null,
      note: "Entered ad spend could not be read. Missing spend is unavailable, not zero. It is not observed membership revenue.",
    };
  }
}

async function loadCancellationFeedbackFacts(): Promise<{
  readable: boolean;
  note: string | null;
  rows: CancellationFeedbackFact[];
}> {
  const rows: CancellationFeedbackFact[] = [];
  const pageSize = 1000;
  for (let page = 0; page < 20; page += 1) {
    const from = page * pageSize;
    const { data, error } = await supabaseServer
      .from("feedback_events")
      .select("moment, reason_code, metadata, created_at, source")
      .eq("type", "churn")
      .in("moment", ["cancel_attempt", "pause_offer_accepted"])
      .order("created_at", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) {
      console.warn("[retention] cancellation feedback read failed", { code: error.code });
      return {
        readable: false,
        note: "Cancellation survey counts could not be read. That is not zero.",
        rows: [],
      };
    }
    const batch = data ?? [];
    for (const row of batch) {
      rows.push({
        moment: typeof row.moment === "string" ? row.moment : null,
        reasonCode: typeof row.reason_code === "string" ? row.reason_code : null,
        messagePresent: false,
        surveyVersion: surveyVersionFromMetadata(row.metadata),
        skippedReason: metadataFlag(row.metadata, "skipped_reason"),
        skippedComment: metadataFlag(row.metadata, "skipped_comment"),
        confirmedStripeCancel: metadataFlag(row.metadata, "confirmed_stripe_cancel"),
        source: typeof row.source === "string" ? row.source : null,
        createdAt: typeof row.created_at === "string" ? row.created_at : null,
      });
    }
    if (batch.length < pageSize) {
      return { readable: true, note: null, rows };
    }
  }
  return {
    readable: false,
    note: "Cancellation survey counts stopped before the full history. That is not zero.",
    rows: [],
  };
}

async function loadWrittenFeedbackCounts(): Promise<{
  legacyWritten: number | null;
  version2Written: number | null;
}> {
  const total = await supabaseServer
    .from("feedback_events")
    .select("moment", { count: "exact", head: true })
    .eq("type", "churn")
    .eq("moment", "cancel_attempt")
    .not("message", "is", null);
  const version2 = await supabaseServer
    .from("feedback_events")
    .select("moment", { count: "exact", head: true })
    .eq("type", "churn")
    .eq("moment", "cancel_attempt")
    .not("message", "is", null)
    .contains("metadata", {
      survey_version: EXIT_SURVEY_VERSION,
      confirmed_stripe_cancel: true,
    });
  if (
    total.error ||
    version2.error ||
    typeof total.count !== "number" ||
    typeof version2.count !== "number"
  ) {
    console.warn("[retention] written feedback count failed", {
      code: total.error?.code ?? version2.error?.code ?? "written_count_failed",
    });
    return splitWrittenFeedbackCounts(null, null);
  }
  return splitWrittenFeedbackCounts(total.count, version2.count);
}

async function loadAppleChurnCounts(): Promise<{
  renewalOffStillActive: number | null;
  expiredStatus: number | null;
  expiredNotifications: number | null;
}> {
  const unavailable = {
    renewalOffStillActive: null,
    expiredStatus: null,
    expiredNotifications: null,
  };
  const data: Array<{
    product_id?: unknown;
    status?: unknown;
    expires_at?: unknown;
    auto_renew_enabled?: unknown;
  }> = [];
  for (let page = 0; page < 40; page += 1) {
    const from = page * 500;
    const { data: batch, error } = await supabaseServer
      .from("apple_subscriptions")
      .select("id, product_id, status, expires_at, auto_renew_enabled")
      .order("id", { ascending: true })
      .range(from, from + 499);
    if (error) {
      console.warn("[retention] apple churn read failed", { code: error.code });
      return unavailable;
    }
    const rows = batch ?? [];
    data.push(...rows);
    if (rows.length < 500) break;
    if (page === 39) {
      console.warn("[retention] apple churn read stopped at the bound");
      return unavailable;
    }
  }
  const now = new Date();
  let renewalOffStillActive = 0;
  let expiredStatus = 0;
  for (const row of data) {
    const productId = typeof row.product_id === "string" ? row.product_id : "";
    const status = typeof row.status === "string" ? row.status : "";
    if (status === "expired") expiredStatus += 1;
    const granting = isAppleRowCurrentlyGranting(
      {
        product_id: productId,
        status,
        expires_at:
          typeof row.expires_at === "string" || row.expires_at instanceof Date
            ? row.expires_at
            : null,
      },
      now
    );
    if (granting && row.auto_renew_enabled === false) renewalOffStillActive += 1;
  }
  const notes = await supabaseServer
    .from("apple_notification_events")
    .select("notification_uuid", { count: "exact", head: true })
    .eq("notification_type", "EXPIRED");
  return {
    renewalOffStillActive,
    expiredStatus,
    expiredNotifications: notes.error || typeof notes.count !== "number" ? null : notes.count,
  };
}

async function loadDeletionStatusCounts(): Promise<{
  completed: number | null;
  open: number | null;
}> {
  const data: Array<{ status?: unknown }> = [];
  for (let page = 0; page < 40; page += 1) {
    const from = page * 500;
    const { data: batch, error } = await supabaseServer
      .from("account_deletion_requests")
      .select("id, status")
      .order("id", { ascending: true })
      .range(from, from + 499);
    if (error) {
      console.warn("[retention] deletion count read failed", { code: error.code });
      return { completed: null, open: null };
    }
    const rows = batch ?? [];
    data.push(...rows);
    if (rows.length < 500) break;
    if (page === 39) {
      console.warn("[retention] deletion count read stopped at the bound");
      return { completed: null, open: null };
    }
  }
  let completed = 0;
  let open = 0;
  for (const row of data) {
    if (row.status === "completed") completed += 1;
    else open += 1;
  }
  return { completed, open };
}

async function loadCompletedDeletionClerkIds(deadlineMs?: number): Promise<string[] | null> {
  const ids: string[] = [];
  for (let page = 0; page < 40; page += 1) {
    if (deadlineMs != null && Date.now() >= deadlineMs) return null;
    const from = page * 500;
    const { data, error } = await supabaseServer
      .from("account_deletion_requests")
      .select("id, clerk_user_id")
      .eq("status", "completed")
      .order("id", { ascending: true })
      .range(from, from + 499);
    if (error) return null;
    const rows = data ?? [];
    for (const row of rows) {
      if (typeof row.clerk_user_id === "string" && row.clerk_user_id.trim()) ids.push(row.clerk_user_id.trim());
    }
    if (rows.length < 500) return [...new Set(ids)];
  }
  return null;
}

async function loadEngagement(clerkIds: string[], deadlineMs?: number): Promise<{
  readable: boolean;
  hits: RetentionHit[];
  mobileActivity: MobileActivityRow[] | null;
  mobileTiming: MobileTimingRow[] | null;
  achievementFacts: AchievementFact[] | null;
  signals: Array<{ id: string; label: string }>;
  gaps: string[];
  unreadableClerkIds: string[];
  delivery: {
    accepted: number | null;
    delivered: number | null;
    failedOrUndelivered: number | null;
    nonComplianceInbound: number | null;
  };
  storedWins: StoredWinFacts;
}> {
  if (clerkIds.length === 0) {
    return {
      readable: true,
      hits: [],
      mobileActivity: [],
      mobileTiming: [],
      achievementFacts: [],
      signals: [],
      gaps: [],
      unreadableClerkIds: [],
      delivery: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      storedWins: emptyStoredWins("ready"),
    };
  }
  if (clerkIds.length > ENGAGEMENT_MEMBER_CEILING) {
    return {
      readable: false,
      hits: [],
      mobileActivity: null,
      mobileTiming: null,
      achievementFacts: null,
      signals: [],
      gaps: ["Member product history was too large to read. It is not shown as zero."],
      unreadableClerkIds: [],
      delivery: { accepted: null, delivered: null, failedOrUndelivered: null, nonComplianceInbound: null },
      storedWins: emptyStoredWins("unavailable"),
    };
  }
  const hits: RetentionHit[] = [];
  const signals: Array<{ id: string; label: string }> = [];
  const gaps: string[] = [];
  const unreadableClerkIds: string[] = [];

  const sends = await readChunked(
    "sms_send_events",
    "id, clerk_user_id, day_key, send_slot, message_sid, status, metadata, created_at",
    clerkIds,
    { maxPages: SMS_HISTORY_MAX_PAGES, orderColumn: "created_at", orderTieBreak: "id", deadlineMs }
  );
  const inbound = await readChunked(
    "sms_inbound_messages",
    "clerk_user_id, received_at, raw_body, message_sid",
    clerkIds,
    { maxPages: SMS_HISTORY_MAX_PAGES, orderColumn: "received_at", orderTieBreak: "message_sid", deadlineMs }
  );
  const weekly = await readChunked(
    "sms_weekly_send_events",
    "id, clerk_user_id, message_sid, metadata, created_at, status",
    clerkIds,
    { orderColumn: "created_at", orderTieBreak: "id", deadlineMs }
  );
  const sms = smsBehaviorFromRows({
    sends: sends.ok ? sends.rows : null,
    inbound: inbound.ok ? inbound.rows : null,
    weekly: weekly.ok ? weekly.rows : null,
  });
  hits.push(...sms.hits);
  signals.push(...sms.signals);
  gaps.push(...sms.gaps);
  unreadableClerkIds.push(...sends.uncoveredClerkIds, ...inbound.uncoveredClerkIds, ...weekly.uncoveredClerkIds);

  const experienceEvents = await readChunked(
    "v2_event",
    "clerk_user_id, event_type, occurred_at, idempotency_key, payload_json",
    clerkIds,
    {
      maxPages: SMS_HISTORY_MAX_PAGES,
      orderColumn: "occurred_at",
      orderTieBreak: "idempotency_key",
      eventTypes: [...ENGAGEMENT_EVENT_TYPES],
      deadlineMs,
    }
  );
  let mobileActivity: MobileActivityRow[] | null = null;
  if (!experienceEvents.ok) {
    gaps.push(
      "Victory Room and Film Room could not be fully read. They are not shown as zero."
    );
  } else {
    mobileActivity = [];
    for (const row of experienceEvents.rows) {
      const clerkUserId = text(row.clerk_user_id);
      const atMs = isoMs(row.occurred_at);
      const eventType = text(row.event_type);
      if (!clerkUserId || atMs == null) continue;
      if (eventType === "victory_room_visited" || eventType === "film_room_played") {
        hits.push({ clerkUserId, atMs, signal: eventType });
      }
      const activity = activityRowFromEvent({
        clerkUserId,
        atMs,
        eventType,
        payload: row.payload_json,
      });
      if (activity) mobileActivity.push(activity);
    }
  }
  const timingEvents = await readChunked(
    "v2_event",
    "clerk_user_id, event_type, occurred_at, idempotency_key, payload_json",
    clerkIds,
    {
      maxPages: SMS_HISTORY_MAX_PAGES,
      orderColumn: "occurred_at",
      orderTieBreak: "idempotency_key",
      eventTypes: [...TIMING_EVENT_TYPES],
      deadlineMs,
    }
  );
  let mobileTiming: MobileTimingRow[] | null = null;
  if (!timingEvents.ok) {
    gaps.push("Startup and screen timing could not be fully read. They are not shown as zero.");
  } else {
    mobileTiming = [];
    for (const row of timingEvents.rows) {
      const timing = timingRowFromEvent({
        clerkUserId: text(row.clerk_user_id),
        atMs: isoMs(row.occurred_at),
        eventType: text(row.event_type),
        payload: row.payload_json,
      });
      if (timing) mobileTiming.push(timing);
    }
  }

  const askPat = await readChunked("ask_pat_questions", "clerk_user_id, day_key", clerkIds, {
    orderColumn: "clerk_user_id",
    orderTieBreak: "day_key",
    deadlineMs,
  });
  if (!askPat.ok) {
    gaps.push("Ask Pat could not be fully read. It is not shown as zero.");
  } else {
    signals.push({ id: "ask_pat", label: "Ask Pat" });
    for (const row of askPat.rows) {
      const clerkUserId = text(row.clerk_user_id);
      const atMs = dayKeyMs(row.day_key);
      if (!clerkUserId || atMs == null) continue;
      hits.push({ clerkUserId, atMs, signal: "ask_pat" });
    }
  }

    const wins = await readChunked(
    "v2_win",
    "id, clerk_user_id, occurred_at, win_kind, status, idempotency_key, commitment_id",
    clerkIds,
    { orderColumn: "id", deadlineMs }
  );
  let achievementFacts: AchievementFact[] | null = null;
  const winsCovered = wins.ok && wins.uncoveredClerkIds.length === 0;
  const storedWins = emptyStoredWins(winsCovered ? "ready" : "unavailable");
  const goalsByMember = new Map<string, Set<string>>();
  if (!wins.ok) {
    gaps.push("Goal Wins and Proud Moments could not be fully read. They are not shown as zero.");
  } else {
    achievementFacts = [];
    signals.push(
      { id: "goal_win", label: "Goal Win" },
      { id: "proud_moment", label: "Proud Moment" }
    );
    for (const row of wins.rows) {
      const clerkUserId = text(row.clerk_user_id);
      const atMs = isoMs(row.occurred_at);
      const kind = text(row.win_kind);
      if (!clerkUserId || atMs == null) continue;
      const commitmentId = text(row.commitment_id);
      if (kind === "goal_win" || kind === "proud_moment") {
        hits.push({ clerkUserId, atMs, signal: kind, commitmentId });
      }
      if (winsCovered && kind === "goal_win") {
        const status = text(row.status);
        if (status === "active") storedWins.activeGoalWins += 1;
        else if (status === "hidden") storedWins.hiddenGoalWins += 1;
        else storedWins.otherGoalWins += 1;
        if (!commitmentId) storedWins.goalWinsWithoutGoal += 1;
        else {
          const goals = goalsByMember.get(clerkUserId) ?? new Set<string>();
          goals.add(commitmentId);
          goalsByMember.set(clerkUserId, goals);
        }
      }
      if (winsCovered && kind === "proud_moment") {
        const onboarding = (text(row.idempotency_key) ?? "").startsWith(ONBOARDING_WIN_KEY_PREFIX);
        const status = text(row.status);
        if (onboarding) storedWins.onboardingProudMoments += 1;
        else if (status === "active") storedWins.activeProudMoments += 1;
        else if (status === "hidden") storedWins.hiddenProudMoments += 1;
      }
      const fact = classifyActiveAchievement({
        clerkUserId,
        atMs,
        winKind: kind,
        status: text(row.status),
        idempotencyKey: text(row.idempotency_key),
      });
      if (fact) achievementFacts.push(fact);
    }
    if (winsCovered) {
      storedWins.membersWithTwoOrMoreGoals = [...goalsByMember.values()].filter((goals) => goals.size >= 2).length;
    }
  }

  const programs = await readChunked(
    "learning_mini_program_progress",
    "clerk_user_id, mini_program_id, started_at, completed_at",
    clerkIds,
    { orderColumn: "clerk_user_id", orderTieBreak: "mini_program_id", deadlineMs }
  );
  if (!programs.ok) {
    gaps.push("Programs could not be fully read. They are not shown as zero.");
  } else {
    signals.push(
      { id: "program_start", label: "Mini-program starts" },
      { id: "program_complete", label: "Mini-program completions" }
    );
    for (const row of programs.rows) {
      const clerkUserId = text(row.clerk_user_id);
      const started = isoMs(row.started_at);
      const completed = isoMs(row.completed_at);
      if (!clerkUserId) continue;
      if (started != null) hits.push({ clerkUserId, atMs: started, signal: "program_start" });
      if (completed != null) hits.push({ clerkUserId, atMs: completed, signal: "program_complete" });
    }
  }

  const profiles = await readChunked(
    "user_profiles",
    "clerk_user_id, identity_intake_completed_at",
    clerkIds,
    { orderColumn: "clerk_user_id", deadlineMs }
  );
  if (!profiles.ok) {
    gaps.push("Onboarding completion could not be fully read. It is not shown as zero.");
  } else {
    signals.push({ id: "onboarding", label: "Onboarding completed" });
    for (const row of profiles.rows) {
      const clerkUserId = text(row.clerk_user_id);
      const atMs = isoMs(row.identity_intake_completed_at);
      if (!clerkUserId || atMs == null) continue;
      hits.push({ clerkUserId, atMs, signal: "onboarding" });
    }
  }

  unreadableClerkIds.push(
    ...experienceEvents.uncoveredClerkIds,
    ...timingEvents.uncoveredClerkIds,
    ...askPat.uncoveredClerkIds,
    ...wins.uncoveredClerkIds,
    ...programs.uncoveredClerkIds,
    ...profiles.uncoveredClerkIds
  );
  if (unreadableClerkIds.length > 0) {
    gaps.push(
      "Some members' product history did not fit the read. They are left out of behavior comparisons and are not counted as inactive."
    );
  }
  return {
    readable: signals.length > 0,
    hits,
    mobileActivity,
    mobileTiming,
    achievementFacts,
    signals,
    gaps,
    unreadableClerkIds: [...new Set(unreadableClerkIds)],
    delivery: sms.delivery,
    storedWins,
  };
}

function emptyStoredWins(status: StoredWinFacts["status"]): StoredWinFacts {
  return {
    status,
    activeGoalWins: 0,
    hiddenGoalWins: 0,
    otherGoalWins: 0,
    goalWinsWithoutGoal: 0,
    membersWithTwoOrMoreGoals: 0,
    activeProudMoments: 0,
    hiddenProudMoments: 0,
    onboardingProudMoments: 0,
  };
}

async function loadAcquisition(
  clerkIds: string[],
  deadlineMs?: number
): Promise<{
  readable: boolean;
  landingReadable: boolean;
  experimentReadable: boolean;
  rows: RetentionAcquisition[];
}> {
  if (clerkIds.length === 0) {
    return { readable: true, landingReadable: true, experimentReadable: true, rows: [] };
  }
  const attribution = await readChunked(
    "marketing_attribution",
    "clerk_user_id, visitor_id, source_normalized, is_paid_acquisition, source_detail, referrer_host, utm_source, utm_campaign, utm_content",
    clerkIds,
    { deadlineMs }
  );
  if (!attribution.ok) {
    return { readable: false, landingReadable: false, experimentReadable: false, rows: [] };
  }
  const byClerk = new Map<string, Array<Record<string, unknown>>>();
  for (const row of attribution.rows) {
    const clerkUserId = text(row.clerk_user_id);
    if (!clerkUserId) continue;
    const list = byClerk.get(clerkUserId) ?? [];
    list.push(row);
    byClerk.set(clerkUserId, list);
  }

  const visitorByClerk = new Map<string, string | null>();
  const rows: RetentionAcquisition[] = clerkIds.map((clerkUserId) => {
    const records = byClerk.get(clerkUserId) ?? [];
    const visitorIds = uniqueText(records.map((row) => row.visitor_id));
    const visitorId = visitorIds.length === 1 ? visitorIds[0] : null;
    visitorByClerk.set(clerkUserId, visitorId);
    return {
      clerkUserId,
      source: records.length === 0 ? null : singleText(records.map((row) => row.source_normalized)),
      campaign: records.length === 0 ? null : singleText(records.map((row) => row.utm_campaign)),
      content: records.length === 0 ? null : singleText(records.map((row) => row.utm_content)),
      channel: records.length === 0 ? null : singleText(records.map((row) => channelLabel(row))),
      production: null,
      landing: null,
      experiment: null,
    };
  });

  const visitorIds = [...new Set([...visitorByClerk.values()].filter((id): id is string => Boolean(id)))];
  const events = await readVisitorEvents(visitorIds, deadlineMs);
  if (!events.ok) {
    return { readable: true, landingReadable: false, experimentReadable: false, rows };
  }
  const eventsByVisitor = new Map<string, Array<Record<string, unknown>>>();
  for (const row of events.rows) {
    const visitorId = text(row.visitor_id);
    if (!visitorId) continue;
    const list = eventsByVisitor.get(visitorId) ?? [];
    list.push(row);
    eventsByVisitor.set(visitorId, list);
  }
  for (const row of rows) {
    const visitorId = visitorByClerk.get(row.clerkUserId);
    if (!visitorId) {
      row.experiment = "Unknown";
      continue;
    }
    const visits = eventsByVisitor.get(visitorId) ?? [];
    row.landing = earliestQualifyingLandingPath(
      visits.map((visit) => ({
        path: text(visit.path),
        occurredAtMs: isoMs(visit.occurred_at) ?? Number.NaN,
      }))
    );
    row.experiment = experimentLabel(visits);
    row.production = productionFromVisits(visits);
  }
  return { readable: true, landingReadable: true, experimentReadable: true, rows };
}

function channelLabel(row: Record<string, unknown>): string | null {
  const source = text(row.source_normalized);
  if (!source) return null;
  const platform = organicSocialPlatformLabel(source, text(row.utm_source));
  if (platform) return platform;
  return humanFirstTouchLabel({
    source_normalized: source,
    is_paid_acquisition: row.is_paid_acquisition === true,
    source_detail: text(row.source_detail),
    referrer_host: text(row.referrer_host),
    utm_source: text(row.utm_source),
  });
}

function productionFromVisits(visits: Array<Record<string, unknown>>): string | null {
  const labels = new Set<string>();
  for (const visit of visits) {
    const metadata = visit.metadata;
    if (!metadata || typeof metadata !== "object") continue;
    const production = parseContentProduction(
      (metadata as { production?: unknown }).production
    );
    if (production) labels.add(production);
  }
  if (labels.size === 1) return [...labels][0] ?? null;
  return null;
}

function experimentLabel(visits: Array<Record<string, unknown>>): string {
  const labels = new Set<string>();
  for (const visit of visits) {
    const metadata = visit.metadata;
    if (!metadata || typeof metadata !== "object") continue;
    const record = metadata as { experiment_id?: unknown; experiment_variant?: unknown };
    const id = text(record.experiment_id);
    const variant = text(record.experiment_variant);
    if (!id || (variant !== "control" && variant !== "challenger")) continue;
    labels.add(`${id.slice(0, 8)} · ${variant}`);
  }
  if (labels.size === 1) return [...labels][0] ?? "Unknown";
  if (labels.size > 1) return "Unknown";
  return "Not in a controlled experiment";
}

async function loadYoureInVideoEvents(deadlineMs?: number): Promise<{
  engagement: YoureInVideoEngagement;
  hits: RetentionHit[];
}> {
  const unavailable = youreInVideoUnavailable(
    "You're In! video events could not be fully read. They are not shown as zero."
  );
  if (deadlineMs != null && Date.now() >= deadlineMs) return { engagement: unavailable, hits: [] };
  const rows: Array<{ clerkUserId: string; eventType: string }> = [];
  const hits: RetentionHit[] = [];
  let from = 0;
  for (let page = 0; page < 40; page += 1) {
    if (deadlineMs != null && Date.now() >= deadlineMs) return { engagement: unavailable, hits: [] };
    const { data, error } = await supabaseServer
      .from("v2_event")
      .select("clerk_user_id, event_type, occurred_at, idempotency_key")
      .in("event_type", [...YOURE_IN_VIDEO_EVENT_TYPES])
      .order("occurred_at", { ascending: true })
      .order("idempotency_key", { ascending: true })
      .range(from, from + ENGAGEMENT_PAGE_ROWS - 1);
    if (error) {
      console.warn("[retention] you're in video read failed", {
        code: error.code ?? "youre_in_video_read_failed",
      });
      return { engagement: unavailable, hits: [] };
    }
    const batch = (data ?? []) as Array<{
      clerk_user_id?: unknown;
      event_type?: unknown;
      occurred_at?: unknown;
    }>;
    for (const row of batch) {
      const clerkUserId = typeof row.clerk_user_id === "string" ? row.clerk_user_id : "";
      const eventType = typeof row.event_type === "string" ? row.event_type : "";
      if (!clerkUserId || !eventType) continue;
      rows.push({ clerkUserId, eventType });
      const atMs = isoMs(row.occurred_at);
      if (atMs != null) hits.push({ clerkUserId, atMs, signal: "welcome_video" });
    }
    if (batch.length < ENGAGEMENT_PAGE_ROWS) {
      return { engagement: aggregateYoureInVideoMembers(rows), hits };
    }
    from += ENGAGEMENT_PAGE_ROWS;
  }
  return { engagement: unavailable, hits: [] };
}

async function readVisitorEvents(
  visitorIds: string[],
  deadlineMs?: number
): Promise<{ ok: boolean; rows: Array<Record<string, unknown>> }> {
  if (visitorIds.length === 0) return { ok: true, rows: [] };
  const rows: Array<Record<string, unknown>> = [];
  for (const group of chunks(visitorIds, CHUNK)) {
    let from = 0;
    for (let page = 0; page < 4; page += 1) {
      if (deadlineMs != null && Date.now() >= deadlineMs) return { ok: false, rows: [] };
      const { data, error } = await supabaseServer
        .from("marketing_events")
        .select("visitor_id, path, occurred_at, metadata")
        .eq("event_type", "page_viewed")
        .in("visitor_id", group)
        .order("occurred_at", { ascending: true })
        .range(from, from + 499);
      if (error) {
        console.warn("[retention] landing read failed", { reason: error.message });
        return { ok: false, rows: [] };
      }
      const batch = (data ?? []) as unknown as Array<Record<string, unknown>>;
      rows.push(...batch);
      if (batch.length < 500) break;
      if (page === 3) return { ok: false, rows: [] };
      from += 500;
    }
  }
  return { ok: true, rows };
}

async function readChunked(
  table: string,
  columns: string,
  ids: string[],
  options?: {
    maxPages?: number;
    orderColumn?: string;
    orderTieBreak?: string;
    eventTypes?: string[];
    deadlineMs?: number;
  }
): Promise<{
  ok: boolean;
  rows: Array<Record<string, unknown>>;
  uncoveredClerkIds: string[];
  maxCoveredChunkRows: number;
}> {
  const maxPages = options?.maxPages ?? ENGAGEMENT_DEFAULT_MAX_PAGES;
  const rows: Array<Record<string, unknown>> = [];
  const uncoveredClerkIds: string[] = [];
  let maxCoveredChunkRows = 0;
  for (const group of chunks(ids, CHUNK)) {
    let from = 0;
    const groupRows: Array<Record<string, unknown>> = [];
    let uncovered = false;
    for (let page = 0; page < maxPages; page += 1) {
      if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) {
        return { ok: false, rows: [], uncoveredClerkIds: [], maxCoveredChunkRows: 0 };
      }
      let query = supabaseServer.from(table).select(columns).in("clerk_user_id", group);
      if (options?.eventTypes && options.eventTypes.length > 0) {
        query = query.in("event_type", options.eventTypes);
      }
      if (options?.orderColumn) {
        query = query.order(options.orderColumn, { ascending: true });
      }
      if (options?.orderTieBreak) {
        query = query.order(options.orderTieBreak, { ascending: true });
      }
      const { data, error } = await query.range(from, from + ENGAGEMENT_PAGE_ROWS - 1);
      if (error) {
        console.warn("[retention] product read failed", { table, reason: error.message });
        return { ok: false, rows: [], uncoveredClerkIds: [], maxCoveredChunkRows: 0 };
      }
      const batch = (data ?? []) as unknown as Array<Record<string, unknown>>;
      groupRows.push(...batch);
      if (batch.length < ENGAGEMENT_PAGE_ROWS) break;
      if (page === maxPages - 1) {
        uncovered = true;
        break;
      }
      from += ENGAGEMENT_PAGE_ROWS;
    }
    if (uncovered) uncoveredClerkIds.push(...group);
    else {
      rows.push(...groupRows);
      if (groupRows.length > maxCoveredChunkRows) maxCoveredChunkRows = groupRows.length;
    }
  }
  return { ok: true, rows, uncoveredClerkIds, maxCoveredChunkRows };
}

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function uniqueText(values: unknown[]): string[] {
  return [...new Set(values.map((value) => text(value)).filter((value): value is string => Boolean(value)))];
}

function singleText(values: unknown[]): string | null {
  const unique = uniqueText(values);
  return unique.length === 1 ? unique[0] : null;
}

function dayKeyMs(value: unknown): number | null {
  const day = text(value);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T12:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function isoMs(value: unknown): number | null {
  const raw = text(value);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
