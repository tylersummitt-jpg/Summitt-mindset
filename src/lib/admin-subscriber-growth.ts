import "server-only";

import Stripe from "stripe";

import { listAdSpendInRange } from "@/lib/admin-ad-spend";
import { toLandingBilling } from "@/lib/landing-page-performance";
import {
  activationSeedsFromTrials,
  clerkIdsActivatedWithin24h,
} from "@/lib/admin-growth-activation";
import {
  addDaysToDateKey,
  aggregateTrafficSourceRows,
  appleSubscriberIdentity,
  buildLatestTrialRows,
  becamePaidAfterTrial,
  clerkUserIdFromStripeSub,
  computeGrowthSnapshot,
  stripeInterval,
  attachRecentActivityDetails,
  collectRecentActivityEvents,
  countActivePaidMembers,
  countCurrentFreeTrials,
  countDistinctPaidAdTrialsStarted,
  countStripeWeekMovement,
  emptyCurrentFreeTrials,
  emptyStripeWeekMovement,
  emptyUnknownSnapshot,
  emptyUnknownTrialOnboardingFunnel,
  assemblePagedRows,
  checkoutOpenFields,
  computeTrialOnboardingFunnel,
  computeVisitorCohortTable,
  emptyVisitorCohortTable,
  uniqueTrialClerkIds,
  uniqueClerksWithIdentityV1,
  uniqueClerksWithOnboardingGoal,
  uniqueClerksWithFirstMeaningfulReply,
  setupCompletedAtMsByClerk,
  ONBOARDING_V2_COMMITMENT_SOURCE,
  mondayDateKeyFromDateKey,
  growthPeriodUtcMs,
  paidConversionUnix,
  parseGrowthDateRange,
  parseGrowthTrafficSource,
  selectLatestTrialSeeds,
  summarizeCheckoutOpens,
  stripeSubscriberIdentity,
  SUBSCRIBER_GROWTH_TZ,
  unixSecondsInPeriod,
  type GrowthAppleRow,
  type GrowthStripeSubscription,
  type GrowthTrafficSource,
  type LatestTrialRow,
  type MarketingAttributionRow,
  type MarketingEventRow,
  type MetricNumber,
  type RecentActivityEvent,
  type RecentActivityFailedInvoice,
  type SubscriberGrowthDashboardData,
  type TrialOnboardingFunnelCounts,
  type TrialOnboardingInboundRow,
  type VisitorCohortTable,
} from "@/lib/admin-subscriber-growth-pure";
import {
  computeHomepageVideoReport,
  emptyHomepageVideoReport,
  loadHomepageVideoCohortEvents,
  type HomepageVideoEventInput,
  type HomepageVideoScopedQuery,
} from "@/lib/admin-homepage-video";
import { HOMEPAGE_VIDEO_EVENT_TYPES } from "@/lib/homepage-video";
import { PERSONAL_VIDEO_EVENT_TYPES } from "@/lib/personal-videos/analytics";
import { attributionMatchesDashboardSource } from "@/lib/marketing-attribution-pure";
import { isLikelySmsComplianceOrOptOutTurn } from "@/lib/v2-sms-conversation-brain-eligibility";
import { isAppleRowCurrentlyGranting } from "@/lib/summitt-membership-entitlement";
import { listClerkUsers, listClerkUsersByIds } from "@/lib/clerk-rest";
import { extractPrimaryEmail } from "@/lib/quotes-book-fulfillment-reminder";
import { getRecognizedSummittPriceIds } from "@/lib/stripe-recognized-price-ids";
import type { AdLabOutcomePerson } from "@/lib/ad-lab-product-pure";
import { supabaseServer } from "@/lib/supabase-server";
import { getDateKeyInTimezone, utcInstantForLocalMidnight } from "@/lib/timezone";

const STRIPE_PAGE_SIZE = 100;
const STRIPE_MAX_PAGES = 80;
const CLERK_LIST_BATCH_SIZE = 200;
const MAX_CLERK_SCAN_BATCHES = 100;
const MARKETING_EVENT_PAGE = 1000;
const MARKETING_MAX_PAGES = 50;
const FUNNEL_CLERK_CHUNK = 250;
const FUNNEL_INBOUND_PAGE = 1000;
const FUNNEL_INBOUND_MAX_PAGES = 50;

export type { SubscriberGrowthDashboardData };

