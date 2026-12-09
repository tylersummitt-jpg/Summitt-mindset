/**
 * Slice 1 subscriber-growth math. No Stripe/Apple I/O.
 * Unknown metrics stay `null` and must render as "—", never a guessed 0.
 */

import type { HomepageVideoReport } from "@/lib/admin-homepage-video";
import { attributionMatchesDashboardSource } from "@/lib/marketing-attribution-pure";
import { hasPauseCollection } from "@/lib/summitt-subscription-membership";
import { getDateKeyInTimezone, utcInstantForLocalMidnight } from "@/lib/timezone";

export const SUBSCRIBER_GROWTH_TZ = "America/New_York";
export const UNKNOWN_METRIC = "—";
export const YES_LABEL = "Yes";
export const NO_LABEL = "No";
export const NOT_AVAILABLE = "Not available";
export const SPEND_NOT_ENTERED = "Spend not entered";
export const SPEND_NOT_RECORDED = "Spend not recorded";
export const UNKNOWN_SOURCE_LABEL = "Unknown";

export type AdSpendDisplayStatus = "entered" | "empty" | "unavailable";

export function formatPersonFlag(value: boolean | null): string {
  if (value == null) return UNKNOWN_METRIC;
  return value ? YES_LABEL : NO_LABEL;
}

export function formatMaybeAvailableCount(
  value: MetricNumber,
  available: boolean
): string {
  if (!available) return NOT_AVAILABLE;
  return formatUnknownableCount(value);
}

export function adSpendDisplayStatus(args: {
  queryComplete: boolean;
  entryCount: number;
}): AdSpendDisplayStatus {
  if (!args.queryComplete) return "unavailable";
  if (args.entryCount <= 0) return "empty";
  return "entered";
}

export function formatAdvertisingSpendDisplay(
  cents: MetricNumber,
  status: AdSpendDisplayStatus
): string {
  if (status === "unavailable") return NOT_AVAILABLE;
  if (status === "empty") return SPEND_NOT_ENTERED;
  return formatUnknownableUsdFromCents(cents);
}

export function formatCostPerPaidDisplay(
  cents: MetricNumber,
  status: AdSpendDisplayStatus
): string {
  if (status === "unavailable") return NOT_AVAILABLE;
  if (status === "empty") return UNKNOWN_METRIC;
  return formatUnknownableUsdFromCents(cents);
}

/** Channel-row spend. Null is unrecorded. Zero is an entered zero. */
export function formatTrafficSpendDisplay(
  cents: MetricNumber,
  status: AdSpendDisplayStatus
): string {
  if (status === "unavailable") return NOT_AVAILABLE;
  if (cents == null) {
    return status === "empty" ? SPEND_NOT_ENTERED : SPEND_NOT_RECORDED;
  }
  if (status === "empty" && cents === 0) return SPEND_NOT_ENTERED;
  return formatUnknownableUsdFromCents(cents);
}

export function formatTrafficCostDisplay(
  spendCents: MetricNumber,
  costCents: MetricNumber,
  status: AdSpendDisplayStatus
): string {
  if (status === "unavailable" || spendCents == null) return NOT_AVAILABLE;
  return formatCostPerPaidDisplay(costCents, status);
}

export function formatCostPerTrialDisplay(args: {
  cents: MetricNumber;
  spendStatus: AdSpendDisplayStatus;
  paidAdTrialsStarted: MetricNumber;
}): string {
  if (args.spendStatus === "unavailable") return NOT_AVAILABLE;
  if (args.spendStatus === "empty") return UNKNOWN_METRIC;
  if (args.paidAdTrialsStarted == null) return NOT_AVAILABLE;
  if (args.paidAdTrialsStarted === 0) return UNKNOWN_METRIC;
  return formatUnknownableUsdFromCents(args.cents);
}

export type GrowthDateRange = "today" | "last_7" | "last_30" | "all_time";
export type GrowthTrafficSource =
  | "all"
  | "direct"
  | "organic_social"
  | "meta_ads"
  | "google"
  | "referral";

export type MetricNumber = number | null;

export type GrowthStripePrice = {
  id?: string | null;
  unit_amount?: number | null;
  recurring?: { interval?: string | null } | null;
};

export type GrowthStripeItem = {
  price?: GrowthStripePrice | null;
};

export type GrowthStripeSubscription = {
  id: string;
  status: string;
  customer?: string | { id?: string | null } | null;
  cancel_at_period_end?: boolean | null;
  canceled_at?: number | null;
  ended_at?: number | null;
  trial_start?: number | null;
  trial_end?: number | null;
  created?: number | null;
  start_date?: number | null;
  pause_collection?: { behavior?: string | null } | null;
  metadata?: Record<string, string> | null;
  items?: { data?: GrowthStripeItem[] } | null;
  /** Present when Stripe returned it. Brooke's counts do not read this. */
  cancellation_reason?: string | null;
  cancellation_feedback?: string | null;
};

export type GrowthAppleRow = {
  clerk_user_id?: string | null;
  original_transaction_id?: string | null;
  product_id?: string | null;
  status?: string | null;
  expires_at?: string | null;
  auto_renew_enabled?: boolean | null;
};

export function parseGrowthDateRange(raw: string | undefined | null): GrowthDateRange {
  if (raw === "today" || raw === "last_7" || raw === "last_30" || raw === "all_time") {
    return raw;
  }
  return "last_7";
}

