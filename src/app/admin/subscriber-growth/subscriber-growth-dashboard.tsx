import Link from "next/link";
import type { ReactNode } from "react";

import {
  adSpendDisplayStatus,
  computeGrowthGoal,
  formatAdvertisingSpendDisplay,
  formatCostPerPaidDisplay,
  formatCostPerTrialDisplay,
  formatTrafficCostDisplay,
  formatTrafficSpendDisplay,
  formatGoalTarget,
  formatLatestTrialSignedUp,
  formatMaybeAvailableCount,
  formatPersonFlag,
  formatRecentActivityWhen,
  formatSignedNet,
  formatUnknownableCount,
  formatUnknownablePercent,
  type VisitorCohortCell,
  formatUnknownableUsdFromCents,
  latestTrialFirstTouchLabel,
  NOT_AVAILABLE,
  RECENT_ACTIVITY_LABELS,
  ROAD_TO_2500_DEADLINE_DATE_KEY,
  ROAD_TO_2500_TARGET,
  ROAD_TO_500_DEADLINE_DATE_KEY,
  ROAD_TO_500_TARGET,
  SPEND_NOT_ENTERED,
  UNKNOWN_METRIC,
  UNKNOWN_SOURCE_LABEL,
  type GrowthDateRange,
  type GrowthGoalComputed,
  type GrowthTrafficSource,
  type LatestTrialRow,
  type SubscriberGrowthDashboardData,
} from "@/lib/admin-subscriber-growth-pure";

import { SubscriberGrowthAdSpend } from "./subscriber-growth-ad-spend";
import { TrackingLinkBuilder } from "./tracking-link-builder";

const DATE_RANGE_OPTIONS: Array<{ id: GrowthDateRange; label: string }> = [
  { id: "today", label: "Today" },
  { id: "last_7", label: "Last 7 days" },
  { id: "last_30", label: "Last 30 days" },
  { id: "all_time", label: "All time" },
];

const SOURCE_OPTIONS: Array<{ id: GrowthTrafficSource; label: string }> = [
  { id: "all", label: "All" },
  { id: "direct", label: "Direct" },
  { id: "organic_social", label: "Organic social" },
  { id: "meta_ads", label: "Meta ads" },
  { id: "google", label: "Google" },
  { id: "referral", label: "Referral" },
];

function sourceHref(range: GrowthDateRange, source: GrowthTrafficSource): string {
  return `/admin/subscriber-growth?range=${range}&source=${source}`;
}

function trafficRowKey(row: {
  firstTouchLabel: string;
  sourceNormalized: string;
  platform: string;
  utmCampaign: string;
  utmContent: string;
}): string {
  return `${row.firstTouchLabel}|${row.sourceNormalized}|${row.platform}|${row.utmCampaign}|${row.utmContent}`;
}

const TRAFFIC_TABLE_HEADINGS = [
  "First touch",
  "Campaign",
  "Post / ad",
  "Visitors",
  "Trial clicks",
  "Checkout started",
  "Accounts created",
  "Trials",
  "Answered morning check",
  "Paid",
  "Advertising spend",
  "Cost per paid subscriber",
] as const;

const TRAFFIC_TABLE_COLSPAN = TRAFFIC_TABLE_HEADINGS.length;

const LATEST_TRIALS_HEADINGS = [
  "Signed Up",
  "Person",
  "First touch",
  "Campaign",
  "Post / ad",
  "Answered morning check",
  "Paid",
] as const;

function activatedMark(value: boolean, available: boolean): string {
  if (!available) return NOT_AVAILABLE;
  return formatPersonFlag(value);
}

function MetricCard({
  label,
  value,
  scope,
  alsoCalled,
  note,
}: {
  label: string;
  value: string;
  scope: string;
  alsoCalled?: string;
  note?: string;
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5 shadow-sm">
      <div className="text-[10px] font-medium uppercase tracking-wide text-gray-500">
        {label}
      </div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums text-gray-900">
        {value}
      </div>
      <div className="mt-0.5 text-[10px] text-gray-500">{scope}</div>
      {alsoCalled ? (
        <p className="mt-0.5 text-[10px] text-gray-500">{alsoCalled}</p>
      ) : null}
      {note ? <p className="mt-1 text-[10px] leading-snug text-gray-500">{note}</p> : null}
    </div>
  );
}

function growthGoalPaceCopy(goal: GrowthGoalComputed): string {
  if (goal.reached) return "Goal reached";
  if (goal.deadlinePassed) {
    const remaining =
      goal.remaining == null ? NOT_AVAILABLE : formatGoalTarget(goal.remaining);
    return `Deadline passed · ${remaining} to go`;
  }
  return `About ${formatUnknownableCount(goal.neededPerWeek)} net new paid subscribers needed per week`;
}