function firstQueryValue(
  raw: string | string[] | undefined
): string | undefined {
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function stripeCancellationFeedbackRecorded(sub: Stripe.Subscription): boolean {
  const details = sub.cancellation_details;
  if (!details) return false;
  const feedback = typeof details.feedback === "string" ? details.feedback.trim() : "";
  const comment = typeof details.comment === "string" ? details.comment.trim() : "";
  return feedback.length > 0 || comment.length > 0;
}

function mapStripeSubscription(
  sub: Stripe.Subscription
): GrowthStripeSubscription {
  const item = sub.items?.data?.[0];
  const price = item?.price;
  const mappedPrice =
    typeof price === "string"
      ? { id: price }
      : price
        ? {
            id: price.id,
            unit_amount: price.unit_amount,
            recurring: price.recurring
              ? { interval: price.recurring.interval }
              : null,
          }
        : null;

  return {
    id: sub.id,
    status: sub.status,
    customer:
      typeof sub.customer === "string"
        ? sub.customer
        : sub.customer && !("deleted" in sub.customer && sub.customer.deleted)
          ? sub.customer.id
          : null,
    cancel_at_period_end: sub.cancel_at_period_end,
    canceled_at: sub.canceled_at,
    ended_at: sub.ended_at,
    trial_start: sub.trial_start,
    trial_end: sub.trial_end,
    created: sub.created ?? null,
    start_date: sub.start_date ?? null,
    pause_collection: sub.pause_collection
      ? { behavior: sub.pause_collection.behavior ?? null }
      : null,
    metadata: (sub.metadata ?? null) as Record<string, string> | null,
    items: { data: [{ price: mappedPrice }] },
    cancellation_reason:
      typeof sub.cancellation_details?.reason === "string"
        ? sub.cancellation_details.reason
        : null,
    cancellation_feedback: stripeCancellationFeedbackRecorded(sub) ? "recorded" : null,
  };
}

async function listStripeSubscriptions(
  stripe: Stripe,
  deadlineMs?: number
): Promise<{ subs: GrowthStripeSubscription[]; complete: boolean }> {
  const subs: GrowthStripeSubscription[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < STRIPE_MAX_PAGES; page += 1) {
    if (deadlineMs != null && Date.now() >= deadlineMs) return { subs, complete: false };
    const res = await stripe.subscriptions.list({
      status: "all",
      limit: STRIPE_PAGE_SIZE,
      starting_after: startingAfter,
      expand: ["data.items.data.price"],
    });
    for (const sub of res.data) {
      subs.push(mapStripeSubscription(sub));
    }
    if (!res.has_more) return { subs, complete: true };
    startingAfter = res.data[res.data.length - 1]?.id;
    if (!startingAfter) return { subs, complete: false };
  }
  return { subs, complete: false };
}

export async function loadRetentionSubscriptionInputs(deadlineMs?: number): Promise<{
  complete: boolean;
  subs: GrowthStripeSubscription[];
} | null> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return listStripeSubscriptions(new Stripe(key), deadlineMs);
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const raw = (invoice as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof raw === "string" && raw) return raw;
  if (raw && typeof raw === "object" && typeof raw.id === "string") return raw.id;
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

function invoiceHasRecognizedPrice(
  invoice: Stripe.Invoice,
  recognized: ReadonlySet<string>
): boolean {
  const lines = invoice.lines?.data ?? [];
  for (const line of lines) {
    const price = (
      line as {
        price?: string | { id?: string | null } | null;
        pricing?: { price_details?: { price?: string | null } | null } | null;
      }
    ).price;
    const id =
      typeof price === "string"
        ? price
        : price?.id ??
          (line as { pricing?: { price_details?: { price?: string | null } } })
            .pricing?.price_details?.price;
    if (typeof id === "string" && recognized.has(id)) return true;
  }
  return false;
}

function isStripeInvoicePaymentFailed(invoice: Stripe.Invoice): boolean {
  const attempted = Boolean(
    (invoice as { attempted?: boolean }).attempted ?? invoice.attempt_count > 0
  );
  const failedStatus =
    invoice.status === "open" || invoice.status === "uncollectible";
  return attempted && failedStatus && invoice.status !== "paid";
}

function isSummittInvoice(
  invoice: Stripe.Invoice,
  recognized: ReadonlySet<string>,
  summitSubIds: ReadonlySet<string>
): boolean {
  const subId = invoiceSubscriptionId(invoice);
  if (subId && summitSubIds.has(subId)) return true;
  return invoiceHasRecognizedPrice(invoice, recognized);
}

async function listPeriodStripeInvoices(args: {
  stripe: Stripe;
  startMs: number | null;
  endMs: number;
  recognized: ReadonlySet<string>;
  summitSubIds: ReadonlySet<string>;
}): Promise<{
  revenueCents: MetricNumber;
  paidInvoiceSubIds: Set<string>;
  paidInvoices: { subscriptionId: string; paidAtUnix: number }[];
  failedIdentities: Set<string>;
  failedInvoices: RecentActivityFailedInvoice[];
  complete: boolean;
}> {
  const paidInvoiceSubIds = new Set<string>();
  const paidInvoices: { subscriptionId: string; paidAtUnix: number }[] = [];
  const failedIdentities = new Set<string>();
  const failedInvoices: RecentActivityFailedInvoice[] = [];
  let cents = 0;
  let startingAfter: string | undefined;
  const created: Stripe.RangeQueryParam =
    args.startMs != null
      ? {
          gte: Math.floor(args.startMs / 1000),
          lt: Math.floor(args.endMs / 1000),
        }
      : { lt: Math.floor(args.endMs / 1000) };

  for (let page = 0; page < STRIPE_MAX_PAGES; page += 1) {
    const res = await args.stripe.invoices.list({
      created,
      limit: STRIPE_PAGE_SIZE,
      starting_after: startingAfter,
    });
    for (const invoice of res.data) {
      if (!isSummittInvoice(invoice, args.recognized, args.summitSubIds)) {
        continue;
      }
      const subId = invoiceSubscriptionId(invoice);
      if (invoice.status === "paid" && invoice.amount_paid && invoice.amount_paid > 0) {
        cents += invoice.amount_paid;
        if (subId) {
          paidInvoiceSubIds.add(subId);
          const paidAt = (
            invoice as { status_transitions?: { paid_at?: number | null } }
          ).status_transitions?.paid_at;
          const paidAtUnix = typeof paidAt === "number" ? paidAt : invoice.created;
          if (typeof paidAtUnix === "number" && Number.isFinite(paidAtUnix)) {
            paidInvoices.push({ subscriptionId: subId, paidAtUnix });
          }
        }
      }
      if (isStripeInvoicePaymentFailed(invoice)) {
        failedIdentities.add(subId ? `sub:${subId}` : `inv:${invoice.id}`);
        if (typeof invoice.created === "number" && Number.isFinite(invoice.created)) {
          failedInvoices.push({
            invoiceId: invoice.id,
            createdUnix: invoice.created,
            subscriptionId: subId,
          });
        }
      }
    }
    if (!res.has_more) {
      return {
        revenueCents: cents,
        paidInvoiceSubIds,
        paidInvoices,
        failedIdentities,
        failedInvoices,
        complete: true,
      };
    }
    startingAfter = res.data[res.data.length - 1]?.id;
    if (!startingAfter) {
      return {
        revenueCents: null,
        paidInvoiceSubIds,
        paidInvoices,
        failedIdentities,
        failedInvoices,
        complete: false,
      };
    }
  }
  return {
    revenueCents: null,
    paidInvoiceSubIds,
    paidInvoices,
    failedIdentities,
    failedInvoices,
    complete: false,
  };
}

/** Every amount-greater-than-zero paid invoice. Not limited to the selected range. */
async function listQualifyingPaidInvoices(args: {
  stripe: Stripe;
  endMs: number;
}): Promise<{ rows: { subscriptionId: string; paidAtUnix: number; paidAtKnown: boolean }[]; complete: boolean }> {
  const rows: { subscriptionId: string; paidAtUnix: number; paidAtKnown: boolean }[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < STRIPE_MAX_PAGES; page += 1) {
    const res = await args.stripe.invoices.list({
      status: "paid",
      created: { lt: Math.floor(args.endMs / 1000) },
      limit: STRIPE_PAGE_SIZE,
      starting_after: startingAfter,
    });
    for (const invoice of res.data) {
      if (!(invoice.amount_paid > 0)) continue;
      const subId = invoiceSubscriptionId(invoice);
      if (!subId) continue;
      const paidAt = (invoice as { status_transitions?: { paid_at?: number | null } })
        .status_transitions?.paid_at;
      const paidAtKnown = typeof paidAt === "number";
      const paidAtUnix = paidAtKnown ? paidAt : invoice.created;
      if (typeof paidAtUnix !== "number" || !Number.isFinite(paidAtUnix)) continue;
      rows.push({ subscriptionId: subId, paidAtUnix, paidAtKnown });
    }
    if (!res.has_more) return { rows, complete: true };
    startingAfter = res.data[res.data.length - 1]?.id;
    if (!startingAfter) return { rows, complete: false };
  }
  return { rows, complete: false };
}

async function countClerkAccountsCreated(args: {
  startMs: number | null;
  endMs: number;
}): Promise<MetricNumber> {
  let offset = 0;
  let counted = 0;
  for (let batch = 0; batch < MAX_CLERK_SCAN_BATCHES; batch += 1) {
    const users = await listClerkUsers({
      limit: CLERK_LIST_BATCH_SIZE,
      offset,
    });
    for (const user of users) {
      const createdAt = user.created_at;
      if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) continue;
      if (args.startMs != null && createdAt < args.startMs) continue;
      if (createdAt >= args.endMs) continue;
      counted += 1;
    }
    if (users.length < CLERK_LIST_BATCH_SIZE) return counted;
    offset += CLERK_LIST_BATCH_SIZE;
  }
  return null;
}

async function loadAppleRows(now: Date): Promise<{
  granting: GrowthAppleRow[];
  cancelRequestedStillActive: GrowthAppleRow[];
  byOriginalTxn: Map<string, GrowthAppleRow>;
  complete: boolean;
}> {
  const { data, error } = await supabaseServer
    .from("apple_subscriptions")
    .select(
      "clerk_user_id, original_transaction_id, product_id, status, expires_at, auto_renew_enabled"
    );

  if (error) {
    return {
      granting: [],
      cancelRequestedStillActive: [],
      byOriginalTxn: new Map(),
      complete: false,
    };
  }

  const grantingByIdentity = new Map<string, GrowthAppleRow>();
  const cancelByIdentity = new Map<string, GrowthAppleRow>();
  const byOriginalTxn = new Map<string, GrowthAppleRow>();
  for (const raw of data ?? []) {
    const row: GrowthAppleRow = {
      clerk_user_id:
        typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : null,
      original_transaction_id:
        typeof raw.original_transaction_id === "string"
          ? raw.original_transaction_id
          : null,
      product_id: typeof raw.product_id === "string" ? raw.product_id : null,
      status: typeof raw.status === "string" ? raw.status : null,
      expires_at: typeof raw.expires_at === "string" ? raw.expires_at : null,
      auto_renew_enabled: raw.auto_renew_enabled === true,
    };
    if (row.original_transaction_id) {
      byOriginalTxn.set(row.original_transaction_id, row);
    }
    if (
      !row.product_id ||
      !row.status ||
      !isAppleRowCurrentlyGranting(
        {
          product_id: row.product_id,
          status: row.status,
          expires_at: row.expires_at ?? null,
        },
        now
      )
    ) {
      continue;
    }
    const identity = appleSubscriberIdentity(row);
    grantingByIdentity.set(identity, row);
    if (row.auto_renew_enabled === false) {
      cancelByIdentity.set(identity, row);
    }
  }

  return {
    granting: [...grantingByIdentity.values()],
    cancelRequestedStillActive: [...cancelByIdentity.values()],
    byOriginalTxn,
    complete: true,
  };
}