export function parseGrowthTrafficSource(
  raw: string | undefined | null
): GrowthTrafficSource {
  if (
    raw === "direct" ||
    raw === "organic_social" ||
    raw === "meta_ads" ||
    raw === "google" ||
    raw === "referral"
  ) {
    return raw;
  }
  return "all";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function growthPeriodUtcMs(
  range: GrowthDateRange,
  todayKey: string
): { startMs: number | null; endMs: number } | null {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const end = utcInstantForLocalMidnight(tomorrowKey, SUBSCRIBER_GROWTH_TZ);
  if (!end) return null;
  const endMs = end.getTime();
  if (range === "all_time") {
    return { startMs: null, endMs };
  }
  const startOffsetDays = range === "today" ? 0 : range === "last_7" ? -6 : -29;
  const startKey = addDaysToDateKey(todayKey, startOffsetDays);
  const start = utcInstantForLocalMidnight(startKey, SUBSCRIBER_GROWTH_TZ);
  if (!start) return null;
  return { startMs: start.getTime(), endMs };
}

export function unixSecondsInPeriod(
  unixSeconds: number | null | undefined,
  startMs: number | null,
  endMs: number
): boolean {
  if (unixSeconds == null || !Number.isFinite(unixSeconds)) return false;
  const ms = unixSeconds * 1000;
  if (startMs != null && ms < startMs) return false;
  return ms < endMs;
}

export function formatUnknownableCount(value: MetricNumber): string {
  if (value == null) return UNKNOWN_METRIC;
  return String(value);
}

export function formatUnknownablePercent(ratio: MetricNumber): string {
  if (ratio == null || !Number.isFinite(ratio)) return UNKNOWN_METRIC;
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatUnknownableUsdFromCents(cents: MetricNumber): string {
  if (cents == null) return UNKNOWN_METRIC;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(cents / 100);
}

export function conversionRate(
  numerator: MetricNumber,
  denominator: MetricNumber
): MetricNumber {
  if (numerator == null || denominator == null) return null;
  if (denominator === 0) return null;
  return numerator / denominator;
}

export function stripePriceFromItem(
  item: GrowthStripeItem | undefined
): GrowthStripePrice | null {
  const price = item?.price;
  if (!price) return null;
  return price;
}

export function stripeCustomerId(
  sub: GrowthStripeSubscription
): string | null {
  if (typeof sub.customer === "string" && sub.customer) return sub.customer;
  if (sub.customer && typeof sub.customer === "object" && sub.customer.id) {
    return sub.customer.id;
  }
  return null;
}

export function stripeSubscriberIdentity(sub: GrowthStripeSubscription): string {
  const uid = sub.metadata?.userId?.trim();
  if (uid) return `clerk:${uid}`;
  const customerId = stripeCustomerId(sub);
  if (customerId) return `cus:${customerId}`;
  return `sub:${sub.id}`;
}

export function appleSubscriberIdentity(row: GrowthAppleRow): string {
  const uid = row.clerk_user_id?.trim();
  if (uid) return `clerk:${uid}`;
  const txn = row.original_transaction_id?.trim();
  if (txn) return `apple:${txn}`;
  return `apple-row:${row.product_id ?? "unknown"}`;
}

export function isLikelySummittStripeSubscription(
  sub: GrowthStripeSubscription,
  recognizedPriceIds: ReadonlySet<string>
): boolean {
  const uid = sub.metadata?.userId?.trim();
  if (uid) return true;
  const plan = sub.metadata?.plan;
  if (plan === "monthly" || plan === "annual" || plan === "partner_annual") return true;
  const price = stripePriceFromItem(sub.items?.data?.[0]);
  return Boolean(price?.id && recognizedPriceIds.has(price.id));
}

function isCurrentBillingStatus(status: string): boolean {
  return (
    status === "active" ||
    status === "past_due" ||
    status === "trialing" ||
    status === "unpaid" ||
    status === "incomplete"
  );
}

export function isStripePaidActive(sub: GrowthStripeSubscription): boolean {
  if (sub.status !== "active") return false;
  if (hasPauseCollection(sub)) return false;
  return true;
}

/** Stripe paid-active + Apple granting identities. Null if either list is incomplete. */
export function countActivePaidMembers(args: {
  stripeSubs: GrowthStripeSubscription[];
  appleGranting: GrowthAppleRow[];
  recognizedPriceIds: ReadonlySet<string>;
  stripeListComplete: boolean;
  appleQueryComplete: boolean;
}): MetricNumber {
  if (!args.stripeListComplete || !args.appleQueryComplete) return null;
  const identities = new Set<string>();
  for (const sub of args.stripeSubs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    if (!isStripePaidActive(sub)) continue;
    identities.add(stripeSubscriberIdentity(sub));
  }
  for (const row of args.appleGranting) {
    identities.add(appleSubscriberIdentity(row));
  }
  return identities.size;
}

export const ROAD_TO_500_TARGET = 500;
export const ROAD_TO_500_DEADLINE_DATE_KEY = "2026-12-31";
export const ROAD_TO_2500_TARGET = 2500;
export const ROAD_TO_2500_DEADLINE_DATE_KEY = "2027-12-31";

export type GrowthGoalComputed = {
  current: MetricNumber;
  remaining: MetricNumber;
  progress: MetricNumber;
  remainingCalendarWeeks: number;
  neededPerWeek: MetricNumber;
  reached: boolean;
  deadlinePassed: boolean;
};

export type StripeWeekMovement = {
  newPaid: MetricNumber;
  ended: MetricNumber;
  net: MetricNumber;
};

export function emptyStripeWeekMovement(): StripeWeekMovement {
  return { newPaid: null, ended: null, net: null };
}

/** Monday of the Eastern calendar week for a YYYY-MM-DD civil date. */
export function mondayDateKeyFromDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const daysFromMonday = (weekday + 6) % 7;
  return addDaysToDateKey(dateKey, -daysFromMonday);
}

/**
 * Remaining Eastern calendar weeks from today through the deadline week.
 * The current partial week counts as one week. The deadline's week counts
 * even if the deadline is mid-week. After the deadline date: 0.
 */
export function remainingInclusiveCalendarWeeks(args: {
  todayDateKey: string;
  deadlineDateKey: string;
}): number {
  if (args.todayDateKey > args.deadlineDateKey) return 0;
  const startMonday = mondayDateKeyFromDateKey(args.todayDateKey);
  const deadlineMonday = mondayDateKeyFromDateKey(args.deadlineDateKey);
  const startMs = Date.parse(`${startMonday}T00:00:00.000Z`);
  const deadlineMs = Date.parse(`${deadlineMonday}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(deadlineMs)) return 0;
  const dayDiff = Math.round((deadlineMs - startMs) / 86_400_000);
  const weeks = Math.floor(dayDiff / 7) + 1;
  return Number.isFinite(weeks) && weeks > 0 ? weeks : 0;
}

export function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function computeGrowthGoal(args: {
  current: MetricNumber;
  target: number;
  todayDateKey: string;
  deadlineDateKey: string;
}): GrowthGoalComputed {
  const deadlinePassed = args.todayDateKey > args.deadlineDateKey;
  const remainingCalendarWeeks = remainingInclusiveCalendarWeeks({
    todayDateKey: args.todayDateKey,
    deadlineDateKey: args.deadlineDateKey,
  });
  if (args.current == null || !Number.isFinite(args.current)) {
    return {
      current: null,
      remaining: null,
      progress: null,
      remainingCalendarWeeks,
      neededPerWeek: null,
      reached: false,
      deadlinePassed,
    };
  }
  const current = args.current;
  const remaining = Math.max(0, args.target - current);
  const progress = clampUnitInterval(current / args.target);
  const reached = current >= args.target;
  let neededPerWeek: MetricNumber;
  if (remaining === 0) {
    neededPerWeek = 0;
  } else if (deadlinePassed || remainingCalendarWeeks <= 0) {
    neededPerWeek = null;
  } else {
    neededPerWeek = Math.ceil(remaining / remainingCalendarWeeks);
  }
  return {
    current,
    remaining,
    progress,
    remainingCalendarWeeks,
    neededPerWeek,
    reached,
    deadlinePassed,
  };
}

export function formatSignedNet(value: MetricNumber): string {
  if (value == null || !Number.isFinite(value)) return NOT_AVAILABLE;
  if (value > 0) return `+${value}`;
  return String(value);
}

export function formatGoalTarget(target: number): string {
  return new Intl.NumberFormat("en-US").format(target);
}

/**
 * Distinct Stripe identities that became paid, and whose paid access fully
 * ended, in [startMs, endMs). Does not use cancel_at_period_end. Apple is not
 * included. Incomplete Stripe lists return Not-available (null) for all three.
 */
export function countStripeWeekMovement(args: {
  stripeSubs: readonly GrowthStripeSubscription[];
  recognizedPriceIds: ReadonlySet<string>;
  paidInvoiceSubIds?: ReadonlySet<string>;
  startMs: number;
  endMs: number;
  stripeListComplete: boolean;
}): StripeWeekMovement {
  if (!args.stripeListComplete) return emptyStripeWeekMovement();
  const paidInvoiceSubIds = args.paidInvoiceSubIds ?? new Set<string>();
  const newPaid = new Set<string>();
  const ended = new Set<string>();
  for (const sub of args.stripeSubs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    const hadPaidInvoice = paidInvoiceSubIds.has(sub.id);
    const converted = paidConversionUnix(sub, hadPaidInvoice);
    if (unixSecondsInPeriod(converted, args.startMs, args.endMs)) {
      newPaid.add(stripeSubscriberIdentity(sub));
    }
    const terminal = paidTerminalEndUnix(sub, hadPaidInvoice);
    if (unixSecondsInPeriod(terminal, args.startMs, args.endMs)) {
      ended.add(stripeSubscriberIdentity(sub));
    }
  }
  return {
    newPaid: newPaid.size,
    ended: ended.size,
    net: newPaid.size - ended.size,
  };
}

export type CurrentFreeTrialsCounts = {
  onFreeWeekNow: MetricNumber;
  startedToday: MetricNumber;
  endsToday: MetricNumber;
  endsNext7Days: MetricNumber;
};

export function emptyCurrentFreeTrials(): CurrentFreeTrialsCounts {
  return {
    onFreeWeekNow: null,
    startedToday: null,
    endsToday: null,
    endsNext7Days: null,
  };
}

/**
 * Live Stripe free week: still trialing, trial_end in the future, not paused.
 * cancel_at_period_end still counts while status remains trialing.
 */
export function isStripeFreeWeekRunning(
  sub: GrowthStripeSubscription,
  nowUnix: number
): boolean {
  if (sub.status !== "trialing") return false;
  if (sub.trial_end == null || !Number.isFinite(sub.trial_end)) return false;
  if (sub.trial_end <= nowUnix) return false;
  if (hasPauseCollection(sub)) return false;
  return true;
}

/**
 * Global current-trial pipeline. Ignores date/source filters.
 * Person-dedupes with stripeSubscriberIdentity (Clerk userId, else customer, else sub id).
 * Missing Clerk metadata is not dropped. Incomplete Stripe lists return all null.
 */
export function countCurrentFreeTrials(args: {
  stripeSubs: readonly GrowthStripeSubscription[];
  recognizedPriceIds: ReadonlySet<string>;
  stripeListComplete: boolean;
  nowUnix: number;
  todayStartMs: number | null;
  tomorrowStartMs: number | null;
  next7EndMs: number | null;
}): CurrentFreeTrialsCounts {
  if (!args.stripeListComplete) return emptyCurrentFreeTrials();
  const todayStartMs = args.todayStartMs;
  const tomorrowStartMs = args.tomorrowStartMs;
  const next7EndMs = args.next7EndMs;
  const todayOk = todayStartMs != null && tomorrowStartMs != null;
  const next7Ok = todayStartMs != null && next7EndMs != null;
  const onNow = new Set<string>();
  const startedToday = new Set<string>();
  const endsToday = new Set<string>();
  const endsNext7 = new Set<string>();

  for (const sub of args.stripeSubs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    const identity = stripeSubscriberIdentity(sub);
    const running = isStripeFreeWeekRunning(sub, args.nowUnix);
    if (running) {
      onNow.add(identity);
      if (
        todayStartMs != null &&
        tomorrowStartMs != null &&
        unixSecondsInPeriod(sub.trial_end, todayStartMs, tomorrowStartMs)
      ) {
        endsToday.add(identity);
      }
      if (
        todayStartMs != null &&
        next7EndMs != null &&
        unixSecondsInPeriod(sub.trial_end, todayStartMs, next7EndMs)
      ) {
        endsNext7.add(identity);
      }
    }
    if (
      todayStartMs != null &&
      tomorrowStartMs != null &&
      sub.status !== "incomplete" &&
      sub.status !== "incomplete_expired" &&
      unixSecondsInPeriod(sub.trial_start, todayStartMs, tomorrowStartMs)
    ) {
      startedToday.add(identity);
    }
  }

  return {
    onFreeWeekNow: onNow.size,
    startedToday: todayOk ? startedToday.size : null,
    endsToday: todayOk ? endsToday.size : null,
    endsNext7Days: next7Ok ? endsNext7.size : null,
  };
}

export const RECENT_ACTIVITY_LIMIT = 25;

export type RecentActivityEventType =
  | "trial_started"
  | "became_paid"
  | "trial_cancelled"
  | "payment_failed"
  | "membership_ended";

export const RECENT_ACTIVITY_LABELS: Record<RecentActivityEventType, string> = {
  trial_started: "Started a free week",
  became_paid: "Became a paying member",
  trial_cancelled: "Cancelled during free week",
  payment_failed: "Payment failed",
  membership_ended: "Paid membership ended",
};

export type RecentActivityEvent = {
  type: RecentActivityEventType;
  timestampUnix: number;
  clerkUserId: string;
  personEmail: string | null;
  firstTouchLabel: string | null;
  stableKey: string;
};

export type RecentActivityFailedInvoice = {
  invoiceId: string;
  createdUnix: number;
  subscriptionId: string | null;
};

export function growthSourceDisplayLabel(raw: string | null | undefined): string {
  if (!raw) return UNKNOWN_SOURCE_LABEL;
  if (raw === "meta") return "Meta ads";
  if (raw === "organic_social") return "Organic social";
  if (raw === "google") return "Google";
  if (raw === "direct") return "Direct";
  if (raw === "referral") return "Referral";
  return raw;
}

export function formatRecentActivityWhen(
  unixSeconds: number,
  todayDateKey: string
): string {
  if (!Number.isFinite(unixSeconds)) return UNKNOWN_METRIC;
  const eventDate = new Date(unixSeconds * 1000);
  const eventKey = getDateKeyInTimezone(eventDate, SUBSCRIBER_GROWTH_TZ);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: SUBSCRIBER_GROWTH_TZ,
    hour: "numeric",
    minute: "2-digit",
  }).format(eventDate);
  if (eventKey === todayDateKey) return `Today, ${time}`;
  if (eventKey === addDaysToDateKey(todayDateKey, -1)) return `Yesterday, ${time}`;
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: SUBSCRIBER_GROWTH_TZ,
    month: "short",
    day: "numeric",
  }).format(eventDate);
  return `${date}, ${time}`;
}

function recentActivityBase(
  type: RecentActivityEventType,
  timestampUnix: number,
  clerkUserId: string,
  stableKey: string
): RecentActivityEvent | null {
  if (!clerkUserId || !Number.isFinite(timestampUnix)) return null;
  return {
    type,
    timestampUnix,
    clerkUserId,
    personEmail: null,
    firstTouchLabel: null,
    stableKey,
  };
}

/**
 * Newest-first Stripe membership events. Requires metadata.userId.
 * Does not emit Stripe IDs into display fields. Apple is not included.
 */
export function collectRecentActivityEvents(args: {
  stripeSubs: readonly GrowthStripeSubscription[];
  recognizedPriceIds: ReadonlySet<string>;
  paidInvoiceSubIds?: ReadonlySet<string>;
  failedInvoices?: readonly RecentActivityFailedInvoice[];
  includePaymentFailed?: boolean;
  paymentsKnown?: boolean;
  limit?: number;
}): RecentActivityEvent[] {
  const paidInvoiceSubIds = args.paidInvoiceSubIds ?? new Set<string>();
  const paymentsKnown = args.paymentsKnown !== false;
  const byKey = new Map<string, RecentActivityEvent>();
  const add = (event: RecentActivityEvent | null) => {
    if (!event) return;
    const prev = byKey.get(event.stableKey);
    if (!prev || event.timestampUnix > prev.timestampUnix) {
      byKey.set(event.stableKey, event);
    }
  };

  for (const sub of args.stripeSubs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    const clerkUserId = clerkUserIdFromStripeSub(sub);
    if (!clerkUserId) continue;
    const hadPaidInvoice = paidInvoiceSubIds.has(sub.id);

    if (sub.trial_start != null) {
      add(
        recentActivityBase(
          "trial_started",
          sub.trial_start,
          clerkUserId,
          `trial_started:${sub.id}`
        )
      );
    }

    if (paymentsKnown) {
      const paidAt = paidConversionUnix(sub, hadPaidInvoice);
      if (paidAt != null) {
        add(
          recentActivityBase(
            "became_paid",
            paidAt,
            clerkUserId,
            `became_paid:${sub.id}`
          )
        );
      }
    }

    if (cancelledDuringFreeTrial(sub) && sub.canceled_at != null) {
      add(
        recentActivityBase(
          "trial_cancelled",
          sub.canceled_at,
          clerkUserId,
          `trial_cancelled:${sub.id}`
        )
      );
    }

    if (paymentsKnown) {
      const endedAt = paidTerminalEndUnix(sub, hadPaidInvoice);
      if (endedAt != null) {
        add(
          recentActivityBase(
            "membership_ended",
            endedAt,
            clerkUserId,
            `membership_ended:${sub.id}`
          )
        );
      }
    }
  }

  if (args.includePaymentFailed !== false) {
    const bySubId = new Map(args.stripeSubs.map((sub) => [sub.id, sub] as const));
    for (const invoice of args.failedInvoices ?? []) {
      if (!invoice.invoiceId || !Number.isFinite(invoice.createdUnix)) continue;
      const sub = invoice.subscriptionId
        ? bySubId.get(invoice.subscriptionId)
        : undefined;
      const clerkUserId = sub ? clerkUserIdFromStripeSub(sub) : null;
      if (!clerkUserId) continue;
      add(
        recentActivityBase(
          "payment_failed",
          invoice.createdUnix,
          clerkUserId,
          `payment_failed:${invoice.invoiceId}`
        )
      );
    }
  }

  const limit = Number.isFinite(args.limit)
    ? Math.max(0, Math.floor(args.limit as number))
    : RECENT_ACTIVITY_LIMIT;
  return [...byKey.values()]
    .sort((a, b) => {
      if (b.timestampUnix !== a.timestampUnix) {
        return b.timestampUnix - a.timestampUnix;
      }
      return a.stableKey.localeCompare(b.stableKey);
    })
    .slice(0, limit);
}

export function attachRecentActivityDetails(args: {
  events: readonly RecentActivityEvent[];
  emailsByClerkId: ReadonlyMap<string, string | null>;
  attributionsByClerkId: ReadonlyMap<string, HumanFirstTouchFields | null | undefined>;
}): RecentActivityEvent[] {
  return args.events.map((event) => {
    const emailRaw = args.emailsByClerkId.get(event.clerkUserId);
    const personEmail =
      typeof emailRaw === "string" && emailRaw.trim() ? emailRaw.trim() : null;
    const firstTouchLabel = humanFirstTouchLabel(
      args.attributionsByClerkId.get(event.clerkUserId)
    );
    return { ...event, personEmail, firstTouchLabel };
  });
}

export function stripeInterval(
  sub: GrowthStripeSubscription
): "month" | "year" | null {
  const fromPrice = stripePriceFromItem(sub.items?.data?.[0])?.recurring
    ?.interval;
  if (fromPrice === "month" || fromPrice === "year") return fromPrice;
  const plan = sub.metadata?.plan;
  if (plan === "monthly") return "month";
  if (plan === "annual" || plan === "partner_annual") return "year";
  return null;
}

export function mrrCentsFromStripePriceAmount(
  sub: GrowthStripeSubscription
): number | null {
  const amount = stripePriceFromItem(sub.items?.data?.[0])?.unit_amount;
  if (amount == null || !Number.isFinite(amount)) return null;
  const interval = stripeInterval(sub);
  if (interval === "month") return amount;
  if (interval === "year") return Math.round(amount / 12);
  return null;
}

/**
 * First paying member after a trial. Requires a confirmed Stripe invoice
 * with amount_paid > 0 (`hadPaidInvoice`). Status, pause, cancellation after
 * the trial, and trial expiration are not payment. `paidConversionUnix` still
 * displays `trial_end` as the conversion date.
 */
export function becamePaidAfterTrial(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): boolean {
  if (sub.trial_end == null) return false;
  if (cancelledDuringFreeTrial(sub)) return false;
  return hadPaidInvoice;
}

export function cancelledDuringFreeTrial(sub: GrowthStripeSubscription): boolean {
  if (sub.trial_end == null || sub.canceled_at == null) return false;
  return sub.canceled_at <= sub.trial_end;
}

export function finishedTrialWithoutPaid(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): boolean {
  if (sub.trial_end == null) return false;
  if (becamePaidAfterTrial(sub, hadPaidInvoice)) return false;
  if (cancelledDuringFreeTrial(sub)) return false;
  if (sub.status === "trialing") return false;
  if (trialPaymentOutcomeUnresolved(sub, hadPaidInvoice)) return false;
  return true;
}

/**
 * The trial has ended and there is no qualifying paid invoice, but the
 * subscription is not in a terminal unpaid state. That is not a conversion
 * and it is not a finished-without-paying failure.
 */
export function trialPaymentOutcomeUnresolved(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): boolean {
  if (sub.trial_end == null) return false;
  if (becamePaidAfterTrial(sub, hadPaidInvoice)) return false;
  if (cancelledDuringFreeTrial(sub)) return false;
  if (sub.status === "trialing") return false;
  if (
    sub.status === "canceled" ||
    sub.status === "incomplete_expired" ||
    sub.status === "unpaid"
  ) {
    return false;
  }
  return true;
}

export function endedAtUnix(sub: GrowthStripeSubscription): number | null {
  return sub.ended_at ?? sub.canceled_at ?? null;
}

export function paidSubscriptionFullyEnded(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): boolean {
  if (hasPauseCollection(sub)) return false;
  if (sub.status === "past_due") return false;
  if (
    sub.status !== "canceled" &&
    sub.status !== "incomplete_expired" &&
    sub.status !== "unpaid"
  ) {
    return false;
  }
  if (sub.trial_end != null && !becamePaidAfterTrial(sub, hadPaidInvoice)) {
    return false;
  }
  const end = endedAtUnix(sub);
  if (end == null) return false;
  if (sub.trial_end != null && end <= sub.trial_end) return false;
  return true;
}

export function paidStartUnix(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): number | null {
  if (sub.trial_end != null) {
    if (!becamePaidAfterTrial(sub, hadPaidInvoice)) return null;
    return sub.trial_end;
  }
  if (
    sub.status === "active" ||
    sub.status === "past_due" ||
    sub.status === "unpaid" ||
    sub.status === "canceled" ||
    sub.status === "incomplete_expired" ||
    hasPauseCollection(sub)
  ) {
    return sub.start_date ?? sub.created ?? null;
  }
  return null;
}

export function paidTerminalEndUnix(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): number | null {
  if (!paidSubscriptionFullyEnded(sub, hadPaidInvoice)) return null;
  return endedAtUnix(sub);
}

export function wasStripePaidActiveAt(
  sub: GrowthStripeSubscription,
  atUnix: number,
  hadPaidInvoice = false
): boolean {
  const start = paidStartUnix(sub, hadPaidInvoice);
  if (start == null || start >= atUnix) return false;
  const end = paidTerminalEndUnix(sub, hadPaidInvoice);
  if (end != null && end <= atUnix) return false;
  if (cancelledDuringFreeTrial(sub)) return false;
  return true;
}

export function paidConversionUnix(
  sub: GrowthStripeSubscription,
  hadPaidInvoice = false
): number | null {
  if (sub.trial_end != null) {
    return becamePaidAfterTrial(sub, hadPaidInvoice) ? sub.trial_end : null;
  }
  if (
    sub.status === "active" ||
    sub.status === "past_due" ||
    sub.status === "unpaid" ||
    paidSubscriptionFullyEnded(sub, hadPaidInvoice) ||
    hasPauseCollection(sub)
  ) {
    return sub.start_date ?? sub.created ?? null;
  }
  return null;
}

export function clerkUserIdFromStripeSub(
  sub: GrowthStripeSubscription
): string | null {
  const uid = sub.metadata?.userId?.trim();
  return uid || null;
}

export const LATEST_TRIALS_LIMIT = 20;

export type LatestTrialSeed = {
  clerkUserId: string;
  trialStartUnix: number;
  sub: GrowthStripeSubscription;
};

export type LatestTrialRow = {
  trialStartUnix: number;
  personEmail: string | null;
  sourceNormalized: string | null;
  isPaidAcquisition: boolean;
  sourceDetail: string | null;
  referrerHost: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  activated: boolean;
  paid: boolean | null;
};

/**
 * Unique Clerk people with a Summitt Stripe trial_start, newest first.
 * Ignores date/source filters. People without metadata.userId are skipped.
 */
export function selectLatestTrialSeeds(
  subs: readonly GrowthStripeSubscription[],
  recognizedPriceIds: ReadonlySet<string>,
  limit = LATEST_TRIALS_LIMIT
): LatestTrialSeed[] {
  const best = new Map<string, LatestTrialSeed>();
  for (const sub of subs) {
    if (!isLikelySummittStripeSubscription(sub, recognizedPriceIds)) continue;
    const trialStartUnix = sub.trial_start;
    if (trialStartUnix == null || !Number.isFinite(trialStartUnix)) continue;
    const clerkUserId = clerkUserIdFromStripeSub(sub);
    if (!clerkUserId) continue;
    const prev = best.get(clerkUserId);
    if (
      !prev ||
      trialStartUnix > prev.trialStartUnix ||
      (trialStartUnix === prev.trialStartUnix && sub.id > prev.sub.id)
    ) {
      best.set(clerkUserId, { clerkUserId, trialStartUnix, sub });
    }
  }
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : LATEST_TRIALS_LIMIT;
  return [...best.values()]
    .sort((a, b) => {
      if (b.trialStartUnix !== a.trialStartUnix) {
        return b.trialStartUnix - a.trialStartUnix;
      }
      return b.sub.id.localeCompare(a.sub.id);
    })
    .slice(0, cap);
}

export function buildLatestTrialRows(args: {
  seeds: readonly LatestTrialSeed[];
  attributionsByClerkId: ReadonlyMap<string, MarketingAttributionRow>;
  emailsByClerkId: ReadonlyMap<string, string | null>;
  activatedClerkIds: ReadonlySet<string>;
  paidInvoiceSubIds: ReadonlySet<string>;
  paymentsKnown?: boolean;
}): LatestTrialRow[] {
  return args.seeds.map((seed) => {
    const attr = args.attributionsByClerkId.get(seed.clerkUserId);
    const emailRaw = args.emailsByClerkId.get(seed.clerkUserId);
    const personEmail =
      typeof emailRaw === "string" && emailRaw.trim() ? emailRaw.trim() : null;
    return {
      trialStartUnix: seed.trialStartUnix,
      personEmail,
      sourceNormalized: attr?.source_normalized ?? null,
      isPaidAcquisition: attr?.is_paid_acquisition === true,
      sourceDetail: attr?.source_detail ?? null,
      referrerHost: attr?.referrer_host ?? null,
      utmSource: attr?.utm_source ?? null,
      utmCampaign: attr?.utm_campaign ?? null,
      utmContent: attr?.utm_content ?? null,
      activated: args.activatedClerkIds.has(seed.clerkUserId),
      paid:
        args.paymentsKnown === false
          ? null
          : becamePaidAfterTrial(
              seed.sub,
              args.paidInvoiceSubIds.has(seed.sub.id)
            ),
    };
  });
}

export function formatLatestTrialSignedUp(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds)) return UNKNOWN_METRIC;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: SUBSCRIBER_GROWTH_TZ,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(unixSeconds * 1000));
}

export function stripeOpeningChurn(args: {
  subs: GrowthStripeSubscription[];
  periodStartUnix: number | null;
  periodEndUnix: number;
  paidInvoiceSubIds: ReadonlySet<string>;
}): { rate: MetricNumber; ended: number | null; opening: number | null } {
  if (args.periodStartUnix == null) return { rate: null, ended: null, opening: null };
  const opening = new Set<string>();
  const endedInRange = new Set<string>();
  const coveredAtEnd = new Set<string>();
  for (const sub of args.subs) {
    const paidInvoice = args.paidInvoiceSubIds.has(sub.id);
    const identity = stripeSubscriberIdentity(sub);
    if (wasStripePaidActiveAt(sub, args.periodStartUnix, paidInvoice)) {
      opening.add(identity);
    }
    const end = paidTerminalEndUnix(sub, paidInvoice);
    const start = paidStartUnix(sub, paidInvoice);
    if (
      start != null &&
      start < args.periodEndUnix &&
      (end == null || end >= args.periodEndUnix)
    ) {
      coveredAtEnd.add(identity);
    }
    if (end != null && end >= args.periodStartUnix && end < args.periodEndUnix) {
      endedInRange.add(identity);
    }
  }
  let ended = 0;
  for (const identity of endedInRange) {
    if (opening.has(identity) && !coveredAtEnd.has(identity)) ended += 1;
  }
  if (opening.size === 0) return { rate: null, ended: 0, opening: 0 };
  return { rate: ended / opening.size, ended, opening: opening.size };
}

export function stripeChurnRate(args: {
  subs: GrowthStripeSubscription[];
  periodStartUnix: number | null;
  periodEndUnix: number;
  paidInvoiceSubIds: ReadonlySet<string>;
}): MetricNumber {
  return stripeOpeningChurn(args).rate;
}

export function formatStripeOpeningChurn(ended: number | null, opening: number | null): string {
  if (opening == null || opening <= 0 || ended == null) return UNKNOWN_METRIC;
  return `${formatUnknownablePercent(ended / opening)} (${ended} of ${opening})`;
}

export type QualifyingPaidInvoice = {
  subscriptionId: string;
  paidAtUnix: number;
  /** False when this time is invoice creation, because Stripe paid_at was missing. */
  paidAtKnown?: boolean;
};

export type PayingCustomerBreakdown = {
  /** Identities whose earliest amount-greater-than-zero payment falls in the range. */
  firstEver: number;
  /** First-ever payers whose paying subscription had no trial. */
  directPaid: number;
  /** First-ever payers whose paying subscription had a trial. Dated by the payment, not trial end. */
  trialConvertedByPayment: number;
  /** A later qualifying payment after a paid subscription fully ended. A renewal on an open subscription is not this. */
  reactivated: number;
};

/**
 * A payment after every earlier paid subscription has already ended.
 * A renewal, or a payment while another paid subscription is still open, is not one.
 */
function earliestReactivationUnix(
  subs: readonly GrowthStripeSubscription[],
  paymentsBySub: ReadonlyMap<string, number[]>
): number | null {
  const times: number[] = [];
  for (const sub of subs) {
    for (const at of paymentsBySub.get(sub.id) ?? []) times.push(at);
  }
  times.sort((a, b) => a - b);
  for (const at of times) {
    let priorCoverageEnded = false;
    let stillCovered = false;
    for (const other of subs) {
      const prior = (paymentsBySub.get(other.id) ?? []).filter((time) => time < at);
      if (prior.length === 0) continue;
      const terminal = paidTerminalEndUnix(other, true);
      if (terminal == null || terminal >= at) {
        stillCovered = true;
        break;
      }
      priorCoverageEnded = true;
    }
    if (priorCoverageEnded && !stillCovered) return at;
  }
  return null;
}

/**
 * Stripe identities only. A payment counts when the caller already kept
 * amount_paid > 0. Trial end, start_date, and a zero-dollar invoice are not
 * payments. The same identity is one person. Apple is not in this count.
 */
export function classifyPayingCustomersInRange(args: {
  subs: readonly GrowthStripeSubscription[];
  recognizedPriceIds: ReadonlySet<string>;
  paidInvoices: readonly QualifyingPaidInvoice[];
  startMs: number | null;
  endMs: number;
}): PayingCustomerBreakdown {
  const paymentsBySub = new Map<string, number[]>();
  for (const invoice of args.paidInvoices) {
    if (!invoice.subscriptionId || !Number.isFinite(invoice.paidAtUnix)) continue;
    const list = paymentsBySub.get(invoice.subscriptionId) ?? [];
    list.push(invoice.paidAtUnix);
    paymentsBySub.set(invoice.subscriptionId, list);
  }
  const byIdentity = new Map<string, GrowthStripeSubscription[]>();
  for (const sub of args.subs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    if (isOwnerCanaryStripeSubscription(sub)) continue;
    const list = byIdentity.get(stripeSubscriberIdentity(sub)) ?? [];
    list.push(sub);
    byIdentity.set(stripeSubscriberIdentity(sub), list);
  }
  let firstEver = 0;
  let directPaid = 0;
  let trialConvertedByPayment = 0;
  let reactivated = 0;
  for (const subs of byIdentity.values()) {
    const payments: Array<{ at: number; sub: GrowthStripeSubscription }> = [];
    for (const sub of subs) {
      for (const at of paymentsBySub.get(sub.id) ?? []) {
        payments.push({ at, sub });
      }
    }
    if (payments.length === 0) continue;
    payments.sort((a, b) => a.at - b.at || a.sub.id.localeCompare(b.sub.id));
    const first = payments[0];
    if (unixSecondsInPeriod(first.at, args.startMs, args.endMs)) {
      firstEver += 1;
      if (first.sub.trial_start != null || first.sub.trial_end != null) {
        trialConvertedByPayment += 1;
      } else {
        directPaid += 1;
      }
    }
    const reactivationAt = earliestReactivationUnix(subs, paymentsBySub);
    if (reactivationAt == null) continue;
    if (unixSecondsInPeriod(reactivationAt, args.startMs, args.endMs)) reactivated += 1;
  }
  return { firstEver, directPaid, trialConvertedByPayment, reactivated };
}

/**
 * Opening-subscriber churn from qualifying payment times.
 * Past due and billing pause are not endings. This is not a Day-30 rate.
 * Apple is not included. A missing period start returns unknown.
 */
export function stripeOpeningChurnFromPayments(args: {
  subs: readonly GrowthStripeSubscription[];
  recognizedPriceIds: ReadonlySet<string>;
  paidInvoices: readonly QualifyingPaidInvoice[];
  periodStartUnix: number | null;
  periodEndUnix: number;
}): {
  rate: MetricNumber;
  ended: number | null;
  opening: number | null;
  voluntary: number | null;
  involuntary: number | null;
  unknownReason: number | null;
} {
  const unknown = {
    rate: null,
    ended: null,
    opening: null,
    voluntary: null,
    involuntary: null,
    unknownReason: null,
  };
  if (args.periodStartUnix == null) return unknown;
  const paymentsBySub = new Map<string, number[]>();
  for (const invoice of args.paidInvoices) {
    if (!invoice.subscriptionId || !Number.isFinite(invoice.paidAtUnix)) continue;
    const list = paymentsBySub.get(invoice.subscriptionId) ?? [];
    list.push(invoice.paidAtUnix);
    paymentsBySub.set(invoice.subscriptionId, list);
  }
  const byIdentity = new Map<string, GrowthStripeSubscription[]>();
  for (const sub of args.subs) {
    if (!isLikelySummittStripeSubscription(sub, args.recognizedPriceIds)) continue;
    if (isOwnerCanaryStripeSubscription(sub)) continue;
    const list = byIdentity.get(stripeSubscriberIdentity(sub)) ?? [];
    list.push(sub);
    byIdentity.set(stripeSubscriberIdentity(sub), list);
  }
  let opening = 0;
  let ended = 0;
  let voluntary = 0;
  let involuntary = 0;
  let unknownReason = 0;
  for (const subs of byIdentity.values()) {
    let openAtStart = false;
    let coveredAtEnd = false;
    let endInRange: { at: number; reason: string | null } | null = null;
    for (const sub of subs) {
      const pays = paymentsBySub.get(sub.id) ?? [];
      if (pays.length === 0) continue;
      const firstPay = Math.min(...pays);
      const terminal = paidTerminalEndUnix(sub, true);
      const endedBeforeStart = terminal != null && terminal <= args.periodStartUnix;
      if (firstPay < args.periodStartUnix && !endedBeforeStart) openAtStart = true;
      if (firstPay < args.periodEndUnix && (terminal == null || terminal >= args.periodEndUnix)) {
        coveredAtEnd = true;
      }
      if (
        terminal != null &&
        terminal >= args.periodStartUnix &&
        terminal < args.periodEndUnix &&
        (endInRange == null || terminal > endInRange.at)
      ) {
        endInRange = { at: terminal, reason: sub.cancellation_reason ?? null };
      }
    }
    if (!openAtStart) continue;
    opening += 1;
    if (!endInRange || coveredAtEnd) continue;
    ended += 1;
    if (endInRange.reason === "cancellation_requested") voluntary += 1;
    else if (endInRange.reason === "payment_failed" || endInRange.reason === "payment_disputed") {
      involuntary += 1;
    } else unknownReason += 1;
  }
  if (opening === 0) {
    return { rate: null, ended: 0, opening: 0, voluntary: 0, involuntary: 0, unknownReason: 0 };
  }
  return {
    rate: ended / opening,
    ended,
    opening,
    voluntary,
    involuntary,
    unknownReason,
  };
}

export function reactivatedIdentityCount(args: {
  subs: GrowthStripeSubscription[];
  startMs: number | null;
  endMs: number;
  paidInvoiceSubIds: ReadonlySet<string>;
}): number {
  const byIdentity = new Map<string, GrowthStripeSubscription[]>();
  for (const sub of args.subs) {
    const list = byIdentity.get(stripeSubscriberIdentity(sub)) ?? [];
    list.push(sub);
    byIdentity.set(stripeSubscriberIdentity(sub), list);
  }
  let count = 0;
  for (const subs of byIdentity.values()) {
    const terminals: number[] = [];
    const conversions: number[] = [];
    for (const sub of subs) {
      const paidInvoice = args.paidInvoiceSubIds.has(sub.id);
      const end = paidTerminalEndUnix(sub, paidInvoice);
      if (end != null) terminals.push(end);
      const conv = paidConversionUnix(sub, paidInvoice);
      if (conv != null) conversions.push(conv);
    }
    if (terminals.length === 0 || conversions.length === 0) continue;
    const firstTerminal = Math.min(...terminals);
    const laterPaid = conversions.some((c) => c > firstTerminal);
    if (!laterPaid) continue;
    const reactivationAt = Math.min(...conversions.filter((c) => c > firstTerminal));
    if (unixSecondsInPeriod(reactivationAt, args.startMs, args.endMs)) {
      count += 1;
    }
  }
  return count;
}

export type TrafficSourceRow = {
  sourceNormalized: string;
  platform: string;
  firstTouchLabel: string;
  isPaidAcquisition: boolean;
  sourceDetail: string | null;
  referrerHost: string | null;
  utmSource: string | null;
  utmCampaign: string;
  utmContent: string;
  visitors: MetricNumber;
  /** Start Free Trial clicks recorded on this row. Clicks, not people. */
  trialClicks: MetricNumber;
  /**
   * Distinct Checkout Session ids stored on this row.
   * A session with no stored source is not placed here.
   */
  checkoutSessions: MetricNumber;
  accounts: MetricNumber;
  trialsStarted: MetricNumber;
  activated: MetricNumber;
  paidConversions: MetricNumber;
  advertisingSpendCents: MetricNumber;
  costPerPaidCents: MetricNumber;
};

export type MarketingAttributionRow = {
  clerk_user_id: string;
  visitor_id: string;
  source_normalized: string;
  is_paid_acquisition: boolean;
  source_detail: string | null;
  referrer_host: string | null;
  utm_source: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
};

/** Matches public checkout metadata.funnel. Not applied to older Clerk-first sessions. */
export const STRIPE_FIRST_CHECKOUT_FUNNEL = "stripe_first";

/** Owner-canary checkout rows are excluded from acquisition counts. */
export const OWNER_CANARY_CHECKOUT_FUNNEL = "owner_canary";

export type MarketingEventRow = {
  event_type: string;
  visitor_id: string | null;
  occurred_at: string;
  source_normalized: string | null;
  is_paid_acquisition: boolean;
  referrer_host: string | null;
  utm_source: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  clerk_user_id: string | null;
  /** Present on checkout_opened. Used to count each Checkout Session once. */
  checkout_session_id?: string | null;
  /** stripe_first, owner_canary, or null for an older Clerk-first session. */
  checkout_funnel?: string | null;
};

export type CheckoutOpenSummary = {
  sessions: number;
  stripeFirst: number;
  clerkFirst: number;
};

/** Reads checkout_opened metadata. Does not invent a session id. */
export function checkoutOpenFields(metadata: unknown): {
  checkout_session_id: string | null;
  checkout_funnel: string | null;
} {
  if (!metadata || typeof metadata !== "object") {
    return { checkout_session_id: null, checkout_funnel: null };
  }
  const rec = metadata as Record<string, unknown>;
  const sessionRaw = rec.checkout_session_id;
  const sessionId = typeof sessionRaw === "string" ? sessionRaw.trim() : "";
  const funnelRaw = rec.funnel;
  const funnel = typeof funnelRaw === "string" ? funnelRaw.trim() : "";
  const canary =
    rec.summittCanary === "owner" ||
    rec.canary === "owner" ||
    funnel === OWNER_CANARY_CHECKOUT_FUNNEL;
  return {
    checkout_session_id: sessionId || null,
    checkout_funnel: canary ? OWNER_CANARY_CHECKOUT_FUNNEL : funnel || null,
  };
}

/**
 * Distinct Checkout Sessions from checkout_opened rows.
 * A repeated session id counts once. The owner canary is left out.
 * Rows without a session id are not counted. Missing funnel is Clerk-first.
 */
export function summarizeCheckoutOpens(
  events: readonly MarketingEventRow[]
): CheckoutOpenSummary {
  const seen = new Set<string>();
  let stripeFirst = 0;
  let clerkFirst = 0;
  for (const ev of events) {
    if (ev.event_type !== "checkout_opened") continue;
    if (ev.checkout_funnel === OWNER_CANARY_CHECKOUT_FUNNEL) continue;
    const sessionId = ev.checkout_session_id?.trim() ?? "";
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    if (ev.checkout_funnel === STRIPE_FIRST_CHECKOUT_FUNNEL) stripeFirst += 1;
    else clerkFirst += 1;
  }
  return { sessions: seen.size, stripeFirst, clerkFirst };
}

export function isOwnerCanaryStripeSubscription(sub: GrowthStripeSubscription): boolean {
  return sub.metadata?.summittCanary === "owner";
}

export function isStripeFirstSubscription(sub: GrowthStripeSubscription): boolean {
  return sub.metadata?.summittCheckoutFlow === STRIPE_FIRST_CHECKOUT_FUNNEL;
}

export type HumanFirstTouchFields = {
  source_normalized?: string | null;
  is_paid_acquisition?: boolean;
  source_detail?: string | null;
  referrer_host?: string | null;
  utm_source?: string | null;
};

export type AdSpendAggregateRow = {
  source_normalized: string;
  utm_campaign: string;
  amount_cents: number;
};

const ORGANIC_PLATFORM_SAFE_RAW = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function knownOrganicUtmLabel(utmSource: string | null | undefined): string {
  if (typeof utmSource !== "string") return "";
  const raw = utmSource.trim().toLowerCase();
  if (raw === "instagram" || raw === "ig") return "Instagram";
  if (raw === "facebook" || raw === "fb") return "Facebook";
  if (raw === "tiktok") return "TikTok";
  if (raw === "x" || raw === "twitter") return "X";
  return "";
}

/**
 * Display-only organic platform. Does not change source_normalized or paid Meta.
 * Empty string means the dashboard should show "—".
 */
export function organicSocialPlatformLabel(
  sourceNormalized: string | null | undefined,
  utmSource: string | null | undefined
): string {
  if (sourceNormalized !== "organic_social") return "";
  const known = knownOrganicUtmLabel(utmSource);
  if (known) return known;
  if (typeof utmSource !== "string") return "";
  const raw = utmSource.trim().toLowerCase();
  if (!raw) return "";
  if (ORGANIC_PLATFORM_SAFE_RAW.test(raw)) return raw;
  return "";
}

export function cleanReferrerHost(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let host = raw.trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^https?:\/\//, "");
  host = host.split("/")[0] ?? "";
  host = host.split(":")[0] ?? "";
  host = host.replace(/^www\./, "");
  if (!host || host === "localhost") return null;
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$|^[a-z0-9]$/.test(host)) return null;
  return host;
}

function organicSocialFromReferrerHost(host: string): string {
  if (
    host === "facebook.com" ||
    host.endsWith(".facebook.com")
  ) {
    return "Facebook";
  }
  if (host === "instagram.com" || host.endsWith(".instagram.com")) {
    return "Instagram";
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    return "TikTok";
  }
  if (
    host === "x.com" ||
    host === "twitter.com" ||
    host === "t.co" ||
    host.endsWith(".x.com") ||
    host.endsWith(".twitter.com")
  ) {
    return "X";
  }
  return "";
}

/**
 * Display-only first-touch label. Does not write source_normalized.
 */
export function humanFirstTouchLabel(
  attr: HumanFirstTouchFields | null | undefined
): string {
  if (!attr || typeof attr.source_normalized !== "string" || !attr.source_normalized) {
    return UNKNOWN_SOURCE_LABEL;
  }
  const source = attr.source_normalized;
  if (source === "direct") return "Direct";
  if (source === "meta") return "Meta ads";
  if (source === "google") {
    return attr.is_paid_acquisition === true ? "Google ads" : "Google search";
  }
  if (source === "referral") {
    if (attr.source_detail === "coach") return "Coach referral";
    const host = cleanReferrerHost(attr.referrer_host);
    if (host) return `Website referral · ${host}`;
    return "Referral · unknown site";
  }
  if (source === "organic_social") {
    const fromUtm = knownOrganicUtmLabel(attr.utm_source);
    if (fromUtm) return fromUtm;
    const host = cleanReferrerHost(attr.referrer_host);
    if (host) {
      const fromHost = organicSocialFromReferrerHost(host);
      if (fromHost) return fromHost;
    }
    return "Organic social";
  }
  return growthSourceDisplayLabel(source);
}

export function latestTrialFirstTouchLabel(row: LatestTrialRow): string {
  return humanFirstTouchLabel({
    source_normalized: row.sourceNormalized,
    is_paid_acquisition: row.isPaidAcquisition,
    source_detail: row.sourceDetail,
    referrer_host: row.referrerHost,
    utm_source: row.utmSource,
  });
}

function spendFirstTouchLabel(sourceNormalized: string): string {
  if (sourceNormalized === "google") return "Google ads";
  return humanFirstTouchLabel({
    source_normalized: sourceNormalized,
    is_paid_acquisition: true,
  });
}

function grainKey(
  source: string,
  platform: string,
  campaign: string,
  content: string,
  firstTouch: string
): string {
  return `${source}\u0000${platform}\u0000${campaign}\u0000${content}\u0000${firstTouch}`;
}

function trafficFieldsFromEvent(ev: MarketingEventRow): HumanFirstTouchFields & {
  source_normalized: string;
} {
  return {
    source_normalized: ev.source_normalized ?? "direct",
    is_paid_acquisition: ev.is_paid_acquisition === true,
    source_detail: null,
    referrer_host: ev.referrer_host,
    utm_source: ev.utm_source,
  };
}

export function aggregateTrafficSourceRows(args: {
  events: MarketingEventRow[];
  attributions: MarketingAttributionRow[];
  trialClerkIds: string[];
  activatedClerkIds: Iterable<string>;
  paidConversionClerkIds: string[];
  adSpend: AdSpendAggregateRow[];
  sourceFilter: GrowthTrafficSource;
  paidReadable?: boolean;
}): TrafficSourceRow[] {
  const paidReadable = args.paidReadable !== false;
  const attrByClerk = new Map(
    args.attributions.map((a) => [a.clerk_user_id, a] as const)
  );
  const matches = (source: string | null | undefined) => {
    if (args.sourceFilter === "all") return true;
    if (args.sourceFilter === "meta_ads") return source === "meta";
    return source === args.sourceFilter;
  };

  const grainMeta = new Map<
    string,
    {
      sourceNormalized: string;
      platform: string;
      utmCampaign: string;
      utmContent: string;
      utmSource: string | null;
      isPaidAcquisition: boolean;
      sourceDetail: string | null;
      referrerHost: string | null;
      firstTouchLabel: string;
    }
  >();

  const rememberGrain = (
    source: string,
    fields: HumanFirstTouchFields,
    campaign: string,
    content: string
  ): string => {
    const platform = organicSocialPlatformLabel(source, fields.utm_source);
    const firstTouch = humanFirstTouchLabel({
      ...fields,
      source_normalized: source,
    });
    const key = grainKey(source, platform, campaign, content, firstTouch);
    if (!grainMeta.has(key)) {
      grainMeta.set(key, {
        sourceNormalized: source,
        platform,
        utmCampaign: campaign,
        utmContent: content,
        utmSource: fields.utm_source ?? null,
        isPaidAcquisition: fields.is_paid_acquisition === true,
        sourceDetail: fields.source_detail ?? null,
        referrerHost: fields.referrer_host ?? null,
        firstTouchLabel: firstTouch,
      });
    }
    return key;
  };

  const visitors = new Map<string, Set<string>>();
  const trialClicks = new Map<string, number>();
  const checkoutSessions = new Map<string, Set<string>>();
  const seenCheckoutSessions = new Set<string>();
  for (const ev of args.events) {
    if (ev.event_type === "trial_cta_clicked") {
      const source = ev.source_normalized ?? "direct";
      if (!matches(source)) continue;
      const key = rememberGrain(
        source,
        trafficFieldsFromEvent(ev),
        ev.utm_campaign ?? "",
        ev.utm_content ?? ""
      );
      trialClicks.set(key, (trialClicks.get(key) ?? 0) + 1);
      continue;
    }
    if (ev.event_type === "checkout_opened") {
      if (ev.checkout_funnel === OWNER_CANARY_CHECKOUT_FUNNEL) continue;
      const sessionId = ev.checkout_session_id?.trim() ?? "";
      const source = ev.source_normalized;
      if (!sessionId || seenCheckoutSessions.has(sessionId) || !source || !matches(source)) {
        if (sessionId) seenCheckoutSessions.add(sessionId);
        continue;
      }
      seenCheckoutSessions.add(sessionId);
      const key = rememberGrain(
        source,
        trafficFieldsFromEvent(ev),
        ev.utm_campaign ?? "",
        ev.utm_content ?? ""
      );
      const set = checkoutSessions.get(key) ?? new Set();
      set.add(sessionId);
      checkoutSessions.set(key, set);
      continue;
    }
    if (ev.event_type !== "page_viewed" || !ev.visitor_id) continue;
    const source = ev.source_normalized ?? "direct";
    if (!matches(source)) continue;
    const key = rememberGrain(
      source,
      trafficFieldsFromEvent(ev),
      ev.utm_campaign ?? "",
      ev.utm_content ?? ""
    );
    const set = visitors.get(key) ?? new Set();
    set.add(ev.visitor_id);
    visitors.set(key, set);
  }

  const countByGrain = (
    clerkIds: string[],
    into: Map<string, Set<string>>
  ) => {
    for (const clerkId of clerkIds) {
      const attr = attrByClerk.get(clerkId);
      if (!attr) continue;
      if (!matches(attr.source_normalized)) continue;
      const key = rememberGrain(
        attr.source_normalized,
        attr,
        attr.utm_campaign ?? "",
        attr.utm_content ?? ""
      );
      const set = into.get(key) ?? new Set();
      set.add(clerkId);
      into.set(key, set);
    }
  };

  const accountClerkIds = args.events
    .filter(
      (ev): ev is MarketingEventRow & { clerk_user_id: string } =>
        ev.event_type === "account_created" &&
        typeof ev.clerk_user_id === "string" &&
        ev.clerk_user_id.trim().length > 0
    )
    .map((ev) => ev.clerk_user_id);

  const accounts = new Map<string, Set<string>>();
  const trials = new Map<string, Set<string>>();
  const activated = new Map<string, Set<string>>();
  const paid = new Map<string, Set<string>>();
  countByGrain(accountClerkIds, accounts);
  countByGrain(args.trialClerkIds, trials);
  countByGrain([...args.activatedClerkIds], activated);
  countByGrain(args.paidConversionClerkIds, paid);

  const spendByGrain = new Map<string, number>();
  for (const row of args.adSpend) {
    if (row.source_normalized !== "meta" && row.source_normalized !== "google") {
      continue;
    }
    if (!matches(row.source_normalized)) continue;
    const firstTouch = spendFirstTouchLabel(row.source_normalized);
    const key = grainKey(
      row.source_normalized,
      "",
      row.utm_campaign,
      "",
      firstTouch
    );
    rememberGrain(
      row.source_normalized,
      {
        source_normalized: row.source_normalized,
        is_paid_acquisition: true,
      },
      row.utm_campaign,
      ""
    );
    spendByGrain.set(key, (spendByGrain.get(key) ?? 0) + row.amount_cents);
  }

  const keys = new Set([
    ...visitors.keys(),
    ...trialClicks.keys(),
    ...checkoutSessions.keys(),
    ...accounts.keys(),
    ...trials.keys(),
    ...activated.keys(),
    ...paid.keys(),
    ...spendByGrain.keys(),
  ]);

  const rows: TrafficSourceRow[] = [];
  for (const key of keys) {
    const meta = grainMeta.get(key);
    const parts = key.split("\u0000");
    const sourceNormalized = meta?.sourceNormalized ?? parts[0] ?? "";
    const platform = meta?.platform ?? parts[1] ?? "";
    const utmCampaign = meta?.utmCampaign ?? parts[2] ?? "";
    const utmContent = meta?.utmContent ?? parts[3] ?? "";
    const firstTouchLabel = meta?.firstTouchLabel ?? parts[4] ?? UNKNOWN_SOURCE_LABEL;
    const contentSpecific = utmContent.length > 0;
    const recordedSpend = spendByGrain.get(key);
    const spend = contentSpecific || recordedSpend == null ? null : recordedSpend;
    const paidCount = paidReadable ? (paid.get(key)?.size ?? 0) : null;
    const paidForCps = contentSpecific || paidCount == null ? null : paidCount;
    rows.push({
      sourceNormalized,
      platform,
      firstTouchLabel,
      isPaidAcquisition: meta?.isPaidAcquisition ?? false,
      sourceDetail: meta?.sourceDetail ?? null,
      referrerHost: meta?.referrerHost ?? null,
      utmSource: meta?.utmSource ?? null,
      utmCampaign,
      utmContent,
      visitors: visitors.get(key)?.size ?? 0,
      trialClicks: trialClicks.get(key) ?? 0,
      checkoutSessions: checkoutSessions.get(key)?.size ?? 0,
      accounts: accounts.get(key)?.size ?? 0,
      trialsStarted: trials.get(key)?.size ?? 0,
      activated: activated.get(key)?.size ?? 0,
      paidConversions: paidCount,
      advertisingSpendCents: spend,
      costPerPaidCents:
        spend == null || paidForCps == null || paidForCps === 0
          ? null
          : Math.round(spend / paidForCps),
    });
  }

  rows.sort((a, b) => {
    if (a.firstTouchLabel !== b.firstTouchLabel) {
      return a.firstTouchLabel.localeCompare(b.firstTouchLabel);
    }
    if (a.sourceNormalized !== b.sourceNormalized) {
      return a.sourceNormalized.localeCompare(b.sourceNormalized);
    }
    if (a.platform !== b.platform) {
      return a.platform.localeCompare(b.platform);
    }
    if (a.utmCampaign !== b.utmCampaign) {
      return a.utmCampaign.localeCompare(b.utmCampaign);
    }
    return a.utmContent.localeCompare(b.utmContent);
  });
  return rows;
}

export function blendedCostPerPaidCents(
  spendCents: MetricNumber,
  newPaidAttributed: MetricNumber
): MetricNumber {
  if (spendCents == null || newPaidAttributed == null) return null;
  if (newPaidAttributed === 0) return null;
  return Math.round(spendCents / newPaidAttributed);
}

export function blendedCostPerTrialCents(
  spendCents: MetricNumber,
  paidAdTrialsStarted: MetricNumber
): MetricNumber {
  if (spendCents == null || paidAdTrialsStarted == null) return null;
  if (paidAdTrialsStarted === 0) return null;
  return Math.round(spendCents / paidAdTrialsStarted);
}

export function countDistinctPaidAdTrialsStarted(args: {
  trialClerkIds: readonly string[];
  attributions: readonly MarketingAttributionRow[];
  sourceFilter: GrowthTrafficSource;
}): number {
  const attrByClerk = new Map(
    args.attributions.map((a) => [a.clerk_user_id, a] as const)
  );
  const seen = new Set<string>();
  for (const clerk of args.trialClerkIds) {
    if (!clerk || seen.has(clerk)) continue;
    const attr = attrByClerk.get(clerk);
    if (!attr || attr.is_paid_acquisition !== true) continue;
    if (!attributionMatchesDashboardSource(attr.source_normalized, args.sourceFilter)) {
      continue;
    }
    seen.add(clerk);
  }
  return seen.size;
}

export const ONBOARDING_V2_COMMITMENT_SOURCE = "onboarding_v2";

/** Distinct Clerk people from the already source-filtered Stripe trial cohort. */
export function uniqueTrialClerkIds(
  ids: readonly (string | null | undefined)[]
): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed) out.add(trimmed);
  }
  return out;
}

export type TrialOnboardingFunnelCounts = {
  trialStarted: MetricNumber;
  identityCompleted: MetricNumber;
  goalCompleted: MetricNumber;
  setupCompleted: MetricNumber;
  firstMeaningfulReply: MetricNumber;
  conversions: [MetricNumber, MetricNumber, MetricNumber, MetricNumber];
};

export type TrialOnboardingIdentityRow = {
  clerk_user_id: string | null;
  version_number: number | null;
};

export type TrialOnboardingGoalRow = {
  clerk_user_id: string | null;
  source: string | null;
};

export type TrialOnboardingSetupRow = {
  clerk_user_id: string | null;
  identity_intake_completed_at: string | null;
};

export type TrialOnboardingInboundRow = {
  clerkUserId: string;
  receivedAtMs: number;
  rawBody: string;
};

export function emptyUnknownTrialOnboardingFunnel(): TrialOnboardingFunnelCounts {
  return {
    trialStarted: null,
    identityCompleted: null,
    goalCompleted: null,
    setupCompleted: null,
    firstMeaningfulReply: null,
    conversions: [null, null, null, null],
  };
}

export function uniqueClerksWithIdentityV1(
  rows: readonly TrialOnboardingIdentityRow[]
): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const id = row.clerk_user_id?.trim();
    if (!id || row.version_number !== 1) continue;
    out.add(id);
  }
  return out;
}

export function uniqueClerksWithOnboardingGoal(
  rows: readonly TrialOnboardingGoalRow[]
): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const id = row.clerk_user_id?.trim();
    if (!id || row.source !== ONBOARDING_V2_COMMITMENT_SOURCE) continue;
    out.add(id);
  }
  return out;
}

export function setupCompletedAtMsByClerk(
  rows: readonly TrialOnboardingSetupRow[]
): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of rows) {
    const id = row.clerk_user_id?.trim();
    if (!id) continue;
    const at = Date.parse(String(row.identity_intake_completed_at ?? ""));
    if (!Number.isFinite(at)) continue;
    const previous = out.get(id);
    if (previous == null || at < previous) out.set(id, at);
  }
  return out;
}

export function uniqueClerksWithFirstMeaningfulReply(args: {
  setupCompletedAtMsByClerk: ReadonlyMap<string, number>;
  inbounds: readonly TrialOnboardingInboundRow[];
  isComplianceOrOptOut: (raw: string) => boolean;
}): Set<string> {
  const out = new Set<string>();
  for (const row of args.inbounds) {
    const id = row.clerkUserId.trim();
    if (!id || out.has(id)) continue;
    const setupAt = args.setupCompletedAtMsByClerk.get(id);
    if (setupAt == null) continue;
    if (!Number.isFinite(row.receivedAtMs) || row.receivedAtMs <= setupAt) continue;
    if (args.isComplianceOrOptOut(row.rawBody)) continue;
    out.add(id);
  }
  return out;
}

/**
 * Trial-onboarding funnel conversions. Every stage is distinct Clerk people.
 * Stage 1 is unique trial Clerk IDs, not Stripe subscription count.
 */
export function computeTrialOnboardingFunnel(args: {
  trialStarted: MetricNumber;
  identityCompleted: MetricNumber;
  goalCompleted: MetricNumber;
  setupCompleted: MetricNumber;
  firstMeaningfulReply: MetricNumber;
}): TrialOnboardingFunnelCounts {
  return {
    trialStarted: args.trialStarted,
    identityCompleted: args.identityCompleted,
    goalCompleted: args.goalCompleted,
    setupCompleted: args.setupCompleted,
    firstMeaningfulReply: args.firstMeaningfulReply,
    conversions: [
      conversionRate(args.identityCompleted, args.trialStarted),
      conversionRate(args.goalCompleted, args.identityCompleted),
      conversionRate(args.setupCompleted, args.goalCompleted),
      conversionRate(args.firstMeaningfulReply, args.setupCompleted),
    ],
  };
}

export type GrowthDashboardSnapshot = {
  asOfNow: {
    activePaid: MetricNumber;
    activeMonthly: MetricNumber;
    activeAnnual: MetricNumber;
    monthlyShare: MetricNumber;
    annualShare: MetricNumber;
    appleCancelRequestedStillActive: MetricNumber;
    paymentFailed: MetricNumber;
    stripeMrrCents: MetricNumber;
    /** List-price MRR divided by Stripe members who have a price. Null when a price is missing or there are no such members. Apple is not in the denominator. */
    stripeArpuCents: MetricNumber;
    billingPaused: MetricNumber;
    stripeCancelIntentStillActive: MetricNumber;
    appleGrantingIncluded: boolean;
  };
  period: {
    trialToPaidRate: MetricNumber;
    paidChurnRate: MetricNumber;
    paidChurnEnded: number | null;
    paidChurnOpening: number | null;
    /** Endings inside the opening-subscriber count. Null when payment history was not used. */
    paidChurnVoluntary: number | null;
    paidChurnInvoluntary: number | null;
    paidChurnUnknownReason: number | null;
    /** Stripe identities whose first amount-greater-than-zero payment is in the range. Not the trial-cohort count. */
    firstEverPayingCustomers: MetricNumber;
    directPaidCustomers: MetricNumber;
    trialConvertedByPayment: MetricNumber;
    costPerPaid: MetricNumber;
    costPerTrial: MetricNumber;
    paidAdTrialsStarted: MetricNumber;
    accountsCreated: MetricNumber;
    uniqueVisitors: MetricNumber;
    freeTrialButtonClicks: MetricNumber;
    checkoutSessionsCreated: MetricNumber;
    stripeFirstCheckoutSessions: MetricNumber;
    clerkFirstCheckoutSessions: MetricNumber;
    freeTrialsStarted: MetricNumber;
    stripeFirstTrialsStarted: MetricNumber;
    activatedWithin24h: MetricNumber;
    trialsConvertedToPaid: MetricNumber;
    cancelledDuringTrial: MetricNumber;
    finishedTrialWithoutPaid: MetricNumber;
    /** Mature trials whose payment result is not yet terminal. Not a conversion failure. */
    unresolvedTrialPayments: MetricNumber;
    paidFullyEnded: MetricNumber;
    reactivated: MetricNumber;
    stripeRevenueCents: MetricNumber;
    advertisingSpend: MetricNumber;
    newPaidAttributedToAds: MetricNumber;
    paymentFailed: MetricNumber;
    /**
     * Visitors → clicks, clicks → checkout sessions, checkout sessions → trials started.
     * The fourth rate stays empty: paid conversion uses finished trials, not trials started.
     */
    funnelConversions: [MetricNumber, MetricNumber, MetricNumber, MetricNumber];
  };
  trafficRows: TrafficSourceRow[];
  notes: {
    appleRevenueUnavailable: true;
    appleMrrUnavailable: true;
    appleCancelRequestedNote: string;
    stripeRevenueOnly: true;
    sourceTrackingUnavailable: boolean;
    instrumentationStartLabel: string | null;
    trackingFromNote: string | null;
    stripeChurnOnly: true;
    stripeReactivatedOnly: true;
    revenueGrossOfRefunds: true;
    /** Monthly value uses the Stripe price, not cash collected. Coupons are not on the subscription read. */
    mrrListPriceOnly: true;
    /** First-ever, direct, trial-by-payment, and reactivation counts are Stripe invoices. Apple is not included. */
    payingAcquisitionStripeOnly: true;
    /** True when opening churn and new-payer counts used the full qualifying-invoice read. */
    paymentHistoryComplete: boolean;
    /** Says whether a date is Stripe paid_at or invoice creation time. */
    paymentTimeNote: string;
    paymentFailedScope: string;
    paidEndedScope: string;
  };
};

export type SubscriberGrowthDashboardData = {
  range: GrowthDateRange;
  source: GrowthTrafficSource;
  timezone: typeof SUBSCRIBER_GROWTH_TZ;
  asOfNowLabel: string;
  snapshot: GrowthDashboardSnapshot;
  latestTrials: LatestTrialRow[];
  warnings: string[];
  adSpendEntries: Array<{
    id: string;
    spend_date: string;
    source_normalized: string;
    utm_campaign: string;
    amount_cents: number;
  }>;
  activationQueryComplete: boolean;
  latestTrialsActivationComplete: boolean;
  adSpendQueryComplete: boolean;
  todayDateKey: string;
  stripeWeek: StripeWeekMovement;
  currentFreeTrials: CurrentFreeTrialsCounts;
  recentActivity: RecentActivityEvent[] | null;
  recentActivityPaymentFailedIncluded: boolean;
  trialOnboardingFunnel: TrialOnboardingFunnelCounts;
  visitorCohortTable: VisitorCohortTable;
  homepageVideo: HomepageVideoReport;
  /** Subscriptions already listed for this page. The Ad Lab reads them. The spend cards do not. */
  adLabSubscriptions?: {
    complete: boolean;
    subs: GrowthStripeSubscription[];
  };
  /**
   * Subscriptions already listed for this dashboard load.
   * Set only when the operating snapshot asks. Brooke's page does not ask and does not render it.
   */
  retentionSubscriptions?: {
    complete: boolean;
    subs: GrowthStripeSubscription[];
  };
  /** Slim billing join for landing-page attribution. Brooke's page does not render it. */
  landingBilling?: {
    subscriptionsReadable: boolean;
    paymentsReadable: boolean;
    trials: Array<{
      clerkUserId: string | null;
      trialStartMs: number;
      trialEndMs: number | null;
      status: string;
    }>;
    payments: Array<{ clerkUserId: string; paidAtMs: number }>;
  };
};

function paymentTimestampNote(
  invoices: readonly QualifyingPaidInvoice[] | undefined,
  complete: boolean | undefined
): string {
  const missing = (invoices ?? []).filter((invoice) => invoice.paidAtKnown === false).length;
  if (missing > 0) {
    const label = missing === 1 ? "invoice" : "invoices";
    return `${missing} paid ${label} had no Stripe paid_at. Those dates use invoice creation time, which is not a confirmed payment time.`;
  }
  if (complete === true) return "Payment dates use Stripe paid_at.";
  return "Payment dates are not available until the paid-invoice read finishes.";
}

export function emptyUnknownPeriod(): GrowthDashboardSnapshot["period"] {
  return {
    trialToPaidRate: null,
    paidChurnRate: null,
    paidChurnEnded: null,
    paidChurnOpening: null,
    paidChurnVoluntary: null,
    paidChurnInvoluntary: null,
    paidChurnUnknownReason: null,
    firstEverPayingCustomers: null,
    directPaidCustomers: null,
    trialConvertedByPayment: null,
    costPerPaid: null,
    costPerTrial: null,
    paidAdTrialsStarted: null,
    accountsCreated: null,
    uniqueVisitors: null,
    freeTrialButtonClicks: null,
    checkoutSessionsCreated: null,
    stripeFirstCheckoutSessions: null,
    clerkFirstCheckoutSessions: null,
    freeTrialsStarted: null,
    stripeFirstTrialsStarted: null,
    activatedWithin24h: null,
    trialsConvertedToPaid: null,
    cancelledDuringTrial: null,
    finishedTrialWithoutPaid: null,
    unresolvedTrialPayments: null,
    paidFullyEnded: null,
    reactivated: null,
    stripeRevenueCents: null,
    advertisingSpend: null,
    newPaidAttributedToAds: null,
    paymentFailed: null,
    funnelConversions: [null, null, null, null],
  };
}

export function emptyUnknownSnapshot(): GrowthDashboardSnapshot {
  return {
    asOfNow: {
      activePaid: null,
      activeMonthly: null,
      activeAnnual: null,
      monthlyShare: null,
      annualShare: null,
      appleCancelRequestedStillActive: null,
      paymentFailed: null,
      stripeMrrCents: null,
      stripeArpuCents: null,
      billingPaused: null,
      stripeCancelIntentStillActive: null,
      appleGrantingIncluded: true,
    },
    period: emptyUnknownPeriod(),
    trafficRows: [],
    notes: {
      appleRevenueUnavailable: true,
      appleMrrUnavailable: true,
      appleCancelRequestedNote:
        "Apple only: auto-renew off while membership still grants. Stripe cancellations are immediate, so Stripe cannot populate this row.",
      stripeRevenueOnly: true,
      sourceTrackingUnavailable: true,
      instrumentationStartLabel: null,
      trackingFromNote: null,
      stripeChurnOnly: true,
      stripeReactivatedOnly: true,
      revenueGrossOfRefunds: true,
      mrrListPriceOnly: true,
      payingAcquisitionStripeOnly: true,
      paymentHistoryComplete: false,
      paymentTimeNote:
        "Payment dates are not available until the paid-invoice read finishes.",
      paymentFailedScope: "Stripe invoices in selected period",
      paidEndedScope: "Stripe",
    },
  };
}

export function computePlanMixPercents(
  monthly: number,
  annual: number
): { monthlyShare: MetricNumber; annualShare: MetricNumber } {
  const total = monthly + annual;
  if (total === 0) {
    return { monthlyShare: null, annualShare: null };
  }
  return {
    monthlyShare: monthly / total,
    annualShare: annual / total,
  };
}

export function computeGrowthSnapshot(input: {
  stripeSubs: GrowthStripeSubscription[];
  appleGranting: GrowthAppleRow[];
  appleCancelRequestedStillActive: GrowthAppleRow[];
  recognizedPriceIds: ReadonlySet<string>;
  nowUnix: number;
  startMs: number | null;
  endMs: number;
  accountsCreated: MetricNumber;
  stripeRevenueCents: MetricNumber;
  stripeListComplete: boolean;
  appleQueryComplete: boolean;
  paidInvoiceSubIds?: ReadonlySet<string>;
  /** False when the invoice list is truncated. Defaults to complete. */
  invoiceListComplete?: boolean;
  /**
   * Amount-greater-than-zero invoices for the whole history, not only this range.
   * Omitted: keep the older range-scoped payment set. This is for tests of that path.
   * False: the full read did not finish, so payment-dated counts stay unknown.
   */
  qualifyingPaidInvoices?: readonly QualifyingPaidInvoice[];
  qualifyingInvoiceListComplete?: boolean;
  uniqueVisitors?: MetricNumber;
  freeTrialButtonClicks?: MetricNumber;
  checkoutSessionsCreated?: MetricNumber;
  stripeFirstCheckoutSessions?: MetricNumber;
  clerkFirstCheckoutSessions?: MetricNumber;
  activatedWithin24h?: MetricNumber;
  advertisingSpend?: MetricNumber;
  newPaidAttributedToAds?: MetricNumber;
  paidAdTrialsStarted?: MetricNumber;
  paymentFailedPeriod?: MetricNumber;
  paidFullyEnded?: MetricNumber;
  trafficRows?: TrafficSourceRow[];
  instrumentationStartMs?: number | null;
  instrumentationStartLabel?: string | null;
  sourceTrackingUnavailable?: boolean;
  paymentFailedScope?: string;
  paidEndedScope?: string;
}): GrowthDashboardSnapshot {
  const trackingFromNote =
    input.instrumentationStartLabel &&
    input.startMs != null &&
    input.instrumentationStartMs != null &&
    input.startMs < input.instrumentationStartMs
      ? `Tracking from ${input.instrumentationStartLabel}`
      : input.instrumentationStartLabel
        ? `Traffic & attribution data available from ${input.instrumentationStartLabel}.`
        : null;

  const notes = {
    appleRevenueUnavailable: true as const,
    appleMrrUnavailable: true as const,
    appleCancelRequestedNote:
      "Apple only: auto-renew off while membership still grants. Stripe cancellations are immediate, so Stripe cannot populate this row.",
    stripeRevenueOnly: true as const,
    sourceTrackingUnavailable: input.sourceTrackingUnavailable !== false,
    instrumentationStartLabel: input.instrumentationStartLabel ?? null,
    trackingFromNote,
    stripeChurnOnly: true as const,
    stripeReactivatedOnly: true as const,
    revenueGrossOfRefunds: true as const,
    mrrListPriceOnly: true as const,
    payingAcquisitionStripeOnly: true as const,
    paymentHistoryComplete: input.qualifyingInvoiceListComplete === true,
    paymentTimeNote: paymentTimestampNote(
      input.qualifyingPaidInvoices,
      input.qualifyingInvoiceListComplete
    ),
    paymentFailedScope:
      input.paymentFailedScope ?? "Stripe invoices in selected period",
    paidEndedScope: input.paidEndedScope ?? "Stripe",
  };

  const unknownIfIncomplete = <T>(value: T, complete: boolean): T | null =>
    complete ? value : null;

  const paidInvoiceSubIds = input.paidInvoiceSubIds ?? new Set<string>();

  const summitSubs = input.stripeSubs.filter(
    (sub) =>
      isLikelySummittStripeSubscription(sub, input.recognizedPriceIds) &&
      !isOwnerCanaryStripeSubscription(sub)
  );

  const paidStripeByIdentity = new Map<string, GrowthStripeSubscription>();
  for (const sub of summitSubs) {
    if (!isStripePaidActive(sub)) continue;
    paidStripeByIdentity.set(stripeSubscriberIdentity(sub), sub);
  }

  const appleGrantingByIdentity = new Map<string, GrowthAppleRow>();
  for (const row of input.appleGranting) {
    appleGrantingByIdentity.set(appleSubscriberIdentity(row), row);
  }

  const activeIdentities = new Set([
    ...paidStripeByIdentity.keys(),
    ...appleGrantingByIdentity.keys(),
  ]);
  const countedActivePaid = countActivePaidMembers({
    stripeSubs: input.stripeSubs,
    appleGranting: input.appleGranting,
    recognizedPriceIds: input.recognizedPriceIds,
    stripeListComplete: input.stripeListComplete,
    appleQueryComplete: input.appleQueryComplete,
  });

  let activeMonthly = 0;
  let activeAnnual = 0;
  let stripeMrrTotal = 0;
  let stripePricedMembers = 0;
  let stripeMrrKnown = true;

  for (const identity of activeIdentities) {
    const stripeSub = paidStripeByIdentity.get(identity);
    if (stripeSub) {
      const interval = stripeInterval(stripeSub);
      if (interval === "year") activeAnnual += 1;
      else if (interval === "month") activeMonthly += 1;
      const mrr = mrrCentsFromStripePriceAmount(stripeSub);
      if (mrr == null) stripeMrrKnown = false;
      else {
        stripeMrrTotal += mrr;
        stripePricedMembers += 1;
      }
      continue;
    }
    activeMonthly += 1;
  }

  const mix = computePlanMixPercents(activeMonthly, activeAnnual);

  const pastDueIdentities = new Set<string>();
  const billingPausedIdentities = new Set<string>();
  const cancelIntentIdentities = new Set<string>();
  for (const sub of summitSubs) {
    const identity = stripeSubscriberIdentity(sub);
    if (!isCurrentBillingStatus(sub.status)) continue;
    if (sub.status === "past_due") pastDueIdentities.add(identity);
    if (hasPauseCollection(sub)) billingPausedIdentities.add(identity);
    if (isStripePaidActive(sub) && sub.cancel_at_period_end === true) {
      cancelIntentIdentities.add(identity);
    }
  }
  for (const identity of paidStripeByIdentity.keys()) {
    billingPausedIdentities.delete(identity);
    pastDueIdentities.delete(identity);
  }
  for (const identity of pastDueIdentities) billingPausedIdentities.delete(identity);

  const paymentHistoryReady = input.qualifyingInvoiceListComplete === true;
  const paymentHistoryWithheld = input.qualifyingInvoiceListComplete === false;
  const lifetimePaidIds = new Set(
    (input.qualifyingPaidInvoices ?? [])
      .map((invoice) => invoice.subscriptionId)
      .filter((id) => id.length > 0)
  );
  const trialPaidIds = paymentHistoryReady ? lifetimePaidIds : paidInvoiceSubIds;

  const matureTrials = summitSubs.filter((sub) => {
    if (sub.trial_end == null) return false;
    if (sub.trial_end > input.nowUnix) return false;
    return unixSecondsInPeriod(sub.trial_end, input.startMs, input.endMs);
  });
  const resolvedTrials = matureTrials.filter(
    (sub) => !trialPaymentOutcomeUnresolved(sub, trialPaidIds.has(sub.id))
  );
  const unresolvedTrials = matureTrials.filter((sub) =>
    trialPaymentOutcomeUnresolved(sub, trialPaidIds.has(sub.id))
  );
  const converted = resolvedTrials.filter((sub) =>
    becamePaidAfterTrial(sub, trialPaidIds.has(sub.id))
  );

  const trialsStarted = summitSubs.filter((sub) =>
    unixSecondsInPeriod(sub.trial_start, input.startMs, input.endMs)
  );

  const cancelledDuringTrial = summitSubs.filter(
    (sub) =>
      cancelledDuringFreeTrial(sub) &&
      unixSecondsInPeriod(sub.canceled_at, input.startMs, input.endMs)
  );

  const finishedUnpaid = matureTrials.filter((sub) =>
    finishedTrialWithoutPaid(sub, trialPaidIds.has(sub.id))
  );

  const paidEndedFromStripe = summitSubs.filter(
    (sub) =>
      paidSubscriptionFullyEnded(sub, trialPaidIds.has(sub.id)) &&
      unixSecondsInPeriod(endedAtUnix(sub), input.startMs, input.endMs)
  );

  const stripeOk = input.stripeListComplete;
  const appleOk = input.appleQueryComplete;
  const snapshotOk = stripeOk && appleOk;
  const paymentsOk =
    stripeOk && input.invoiceListComplete !== false && !paymentHistoryWithheld;
  const periodStartUnix =
    input.startMs == null ? null : Math.floor(input.startMs / 1000);
  const periodEndUnix = Math.floor(input.endMs / 1000);
  const payingCustomers =
    paymentHistoryReady && paymentsOk
      ? classifyPayingCustomersInRange({
          subs: summitSubs,
          recognizedPriceIds: input.recognizedPriceIds,
          paidInvoices: input.qualifyingPaidInvoices ?? [],
          startMs: input.startMs,
          endMs: input.endMs,
        })
      : null;
  const paymentChurn =
    paymentHistoryReady && paymentsOk
      ? stripeOpeningChurnFromPayments({
          subs: summitSubs,
          recognizedPriceIds: input.recognizedPriceIds,
          paidInvoices: input.qualifyingPaidInvoices ?? [],
          periodStartUnix,
          periodEndUnix,
        })
      : null;

  const churn = paymentChurn
    ? paymentChurn
    : paymentsOk
      ? {
          ...stripeOpeningChurn({
            subs: summitSubs,
            periodStartUnix,
            periodEndUnix,
            paidInvoiceSubIds,
          }),
          voluntary: null,
          involuntary: null,
          unknownReason: null,
        }
      : {
          rate: null,
          ended: null,
          opening: null,
          voluntary: null,
          involuntary: null,
          unknownReason: null,
        };

  const reactivated = payingCustomers
    ? payingCustomers.reactivated
    : paymentsOk
      ? reactivatedIdentityCount({
          subs: summitSubs,
          startMs: input.startMs,
          endMs: input.endMs,
          paidInvoiceSubIds,
        })
      : null;

  const paidEndedCount = paymentsOk
    ? input.paidFullyEnded != null
      ? input.paidFullyEnded
      : paidEndedFromStripe.length
    : null;
  const attributedNewPaid = paymentsOk
    ? (input.newPaidAttributedToAds ?? null)
    : null;

  const eventsPartial =
    input.instrumentationStartMs != null &&
    input.startMs != null &&
    input.startMs < input.instrumentationStartMs;

  const trialsStartedCount = unknownIfIncomplete(trialsStarted.length, stripeOk);
  const stripeFirstTrialsStarted = unknownIfIncomplete(
    trialsStarted.filter((sub) => isStripeFirstSubscription(sub)).length,
    stripeOk
  );
  const checkoutSessions = input.checkoutSessionsCreated ?? null;
  const visitorsToClicks = conversionRate(
    input.freeTrialButtonClicks ?? null,
    input.uniqueVisitors ?? null
  );
  const clicksToCheckouts = eventsPartial
    ? null
    : conversionRate(checkoutSessions, input.freeTrialButtonClicks ?? null);
  const checkoutsToTrials = conversionRate(trialsStartedCount, checkoutSessions);
  // Paid conversion is the mature trial_end cohort, not trials started in this period.
  const startedToPaid = null;

  const period: GrowthDashboardSnapshot["period"] = {
    trialToPaidRate: unknownIfIncomplete(
      conversionRate(converted.length, resolvedTrials.length),
      paymentsOk
    ),
    paidChurnRate: churn.rate,
    paidChurnEnded: churn.ended,
    paidChurnOpening: churn.opening,
    paidChurnVoluntary: churn.voluntary,
    paidChurnInvoluntary: churn.involuntary,
    paidChurnUnknownReason: churn.unknownReason,
    firstEverPayingCustomers: payingCustomers ? payingCustomers.firstEver : null,
    directPaidCustomers: payingCustomers ? payingCustomers.directPaid : null,
    trialConvertedByPayment: payingCustomers ? payingCustomers.trialConvertedByPayment : null,
    costPerPaid: blendedCostPerPaidCents(
      input.advertisingSpend ?? null,
      attributedNewPaid
    ),
    costPerTrial: blendedCostPerTrialCents(
      input.advertisingSpend ?? null,
      input.paidAdTrialsStarted ?? null
    ),
    paidAdTrialsStarted: input.paidAdTrialsStarted ?? null,
    accountsCreated: input.accountsCreated,
    uniqueVisitors: input.uniqueVisitors ?? null,
    freeTrialButtonClicks: input.freeTrialButtonClicks ?? null,
    checkoutSessionsCreated: checkoutSessions,
    stripeFirstCheckoutSessions: input.stripeFirstCheckoutSessions ?? null,
    clerkFirstCheckoutSessions: input.clerkFirstCheckoutSessions ?? null,
    freeTrialsStarted: trialsStartedCount,
    stripeFirstTrialsStarted,
    activatedWithin24h: input.activatedWithin24h ?? null,
    trialsConvertedToPaid: unknownIfIncomplete(converted.length, paymentsOk),
    cancelledDuringTrial: unknownIfIncomplete(
      cancelledDuringTrial.length,
      stripeOk
    ),
    finishedTrialWithoutPaid: unknownIfIncomplete(
      finishedUnpaid.length,
      paymentsOk
    ),
    unresolvedTrialPayments: unknownIfIncomplete(unresolvedTrials.length, paymentsOk),
    paidFullyEnded: paidEndedCount,
    reactivated,
    stripeRevenueCents: input.stripeRevenueCents,
    advertisingSpend: input.advertisingSpend ?? null,
    newPaidAttributedToAds: attributedNewPaid,
    paymentFailed: input.paymentFailedPeriod ?? null,
    funnelConversions: [
      visitorsToClicks,
      clicksToCheckouts,
      checkoutsToTrials,
      startedToPaid,
    ],
  };

  return {
    asOfNow: {
      activePaid: countedActivePaid,
      activeMonthly: unknownIfIncomplete(activeMonthly, snapshotOk),
      activeAnnual: unknownIfIncomplete(activeAnnual, snapshotOk),
      monthlyShare: unknownIfIncomplete(mix.monthlyShare, snapshotOk),
      annualShare: unknownIfIncomplete(mix.annualShare, snapshotOk),
      appleCancelRequestedStillActive: unknownIfIncomplete(
        input.appleCancelRequestedStillActive.length,
        appleOk
      ),
      paymentFailed: unknownIfIncomplete(pastDueIdentities.size, stripeOk),
      stripeMrrCents: unknownIfIncomplete(
        stripeMrrKnown ? stripeMrrTotal : null,
        stripeOk
      ),
      stripeArpuCents: unknownIfIncomplete(
        stripeMrrKnown && stripePricedMembers > 0
          ? Math.round(stripeMrrTotal / stripePricedMembers)
          : null,
        stripeOk
      ),
      billingPaused: unknownIfIncomplete(billingPausedIdentities.size, stripeOk),
      stripeCancelIntentStillActive: unknownIfIncomplete(cancelIntentIdentities.size, stripeOk),
      appleGrantingIncluded: true,
    },
    period,
    trafficRows: input.trafficRows ?? [],
    notes,
  };
}

export const VISITOR_COHORT_SPANS = ["today", "last_3", "last_7", "last_30"] as const;

export type VisitorCohortSpan = (typeof VISITOR_COHORT_SPANS)[number];

export type VisitorCohortCell = {
  count: MetricNumber;
  percentOfVisitors: MetricNumber;
};

export type VisitorCohortRow = {
  span: VisitorCohortSpan;
  label: string;
  visitors: MetricNumber;
  clickedTrial: VisitorCohortCell;
  startedCheckout: VisitorCohortCell;
  createdAccount: VisitorCohortCell;
  startedFreeTrial: VisitorCohortCell;
  finishedOnboarding: VisitorCohortCell;
};

export type VisitorCohortTable = {
  rows: VisitorCohortRow[];
};

const VISITOR_COHORT_LABEL: Record<VisitorCohortSpan, string> = {
  today: "Today",
  last_3: "Last 3 days",
  last_7: "Last 7 days",
  last_30: "Last 30 days",
};

const VISITOR_COHORT_START_OFFSET: Record<VisitorCohortSpan, number> = {
  today: 0,
  last_3: -2,
  last_7: -6,
  last_30: -29,
};

function emptyCohortCell(): VisitorCohortCell {
  return { count: null, percentOfVisitors: null };
}

export function emptyVisitorCohortTable(): VisitorCohortTable {
  return {
    rows: VISITOR_COHORT_SPANS.map((span) => ({
      span,
      label: VISITOR_COHORT_LABEL[span],
      visitors: null,
      clickedTrial: emptyCohortCell(),
      startedCheckout: emptyCohortCell(),
      createdAccount: emptyCohortCell(),
      startedFreeTrial: emptyCohortCell(),
      finishedOnboarding: emptyCohortCell(),
    })),
  };
}

/** Eastern calendar window ending at the next local midnight. Today is offset 0. */
export function visitorCohortWindowUtcMs(
  span: VisitorCohortSpan,
  todayKey: string
): { startMs: number; endMs: number } | null {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const end = utcInstantForLocalMidnight(tomorrowKey, SUBSCRIBER_GROWTH_TZ);
  const start = utcInstantForLocalMidnight(
    addDaysToDateKey(todayKey, VISITOR_COHORT_START_OFFSET[span]),
    SUBSCRIBER_GROWTH_TZ
  );
  if (!end || !start) return null;
  return { startMs: start.getTime(), endMs: end.getTime() };
}

/**
 * Concatenate paged reads. A short final page is complete.
 * A full page at maxPages is incomplete so callers can show — instead of a short count.
 */
export function assemblePagedRows<T>(args: {
  batches: readonly (readonly T[])[];
  pageSize: number;
  maxPages: number;
  /** Database page sizes. Falls back to each batch's length. */
  rawLengths?: readonly number[];
}): { rows: T[]; complete: boolean } {
  const rows: T[] = [];
  const limit = Math.min(args.batches.length, args.maxPages);
  for (let i = 0; i < limit; i += 1) {
    const batch = args.batches[i] ?? [];
    for (const row of batch) rows.push(row);
    const size = args.rawLengths?.[i] ?? batch.length;
    if (size < args.pageSize) return { rows, complete: true };
  }
  if (args.batches.length === 0) return { rows, complete: true };
  const lastIndex = Math.min(args.batches.length, args.maxPages) - 1;
  const lastSize = args.rawLengths?.[lastIndex] ?? args.batches[lastIndex]?.length ?? 0;
  const endedOnFullPage = args.batches.length >= args.maxPages && lastSize >= args.pageSize;
  return { rows, complete: !endedOnFullPage };
}

function cohortCell(count: number | null, visitors: number | null): VisitorCohortCell {
  if (count == null || visitors == null) return emptyCohortCell();
  return { count, percentOfVisitors: conversionRate(count, visitors) };
}

/**
 * Same-visitor acquisition cohorts. Source is the earliest page_viewed
 * source_normalized and is not replaced by later attribution.
 * Apple subscriptions are not an input.
 */
export function computeVisitorCohortTable(args: {
  events: readonly MarketingEventRow[];
  attributions: readonly MarketingAttributionRow[];
  stripeSubs: readonly GrowthStripeSubscription[];
  onboardingCompletedAtByClerkId: ReadonlyMap<string, string | null>;
  sourceFilter: GrowthTrafficSource;
  todayDateKey: string;
  marketingEventsComplete: boolean;
  stripeListComplete: boolean;
  attributionComplete: boolean;
  onboardingComplete: boolean;
}): VisitorCohortTable {
  if (!args.marketingEventsComplete) return emptyVisitorCohortTable();

  const firstPage = new Map<string, { at: number; source: string | null }>();
  const ctaVisitors = new Set<string>();
  const checkoutVisitors = new Set<string>();
  const seenCheckoutSessions = new Set<string>();
  for (const ev of args.events) {
    if (ev.event_type === "trial_cta_clicked") {
      if (ev.visitor_id) ctaVisitors.add(ev.visitor_id);
      continue;
    }
    if (ev.event_type === "checkout_opened") {
      if (ev.checkout_funnel === OWNER_CANARY_CHECKOUT_FUNNEL) continue;
      const sessionId = ev.checkout_session_id?.trim() ?? "";
      if (!sessionId || seenCheckoutSessions.has(sessionId)) continue;
      seenCheckoutSessions.add(sessionId);
      if (ev.visitor_id) checkoutVisitors.add(ev.visitor_id);
      continue;
    }
    if (ev.event_type !== "page_viewed" || !ev.visitor_id) continue;
    const at = Date.parse(ev.occurred_at);
    if (!Number.isFinite(at)) continue;
    const prev = firstPage.get(ev.visitor_id);
    if (!prev || at < prev.at) {
      firstPage.set(ev.visitor_id, {
        at,
        source: ev.source_normalized,
      });
    }
  }

  const clerksByVisitor = new Map<string, Set<string>>();
  if (args.attributionComplete) {
    for (const row of args.attributions) {
      const set = clerksByVisitor.get(row.visitor_id) ?? new Set<string>();
      if (row.clerk_user_id.trim()) set.add(row.clerk_user_id.trim());
      clerksByVisitor.set(row.visitor_id, set);
    }
  }

  const trialClerkIds = new Set<string>();
  if (args.stripeListComplete && args.attributionComplete) {
    for (const sub of args.stripeSubs) {
      if (isOwnerCanaryStripeSubscription(sub)) continue;
      if (sub.trial_start == null || !Number.isFinite(sub.trial_start)) continue;
      const clerk = clerkUserIdFromStripeSub(sub);
      if (clerk) trialClerkIds.add(clerk);
    }
  }

  const onboardedClerkIds = new Set<string>();
  if (args.onboardingComplete && args.attributionComplete) {
    for (const [clerkId, at] of args.onboardingCompletedAtByClerkId) {
      const id = clerkId.trim();
      if (!id || typeof at !== "string" || !at.trim()) continue;
      if (!Number.isFinite(Date.parse(at))) continue;
      onboardedClerkIds.add(id);
    }
  }

  const rows: VisitorCohortRow[] = [];
  for (const span of VISITOR_COHORT_SPANS) {
    const window = visitorCohortWindowUtcMs(span, args.todayDateKey);
    if (!window) {
      rows.push(emptyVisitorCohortTable().rows.find((row) => row.span === span)!);
      continue;
    }
    const cohort: string[] = [];
    for (const [visitorId, first] of firstPage) {
      if (first.at < window.startMs || first.at >= window.endMs) continue;
      if (!attributionMatchesDashboardSource(first.source, args.sourceFilter)) continue;
      cohort.push(visitorId);
    }
    const visitors = cohort.length;
    let clicked = 0;
    let checkouts = 0;
    let accounts = 0;
    let trials = 0;
    let onboarded = 0;
    for (const visitorId of cohort) {
      if (ctaVisitors.has(visitorId)) clicked += 1;
      if (checkoutVisitors.has(visitorId)) checkouts += 1;
      const clerks = clerksByVisitor.get(visitorId);
      if (!clerks || clerks.size === 0) continue;
      accounts += 1;
      let startedTrial = false;
      let finished = false;
      for (const clerkId of clerks) {
        if (trialClerkIds.has(clerkId)) startedTrial = true;
        if (onboardedClerkIds.has(clerkId)) finished = true;
      }
      if (startedTrial) trials += 1;
      if (finished) onboarded += 1;
    }
    const accountCount = args.attributionComplete ? accounts : null;
    const trialCount =
      args.attributionComplete && args.stripeListComplete ? trials : null;
    const onboardCount =
      args.attributionComplete && args.onboardingComplete ? onboarded : null;
    rows.push({
      span,
      label: VISITOR_COHORT_LABEL[span],
      visitors,
      clickedTrial: cohortCell(clicked, visitors),
      startedCheckout: cohortCell(checkouts, visitors),
      createdAccount: cohortCell(accountCount, visitors),
      startedFreeTrial: cohortCell(trialCount, visitors),
      finishedOnboarding: cohortCell(onboardCount, visitors),
    });
  }
  return { rows };
}