function GrowthGoalCard({
  title,
  subtitle,
  target,
  goal,
}: {
  title: string;
  subtitle: string;
  target: number;
  goal: GrowthGoalComputed;
}) {
  const available = goal.current != null;
  const barPct = available ? clampProgressPercent(goal.progress) : 0;
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5 shadow-sm">
      <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
      <p className="text-[10px] text-gray-500">{subtitle}</p>
      <p className="mt-2 text-lg font-semibold tabular-nums text-gray-900">
        {available
          ? `${formatUnknownableCount(goal.current)} of ${formatGoalTarget(target)} paying members`
          : NOT_AVAILABLE}
      </p>
      {available ? (
        <p className="text-[11px] text-gray-600">
          {formatGoalTarget(goal.remaining ?? 0)} to go
        </p>
      ) : null}
      <div
        role="progressbar"
        aria-label={`${title} progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={barPct}
        className="mt-2 h-2 w-full overflow-hidden rounded-full bg-gray-100"
      >
        <div
          className="h-full rounded-full bg-gray-800"
          style={{ width: `${barPct}%` }}
        />
      </div>
      {available ? (
        <p className="mt-2 text-[11px] leading-snug text-gray-600">
          {growthGoalPaceCopy(goal)}
        </p>
      ) : null}
    </div>
  );
}

function clampProgressPercent(progress: number | null): number {
  if (progress == null || !Number.isFinite(progress)) return 0;
  return Math.min(100, Math.max(0, progress * 100));
}

function StatCell({
  label,
  value,
  scope,
  note,
}: {
  label: string;
  value: string;
  scope: string;
  note?: string;
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2">
      <div className="text-[11px] font-medium text-gray-700">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums text-gray-900">
        {value}
      </div>
      <div className="text-[10px] text-gray-500">{scope}</div>
      {note ? <p className="mt-1 text-[10px] leading-snug text-gray-500">{note}</p> : null}
    </div>
  );
}

function CohortStage({ cell }: { cell: VisitorCohortCell }) {
  return (
    <div>
      <div className="tabular-nums font-medium text-gray-900">
        {formatUnknownableCount(cell.count)}
      </div>
      {cell.percentOfVisitors != null ? (
        <div className="text-[10px] text-gray-500">
          {formatUnknownablePercent(cell.percentOfVisitors)} of visitors
        </div>
      ) : null}
    </div>
  );
}

function FunnelStep({
  step,
  label,
  count,
  conversion,
  conversionLead,
  alsoCalled,
  note,
}: {
  step: number;
  label: string;
  count: string;
  conversion: string;
  conversionLead?: string;
  alsoCalled?: string;
  note?: string;
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-2.5 py-2">
      <div className="text-[10px] text-gray-400">{step}</div>
      <div className="text-[11px] font-medium leading-snug text-gray-700">{label}</div>
      {alsoCalled ? <p className="text-[10px] text-gray-500">{alsoCalled}</p> : null}
      <div className="mt-0.5 text-lg font-semibold tabular-nums text-gray-900">
        {count}
      </div>
      <div className="text-[10px] text-gray-500">
        {conversionLead ?? "from prior"}: {conversion}
      </div>
      {note ? <p className="mt-1 text-[10px] leading-snug text-gray-500">{note}</p> : null}
    </div>
  );
}

const GLOSSARY: Array<{ term: string; meaning: string }> = [
  {
    term: "Accounts created",
    meaning:
      "Clerk account creation during the selected dates. This is not a free trial and not a paying subscription. When source is All, this is every new account, not only people we can tie to a tracking link. A Stripe-first customer may get a Clerk account after checkout.",
  },
  {
    term: "Active annual subscribers",
    meaning:
      "Paying members on a yearly plan right now. Stripe only. Apple does not have a yearly plan.",
  },
  {
    term: "Active free trial",
    meaning: "See On a free week right now.",
  },
  {
    term: "Active monthly subscribers",
    meaning:
      "Paying members on a monthly plan right now. Includes Stripe monthly members and Apple members.",
  },
  {
    term: "Active paid subscribers",
    meaning:
      "People who currently have paid Summitt Mindset access. Free trials are not included. Also shown as Paying members. Includes Stripe and Apple.",
  },
  {
    term: "Advertising spend",
    meaning:
      "The Meta or Google ad money typed into Add Ad Spend for the selected dates. Meta Ads Manager and Google Ads are the source of truth. If nothing is saved, this says Spend not entered — not $0. Spend is not imported automatically.",
  },
  {
    term: "Answered first morning check in 24 hours",
    meaning:
      "A strict yes: they finished onboarding, set a current goal, received Coach Pat’s morning check, and replied, all within 24 hours of starting the trial. Also called Activated within 24 hours. This is NOT a general engagement score. Many engaged members will be No.",
  },
  {
    term: "Answered morning check",
    meaning: "See Answered first morning check in 24 hours.",
  },
  {
    term: "Activated within 24 hours",
    meaning: "See Answered first morning check in 24 hours.",
  },
  {
    term: "Became a paying member",
    meaning:
      "The membership became paid according to the same Stripe conversion logic used by the dashboard. For a 7-day trial, that time is the trial end, not the Stripe invoice paid time.",
  },
  {
    term: "Cancelled during free trial",
    meaning:
      "They cancelled their Stripe membership before the 7-day free week ended.",
  },
  {
    term: "Cancelled during free week",
    meaning:
      "They cancelled before their Stripe trial ended. This is not a paid member asking to cancel later.",
  },
  {
    term: "Campaign",
    meaning:
      "The campaign name on the tracking link. To attach ad spend to a campaign row, type this name exactly so it matches utm_campaign.",
  },
  {
    term: "Coach referral",
    meaning:
      "Their first recorded visit came from a Summitt coach referral link.",
  },
  {
    term: "Cost per paid subscriber",
    meaning:
      "Ad spend in this period divided by people from paid ads who became paying members in this period. The spend and the new paying members may not be from the same signup week. Someone can click an ad this week and pay next week.",
  },
  {
    term: "Cost per trial",
    meaning:
      "Ad spend in this period divided by free trials that started from paid ads in this period. Uses trial start date, not later conversion. People are counted once.",
  },
  {
    term: "Direct",
    meaning:
      "We recorded a first visit with no ad click, no social or Google clue, and no other website. This is not the same as Unknown.",
  },
  {
    term: "Ended (Stripe)",
    meaning:
      "Paying Stripe members whose access fully ended from Monday through now. Scheduled cancel at period end is not an end until access actually stops. Apple is not included.",
  },
  {
    term: "Finished trial without becoming paid",
    meaning:
      "The 7-day Stripe trial ended and they never became a paying member. They did not cancel in the middle.",
  },
  {
    term: "First landing page",
    meaning:
      "Not tracked reliably yet. We record marketing source, campaign and post, but we do not currently save one canonical first landing page per person. Do not use page-view history as a substitute.",
  },
  {
    term: "First meaningful reply",
    meaning:
      "A person in the selected trial cohort who sent at least one normal SMS reply after completing setup. STOP, HELP, unsubscribe, and other compliance-only messages do not count. This is different from Answered first morning check in 24 hours: this reply can happen any time after setup and does not require a morning check.",
  },
  {
    term: "First touch",
    meaning:
      "The first visit we recorded for that person. Later clicks do not replace it. If we never saved a first visit, this is Unknown.",
  },
  {
    term: "Free-trial button clicks",
    meaning:
      "How many times someone clicked Start Free Trial. Also shown as Start Free Trial clicks. This is clicks, not people, and not a checkout.",
  },
  {
    term: "Clerk-first checkout",
    meaning:
      "A Checkout Session created after a Clerk account already existed. These sessions have no stripe_first marker. They stay in the checkout total and are not called Stripe-first.",
  },
  {
    term: "Free trials started",
    meaning: "Stripe 7-day free weeks that began during the selected dates. Apple has no free trial.",
  },
  {
    term: "Free week ends in the next 7 days",
    meaning:
      "Stripe trials scheduled to finish today or during the next six Eastern calendar days. Only currently running free weeks. Apple has no free trial.",
  },
  {
    term: "Free week ends today",
    meaning:
      "A Stripe trial whose 7-day trial finishes today. It does not mean the person cancelled. Apple has no free trial.",
  },
  {
    term: "Google",
    meaning:
      "The source filter includes Google ads and Google search. Rows themselves show Google ads or Google search.",
  },
  {
    term: "Google ads",
    meaning: "Their first recorded visit came from a paid Google ad.",
  },
  {
    term: "Google search",
    meaning:
      "Their first recorded visit came from Google, but not as a paid Google ad.",
  },
  {
    term: "Goal completed",
    meaning:
      "A person in the selected trial cohort who successfully saved the goal created during onboarding. Later goal changes do not count again.",
  },
  {
    term: "Identity completed",
    meaning:
      "A person in the selected trial cohort who successfully saved their first onboarding identity. Later identity edits do not count again.",
  },
  {
    term: "Meta ads",
    meaning:
      "Paid Facebook or Instagram ads (and related Meta ads). We do not guess Instagram versus Facebook from an ad click id alone.",
  },
  {
    term: "Monthly recurring revenue equivalent",
    meaning:
      "Stripe list price before coupons, with a yearly plan divided by 12. This is not cash collected and it is not recurring revenue after discounts. Apple is not included. Also shown as Monthly value of current Stripe members.",
  },
  {
    term: "Monthly value of current Stripe members",
    meaning:
      "Stripe list price before coupons. A yearly plan is divided by 12. Coupons are not subtracted, so this is not net recurring revenue. It is not cash collected. Apple is not included.",
  },
  {
    term: "Net new paid subscribers needed per week",
    meaning:
      "The approximate number of additional paying members we need each remaining calendar week to reach the goal by its deadline. Uses the current whole-company Paying Members count.",
  },
  {
    term: "New paid (Stripe)",
    meaning:
      "People who became paying Stripe members from Monday through now. Free trials that have not become paid are not counted. Apple is not included.",
  },
  {
    term: "Not available",
    meaning: "The system could not calculate this number reliably. Do not treat it as zero.",
  },
  {
    term: "On a free week right now",
    meaning:
      "A person whose 7-day Stripe trial is still running. Apple currently has no free trial. Also called Active free trial.",
  },
  {
    term: "Organic social",
    meaning:
      "They came from Instagram, Facebook, TikTok, X, or similar, without a paid-ad marker. When we know the app, First touch shows that name instead.",
  },
  {
    term: "Paid membership ended",
    meaning:
      "Paid Stripe access fully ended. A future cancellation request does not count until access actually stops.",
  },
  {
    term: "Paid subscriber churn",
    meaning:
      "Of Stripe members who were already paying at the start of the period, the share whose paid access fully ended. Apple is not included. All time is — because there is no starting point.",
  },
  {
    term: "Payment failed",
    meaning:
      "A billing attempt failed during the selected period. This is not the same as currently past due. Includes Stripe payment failures and Apple failed renewals when available.",
  },
  {
    term: "Paying members",
    meaning: "See Active paid subscribers.",
  },
  {
    term: "Platform",
    meaning: "See First touch. Source and platform are combined into one First touch label.",
  },
  {
    term: "Post / ad",
    meaning:
      "The bio, story, reel, or ad name on the tracking link (utm_content). A dash means none was stored.",
  },
  {
    term: "Post / Link",
    meaning: "See Post / ad.",
  },
  {
    term: "Reactivated subscriber",
    meaning:
      "A later Stripe invoice with amount greater than zero arrived after a paid subscription fully ended. A renewal on an open subscription is not this. Past due is not an ending.",
  },
  {
    term: "Recent activity",
    meaning:
      "The newest 25 Stripe membership events we can identify. Trial, paid, cancellation, and ended events are whole-company. Payment-failed events come from invoices already loaded for the selected dates. Apple events are not included yet.",
  },
  {
    term: "Recent activity limitation",
    meaning:
      "Payment-failed history in Recent activity is limited to the invoice period currently loaded. Trial, paid, cancellation, and ended events are whole-company. Apple is not included yet.",
  },
  {
    term: "Referral",
    meaning:
      "The source filter includes Coach referral links and other websites. Rows themselves show Coach referral or Website referral.",
  },
  {
    term: "Road to 2,500",
    meaning:
      "Whole-company paying members compared with the goal of 2,500 by December 31, 2027. Apple paying members are included. Date and source filters do not change this.",
  },
  {
    term: "Road to 500",
    meaning:
      "Whole-company paying members compared with the goal of 500 by December 31, 2026. Apple paying members are included. Date and source filters do not change this.",
  },
  {
    term: "Revenue collected",
    meaning:
      "Successful Stripe payments collected during the selected dates. Apple payments are not included. Refunds later are not subtracted. Also shown as Stripe cash collected.",
  },
  {
    term: "Setup completed",
    meaning:
      "A person in the selected trial cohort who successfully finished the onboarding setup flow. This is based on the product’s durable setup-completion timestamp.",
  },
  {
    term: "Spend not entered",
    meaning: "No Meta or Google ad spend has been saved for this view. Type it in Add Ad Spend.",
  },
  {
    term: "Started a free week",
    meaning: "A Stripe 7-day trial began. Apple has no free trial.",
  },
  {
    term: "Started a free week today",
    meaning:
      "A Stripe trial whose free week began today in Eastern Time. Apple has no free trial.",
  },
  {
    term: "Stripe Checkout sessions created",
    meaning:
      "Distinct Stripe Checkout Session ids recorded as checkout_opened in the selected dates. A repeated delivery of the same session counts once. Creating a session is not a free trial. The owner canary is excluded. Sessions marked stripe_first are the public signup flow. Sessions without that marker are Clerk-first.",
  },
  {
    term: "Stripe-first checkout",
    meaning:
      "A public Checkout Session whose stored funnel is stripe_first. The customer does not create a Clerk account before checkout. This began for public signup in October 2026. Older activity is not relabeled.",
  },
  {
    term: "Stripe cash collected",
    meaning: "See Revenue collected.",
  },
  {
    term: "Stripe net this week",
    meaning:
      "New paid Stripe members minus ended Stripe members from Monday through now. Apple is not included in this weekly number. Apple is still included in Paying members and both growth goals.",
  },
  {
    term: "Subscription fully ended",
    meaning:
      "A paying member’s access fully ended during the selected dates. Stripe, plus Apple expirations when we have them.",
  },
  {
    term: "Trial onboarding funnel",
    meaning:
      "Counts distinct people whose Stripe free trial started during the selected dates, then shows how far that same group has gotten through onboarding so far. The selected dates decide who enters, based on trial start. Identity, goal, setup, and first reply can happen after the selected dates and still count. This is people, not Stripe subscriptions. The source filter uses the same first-touch attribution as the rest of this dashboard. Apple is not included because Apple has no free trial. 0 means we counted none. — means that stage could not be calculated.",
  },
  {
    term: "Trial started",
    meaning:
      "In the Trial onboarding funnel, this is distinct people with a Stripe trial start in the selected period. If one person has more than one trial subscription, they count once here. This can differ from Free trials started elsewhere on this page, which counts trial subscriptions.",
  },
  {
    term: "Trial-to-paid conversion",
    meaning:
      "Of Stripe free trials whose 7-day trial ended during this period, the share that became paid. Trials still running are not included.",
  },
  {
    term: "Unique website visitors",
    meaning:
      "Distinct website visitors we counted, not named people. Only after marketing tracking started.",
  },
  {
    term: "Unknown",
    meaning:
      "We never saved a first visit for this person. This is not Direct.",
  },
  {
    term: "Website referral",
    meaning:
      "Their first recorded visit came from another website. The host is shown when we have it.",
  },
];

function HomepageVideoSection({
  report,
}: {
  report: SubscriberGrowthDashboardData["homepageVideo"];
}) {
  const playback = [
    ["Reached", report.reached, "Browsers whose video shell was half in view."],
    ["Started", report.started, "Those who pressed play on that same video."],
    ["Start rate", report.startRate, "Started divided by reached."],
    ["Watched 50%", report.watched50, "Those who actually played at least half."],
    ["50% rate", report.watched50Rate, "Watched 50% divided by reached."],
    ["Completed", report.completed, "Ended after playing at least 90%."],
    ["Completion rate", report.completionRate, "Completed divided by reached."],
  ] as const;
  const after = [
    ["Video CTA after 50%", report.videoCtaAfter50, "Clicked the button under the video at or after the halfway point."],
    ["Video CTA rate", report.videoCtaRate, "Video CTA divided by watched 50%."],
    ["Any CTA after 50%", report.anyCtaAfter50, "Any trial button at or after halfway. A click before halfway does not count."],
    ["Any CTA rate", report.anyCtaRate, "Any CTA divided by watched 50%."],
    ["Stripe trials after 50%", report.stripeTrialsAfter50, "Distinct Stripe trials linked to that browser, starting at or after halfway. Apple is not included."],
    ["Trial rate", report.trialRate, "Stripe trials after 50% divided by watched 50%."],
    ["Stripe paid after 50%", report.stripePaidAfter50, "Distinct Stripe paid starts at or after halfway. Apple is not included."],
    ["Paid rate", report.paidRate, "Stripe paid after 50% divided by watched 50%."],
  ] as const;

  function metricValue(label: string, value: number | null) {
    return label.endsWith("rate") || label.endsWith("Rate") || label.includes(" rate")
      ? formatUnknownablePercent(value)
      : formatUnknownableCount(value);
  }

  return (
    <section>
      <p className="mb-1.5 text-sm font-semibold text-gray-900">Homepage Video</p>
      <p className="mb-1.5 text-[10px] leading-snug text-gray-500">
        Reached is the entry group for the selected dates and source. Starts,
        halfway watches, finishes, button clicks, Stripe trials, and Stripe
        payments can happen after that date range and still count. Rates stay{" "}
        {UNKNOWN_METRIC} when the denominator is zero or the data is incomplete.
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {playback.map(([label, value, scope]) => (
          <MetricCard
            key={label}
            label={label}
            value={metricValue(label, value)}
            scope={scope}
          />
        ))}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {after.map(([label, value, scope]) => (
          <MetricCard
            key={label}
            label={label}
            value={metricValue(label, value)}
            scope={scope}
          />
        ))}
      </div>
    </section>
  );
}

export default function SubscriberGrowthDashboard({
  data,
  metaInsights,
  adLab,
  liveCheckOpen = false,
}: {
  data: SubscriberGrowthDashboardData;
  metaInsights?: ReactNode;
  adLab?: ReactNode;
  liveCheckOpen?: boolean;
}) {
  const { snapshot, range, source } = data;
  const spendStatus = adSpendDisplayStatus({
    queryComplete: data.adSpendQueryComplete,
    entryCount: data.adSpendEntries.length,
  });
  const spendValue = formatAdvertisingSpendDisplay(
    snapshot.period.advertisingSpend,
    spendStatus
  );
  const costPerPaidValue = formatCostPerPaidDisplay(
    snapshot.period.costPerPaid,
    spendStatus
  );
  const costPerPaidNote =
    spendStatus === "empty"
      ? "Enter ad spend below to calculate."
      : spendStatus === "unavailable"
        ? "We could not load ad spend, so this cost is not available."
        : undefined;
  const costPerPaidScope =
    "Ad spend in this period ÷ people from paid ads who became paying members in this period.";
  const costPerPaidCaveat =
    "The spend and the new paying members may not be from the same signup week. Someone can click an ad this week and pay next week.";
  const costPerTrialValue = formatCostPerTrialDisplay({
    cents: snapshot.period.costPerTrial,
    spendStatus,
    paidAdTrialsStarted: snapshot.period.paidAdTrialsStarted,
  });
  const costPerTrialNote =
    spendStatus === "unavailable"
      ? "Ad spend could not be loaded."
      : spendStatus === "empty"
        ? "Enter ad spend to calculate."
        : snapshot.period.paidAdTrialsStarted == null
          ? "Paid-ad trial starts could not be calculated."
          : snapshot.period.paidAdTrialsStarted === 0
            ? "No paid-ad trials started in this period."
            : undefined;

  const roadTo500 = computeGrowthGoal({
    current: snapshot.asOfNow.activePaid,
    target: ROAD_TO_500_TARGET,
    todayDateKey: data.todayDateKey,
    deadlineDateKey: ROAD_TO_500_DEADLINE_DATE_KEY,
  });
  const roadTo2500 = computeGrowthGoal({
    current: snapshot.asOfNow.activePaid,
    target: ROAD_TO_2500_TARGET,
    todayDateKey: data.todayDateKey,
    deadlineDateKey: ROAD_TO_2500_DEADLINE_DATE_KEY,
  });

  const funnel: Array<{
    label: string;
    count: string;
    note: string;
    conversionLead?: string;
    conversion?: string;
  }> = [
    {
      label: "Unique website visitors",
      count: formatUnknownableCount(snapshot.period.uniqueVisitors),
      note: "Distinct browsers with a page view in the selected dates.",
    },
    {
      label: "Start Free Trial clicks",
      count: formatUnknownableCount(snapshot.period.freeTrialButtonClicks),
      note: "Clicks divided by visitors. One person can click more than once. A click is not a checkout.",
    },
    {
      label: "Stripe Checkout sessions created",
      count: formatUnknownableCount(snapshot.period.checkoutSessionsCreated),
      note: "Distinct Checkout Session ids divided by clicks. A session is not a free trial.",
    },
    {
      label: "Free trials started",
      count: formatUnknownableCount(snapshot.period.freeTrialsStarted),
      note: "Trial subscriptions divided by checkout sessions. Monthly and annual both count. A Clerk account alone is not a trial.",
    },
    {
      label: "Trials converted to paid",
      count: formatUnknownableCount(snapshot.period.trialsConvertedToPaid),
      conversionLead: "of finished trials",
      conversion: formatUnknownablePercent(snapshot.period.trialToPaidRate),
      note: "Paying conversions divided by Stripe trials whose free week ended in this period. Not divided by trials that started in the period, and not by checkout sessions.",
    },
  ];

  const mixLabel =
    snapshot.asOfNow.monthlyShare == null || snapshot.asOfNow.annualShare == null
      ? UNKNOWN_METRIC
      : `${formatUnknownablePercent(snapshot.asOfNow.monthlyShare)} monthly / ${formatUnknownablePercent(snapshot.asOfNow.annualShare)} annual`;

  const trackingNote =
    snapshot.notes.trackingFromNote ??
    (snapshot.notes.instrumentationStartLabel
      ? `Traffic & attribution data available from ${snapshot.notes.instrumentationStartLabel}.`
      : "Attribution tracking has not started yet.");

  return (
    <div data-admin-wide className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Subscriber Growth Dashboard
          </h1>
          <p className="text-[11px] text-gray-500">As of {data.asOfNowLabel}</p>
          <div className="mt-2 text-[11px] text-gray-600">
            <p className="font-medium text-gray-700">How this page works</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>&quot;Right now&quot; numbers show the whole company.</li>
              <li>
                Growth goals, This week on Stripe, and Current free trials ignore
                date and source filters.
              </li>
              <li>Date and source filters change the historical reports below.</li>
              <li>
                {snapshot.notes.instrumentationStartLabel
                  ? `Marketing source tracking is only available from ${snapshot.notes.instrumentationStartLabel}.`
                  : "Marketing source tracking has not started yet."}
              </li>
            </ul>
          </div>
          <p className="mt-1 text-[11px] text-gray-500">{trackingNote}</p>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-1">
            {DATE_RANGE_OPTIONS.map((option) => {
              const active = option.id === range;
              return (
                <Link
                  key={option.id}
                  href={sourceHref(option.id, source)}
                  className={`rounded-md border px-2.5 py-1 text-xs ${
                    active
                      ? "border-gray-700 bg-gray-700 text-white"
                      : "border-gray-200 bg-white text-gray-700 hover:border-gray-400"
                  }`}
                >
                  {option.label}
                </Link>
              );
            })}
          </div>
          <p className="text-[10px] text-gray-500">Last 7 days includes today.</p>
          <div className="flex flex-wrap gap-1">
            {SOURCE_OPTIONS.map((option) => {
              const active = option.id === source;
              return (
                <Link
                  key={option.id}
                  href={sourceHref(range, option.id)}
                  className={`rounded-md border px-2.5 py-1 text-xs ${
                    active
                      ? "border-gray-700 bg-gray-700 text-white"
                      : "border-gray-200 bg-white text-gray-700 hover:border-gray-400"
                  }`}
                >
                  {option.label}
                </Link>
              );
            })}
          </div>
          <p className="text-[10px] text-gray-500">
            Google includes Google ads and Google search. Referral includes Coach links and other websites.
          </p>
          <p className="text-[10px] text-gray-600">
            These filters change the historical reports below. They do not
            change Company right now, growth goals, This week on Stripe, or
            Current free trials.
          </p>
        </div>
      </div>

      {data.warnings.length > 0 ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-950">
          {data.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      ) : null}

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          Company right now
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Whole company. Filters do not change these numbers.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="Paying members"
            value={formatMaybeAvailableCount(
              snapshot.asOfNow.activePaid,
              snapshot.asOfNow.activePaid != null
            )}
            scope="Right now · Stripe + Apple · free trials not included"
            alsoCalled="Also called: Active paid subscribers"
          />
        </div>
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">This period</h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Uses the date and source you selected above.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="Trial-to-paid conversion rate"
            value={formatUnknownablePercent(snapshot.period.trialToPaidRate)}
            scope="Of free trials whose 7-day trial ended during this period, this percentage became paid. Stripe only. Trials still running are not included."
          />
          <MetricCard
            label="Paid subscriber churn rate"
            value={formatUnknownablePercent(snapshot.period.paidChurnRate)}
            scope="Of Stripe members who were already paying at the start of this period, this percentage fully lost access during the period. Apple is not included."
          />
          <MetricCard
            label="Cost per paid subscriber"
            value={costPerPaidValue}
            scope={costPerPaidScope}
            note={[costPerPaidNote, costPerPaidCaveat].filter(Boolean).join(" ")}
          />
        </div>
      </section>

      <section>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <GrowthGoalCard
            title="Road to 500"
            subtitle="500 paying members by December 31, 2026."
            target={ROAD_TO_500_TARGET}
            goal={roadTo500}
          />
          <GrowthGoalCard
            title="Road to 2,500"
            subtitle="2,500 paying members by December 31, 2027."
            target={ROAD_TO_2500_TARGET}
            goal={roadTo2500}
          />
        </div>
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          This week on Stripe
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Monday through today · Eastern Time. Apple is not included in this
          weekly change because we cannot reliably reconstruct past Apple
          membership.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <MetricCard
            label="New paid (Stripe)"
            value={formatMaybeAvailableCount(
              data.stripeWeek.newPaid,
              data.stripeWeek.newPaid != null
            )}
            scope="Became paying Stripe members from Monday through now"
          />
          <MetricCard
            label="Ended (Stripe)"
            value={formatMaybeAvailableCount(
              data.stripeWeek.ended,
              data.stripeWeek.ended != null
            )}
            scope="Paid Stripe access fully ended from Monday through now"
          />
          <MetricCard
            label="Stripe net this week"
            value={formatSignedNet(data.stripeWeek.net)}
            scope="New paid minus ended. Stripe only."
          />
        </div>
        <p className="mt-1.5 text-[10px] leading-snug text-gray-500">
          Apple paying members are included in the total Paying Members count
          and both growth goals. They are not included in this week&apos;s
          plus/minus because historical Apple membership cannot currently be
          reconstructed reliably.
        </p>
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          Current free trials
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Stripe free weeks happening now. Apple has no free trial. Filters do
          not change these numbers.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="On a free week right now"
            value={formatMaybeAvailableCount(
              data.currentFreeTrials.onFreeWeekNow,
              data.currentFreeTrials.onFreeWeekNow != null
            )}
            scope="Their 7-day Stripe trial is still running."
          />
          <MetricCard
            label="Started a free week today"
            value={formatMaybeAvailableCount(
              data.currentFreeTrials.startedToday,
              data.currentFreeTrials.startedToday != null
            )}
            scope="Their Stripe free trial started today, Eastern Time."
          />
          <MetricCard
            label="Free week ends today"
            value={formatMaybeAvailableCount(
              data.currentFreeTrials.endsToday,
              data.currentFreeTrials.endsToday != null
            )}
            scope="Their 7-day trial finishes today. This does not mean they cancelled today."
          />
          <MetricCard
            label="Free week ends in the next 7 days"
            value={formatMaybeAvailableCount(
              data.currentFreeTrials.endsNext7Days,
              data.currentFreeTrials.endsNext7Days != null
            )}
            scope="Includes today through the next 6 Eastern days."
          />
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold text-gray-900">
          From website visit to paid member
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Selected period. Public signup is Stripe-first as of October 2026:
          website, Start Free Trial, Stripe Checkout, then Coach Pat onboarding.
          Checkout sessions marked stripe_first:{" "}
          {formatUnknownableCount(snapshot.period.stripeFirstCheckoutSessions)}.
          Older Clerk-first checkout sessions:{" "}
          {formatUnknownableCount(snapshot.period.clerkFirstCheckoutSessions)}.
          Stripe-first trials started:{" "}
          {formatUnknownableCount(snapshot.period.stripeFirstTrialsStarted)}.
          Older sessions are not relabeled. The owner canary is excluded. A
          session with no stored source stays in the checkout total and is not
          assigned to a channel.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {funnel.map((step, index) => (
            <FunnelStep
              key={step.label}
              step={index + 1}
              label={step.label}
              count={step.count}
              note={step.note}
              conversionLead={step.conversionLead}
              conversion={
                step.conversion ??
                (index === 0
                  ? "—"
                  : formatUnknownablePercent(
                      snapshot.period.funnelConversions[index - 1] ?? null
                    ))
              }
            />
          ))}
        </div>
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <MetricCard
            label="Account creation"
            value={formatUnknownableCount(snapshot.period.accountsCreated)}
            scope="Selected period · Clerk accounts"
            note="This is account creation, not a subscription step. A Stripe-first customer may get a Clerk account after checkout. That account is not a free trial by itself."
          />
          <MetricCard
            label="Answered first morning check in 24 hours"
            value={formatMaybeAvailableCount(
              snapshot.period.activatedWithin24h,
              data.activationQueryComplete
            )}
            scope="Selected period · trial start cohort"
            alsoCalled="Also called: Activated within 24 hours"
            note="They finished onboarding, set a current goal, received Coach Pat's morning check, and replied — all within 24 hours of starting the trial. This is a strict test. A member can be engaged and still not meet it."
          />
        </div>
      </section>

      <HomepageVideoSection report={data.homepageVideo} />

      <section>
        <p className="mb-1.5 text-sm font-semibold text-gray-900">
          First visit cohort
        </p>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Each row is the browsers whose first tracked page view fell in that
          Eastern Time window. Trial clicks, checkout sessions, account
          creation, free trials, and finished onboarding still count if they
          happen after that window, so Today is still in progress. A visitor is
          a browser cookie, not a guaranteed unique person. Account creation is
          not a free trial. A checkout session is not a free trial.
        </p>
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                <th className="px-2 py-1.5 font-medium">Cohort</th>
                <th className="px-2 py-1.5 font-medium">Visitors</th>
                <th className="px-2 py-1.5 font-medium">Clicked trial</th>
                <th className="px-2 py-1.5 font-medium">Checkout started</th>
                <th className="px-2 py-1.5 font-medium">Account created</th>
                <th className="px-2 py-1.5 font-medium">Started free trial</th>
                <th className="px-2 py-1.5 font-medium">Finished onboarding</th>
              </tr>
            </thead>
            <tbody>
              {data.visitorCohortTable.rows.map((row) => (
                <tr key={row.span} className="border-t border-gray-100 text-gray-800">
                  <td className="px-2 py-2 font-medium text-gray-900">{row.label}</td>
                  <td className="px-2 py-2 tabular-nums">
                    {formatUnknownableCount(row.visitors)}
                  </td>
                  <td className="px-2 py-2">
                    <CohortStage cell={row.clickedTrial} />
                  </td>
                  <td className="px-2 py-2">
                    <CohortStage cell={row.startedCheckout} />
                  </td>
                  <td className="px-2 py-2">
                    <CohortStage cell={row.createdAccount} />
                  </td>
                  <td className="px-2 py-2">
                    <CohortStage cell={row.startedFreeTrial} />
                  </td>
                  <td className="px-2 py-2">
                    <CohortStage cell={row.finishedOnboarding} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold text-gray-900">
          Trial onboarding funnel
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          People whose Stripe free trial started in the selected period. Shows
          how far that same group has gotten so far. Apple is not included. A
          trial that started today may still be completing setup.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {[
            {
              label: "Trial started",
              count: formatUnknownableCount(data.trialOnboardingFunnel.trialStarted),
            },
            {
              label: "Identity completed",
              count: formatUnknownableCount(
                data.trialOnboardingFunnel.identityCompleted
              ),
            },
            {
              label: "Goal completed",
              count: formatUnknownableCount(data.trialOnboardingFunnel.goalCompleted),
            },
            {
              label: "Setup completed",
              count: formatUnknownableCount(
                data.trialOnboardingFunnel.setupCompleted
              ),
            },
            {
              label: "First meaningful reply",
              count: formatUnknownableCount(
                data.trialOnboardingFunnel.firstMeaningfulReply
              ),
            },
          ].map((step, index) => (
            <FunnelStep
              key={step.label}
              step={index + 1}
              label={step.label}
              count={step.count}
              conversion={
                index === 0
                  ? "—"
                  : formatUnknownablePercent(
                      data.trialOnboardingFunnel.conversions[index - 1] ?? null
                    )
              }
            />
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold text-gray-900">
          Subscribers &amp; retention
        </h2>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <StatCell
            label="Active monthly subscribers"
            value={formatUnknownableCount(snapshot.asOfNow.activeMonthly)}
            scope="As of now · Stripe monthly + Apple monthly"
          />
          <StatCell
            label="Active annual subscribers"
            value={formatUnknownableCount(snapshot.asOfNow.activeAnnual)}
            scope="As of now · Stripe annual; Apple has no annual SKU"
          />
          <StatCell
            label="Monthly versus annual"
            value={mixLabel}
            scope="As of now · among known paid plans"
          />
          <StatCell
            label="Cancelled during the free trial"
            value={formatUnknownableCount(snapshot.period.cancelledDuringTrial)}
            scope="Selected period · Stripe"
          />
          <StatCell
            label="Finished the trial without becoming paid"
            value={formatUnknownableCount(snapshot.period.finishedTrialWithoutPaid)}
            scope="Selected period · Stripe mature trials with a terminal unpaid result"
          />
          <StatCell
            label="Trials with an unresolved payment"
            value={formatUnknownableCount(snapshot.period.unresolvedTrialPayments)}
            scope="Selected period · Stripe"
            note="The trial ended and there is no paid invoice and no terminal unpaid status. This is not a conversion failure."
          />
          <StatCell
            label="Payment failed"
            value={formatUnknownableCount(snapshot.period.paymentFailed)}
            scope={`Selected period · ${snapshot.notes.paymentFailedScope}`}
            note="A billing attempt failed during the selected period. This is not the same as 'currently past due.' Includes Stripe payment failures and Apple failed renewals when available."
          />
          <StatCell
            label="Paid cancellation requested but access is still active"
            value={formatUnknownableCount(
              snapshot.asOfNow.appleCancelRequestedStillActive
            )}
            scope="As of now · Apple only"
            note={snapshot.notes.appleCancelRequestedNote}
          />
          <StatCell
            label="Paid subscription fully ended"
            value={formatUnknownableCount(snapshot.period.paidFullyEnded)}
            scope={`Selected period · ${snapshot.notes.paidEndedScope}`}
          />
          <StatCell
            label="First-ever paying customers"
            value={formatUnknownableCount(snapshot.period.firstEverPayingCustomers)}
            scope="Selected period · Stripe paid invoices"
            note="Identities whose first amount-greater-than-zero invoice is in this range. Direct paid and trial-to-paid by payment date are the two parts. This is not the finished-trial rate above. Apple is not included."
          />
          <StatCell
            label="Direct paid, no trial"
            value={formatUnknownableCount(snapshot.period.directPaidCustomers)}
            scope="Selected period · Stripe only"
          />
          <StatCell
            label="Trial-to-paid by payment date"
            value={formatUnknownableCount(snapshot.period.trialConvertedByPayment)}
            scope="Selected period · Stripe only"
            note="Part of first-ever paying customers. Dated by the paid invoice, not by trial end."
          />
          <StatCell
            label="Reactivated subscriber"
            value={formatUnknownableCount(snapshot.period.reactivated)}
            scope="Selected period · Stripe only"
            note="A later paid invoice after a paid subscription fully ended. A renewal on an open subscription is not this. Past due is not an ending."
          />
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold text-gray-900">Money</h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          These two numbers are different on purpose: one is actual Stripe cash
          collected during the period; the other is Stripe list price before coupons.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <StatCell
            label="Stripe cash collected"
            value={formatUnknownableUsdFromCents(snapshot.period.stripeRevenueCents)}
            scope="Successful Stripe payments collected during the selected dates. Apple payments are not included. Refunds later are not subtracted."
            note="Also called: Revenue collected"
          />
          <StatCell
            label="Monthly value of current Stripe members"
            value={formatUnknownableUsdFromCents(snapshot.asOfNow.stripeMrrCents)}
            scope="Stripe list price before coupons. Annual plans are divided by 12. This is not cash collected and not recurring revenue after discounts. Apple is not included."
            note="List price. Coupons are not subtracted."
          />
        </div>
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">Advertising</h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Spend is typed in by hand. Meta Ads Manager and Google Ads are the
          source of truth.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <StatCell
            label="Advertising spend"
            value={spendValue}
            scope="Selected period · Meta ads + Google"
            note={
              spendStatus === "empty"
                ? "Add Meta or Google spend below to calculate advertising costs."
                : spendStatus === "unavailable"
                  ? "Ad spend could not be loaded."
                  : undefined
            }
          />
          <StatCell
            label="New paid subscribers attributed to advertising"
            value={formatUnknownableCount(snapshot.period.newPaidAttributedToAds)}
            scope="Selected period · first-touch paid only"
          />
          <StatCell
            label="Cost per trial"
            value={costPerTrialValue}
            scope="Ad spend in this period ÷ free trials that started from paid ads in this period."
            note={costPerTrialNote}
          />
          <StatCell
            label="Cost per paid subscriber"
            value={costPerPaidValue}
            scope={costPerPaidScope}
            note={[costPerPaidNote, costPerPaidCaveat].filter(Boolean).join(" ")}
          />
        </div>
        <div className="mt-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-700">
          <p className="font-medium text-gray-800">Same dates, two different numbers</p>
          <p className="mt-0.5 break-words">
            Stripe cash collected:{" "}
            {formatUnknownableUsdFromCents(snapshot.period.stripeRevenueCents)}
            {" · "}
            Advertising spend: {spendValue}
          </p>
          <p className="mt-1 text-[10px] text-gray-500">
            Shown together for the same selected dates. This is not profit or
            ROAS. Stripe cash includes customers from all sources.
          </p>
        </div>
        <div className="mt-2">
          <SubscriberGrowthAdSpend entries={data.adSpendEntries} />
        </div>
        {adLab}
        {metaInsights ? (
          adLab ? (
            <details
              open={liveCheckOpen}
              className="mt-3 rounded-lg border border-gray-200 bg-white px-3 py-2"
            >
              <summary className="cursor-pointer text-[11px] font-medium text-gray-800">
                Live Meta check
              </summary>
              <p className="mt-1 text-[10px] text-gray-500">
                Direct read for the selected dates. Compare it with the stored
                import above. It does not change the hand-entered spend.
              </p>
              {metaInsights}
            </details>
          ) : (
            metaInsights
          )
        ) : null}
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          Where new members come from
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Each row shows the first visit we recorded for that person, then
          Start Free Trial clicks, Checkout Sessions stored with that source,
          account creation, free trials, and paying members. A checkout with no
          stored source is not placed on a row. Later clicks do not replace the
          first visit. Uses the selected date and source filters. Marketing
          attribution is only available from the tracking start date shown
          above.
        </p>
        <p className="mb-1.5 text-[10px] text-gray-500">
          First landing page is not tracked reliably yet. We record marketing
          source, campaign and post, but we do not currently save one canonical
          first landing page per person. Do not use page-view history as a
          substitute.
        </p>
        {snapshot.notes.sourceTrackingUnavailable ? (
          <>
            <div className="hidden overflow-hidden rounded-lg border border-gray-200 bg-white md:block">
              <table className="w-full table-fixed text-left text-[11px]">
                <thead className="bg-gray-50 text-gray-500">
                  <tr>
                    {TRAFFIC_TABLE_HEADINGS.map((heading) => (
                      <th key={heading} className="px-2 py-1.5 font-medium">
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr className="text-gray-700">
                    <td className="px-2 py-2" colSpan={TRAFFIC_TABLE_COLSPAN}>
                      Attribution tracking has not started yet. {UNKNOWN_METRIC}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-600 md:hidden">
              <p className="font-medium text-gray-800">
                Attribution tracking has not started yet.
              </p>
            </div>
          </>
        ) : (
          <>
            <div className="hidden overflow-x-auto rounded-lg border border-gray-200 bg-white md:block">
              <table className="min-w-[960px] w-full text-left text-[11px]">
                <thead className="bg-gray-50 text-gray-500">
                  <tr>
                    {TRAFFIC_TABLE_HEADINGS.map((heading) => (
                      <th key={heading} className="px-2 py-1.5 font-medium">
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {snapshot.trafficRows.length === 0 ? (
                    <tr className="text-gray-700">
                      <td className="px-2 py-2" colSpan={TRAFFIC_TABLE_COLSPAN}>
                        No measured traffic in this range.
                      </td>
                    </tr>
                  ) : (
                    snapshot.trafficRows.map((row) => (
                      <tr
                        key={trafficRowKey(row)}
                        className="border-t border-gray-100 text-gray-800"
                      >
                        <td className="max-w-[11rem] break-words px-2 py-1.5">
                          {row.firstTouchLabel}
                        </td>
                        <td className="px-2 py-1.5">{row.utmCampaign || UNKNOWN_METRIC}</td>
                        <td className="px-2 py-1.5">{row.utmContent || UNKNOWN_METRIC}</td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.visitors)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.trialClicks)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.checkoutSessions)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.accounts)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.trialsStarted)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.activated)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatUnknownableCount(row.paidConversions)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatTrafficSpendDisplay(row.advertisingSpendCents, spendStatus)}
                        </td>
                        <td className="px-2 py-1.5 tabular-nums">
                          {formatTrafficCostDisplay(
                            row.advertisingSpendCents,
                            row.costPerPaidCents,
                            spendStatus
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 md:hidden">
              {snapshot.trafficRows.length === 0 ? (
                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-600">
                  No measured traffic in this range.
                </div>
              ) : (
                snapshot.trafficRows.map((row) => {
                  return (
                    <div
                      key={trafficRowKey(row)}
                      className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px]"
                    >
                      <div className="break-words font-medium text-gray-900">
                        {row.firstTouchLabel}
                      </div>
                      <div className="text-gray-700">
                        {row.utmContent || UNKNOWN_METRIC}
                      </div>
                      <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5">
                        <div>
                          <dt className="text-gray-500">Visitors</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.visitors)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Trial clicks</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.trialClicks)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Checkout started</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.checkoutSessions)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Accounts created</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.accounts)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Trials</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.trialsStarted)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Answered morning check</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.activated)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-gray-500">Paid</dt>
                          <dd className="tabular-nums">
                            {formatUnknownableCount(row.paidConversions)}
                          </dd>
                        </div>
                      </dl>
                      <p className="mt-1 break-words text-gray-500">
                        Campaign: {row.utmCampaign || UNKNOWN_METRIC}
                      </p>
                      <p className="text-gray-500">
                        Spend: {formatTrafficSpendDisplay(row.advertisingSpendCents, spendStatus)}
                        {" · CPS "}
                        {formatTrafficCostDisplay(
                          row.advertisingSpendCents,
                          row.costPerPaidCents,
                          spendStatus
                        )}
                      </p>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </section>

      <section>
        <TrackingLinkBuilder />
      </section>

      <section>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          Recent activity
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          The newest Stripe membership events we can load. Trial, paid,
          cancellation and ended events are whole-company. Payment-failed
          events come from the selected invoice period. Apple is not included yet.
        </p>
        {data.recentActivity == null ? (
          <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-600">
            <p className="font-medium text-gray-800">{NOT_AVAILABLE}</p>
            <p>We could not reliably load recent membership activity.</p>
          </div>
        ) : (
          <>
            {data.recentActivityPaymentFailedIncluded ? (
              <p className="mb-1.5 text-[10px] text-gray-500">
                Payment-failed history is limited to the invoice period currently
                loaded.
              </p>
            ) : (
              <p className="mb-1.5 text-[10px] text-gray-500">
                Payment failed is not shown because invoices could not be loaded
                completely.
              </p>
            )}
            <div className="hidden overflow-hidden rounded-lg border border-gray-200 bg-white md:block">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-gray-50 text-gray-500">
                  <tr>
                    <th className="px-2 py-1.5 font-medium">When</th>
                    <th className="px-2 py-1.5 font-medium">Person</th>
                    <th className="px-2 py-1.5 font-medium">What happened</th>
                    <th className="px-2 py-1.5 font-medium">First touch</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentActivity.length === 0 ? (
                    <tr className="text-gray-700">
                      <td className="px-2 py-2" colSpan={4}>
                        No recent Stripe membership events yet.
                      </td>
                    </tr>
                  ) : (
                    data.recentActivity.map((row) => (
                      <tr
                        key={row.stableKey}
                        className="border-t border-gray-100 text-gray-800"
                      >
                        <td className="whitespace-nowrap px-2 py-1.5">
                          {formatRecentActivityWhen(
                            row.timestampUnix,
                            data.todayDateKey
                          )}
                        </td>
                        <td className="px-2 py-1.5">
                          {row.personEmail || UNKNOWN_METRIC}
                        </td>
                        <td className="px-2 py-1.5">
                          {RECENT_ACTIVITY_LABELS[row.type]}
                        </td>
                        <td className="max-w-[11rem] break-words px-2 py-1.5 text-gray-500">
                          {row.firstTouchLabel || UNKNOWN_SOURCE_LABEL}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 md:hidden">
              {data.recentActivity.length === 0 ? (
                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-600">
                  No recent Stripe membership events yet.
                </div>
              ) : (
                data.recentActivity.map((row) => (
                  <div
                    key={row.stableKey}
                    className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px]"
                  >
                    <div className="font-medium text-gray-900">
                      {formatRecentActivityWhen(
                        row.timestampUnix,
                        data.todayDateKey
                      )}
                    </div>
                    <div className="text-gray-800">
                      {row.personEmail || UNKNOWN_METRIC}
                    </div>
                    <div className="text-gray-800">
                      {RECENT_ACTIVITY_LABELS[row.type]}
                    </div>
                    <p className="break-words text-gray-500">
                      First touch: {row.firstTouchLabel || UNKNOWN_SOURCE_LABEL}
                    </p>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </section>

      <section data-latest-trials>
        <h2 className="mb-0.5 text-sm font-semibold text-gray-900">
          Latest Trials
        </h2>
        <p className="mb-1.5 text-[10px] text-gray-500">
          Last 20 people who started a free trial
        </p>
        <div className="hidden overflow-x-auto rounded-lg border border-gray-200 bg-white md:block">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {LATEST_TRIALS_HEADINGS.map((heading) => (
                  <th key={heading} className="px-2 py-1.5 font-medium">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.latestTrials.length === 0 ? (
                <tr className="text-gray-700">
                  <td className="px-2 py-2" colSpan={LATEST_TRIALS_HEADINGS.length}>
                    No trial signups found.
                  </td>
                </tr>
              ) : (
                data.latestTrials.map((row, index) => (
                  <tr
                    key={latestTrialRowKey(row, index)}
                    className="border-t border-gray-100 text-gray-800"
                  >
                    <td className="whitespace-nowrap px-2 py-1.5">
                      {formatLatestTrialSignedUp(row.trialStartUnix)}
                    </td>
                    <td className="px-2 py-1.5">
                      {row.personEmail || UNKNOWN_METRIC}
                    </td>
                    <td className="max-w-[11rem] break-words px-2 py-1.5">
                      {latestTrialFirstTouchLabel(row)}
                    </td>
                    <td className="px-2 py-1.5">
                      {row.utmCampaign || UNKNOWN_METRIC}
                    </td>
                    <td className="px-2 py-1.5">
                      {row.utmContent || UNKNOWN_METRIC}
                    </td>
                    <td className="px-2 py-1.5">
                      {activatedMark(row.activated, data.latestTrialsActivationComplete)}
                    </td>
                    <td className="px-2 py-1.5">{formatPersonFlag(row.paid)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="space-y-2 md:hidden">
          {data.latestTrials.length === 0 ? (
            <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-600">
              No trial signups found.
            </div>
          ) : (
            data.latestTrials.map((row, index) => {
              return (
                <div
                  key={latestTrialRowKey(row, index)}
                  className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px]"
                >
                  <div className="font-medium text-gray-900">
                    {formatLatestTrialSignedUp(row.trialStartUnix)}
                  </div>
                  <div className="text-gray-800">
                    {row.personEmail || UNKNOWN_METRIC}
                  </div>
                  <div className="mt-1.5 break-words text-gray-700">
                    {latestTrialFirstTouchLabel(row)}
                  </div>
                  <p className="break-words text-gray-500">
                    Campaign: {row.utmCampaign || UNKNOWN_METRIC}
                  </p>
                  <p className="break-words text-gray-500">
                    Post / ad {row.utmContent || UNKNOWN_METRIC}
                  </p>
                  <p className="mt-1 text-gray-700">
                    Answered morning check{" "}
                    {activatedMark(row.activated, data.latestTrialsActivationComplete)}
                  </p>
                  <p className="text-gray-700">Paid {formatPersonFlag(row.paid)}</p>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section>
        <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-[11px] text-gray-700">
          <h2 className="text-sm font-semibold text-gray-900">Tracking notes</h2>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-gray-600">
            <li>
              Marketing attribution is available only from the tracking start
              date
              {snapshot.notes.instrumentationStartLabel
                ? ` (${snapshot.notes.instrumentationStartLabel})`
                : ""}
              .
            </li>
            <li>
              First landing page is not tracked reliably yet. Source, campaign,
              and post are recorded; one canonical first landing page is not.
            </li>
            <li>Apple revenue and monthly value are not available.</li>
            <li>
              This week on Stripe and weekly growth pace are Stripe-only. Apple
              paying members still count in Paying members and both growth goals.
            </li>
            <li>Recent activity does not yet include Apple.</li>
            <li>Ad spend must be entered manually.</li>
            <li>
              Answered first morning check in 24 hours is a strict morning-check
              metric, not a general engagement score.
            </li>
          </ul>
        </div>
      </section>

      <section>
        <details className="rounded-lg border border-gray-200 bg-white px-3 py-2">
          <summary className="cursor-pointer text-sm font-semibold text-gray-900">
            Definitions &amp; how this dashboard works
          </summary>
          <div className="mt-2 space-y-3 text-[11px] text-gray-700">
            <div>
              <h3 className="text-xs font-semibold text-gray-900">
                How to use this page
              </h3>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                <li>
                  &quot;Company right now&quot; shows live whole-company numbers.
                </li>
                <li>
                  Growth goals, This week on Stripe, and Current free trials ignore
                  the date and source filters.
                </li>
                <li>
                  Recent activity trial, paid, cancellation, and ended events are
                  whole-company. Payment-failed events use the selected invoice
                  period.
                </li>
                <li>&quot;This period&quot; reports use the date/source filters.</li>
                <li>
                  Marketing source tracking only exists from the instrumentation
                  start date
                  {snapshot.notes.instrumentationStartLabel
                    ? ` (${snapshot.notes.instrumentationStartLabel})`
                    : ""}
                  .
                </li>
                <li>
                  Stripe and Apple do not always provide the same types of data.
                </li>
                <li>Ad spend is entered manually.</li>
                <li>
                  {UNKNOWN_METRIC} means there is no usable answer, not zero.
                </li>
                <li>
                  {NOT_AVAILABLE} means the system could not calculate the metric
                  reliably.
                </li>
                <li>
                  {SPEND_NOT_ENTERED} means ad spend has not been saved.
                </li>
                <li>No means a person did not do that thing.</li>
              </ul>
            </div>
            <div>
              <h3 className="text-xs font-semibold text-gray-900">Definitions</h3>
              <dl className="mt-1 space-y-2">
                {GLOSSARY.map((row) => (
                  <div key={row.term}>
                    <dt className="font-medium text-gray-900">{row.term}</dt>
                    <dd className="text-gray-600">{row.meaning}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </details>
      </section>
    </div>
  );
}

function latestTrialRowKey(row: LatestTrialRow, index: number): string {
  return [
    String(row.trialStartUnix),
    row.personEmail ?? "",
    row.sourceNormalized ?? "",
    row.utmContent ?? "",
    String(index),
  ].join("|");
}