async function loadAppleNotificationClerkIds(args: {
  types: string[];
  startMs: number | null;
  endMs: number;
  byOriginalTxn: Map<string, GrowthAppleRow>;
}): Promise<Set<string>> {
  const out = new Set<string>();
  if (args.types.length === 0) return out;
  let q = supabaseServer
    .from("apple_notification_events")
    .select("notification_type, original_transaction_id, created_at")
    .in("notification_type", args.types)
    .lt("created_at", new Date(args.endMs).toISOString());
  if (args.startMs != null) {
    q = q.gte("created_at", new Date(args.startMs).toISOString());
  }
  const { data, error } = await q;
  if (error) {
    console.warn("[subscriber-growth] apple notifications query failed", error.message);
    return out;
  }
  for (const row of data ?? []) {
    const txn =
      typeof row.original_transaction_id === "string"
        ? row.original_transaction_id
        : null;
    if (!txn) continue;
    const sub = args.byOriginalTxn.get(txn);
    const clerk = sub?.clerk_user_id?.trim();
    if (clerk) out.add(clerk);
  }
  return out;
}

const MARKETING_ATTRIBUTION_SELECT =
  "clerk_user_id, visitor_id, source_normalized, is_paid_acquisition, source_detail, referrer_host, utm_source, utm_campaign, utm_content";

function parseMarketingAttributionRow(raw: {
  clerk_user_id?: unknown;
  visitor_id?: unknown;
  source_normalized?: unknown;
  is_paid_acquisition?: unknown;
  source_detail?: unknown;
  referrer_host?: unknown;
  utm_source?: unknown;
  utm_campaign?: unknown;
  utm_content?: unknown;
}): MarketingAttributionRow | null {
  if (typeof raw.clerk_user_id !== "string" || typeof raw.visitor_id !== "string") {
    return null;
  }
  if (typeof raw.source_normalized !== "string") return null;
  return {
    clerk_user_id: raw.clerk_user_id,
    visitor_id: raw.visitor_id,
    source_normalized: raw.source_normalized,
    is_paid_acquisition: raw.is_paid_acquisition === true,
    source_detail: typeof raw.source_detail === "string" ? raw.source_detail : null,
    referrer_host: typeof raw.referrer_host === "string" ? raw.referrer_host : null,
    utm_source: typeof raw.utm_source === "string" ? raw.utm_source : null,
    utm_campaign: typeof raw.utm_campaign === "string" ? raw.utm_campaign : null,
    utm_content: typeof raw.utm_content === "string" ? raw.utm_content : null,
  };
}

async function loadMarketingAttribution(): Promise<{
  rows: MarketingAttributionRow[];
  complete: boolean;
}> {
  const batches: MarketingAttributionRow[][] = [];
  const rawLengths: number[] = [];
  let from = 0;
  for (let page = 0; page < MARKETING_MAX_PAGES; page += 1) {
    const { data, error } = await supabaseServer
      .from("marketing_attribution")
      .select(MARKETING_ATTRIBUTION_SELECT)
      .order("clerk_user_id", { ascending: true })
      .range(from, from + MARKETING_EVENT_PAGE - 1);
    if (error) {
      console.warn("[subscriber-growth] attribution query failed", error.message);
      return { rows: [], complete: false };
    }
    const batch = data ?? [];
    const parsed: MarketingAttributionRow[] = [];
    for (const raw of batch) {
      const row = parseMarketingAttributionRow(raw);
      if (row) parsed.push(row);
    }
    batches.push(parsed);
    rawLengths.push(batch.length);
    if (batch.length < MARKETING_EVENT_PAGE) break;
    from += MARKETING_EVENT_PAGE;
  }
  return assemblePagedRows({
    batches,
    pageSize: MARKETING_EVENT_PAGE,
    maxPages: MARKETING_MAX_PAGES,
    rawLengths,
  });
}

async function loadMarketingAttributionByClerkIds(
  clerkIds: string[]
): Promise<MarketingAttributionRow[]> {
  if (clerkIds.length === 0) return [];
  const { data, error } = await supabaseServer
    .from("marketing_attribution")
    .select(MARKETING_ATTRIBUTION_SELECT)
    .in("clerk_user_id", clerkIds);
  if (error) {
    console.warn(
      "[subscriber-growth] latest-trials attribution query failed",
      error.message
    );
    return [];
  }
  const rows: MarketingAttributionRow[] = [];
  for (const raw of data ?? []) {
    const parsed = parseMarketingAttributionRow(raw);
    if (parsed) rows.push(parsed);
  }
  return rows;
}

async function loadLatestTrialRows(args: {
  stripeSubs: GrowthStripeSubscription[];
  recognized: ReadonlySet<string>;
  paidInvoiceSubIds: ReadonlySet<string>;
  paymentsKnown: boolean;
}): Promise<{ rows: LatestTrialRow[]; activationComplete: boolean }> {
  const seeds = selectLatestTrialSeeds(args.stripeSubs, args.recognized);
  if (seeds.length === 0) return { rows: [], activationComplete: true };

  const clerkIds = seeds.map((seed) => seed.clerkUserId);
  const [attributions, activationLookup, clerkUsers] = await Promise.all([
    loadMarketingAttributionByClerkIds(clerkIds),
    clerkIdsActivatedWithin24h(
      activationSeedsFromTrials(
        seeds.map((seed) => ({
          clerkUserId: seed.clerkUserId,
          trialStartUnix: seed.trialStartUnix,
        }))
      )
    ).catch((err) => {
      console.warn("[subscriber-growth] latest-trials activation query failed", err);
      return { clerkIds: new Set<string>(), complete: false };
    }),
    listClerkUsersByIds(clerkIds).catch((err) => {
      console.warn("[subscriber-growth] latest-trials Clerk lookup failed", err);
      return [];
    }),
  ]);

  const attributionsByClerkId = new Map(
    attributions.map((row) => [row.clerk_user_id, row] as const)
  );
  const emailsByClerkId = new Map<string, string | null>();
  for (const user of clerkUsers) {
    if (!user?.id) continue;
    emailsByClerkId.set(user.id, extractPrimaryEmail(user));
  }

  return {
    rows: buildLatestTrialRows({
      seeds,
      attributionsByClerkId,
      emailsByClerkId,
      activatedClerkIds: activationLookup.clerkIds,
      paidInvoiceSubIds: args.paidInvoiceSubIds,
      paymentsKnown: args.paymentsKnown,
    }),
    activationComplete: activationLookup.complete,
  };
}

async function loadRecentActivityRows(args: {
  stripeSubs: GrowthStripeSubscription[];
  recognized: ReadonlySet<string>;
  paidInvoiceSubIds: ReadonlySet<string>;
  failedInvoices: RecentActivityFailedInvoice[];
  includePaymentFailed: boolean;
  stripeListComplete: boolean;
  paymentsKnown: boolean;
  attributionsByClerkId: ReadonlyMap<string, MarketingAttributionRow>;
}): Promise<RecentActivityEvent[] | null> {
  if (!args.stripeListComplete) return null;
  const events = collectRecentActivityEvents({
    stripeSubs: args.stripeSubs,
    recognizedPriceIds: args.recognized,
    paidInvoiceSubIds: args.paidInvoiceSubIds,
    paymentsKnown: args.paymentsKnown,
    failedInvoices: args.failedInvoices,
    includePaymentFailed: args.includePaymentFailed,
  });
  const clerkIds = [...new Set(events.map((event) => event.clerkUserId))];
  let clerkUsers: Awaited<ReturnType<typeof listClerkUsersByIds>> = [];
  try {
    clerkUsers = await listClerkUsersByIds(clerkIds);
  } catch (err) {
    console.warn("[subscriber-growth] recent-activity Clerk lookup failed", err);
  }
  const emailsByClerkId = new Map<string, string | null>();
  for (const user of clerkUsers) {
    if (!user?.id) continue;
    emailsByClerkId.set(user.id, extractPrimaryEmail(user));
  }
  return attachRecentActivityDetails({
    events,
    emailsByClerkId,
    attributionsByClerkId: args.attributionsByClerkId,
  });
}

async function loadMarketingEvents(args: {
  startMs: number | null;
  endMs: number;
}): Promise<{ rows: MarketingEventRow[]; earliestMs: number | null; complete: boolean }> {
  const rows: MarketingEventRow[] = [];
  let earliestMs: number | null = null;
  let from = 0;
  for (let page = 0; page < MARKETING_MAX_PAGES; page += 1) {
    let q = supabaseServer
      .from("marketing_events")
      .select(
        "event_type, visitor_id, occurred_at, source_normalized, is_paid_acquisition, referrer_host, utm_source, utm_campaign, utm_content, clerk_user_id, metadata"
      )
      .not(
        "event_type",
        "in",
        `(${[...HOMEPAGE_VIDEO_EVENT_TYPES, ...PERSONAL_VIDEO_EVENT_TYPES].join(",")})`
      )
      .lt("occurred_at", new Date(args.endMs).toISOString())
      .order("occurred_at", { ascending: true })
      .range(from, from + MARKETING_EVENT_PAGE - 1);
    if (args.startMs != null) {
      q = q.gte("occurred_at", new Date(args.startMs).toISOString());
    }
    const { data, error } = await q;
    if (error) {
      console.warn("[subscriber-growth] marketing_events query failed", error.message);
      return { rows: [], earliestMs: null, complete: false };
    }
    const batch = data ?? [];
    for (const raw of batch) {
      if (typeof raw.event_type !== "string" || typeof raw.occurred_at !== "string") continue;
      const visitorId = typeof raw.visitor_id === "string" ? raw.visitor_id : null;
      if (!visitorId && raw.event_type !== "checkout_opened") continue;
      const at = Date.parse(raw.occurred_at);
      if (Number.isFinite(at) && (earliestMs == null || at < earliestMs)) earliestMs = at;
      const checkout =
        raw.event_type === "checkout_opened"
          ? checkoutOpenFields(raw.metadata)
          : { checkout_session_id: null, checkout_funnel: null };
      rows.push({
        event_type: raw.event_type,
        visitor_id: visitorId,
        occurred_at: raw.occurred_at,
        source_normalized:
          typeof raw.source_normalized === "string" ? raw.source_normalized : null,
        is_paid_acquisition: raw.is_paid_acquisition === true,
        referrer_host: typeof raw.referrer_host === "string" ? raw.referrer_host : null,
        utm_source: typeof raw.utm_source === "string" ? raw.utm_source : null,
        utm_campaign: typeof raw.utm_campaign === "string" ? raw.utm_campaign : null,
        utm_content: typeof raw.utm_content === "string" ? raw.utm_content : null,
        clerk_user_id: typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : null,
        checkout_session_id: checkout.checkout_session_id,
        checkout_funnel: checkout.checkout_funnel,
      });
    }
    if (batch.length < MARKETING_EVENT_PAGE) {
      return { rows, earliestMs, complete: true };
    }
    from += MARKETING_EVENT_PAGE;
  }
  return { rows, earliestMs, complete: false };
}

const HOMEPAGE_VIDEO_OUTCOME_END_MS = Date.UTC(2100, 0, 1);

function homepageEventMetadata(
  raw: unknown
): HomepageVideoEventInput["metadata"] {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const metadata: { vimeo_video_id?: string; cta_surface?: string } = {};
  if (typeof rec.vimeo_video_id === "string") metadata.vimeo_video_id = rec.vimeo_video_id;
  if (typeof rec.cta_surface === "string") metadata.cta_surface = rec.cta_surface;
  return metadata;
}

async function pageHomepageVideoEvents(args: {
  eventTypes: readonly string[];
  startMs: number | null;
  endMs: number;
  visitorIds: readonly string[] | null;
}): Promise<{ rows: HomepageVideoEventInput[]; complete: boolean }> {
  const rows: HomepageVideoEventInput[] = [];
  let from = 0;
  for (let page = 0; page < MARKETING_MAX_PAGES; page += 1) {
    let q = supabaseServer
      .from("marketing_events")
      .select(
        "event_type, visitor_id, occurred_at, source_normalized, path, metadata"
      )
      .in("event_type", [...args.eventTypes])
      .lt("occurred_at", new Date(args.endMs).toISOString())
      .order("occurred_at", { ascending: true })
      .range(from, from + MARKETING_EVENT_PAGE - 1);
    if (args.startMs != null) {
      q = q.gte("occurred_at", new Date(args.startMs).toISOString());
    }
    if (args.visitorIds) {
      q = q.in("visitor_id", [...args.visitorIds]);
    }
    const { data, error } = await q;
    if (error) {
      console.warn("[subscriber-growth] homepage video query failed", error.message);
      return { rows: [], complete: false };
    }
    const batch = data ?? [];
    for (const raw of batch) {
      if (typeof raw.event_type !== "string" || typeof raw.visitor_id !== "string") continue;
      if (typeof raw.occurred_at !== "string") continue;
      rows.push({
        event_type: raw.event_type,
        visitor_id: raw.visitor_id,
        occurred_at: raw.occurred_at,
        source_normalized:
          typeof raw.source_normalized === "string" ? raw.source_normalized : null,
        path: typeof raw.path === "string" ? raw.path : null,
        metadata: homepageEventMetadata(raw.metadata),
      });
    }
    if (batch.length < MARKETING_EVENT_PAGE) return { rows, complete: true };
    from += MARKETING_EVENT_PAGE;
  }
  return { rows, complete: false };
}

async function loadScopedMarketingEvents(
  args: HomepageVideoScopedQuery
): Promise<{ rows: HomepageVideoEventInput[]; complete: boolean }> {
  if (args.visitorIds == null) {
    return pageHomepageVideoEvents({ ...args, visitorIds: null });
  }
  const rows: HomepageVideoEventInput[] = [];
  for (const chunk of chunkClerkIds(args.visitorIds)) {
    const page = await pageHomepageVideoEvents({
      eventTypes: args.eventTypes,
      startMs: args.startMs,
      endMs: args.endMs,
      visitorIds: chunk,
    });
    if (!page.complete) return { rows: [], complete: false };
    rows.push(...page.rows);
  }
  return { rows, complete: true };
}

async function loadInstrumentationStartMs(): Promise<number | null> {
  const envRaw = process.env.MARKETING_INSTRUMENTATION_START?.trim();
  if (envRaw) {
    const parsed = Date.parse(envRaw);
    if (Number.isFinite(parsed)) return parsed;
  }
  const { data, error } = await supabaseServer
    .from("marketing_events")
    .select("occurred_at")
    .order("occurred_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data?.occurred_at) return null;
  const ms = Date.parse(String(data.occurred_at));
  return Number.isFinite(ms) ? ms : null;
}

function formatNyDate(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: SUBSCRIBER_GROWTH_TZ,
    dateStyle: "medium",
  }).format(new Date(ms));
}

function chunkClerkIds(ids: readonly string[]): string[][] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += FUNNEL_CLERK_CHUNK) {
    chunks.push(unique.slice(i, i + FUNNEL_CLERK_CHUNK));
  }
  return chunks;
}

function countCohortClerks(found: ReadonlySet<string>, cohort: ReadonlySet<string>): number {
  let count = 0;
  for (const id of found) {
    if (cohort.has(id)) count += 1;
  }
  return count;
}

async function loadIdentityV1Rows(
  clerkIds: string[]
): Promise<{ rows: Array<{ clerk_user_id: string | null; version_number: number | null }>; complete: boolean }> {
  const rows: Array<{ clerk_user_id: string | null; version_number: number | null }> = [];
  for (const chunk of chunkClerkIds(clerkIds)) {
    const { data, error } = await supabaseServer
      .from("user_identity_version")
      .select("clerk_user_id, version_number")
      .in("clerk_user_id", chunk)
      .eq("version_number", 1);
    if (error) {
      console.warn("[subscriber-growth] trial onboarding identity query failed", error.message);
      return { rows: [], complete: false };
    }
    for (const raw of data ?? []) {
      rows.push({
        clerk_user_id: typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : null,
        version_number:
          typeof raw.version_number === "number" ? raw.version_number : null,
      });
    }
  }
  return { rows, complete: true };
}

async function loadOnboardingGoalRows(
  clerkIds: string[]
): Promise<{ rows: Array<{ clerk_user_id: string | null; source: string | null }>; complete: boolean }> {
  const rows: Array<{ clerk_user_id: string | null; source: string | null }> = [];
  for (const chunk of chunkClerkIds(clerkIds)) {
    const { data, error } = await supabaseServer
      .from("v2_commitment")
      .select("clerk_user_id, source")
      .in("clerk_user_id", chunk)
      .eq("source", ONBOARDING_V2_COMMITMENT_SOURCE);
    if (error) {
      console.warn("[subscriber-growth] trial onboarding goal query failed", error.message);
      return { rows: [], complete: false };
    }
    for (const raw of data ?? []) {
      rows.push({
        clerk_user_id: typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : null,
        source: typeof raw.source === "string" ? raw.source : null,
      });
    }
  }
  return { rows, complete: true };
}

async function loadSetupRows(
  clerkIds: string[]
): Promise<{
  rows: Array<{ clerk_user_id: string | null; identity_intake_completed_at: string | null }>;
  complete: boolean;
}> {
  const rows: Array<{
    clerk_user_id: string | null;
    identity_intake_completed_at: string | null;
  }> = [];
  for (const chunk of chunkClerkIds(clerkIds)) {
    const { data, error } = await supabaseServer
      .from("user_profiles")
      .select("clerk_user_id, identity_intake_completed_at")
      .in("clerk_user_id", chunk);
    if (error) {
      console.warn("[subscriber-growth] trial onboarding setup query failed", error.message);
      return { rows: [], complete: false };
    }
    for (const raw of data ?? []) {
      rows.push({
        clerk_user_id: typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : null,
        identity_intake_completed_at:
          typeof raw.identity_intake_completed_at === "string"
            ? raw.identity_intake_completed_at
            : null,
      });
    }
  }
  return { rows, complete: true };
}

async function loadInboundRowsForFunnel(args: {
  clerkIds: string[];
  receivedAtGteIso: string;
}): Promise<{ rows: TrialOnboardingInboundRow[]; complete: boolean }> {
  const rows: TrialOnboardingInboundRow[] = [];
  for (const chunk of chunkClerkIds(args.clerkIds)) {
    let from = 0;
    for (let page = 0; page < FUNNEL_INBOUND_MAX_PAGES; page += 1) {
      const { data, error } = await supabaseServer
        .from("sms_inbound_messages")
        .select("clerk_user_id, received_at, raw_body")
        .in("clerk_user_id", chunk)
        .gte("received_at", args.receivedAtGteIso)
        .order("received_at", { ascending: true })
        .range(from, from + FUNNEL_INBOUND_PAGE - 1);
      if (error) {
        console.warn("[subscriber-growth] trial onboarding inbound query failed", error.message);
        return { rows: [], complete: false };
      }
      const batch = data ?? [];
      for (const raw of batch) {
        const clerkUserId =
          typeof raw.clerk_user_id === "string" ? raw.clerk_user_id : "";
        const receivedAtMs = Date.parse(String(raw.received_at ?? ""));
        if (!clerkUserId || !Number.isFinite(receivedAtMs)) continue;
        rows.push({
          clerkUserId,
          receivedAtMs,
          rawBody: typeof raw.raw_body === "string" ? raw.raw_body : "",
        });
      }
      if (batch.length < FUNNEL_INBOUND_PAGE) break;
      if (page === FUNNEL_INBOUND_MAX_PAGES - 1) {
        console.warn("[subscriber-growth] trial onboarding inbound query truncated");
        return { rows: [], complete: false };
      }
      from += FUNNEL_INBOUND_PAGE;
    }
  }
  return { rows, complete: true };
}

/**
 * Read-side trial onboarding funnel. Reuses the already source-filtered
 * trial Clerk IDs as distinct people. Does not rebuild attribution/source
 * logic or reuse Stripe subscription count (`freeTrialsStarted`).
 */
async function loadTrialOnboardingFunnel(args: {
  trialClerkIds: readonly string[];
  stripeListComplete: boolean;
}): Promise<TrialOnboardingFunnelCounts> {
  if (!args.stripeListComplete) return emptyUnknownTrialOnboardingFunnel();

  const cohort = uniqueTrialClerkIds(args.trialClerkIds);
  const trialStarted = cohort.size;
  if (cohort.size === 0) {
    return computeTrialOnboardingFunnel({
      trialStarted,
      identityCompleted: 0,
      goalCompleted: 0,
      setupCompleted: 0,
      firstMeaningfulReply: 0,
    });
  }

  const clerkIds = [...cohort];
  let identityCompleted: MetricNumber = null;
  let goalCompleted: MetricNumber = null;
  let setupCompleted: MetricNumber = null;
  let firstMeaningfulReply: MetricNumber = null;
  let setupAtByClerk = new Map<string, number>();
  let setupComplete = false;

  try {
    const [identityRes, goalRes, setupRes] = await Promise.all([
      loadIdentityV1Rows(clerkIds),
      loadOnboardingGoalRows(clerkIds),
      loadSetupRows(clerkIds),
    ]);
    identityCompleted = identityRes.complete
      ? countCohortClerks(uniqueClerksWithIdentityV1(identityRes.rows), cohort)
      : null;
    goalCompleted = goalRes.complete
      ? countCohortClerks(uniqueClerksWithOnboardingGoal(goalRes.rows), cohort)
      : null;
    if (setupRes.complete) {
      setupAtByClerk = setupCompletedAtMsByClerk(setupRes.rows);
      const setupIds = new Set<string>();
      for (const id of setupAtByClerk.keys()) {
        if (cohort.has(id)) setupIds.add(id);
      }
      setupCompleted = setupIds.size;
      setupComplete = true;
      const filteredSetup = new Map<string, number>();
      for (const id of setupIds) {
        filteredSetup.set(id, setupAtByClerk.get(id)!);
      }
      setupAtByClerk = filteredSetup;
    } else {
      setupCompleted = null;
    }
  } catch (err) {
    console.warn("[subscriber-growth] trial onboarding queries failed", err);
    identityCompleted = identityCompleted ?? null;
    goalCompleted = goalCompleted ?? null;
    setupCompleted = null;
    setupComplete = false;
  }

  if (!setupComplete) {
    firstMeaningfulReply = null;
  } else if (setupAtByClerk.size === 0) {
    firstMeaningfulReply = 0;
  } else {
    const minSetupMs = Math.min(...setupAtByClerk.values());
    try {
      const inboundRes = await loadInboundRowsForFunnel({
        clerkIds: [...setupAtByClerk.keys()],
        receivedAtGteIso: new Date(minSetupMs).toISOString(),
      });
      firstMeaningfulReply = inboundRes.complete
        ? uniqueClerksWithFirstMeaningfulReply({
            setupCompletedAtMsByClerk: setupAtByClerk,
            inbounds: inboundRes.rows,
            isComplianceOrOptOut: isLikelySmsComplianceOrOptOutTurn,
          }).size
        : null;
    } catch (err) {
      console.warn("[subscriber-growth] trial onboarding inbound failed", err);
      firstMeaningfulReply = null;
    }
  }

  return computeTrialOnboardingFunnel({
    trialStarted,
    identityCompleted,
    goalCompleted,
    setupCompleted,
    firstMeaningfulReply,
  });
}

export async function loadSubscriberGrowthDashboard(args: {
  searchParams?: Record<string, string | string[] | undefined>;
  now?: Date;
  /** Operating snapshot only. The growth page leaves this unset. */
  retentionInputs?: boolean;
}): Promise<SubscriberGrowthDashboardData> {
  const now = args.now ?? new Date();
  const range = parseGrowthDateRange(firstQueryValue(args.searchParams?.range));
  const source = parseGrowthTrafficSource(
    firstQueryValue(args.searchParams?.source)
  );
  const todayKey = getDateKeyInTimezone(now, SUBSCRIBER_GROWTH_TZ);
  const period = growthPeriodUtcMs(range, todayKey);
  const asOfNowLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: SUBSCRIBER_GROWTH_TZ,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(now);
  const warnings: string[] = [];

  if (!period) {
    warnings.push("Could not resolve the America/New_York period bounds.");
    return {
      range,
      source,
      timezone: SUBSCRIBER_GROWTH_TZ,
      asOfNowLabel,
      snapshot: emptyUnknownSnapshot(),
      latestTrials: [],
      warnings,
      adSpendEntries: [],
      activationQueryComplete: false,
      latestTrialsActivationComplete: false,
      adSpendQueryComplete: false,
      todayDateKey: todayKey,
      stripeWeek: emptyStripeWeekMovement(),
      currentFreeTrials: emptyCurrentFreeTrials(),
      recentActivity: null,
      recentActivityPaymentFailedIncluded: false,
      trialOnboardingFunnel: emptyUnknownTrialOnboardingFunnel(),
      visitorCohortTable: emptyVisitorCohortTable(),
      homepageVideo: emptyHomepageVideoReport(),
      landingBilling: {
        subscriptionsReadable: false,
        paymentsReadable: false,
        trials: [],
        payments: [],
      },
    };
  }

  const recognized = getRecognizedSummittPriceIds();
  const key = process.env.STRIPE_SECRET_KEY;
  let stripeSubs: GrowthStripeSubscription[] = [];
  let stripeListComplete = false;
  let stripeRevenueCents: MetricNumber = null;
  let paidInvoiceSubIds = new Set<string>();
  let paidAtBySubscription: { subscriptionId: string; paidAtUnix: number }[] = [];
  let stripeFailedIdentities = new Set<string>();
  let failedInvoices: RecentActivityFailedInvoice[] = [];
  let invoiceListComplete = false;
  let qualifyingPaidInvoices: { subscriptionId: string; paidAtUnix: number }[] = [];
  let qualifyingInvoiceListComplete = false;

  if (!key) {
    warnings.push("Stripe is not configured; Stripe metrics are unavailable.");
  } else {
    try {
      const stripe = new Stripe(key);
      const listed = await listStripeSubscriptions(stripe);
      stripeSubs = listed.subs.filter((sub) => sub.metadata?.summittCanary !== "owner");
      stripeListComplete = listed.complete;
      if (!listed.complete) {
        warnings.push(
          "Stripe subscription list was truncated. Stripe-derived metrics are shown as —."
        );
      }
      const summitSubIds = new Set(
        stripeSubs
          .filter((sub) => {
            const uid = sub.metadata?.userId?.trim();
            const plan = sub.metadata?.plan;
            const priceId = sub.items?.data?.[0]?.price;
            const id = typeof priceId === "string" ? priceId : priceId?.id;
            return Boolean(
              uid ||
                plan === "monthly" ||
                plan === "annual" ||
                (id && recognized.has(id))
            );
          })
          .map((sub) => sub.id)
      );
      const invoices = await listPeriodStripeInvoices({
        stripe,
        startMs: period.startMs,
        endMs: period.endMs,
        recognized,
        summitSubIds,
      });
      paidInvoiceSubIds = invoices.paidInvoiceSubIds;
      paidAtBySubscription = invoices.paidInvoices;
      stripeFailedIdentities = invoices.failedIdentities;
      failedInvoices = invoices.failedInvoices;
      invoiceListComplete = invoices.complete;
      stripeRevenueCents = invoices.complete ? invoices.revenueCents : null;
      const qualifying = await listQualifyingPaidInvoices({
        stripe,
        endMs: period.endMs,
      });
      qualifyingPaidInvoices = qualifying.rows;
      qualifyingInvoiceListComplete = qualifying.complete;
      if (!qualifying.complete) {
        warnings.push(
          "The full paid-invoice read did not finish. First-ever paying customers, payment-dated trial conversion, and opening-subscriber churn are shown as —."
        );
      }
      if (!invoices.complete) {
        warnings.push(
          "Stripe invoice list was truncated. Collected revenue and payment-failed are shown as —."
        );
      }
    } catch {
      stripeListComplete = false;
      stripeRevenueCents = null;
      warnings.push("Stripe could not be queried. Stripe metrics are shown as —.");
    }
  }

  let appleGranting: GrowthAppleRow[] = [];
  let appleCancelRequestedStillActive: GrowthAppleRow[] = [];
  let appleByTxn = new Map<string, GrowthAppleRow>();
  let appleQueryComplete = false;
  try {
    const apple = await loadAppleRows(now);
    appleGranting = apple.granting;
    appleCancelRequestedStillActive = apple.cancelRequestedStillActive;
    appleByTxn = apple.byOriginalTxn;
    appleQueryComplete = apple.complete;
    if (!apple.complete) {
      warnings.push("Apple subscriptions could not be queried. Related metrics are shown as —.");
    }
  } catch {
    appleQueryComplete = false;
    warnings.push("Apple subscriptions could not be queried. Related metrics are shown as —.");
  }

  const appleFailedClerkIds = await loadAppleNotificationClerkIds({
    types: ["DID_FAIL_TO_RENEW"],
    startMs: period.startMs,
    endMs: period.endMs,
    byOriginalTxn: appleByTxn,
  });
  const appleEndedClerkIds = await loadAppleNotificationClerkIds({
    types: ["EXPIRED", "REVOKE", "REFUND"],
    startMs: period.startMs,
    endMs: period.endMs,
    byOriginalTxn: appleByTxn,
  });

  const attributionLoad = await loadMarketingAttribution();
  const attributions = attributionLoad.rows;
  const attrByClerk = new Map(attributions.map((a) => [a.clerk_user_id, a] as const));

  const sourceFilteredSubs = (
    source === "all"
      ? stripeSubs
      : stripeSubs.filter((sub) => {
          const clerk = clerkUserIdFromStripeSub(sub);
          if (!clerk) return false;
          const attr = attrByClerk.get(clerk);
          if (!attr) return false;
          return attributionMatchesDashboardSource(attr.source_normalized, source);
        })
  ).filter((sub) => sub.metadata?.summittCanary !== "owner");

  const eventsWindowStart = period.startMs;
  const marketing = await loadMarketingEvents({
    startMs: eventsWindowStart,
    endMs: period.endMs,
  });
  const cohortMarketing = await loadMarketingEvents({
    startMs: null,
    endMs: period.endMs,
  });
  const instrumentationStartMs = await loadInstrumentationStartMs();
  const instrumentationStartLabel =
    instrumentationStartMs != null ? formatNyDate(instrumentationStartMs) : null;

  const trackingAvailable = instrumentationStartMs != null;
  const eventsForPeriod = marketing.rows.filter((ev) => {
    if (!attributionMatchesDashboardSource(ev.source_normalized, source)) return false;
    return true;
  });

  const uniqueVisitors: MetricNumber = trackingAvailable
    ? new Set(
        eventsForPeriod
          .filter((e) => e.event_type === "page_viewed" && e.visitor_id)
          .map((e) => e.visitor_id)
      ).size
    : null;
  const ctaClicks: MetricNumber = trackingAvailable
    ? eventsForPeriod.filter((e) => e.event_type === "trial_cta_clicked").length
    : null;
  const checkoutSummary = trackingAvailable ? summarizeCheckoutOpens(eventsForPeriod) : null;

  let accountsCreated: MetricNumber = null;
  if (source === "all") {
    try {
      accountsCreated = await countClerkAccountsCreated({
        startMs: period.startMs,
        endMs: period.endMs,
      });
      if (accountsCreated == null) {
        warnings.push(
          "Clerk user list was truncated. Accounts created is shown as —."
        );
      }
    } catch {
      accountsCreated = null;
      warnings.push("Clerk could not be queried. Accounts created is shown as —.");
    }
  } else if (trackingAvailable) {
    accountsCreated = eventsForPeriod.filter(
      (e) => e.event_type === "account_created"
    ).length;
  }

  const trialSubs = sourceFilteredSubs.filter((sub) =>
    unixSecondsInPeriod(sub.trial_start, period.startMs, period.endMs)
  );
  const trialClerkIds = trialSubs
    .map((s) => clerkUserIdFromStripeSub(s))
    .filter((id): id is string => Boolean(id));

  let activatedIds = new Set<string>();
  let activationQueryComplete = stripeListComplete;
  try {
    const activationLookup = await clerkIdsActivatedWithin24h(
      activationSeedsFromTrials(
        trialSubs.map((s) => ({
          clerkUserId: clerkUserIdFromStripeSub(s),
          trialStartUnix: s.trial_start,
        }))
      )
    );
    activatedIds = activationLookup.clerkIds;
    activationQueryComplete = stripeListComplete && activationLookup.complete;
  } catch (err) {
    console.warn("[subscriber-growth] activation query failed", err);
    activationQueryComplete = false;
  }

  const paymentsReadable = stripeListComplete && invoiceListComplete;
  const paidConversionClerkIds: string[] = [];
  if (paymentsReadable) {
    for (const sub of sourceFilteredSubs) {
      const conv = paidConversionUnix(sub, paidInvoiceSubIds.has(sub.id));
      if (!unixSecondsInPeriod(conv, period.startMs, period.endMs)) continue;
      const clerk = clerkUserIdFromStripeSub(sub);
      if (clerk) paidConversionClerkIds.push(clerk);
    }
  }

  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const startDateKey =
    period.startMs == null
      ? null
      : getDateKeyInTimezone(new Date(period.startMs), SUBSCRIBER_GROWTH_TZ);
  const adSpendListed = await listAdSpendInRange({
    startDate: startDateKey,
    endDateExclusive: tomorrowKey,
  });
  const adSpendQueryComplete = adSpendListed.complete;
  const adSpendEntries = adSpendListed.rows;
  const spendForFilter = adSpendEntries.filter((row) => {
    if (source === "all") return true;
    if (source === "meta_ads") return row.source_normalized === "meta";
    if (source === "google") return row.source_normalized === "google";
    return false;
  });
  const advertisingSpend = spendForFilter.reduce(
    (sum, row) => sum + row.amount_cents,
    0
  );

  const newPaidAttributedToAds = trackingAvailable
    ? paidConversionClerkIds.filter((clerk) => {
        const attr = attrByClerk.get(clerk);
        if (!attr || !attr.is_paid_acquisition) return false;
        return attributionMatchesDashboardSource(attr.source_normalized, source);
      }).length
    : null;

  const paidAdTrialsStarted =
    trackingAvailable && stripeListComplete
      ? countDistinctPaidAdTrialsStarted({
          trialClerkIds,
          attributions,
          sourceFilter: source,
        })
      : null;

  const failedStripeDistinct = (() => {
    const identities = new Set<string>();
    const bySubId = new Map(stripeSubs.map((sub) => [sub.id, sub] as const));
    for (const token of stripeFailedIdentities) {
      if (token.startsWith("sub:")) {
        const sub = bySubId.get(token.slice(4));
        identities.add(sub ? stripeSubscriberIdentity(sub) : token);
      } else {
        identities.add(token);
      }
    }
    return identities.size;
  })();
  const appleFailed = appleFailedClerkIds.size;
  const paymentFailedPeriod =
    stripeListComplete
      ? failedStripeDistinct + appleFailed
      : null;
  const paymentFailedScope =
    "Includes Stripe payment failures and Apple failed renewals when available.";

  const appleEndedCount = appleEndedClerkIds.size;
  const paidEndedScope =
    appleEndedCount > 0 ? "Stripe + linked Apple expirations" : "Stripe";

  const trafficRows = trackingAvailable
    ? aggregateTrafficSourceRows({
        events: eventsForPeriod,
        attributions,
        trialClerkIds,
        activatedClerkIds: activatedIds,
        paidConversionClerkIds,
        paidReadable: paymentsReadable,
        adSpend: spendForFilter.map((r) => ({
          source_normalized: r.source_normalized,
          utm_campaign: r.utm_campaign,
          amount_cents: r.amount_cents,
        })),
        sourceFilter: source,
      })
    : [];

  if (instrumentationStartLabel) {
    warnings.push(`Traffic & attribution data available from ${instrumentationStartLabel}.`);
  } else if (source !== "all") {
    warnings.push(
      "Source-specific traffic begins after first-party instrumentation is deployed."
    );
  }

  const snapshot = computeGrowthSnapshot({
    stripeSubs: sourceFilteredSubs,
    appleGranting: source === "all" ? appleGranting : [],
    appleCancelRequestedStillActive:
      source === "all" ? appleCancelRequestedStillActive : [],
    recognizedPriceIds: recognized,
    nowUnix: Math.floor(now.getTime() / 1000),
    startMs: period.startMs,
    endMs: period.endMs,
    accountsCreated,
    stripeRevenueCents: source === "all" ? stripeRevenueCents : stripeRevenueCents,
    stripeListComplete,
    appleQueryComplete: source === "all" ? appleQueryComplete : true,
    paidInvoiceSubIds,
    invoiceListComplete,
    qualifyingPaidInvoices,
    qualifyingInvoiceListComplete,
    uniqueVisitors,
    freeTrialButtonClicks: ctaClicks,
    checkoutSessionsCreated: checkoutSummary?.sessions ?? null,
    stripeFirstCheckoutSessions: checkoutSummary?.stripeFirst ?? null,
    clerkFirstCheckoutSessions: checkoutSummary?.clerkFirst ?? null,
    activatedWithin24h: activationQueryComplete ? activatedIds.size : null,
    advertisingSpend,
    newPaidAttributedToAds,
    paidAdTrialsStarted,
    paymentFailedPeriod,
    paidFullyEnded:
      stripeListComplete
        ? undefined
        : null,
    trafficRows,
    instrumentationStartMs,
    instrumentationStartLabel,
    sourceTrackingUnavailable: !trackingAvailable,
    paymentFailedScope,
    paidEndedScope,
  });

  if (appleEndedCount > 0 && snapshot.period.paidFullyEnded != null) {
    snapshot.period.paidFullyEnded += appleEndedCount;
  }

  snapshot.asOfNow.activePaid = countActivePaidMembers({
    stripeSubs,
    appleGranting,
    recognizedPriceIds: recognized,
    stripeListComplete,
    appleQueryComplete,
  });

  const weekStart = utcInstantForLocalMidnight(
    mondayDateKeyFromDateKey(todayKey),
    SUBSCRIBER_GROWTH_TZ
  );
  const stripeWeek = weekStart
    ? countStripeWeekMovement({
        stripeSubs,
        recognizedPriceIds: recognized,
        paidInvoiceSubIds,
        startMs: weekStart.getTime(),
        endMs: now.getTime() + 1,
        stripeListComplete: paymentsReadable,
      })
    : emptyStripeWeekMovement();

  const todayStart = utcInstantForLocalMidnight(todayKey, SUBSCRIBER_GROWTH_TZ);
  const tomorrowStart = utcInstantForLocalMidnight(
    addDaysToDateKey(todayKey, 1),
    SUBSCRIBER_GROWTH_TZ
  );
  const next7End = utcInstantForLocalMidnight(
    addDaysToDateKey(todayKey, 7),
    SUBSCRIBER_GROWTH_TZ
  );
  const currentFreeTrials = countCurrentFreeTrials({
    stripeSubs,
    recognizedPriceIds: recognized,
    stripeListComplete,
    nowUnix: Math.floor(now.getTime() / 1000),
    todayStartMs: todayStart?.getTime() ?? null,
    tomorrowStartMs: tomorrowStart?.getTime() ?? null,
    next7EndMs: next7End?.getTime() ?? null,
  });

  const includePaymentFailed = invoiceListComplete;
  const [latestResult, activityResult, funnelResult] = await Promise.allSettled([
    loadLatestTrialRows({
      stripeSubs,
      recognized,
      paidInvoiceSubIds,
      paymentsKnown: paymentsReadable,
    }),
    loadRecentActivityRows({
      stripeSubs,
      recognized,
      paidInvoiceSubIds,
      failedInvoices,
      includePaymentFailed,
      stripeListComplete,
      paymentsKnown: paymentsReadable,
      attributionsByClerkId: attrByClerk,
    }),
    loadTrialOnboardingFunnel({
      trialClerkIds,
      stripeListComplete,
    }),
  ]);
  let latestTrials: LatestTrialRow[] = [];
  let latestTrialsActivationComplete = false;
  if (latestResult.status === "fulfilled") {
    latestTrials = latestResult.value.rows;
    latestTrialsActivationComplete = latestResult.value.activationComplete;
  } else {
    console.warn("[subscriber-growth] latest trials failed", latestResult.reason);
  }
  let recentActivity: RecentActivityEvent[] | null = null;
  if (activityResult.status === "fulfilled") {
    recentActivity = activityResult.value;
  } else {
    console.warn("[subscriber-growth] recent activity failed", activityResult.reason);
  }
  const trialOnboardingFunnel =
    funnelResult.status === "fulfilled"
      ? funnelResult.value
      : emptyUnknownTrialOnboardingFunnel();
  if (funnelResult.status === "rejected") {
    console.warn("[subscriber-growth] trial onboarding funnel failed", funnelResult.reason);
  }

  const onboardingByClerk = new Map<string, string | null>();
  let onboardingComplete = attributionLoad.complete;
  if (attributionLoad.complete) {
    const linkedClerkIds = [
      ...new Set(attributions.map((row) => row.clerk_user_id)),
    ];
    try {
      const setup = await loadSetupRows(linkedClerkIds);
      onboardingComplete = setup.complete;
      for (const row of setup.rows) {
        if (!row.clerk_user_id) continue;
        onboardingByClerk.set(row.clerk_user_id, row.identity_intake_completed_at);
      }
    } catch (err) {
      console.warn("[subscriber-growth] visitor cohort onboarding query failed", err);
      onboardingComplete = false;
    }
  }

  const visitorCohortTable: VisitorCohortTable = computeVisitorCohortTable({
    events: cohortMarketing.rows,
    attributions,
    stripeSubs,
    onboardingCompletedAtByClerkId: onboardingByClerk,
    sourceFilter: source,
    todayDateKey: todayKey,
    marketingEventsComplete: cohortMarketing.complete,
    stripeListComplete,
    attributionComplete: attributionLoad.complete,
    onboardingComplete,
  });

  let homepageVideo = emptyHomepageVideoReport();
  try {
    const videoEvents = await loadHomepageVideoCohortEvents({
      windowStartMs: period.startMs,
      windowEndMs: period.endMs,
      outcomeEndMs: HOMEPAGE_VIDEO_OUTCOME_END_MS,
      source,
      query: (scoped) => loadScopedMarketingEvents(scoped),
    });
    homepageVideo = computeHomepageVideoReport({
      events: videoEvents,
      windowStartMs: period.startMs,
      windowEndMs: period.endMs,
      source,
      attributions,
      attributionComplete: attributionLoad.complete,
      stripeSubs,
      stripeListComplete,
      recognizedPriceIds: recognized,
      paidInvoiceSubIds,
      paymentsReadable: invoiceListComplete,
    });
  } catch (err) {
    console.warn("[subscriber-growth] homepage video report failed", err);
    homepageVideo = emptyHomepageVideoReport();
  }

  return {
    range,
    source,
    timezone: SUBSCRIBER_GROWTH_TZ,
    asOfNowLabel,
    snapshot,
    latestTrials,
    warnings,
    adSpendEntries: spendForFilter,
    activationQueryComplete,
    latestTrialsActivationComplete,
    adSpendQueryComplete,
    todayDateKey: todayKey,
    stripeWeek,
    currentFreeTrials,
    recentActivity,
    recentActivityPaymentFailedIncluded: includePaymentFailed && recentActivity != null,
    trialOnboardingFunnel,
    visitorCohortTable,
    homepageVideo,
    adLabSubscriptions: {
      complete: stripeListComplete,
      subs: stripeSubs,
    },
    landingBilling: toLandingBilling({
      subscriptionsReadable: stripeListComplete,
      paymentsReadable: stripeListComplete && invoiceListComplete,
      subs: stripeSubs,
      recognizedPriceIds: recognized,
      paidInvoices: paidAtBySubscription,
    }),
    ...(args.retentionInputs
      ? {
          retentionSubscriptions: {
            complete: stripeListComplete,
            subs: stripeSubs,
          },
        }
      : {}),
  };
}

const AD_LAB_OUTCOME_EMPTY = {
  people: [] as AdLabOutcomePerson[],
  paymentsKnown: false,
  subscriptionsComplete: false,
  attributionComplete: false,
};

/** Stripe trials already stored on subscriptions, matched to first-touch UTMs. */
export async function loadAdLabOutcomePeople(args?: {
  subs?: GrowthStripeSubscription[];
  subscriptionsComplete?: boolean;
}): Promise<{
  people: AdLabOutcomePerson[];
  paymentsKnown: boolean;
  subscriptionsComplete: boolean;
  attributionComplete: boolean;
}> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return AD_LAB_OUTCOME_EMPTY;
  try {
    const stripe = new Stripe(key);
    const recognized = getRecognizedSummittPriceIds();
    const listed = args?.subs
      ? { subs: args.subs, complete: args.subscriptionsComplete === true }
      : await listStripeSubscriptions(stripe);
    const subs = listed.subs.filter((sub) => sub.metadata?.summittCanary !== "owner");
    const seeds = selectLatestTrialSeeds(subs, recognized, 10000);
    const invoices = await listPeriodStripeInvoices({
      stripe,
      startMs: null,
      endMs: Date.now(),
      recognized,
      summitSubIds: new Set(seeds.map((seed) => seed.sub.id)),
    });
    const attribution = await loadMarketingAttribution();
    const attrByClerk = new Map(attribution.rows.map((row) => [row.clerk_user_id, row]));
    const nowSec = Math.floor(Date.now() / 1000);
    const paymentsKnown = listed.complete && invoices.complete;
    const people = seeds.map((seed): AdLabOutcomePerson => {
      const attr = attrByClerk.get(seed.clerkUserId);
      const trialEnd = seed.sub.trial_end ?? null;
      return {
        clerkUserId: seed.clerkUserId,
        utmContent: attr?.utm_content ?? null,
        utmCampaign: attr?.utm_campaign ?? null,
        trialStartUnix: seed.trialStartUnix,
        trialEndUnix: trialEnd,
        trialing:
          seed.sub.status === "trialing" || (trialEnd != null && trialEnd > nowSec),
        paid: paymentsKnown ? becamePaidAfterTrial(seed.sub, invoices.paidInvoiceSubIds.has(seed.sub.id)) : null,
        interval: stripeInterval(seed.sub),
      };
    });
    return {
      people,
      paymentsKnown,
      subscriptionsComplete: listed.complete,
      attributionComplete: attribution.complete,
    };
  } catch {
    console.warn("[meta-ad-lab] outcome read failed");
    return AD_LAB_OUTCOME_EMPTY;
  }
}
