/**
 * Retention facts derived from rows the report has already loaded.
 * No database read, no new cap, and no customer-facing behavior.
 * A missing read stays unavailable. It is not written as zero.
 */

import { SURFACE_TRACKING_START_MS } from "@/lib/mobile-measurement";
import { V2_EVENT_TRACKING_START_MS } from "@/lib/retention-activity-periods";
import { JOURNEY_MEMORY_INDEX_FLOOR_MS } from "@/lib/retention-journey";
import {
  SMS_WEEKDAYS,
  defaultWeeklySchedule,
  enabledDayCount,
  parseWeeklySchedule,
  type SmsWeeklySchedule,
} from "@/lib/sms-account-schedule";
import { proactiveOwnerForSavedLocalMinute } from "@/lib/sms-proactive-schedule";
import { describeGoalCounts, type GoalCountEvent } from "@/lib/retention-goal-count";
import {
  filmInstrumentLines,
  lessonInstrumentLines,
  onboardingFrictionLines,
  operationFailureRetentionLine,
  paymentInstrumentLines,
  preferenceInstrumentLines,
  type InstrumentRead,
  type OnboardingFriction,
} from "@/lib/retention-instrument";

const DAY_MS = 86_400_000;
const SMALL_SAMPLE = 15;
const HORIZONS = [14, 30, 60, 90, 120, 180, 365, 540, 730] as const;
const WINDOW_DAYS = [7, 14, 30] as const;
const WEEKDAY_KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;

const PREFERENCE_NOTE =
  "These are current preference rows. They are not the preference on an earlier day, and they are not historical exposure. A generic updated_at is not a change history. The Morning owner is Eastern time before 10:00 or from 21:00 onward. The Evening owner is Eastern time from 10:00 through 20:59. That is not noon. The owner is the Eastern owner of the saved local minute on the report date, in the stored schedule zone, including that zone's daylight-saving rule. A missing or invalid zone stays unresolved. A pause is an application pause. It is not SMS consent and it is not provider STOP. STOP lives on the SMS identity, not on this schedule row.";

export type DerivedSectionId =
  | "cohorts"
  | "accomplishments"
  | "behaviors"
  | "cancellation"
  | "acquisition"
  | "limits";

export type DerivedFactSection = {
  id: DerivedSectionId;
  title: string;
  lines: string[];
};

export type DerivedRetentionFacts = {
  sections: DerivedFactSection[];
};

export type DerivedMembership = {
  clerkUserId: string;
  startMs: number;
  endMs: number | null;
  endKnown: boolean;
  open: boolean;
  hasLater: boolean;
  reason: string | null;
  anyOpen: boolean;
  anyUnknown: boolean;
  /** False when stored product history was removed or the product read stopped. */
  activityEligible: boolean;
};

export type DerivedHit = {
  clerkUserId: string;
  atMs: number;
  signal: string;
  commitmentId?: string | null;
};

export type DerivedTrial = {
  clerkUserId: string | null;
  clockMs: number;
  outcome: "running" | "converted" | "canceled" | "ended_unpaid" | "unresolved";
};

export type DerivedAcquisition = {
  clerkUserId: string;
  source: string | null;
  campaign: string | null;
  content: string | null;
  landing: string | null;
};

export type DerivedPlatformRow = {
  clerkUserId: string;
  atMs: number;
  signal: "victory_room" | "film_play" | "surface";
  platform: "ios" | "android" | "web" | "unknown";
  filmId?: string | null;
};

export type FeedbackCountFacts = {
  status: "ready" | "unavailable" | "not_in_calculation";
  day7Completion: number | null;
  day7PromoterSeed: number | null;
  day8Detractor: number | null;
  day14Completion: number | null;
  day30StoryPermission: number | null;
  askPatHelpful: number | null;
  askPatUnhelpful: number | null;
  askPatMissing: number | null;
  frictionRows: number | null;
  note: string;
};

export type EnteredSpendFacts = {
  status: "ready" | "unavailable" | "not_in_calculation";
  metaCents: number | null;
  googleCents: number | null;
  rows: number | null;
  note: string;
};

export type PreferenceKind =
  | "paused"
  | "no_row"
  | "product_default"
  | "explicit_default"
  | "customized"
  | "invalid";

export type CurrentPreferenceClass = {
  clerkUserId: string;
  kind: PreferenceKind;
  enabledDays: number | null;
  clock: "morning_owner" | "evening_owner" | "both_owners" | "unresolved" | "none" | null;
  allDaysOff: boolean;
  weekdaysOff: boolean;
};

export type CurrentScheduleFacts = {
  status: "ready" | "unavailable";
  note: string;
  explicitDefault: number | null;
  customized: number | null;
  invalidStored: number | null;
  morningOwner: number | null;
  eveningOwner: number | null;
  bothOwners: number | null;
  ownerUnresolved: number | null;
  allDaysOff: number | null;
  weekdaysOff: number | null;
  enabledDayCounts: number[] | null;
  smsConsented: number | null;
  smsStopped: number | null;
  smsConsentUnknown: number | null;
};

type DerivedCounts = {
  retained: number;
  ended: number;
  rejoined: number;
  unknown: number;
  immature: number;
};

type OutcomeName = keyof DerivedCounts;

export type StoredWinFacts = {
  status: "ready" | "unavailable" | "not_in_calculation";
  activeGoalWins: number;
  hiddenGoalWins: number;
  otherGoalWins: number;
  goalWinsWithoutGoal: number;
  membersWithTwoOrMoreGoals: number;
  activeProudMoments: number;
  hiddenProudMoments: number;
  onboardingProudMoments: number;
};

export type CoachingOutcomeFacts = {
  status: "ready" | "unavailable" | "not_in_calculation";
  note: string;
  pending: number | null;
  processing: number | null;
  sent: number | null;
  failed: number | null;
  needsManualReview: number | null;
};

export type DerivedRetentionInput = {
  nowMs: number;
  monthly: DerivedMembership[];
  annual: DerivedMembership[];
  hits: DerivedHit[];
  trials: DerivedTrial[];
  acquisitionReadable: boolean;
  landingReadable: boolean;
  acquisition: DerivedAcquisition[];
  engagementReadable: boolean;
  productReady: boolean;
  withheldSignals: string[];
  platformStatus: "ready" | "unavailable" | "not_in_calculation";
  platformRows: DerivedPlatformRow[];
  preferenceStatus: "ready" | "unavailable" | "not_in_calculation";
  preferences: CurrentPreferenceClass[];
  feedback: FeedbackCountFacts | null;
  spend: EnteredSpendFacts | null;
  sms: {
    accepted: number | null;
    delivered: number | null;
    failedOrUndelivered: number | null;
  } | null;
  instrument?: InstrumentRead | null;
  onboardingFriction?: OnboardingFriction | null;
  storedWins?: StoredWinFacts | null;
  coachingOutcomes?: CoachingOutcomeFacts | null;
  deliveryEvidence?: {
    status: "ready" | "unavailable";
    note: string;
    accepted: number | null;
    delivered: number | null;
    undelivered: number | null;
    failed: number | null;
    withoutEvidence: number | null;
  } | null;
  /** Undefined: not supplied. Null: the goal-event read stopped. */
  goalTransitions?: GoalCountEvent[] | null;
};

type FeatureSpec = {
  id: string;
  label: string;
  floor: number | null;
  source: "engagement" | "product";
  note: string | null;
};

const FEATURES: FeatureSpec[] = [
  {
    id: "coaching",
    label: "Accepted coaching text",
    floor: null,
    source: "engagement",
    note: "Accepted means a provider message id and a status other than failed, undelivered, or send_failed. It is exposure. It is not active participation. It is not confirmed delivery.",
  },
  {
    id: "coaching_reply",
    label: "Attributed coaching reply",
    floor: null,
    source: "engagement",
    note: "An attributed reply is one non-compliance inbound inside the existing reply window. It is not proof the member read every text.",
  },
  {
    id: "reply",
    label: "Non-compliance inbound message",
    floor: null,
    source: "engagement",
    note: "This is a recorded inbound message. When its time matches an attributed coaching reply, the pattern group counts that reply once and does not also call it a member-started conversation.",
  },
  {
    id: "accountability_yes",
    label: "Recorded accountability yes",
    floor: null,
    source: "product",
    note: "A yes is a recorded action. It is not a completed goal and it is not a Goal Win. Silence is not a miss.",
  },
  {
    id: "accountability_no",
    label: "Recorded accountability miss",
    floor: null,
    source: "product",
    note: "A miss is a recorded no. An unanswered question is not a miss.",
  },
  {
    id: "accountability_partial",
    label: "Recorded partial accountability outcome",
    floor: null,
    source: "product",
    note: "A partial is not a miss and is not a completed goal.",
  },
  {
    id: "initial_goal",
    label: "Newer goal_created event",
    floor: null,
    source: "product",
    note: "This is goal_created_active or goal_created_saved. It is not an activated event and it is not onboarding completion. The goal cycle uses this same event. Today's active-goal count is a separate current fact.",
  },
  {
    id: "goal_win",
    label: "Goal Win",
    floor: null,
    source: "engagement",
    note: "A stored Goal Win row during the membership, including a row that is no longer the active achievement. The active-only count in member success is a different number. A Goal Win is not a recorded accountability yes and is not a completed goal.",
  },
  {
    id: "proud_moment",
    label: "Stored Proud Moment",
    floor: null,
    source: "engagement",
    note: "A stored Proud Moment row during the membership, including an onboarding milestone and a row that is no longer active. The active non-onboarding count in member success is a different number.",
  },
  {
    id: "goal_completed",
    label: "Completed goal event",
    floor: null,
    source: "product",
    note: "This is a completed goal. It is not the same as a completed accountability action.",
  },
  {
    id: "goal_abandoned",
    label: "Abandoned goal event",
    floor: null,
    source: "product",
    note: null,
  },
  {
    id: "victory_room_visited",
    label: "Victory Room visit",
    floor: V2_EVENT_TRACKING_START_MS,
    source: "engagement",
    note: "Visits are recorded from October 28, 2026. Earlier time is unmeasured, not absence.",
  },
  {
    id: "ask_pat",
    label: "Ask Pat question",
    floor: null,
    source: "engagement",
    note: null,
  },
  {
    id: "film_room_played",
    label: "Film Room play",
    floor: V2_EVENT_TRACKING_START_MS,
    source: "engagement",
    note: "A play is not completion and is not minutes watched. Plays are recorded from October 28, 2026. Same-day platform dedupe already happened before this count. Percent watched is not on these rows.",
  },
  {
    id: "program_start",
    label: "Mini-program start",
    floor: null,
    source: "engagement",
    note: "One learning_mini_program_progress row is one mini-program for one member. It is not one lesson and it is not one full program. A member with 37 starts and 37 completions in 30 days has 37 mini-program rows, each with both timestamps. current_step_id is the current lesson pointer. Earlier lessons are not stored as separate events.",
  },
  {
    id: "program_complete",
    label: "Mini-program completion",
    floor: null,
    source: "engagement",
    note: "A completion timestamp on that same mini-program row. It is not a lesson completion.",
  },
  {
    id: "onboarding",
    label: "Onboarding completion",
    floor: null,
    source: "engagement",
    note: "This is a recorded completion. Incomplete attempts are in the diagnostic counts, not in this completion count.",
  },
  {
    id: "welcome_video",
    label: "Welcome video play",
    floor: null,
    source: "engagement",
    note: "A play is not minutes watched and is not a 75 percent completion. Replay duration is not stored.",
  },
];

export function derivedFactsFailed(): DerivedRetentionFacts {
  return {
    sections: [
      {
        id: "limits",
        title: "Not measured from current facts",
        lines: [
          "The additional measured facts could not be calculated. The sections above are unchanged. That is not zero.",
        ],
      },
    ],
  };
}

export function formatDerivedRetentionFacts(facts: DerivedRetentionFacts | undefined): string[] {
  if (!facts) {
    return [
      "ADDITIONAL MEASURED FACTS",
      "Additional measured facts are not in this saved report. That is not zero.",
    ];
  }
  const lines = ["ADDITIONAL MEASURED FACTS"];
  for (const section of facts.sections) {
    lines.push(section.title);
    for (const line of section.lines) lines.push(line);
  }
  return lines;
}

export function formatCurrentScheduleLines(
  schedule: CurrentScheduleFacts | null | undefined
): string[] {
  if (schedule === undefined) {
    return ["Current schedule detail is not in this saved report. That is not zero."];
  }
  if (schedule === null || schedule.status !== "ready") {
    return [schedule?.note ?? "Current schedule detail is not available. That is not zero."];
  }
  const days = schedule.enabledDayCounts ?? [];
  return [
    `Explicit saved schedule matching 7:00 every day: ${num(schedule.explicitDefault)}. Customized saved schedule: ${num(schedule.customized)}. Invalid stored schedule: ${num(schedule.invalidStored)}. Product-default rows and missing rows are not in this split. A product-default row is the effective 7:00 schedule. It is not an explicit saved default.`,
    `Saved schedules whose every enabled minute is a Morning owner on the report date: ${num(schedule.morningOwner)}. Every enabled minute is an Evening owner: ${num(schedule.eveningOwner)}. Both owners: ${num(schedule.bothOwners)}. Owner not resolved: ${num(schedule.ownerUnresolved)}. All seven days off: ${num(schedule.allDaysOff)}. Monday through Friday off: ${num(schedule.weekdaysOff)}. Monday through Friday off includes all seven days off. A day with no minute is disabled. It is not STOP.`,
    `Saved schedules by enabled weekdays, from 0 through 7: ${days.length === 8 ? days.join(", ") : "Not available"}.`,
    `SMS consent on the identity record: enabled ${num(schedule.smsConsented)}. STOP or sms_enabled false ${num(schedule.smsStopped)}. No identity row ${num(schedule.smsConsentUnknown)}. Consent is not the weekly schedule. STOP is not a pause.`,
    schedule.note,
  ];
}

export function classifyOpenTextingPreferences(
  openClerkIds: readonly string[],
  rows: ReadonlyArray<{
    clerkUserId: string | null;
    pauseUntil: string | null;
    pauseIndefinite: boolean;
    weeklySchedule: unknown;
    scheduleTimezone?: string | null;
  }>,
  nowMs: number
): { classes: CurrentPreferenceClass[]; schedule: CurrentScheduleFacts } {
  const open = [...new Set(openClerkIds.filter((id) => id.trim().length > 0))];
  const byClerk = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!row.clerkUserId || byClerk.has(row.clerkUserId)) continue;
    byClerk.set(row.clerkUserId, row);
  }
  const productDefault = defaultWeeklySchedule();
  const classes: CurrentPreferenceClass[] = [];
  const enabledDayCounts = [0, 0, 0, 0, 0, 0, 0, 0];
  let explicitDefault = 0;
  let customized = 0;
  let invalidStored = 0;
  let morningOwner = 0;
  let eveningOwner = 0;
  let bothOwners = 0;
  let ownerUnresolved = 0;
  let allDaysOff = 0;
  let weekdaysOff = 0;
  for (const clerkUserId of open) {
    const row = byClerk.get(clerkUserId);
    if (!row) {
      classes.push(emptyClass(clerkUserId, "no_row"));
      continue;
    }
    const until = row.pauseUntil == null ? Number.NaN : Date.parse(row.pauseUntil);
    if (row.pauseIndefinite || (Number.isFinite(until) && until > nowMs)) {
      classes.push(emptyClass(clerkUserId, "paused"));
      continue;
    }
    const parsed = parseWeeklySchedule(row.weeklySchedule);
    if (!parsed.ok) {
      invalidStored += 1;
      classes.push(emptyClass(clerkUserId, "invalid"));
      continue;
    }
    if (parsed.schedule == null) {
      classes.push(emptyClass(clerkUserId, "product_default"));
      continue;
    }
    const schedule = parsed.schedule;
    const kind = sameSchedule(schedule, productDefault) ? "explicit_default" : "customized";
    const enabledDays = enabledDayCount(schedule);
    const clock = ownerOf(schedule, row.scheduleTimezone, nowMs);
    const allOff = enabledDays === 0;
    const weekdays = WEEKDAY_KEYS.every((day) => schedule[day] == null);
    if (kind === "explicit_default") explicitDefault += 1;
    else customized += 1;
    enabledDayCounts[enabledDays] += 1;
    if (clock === "morning_owner") morningOwner += 1;
    else if (clock === "evening_owner") eveningOwner += 1;
    else if (clock === "both_owners") bothOwners += 1;
    else if (clock === "unresolved") ownerUnresolved += 1;
    if (allOff) allDaysOff += 1;
    if (weekdays) weekdaysOff += 1;
    classes.push({
      clerkUserId,
      kind,
      enabledDays,
      clock,
      allDaysOff: allOff,
      weekdaysOff: weekdays,
    });
  }
  return {
    classes,
    schedule: {
      status: "ready",
      note: PREFERENCE_NOTE,
      explicitDefault,
      customized,
      invalidStored,
      morningOwner,
      eveningOwner,
      bothOwners,
      ownerUnresolved,
      allDaysOff,
      weekdaysOff,
      enabledDayCounts,
      smsConsented: null,
      smsStopped: null,
      smsConsentUnknown: null,
    },
  };
}

export function buildDerivedRetentionFacts(input: DerivedRetentionInput): DerivedRetentionFacts {
  const hits = indexHits(input.hits);
  const goals = indexGoals(input.hits);
  const goalCounts = describeGoalCounts({
    nowMs: input.nowMs,
    monthly: input.monthly,
    annual: input.annual,
    hits: input.hits,
    transitions: input.goalTransitions,
  });
  return {
    sections: [
      cohortSection(input),
      accomplishmentSection(input, hits, goals),
      behaviorSection(input, hits, goalCounts.behavior),
      cancellationSection(input, hits, goalCounts.cancellation),
      acquisitionSection(input, hits),
      limitsSection(input, goalCounts.limit),
    ],
  };
}

function cohortSection(input: DerivedRetentionInput): DerivedFactSection {
  const lines = [
    "Monthly and annual cohorts use the first continuous paid period. A trial attempt is a separate count. Unknown, not old enough, ended, rejoined, and continuously retained stay separate. Annual continuation is not a monthly survival rate and is not a renewal.",
    "D540 and D730 appear only when a month has a member old enough for that day or an unknown end past it.",
    ...monthLines("Monthly", input.monthly, input.nowMs),
    ...monthLines("Annual continuation", input.annual, input.nowMs),
    ...trialLines(input.trials),
    ...eraLines(input),
  ];
  return { id: "cohorts", title: "Calendar-month cohorts", lines };
}

function accomplishmentSection(
  input: DerivedRetentionInput,
  hits: HitIndex,
  goals: GoalIndex
): DerivedFactSection {
  const lines = [
    "Feature counts use a recorded event during the first continuous paid period. Members with no recorded event are not described as dissatisfied. Repeat means two or more recorded events. Days since last event are open memberships only.",
    "The day-60 figure is members still subscribed at day 30, then still subscribed at day 60. It is not the earlier Day-30 comparison.",
    "Lifetime-memory exposure stays the accepted-send count in member success. A recorded reference means memory evidence was stored on the send. A recorded none means the send stored no memory evidence. Unknown metadata is neither. None of those is proof the member experienced the text as personal. This report does not read message bodies.",
    "Active goals in this feature list are today's count in member success. An earlier simultaneous count is separate, and only where the recorded transitions support it.",
    ...FEATURES.map((feature) => featureLine(feature, input, hits)),
    ...filmIdentityLines(input),
    ...filmInstrumentLines(
      input.instrument,
      input.platformRows
        .filter((row) => row.signal === "film_play")
        .map((row) => ({ clerkUserId: row.clerkUserId, atMs: row.atMs, filmId: row.filmId ?? null })),
      activityMembers(input),
      input.nowMs
    ),
    ...lessonInstrumentLines(input.instrument, activityMembers(input), input.nowMs),
    ...storedWinLines(input.storedWins),
    ...preferenceInstrumentLines(input.instrument, activityMembers(input), input.hits, input.nowMs),
    ...goalCycleLines(input, goals),
    ...consistencyLines(input, hits),
    ...platformLines(input),
    ...preferenceTenureLines(input, hits),
  ];
  return { id: "accomplishments", title: "Feature depth, consistency, and current preferences", lines };
}

function behaviorSection(
  input: DerivedRetentionInput,
  hits: HitIndex,
  goalCountLines: string[]
): DerivedFactSection {
  return {
    id: "behaviors",
    title: "Early value and recorded behavior patterns",
    lines: [...earlyLines(input, hits), ...patternLines(input, hits), ...longevityLines(input, hits), ...goalCountLines],
  };
}

function cancellationSection(
  input: DerivedRetentionInput,
  hits: HitIndex,
  goalCountLines: string[]
): DerivedFactSection {
  return {
    id: "cancellation",
    title: "Cancellation windows and feedback counts",
    lines: [
      ...leavingLines(input, hits),
      ...goalCountLines,
      ...paymentInstrumentLines(input.instrument, activityMembers(input)),
      ...feedbackLines(input.feedback),
    ],
  };
}

function acquisitionSection(input: DerivedRetentionInput, hits: HitIndex): DerivedFactSection {
  return {
    id: "acquisition",
    title: "Acquisition quality",
    lines: [...acquisitionLines(input, hits), ...spendLines(input.spend)],
  };
}

function limitsSection(input: DerivedRetentionInput, goalCountLimit: string): DerivedFactSection {
  return {
    id: "limits",
    title: "Diagnostics and remaining gaps",
    lines: [
      smsLine(input.sms),
      "These additional facts use membership, hits, trials, and attribution already loaded for this report, plus head counts of known feedback moments and hand-entered ad spend. Invoice, SMS history, goal-event, and member read caps are unchanged. A stopped read stays unavailable. It is not zero. Remaining read headroom is not a separate number this calculation can see.",
      ...onboardingFrictionLines(input.onboardingFriction),
      operationFailureRetentionLine(input.instrument, activityMembers(input), input.nowMs),
      deliveryEvidenceLine(input.deliveryEvidence),
      "The instrument read is separate from the capped visit read. A stopped instrument read is unavailable, not zero. A failed history or lesson write is warned and is not proof that the customer action did not happen.",
      ...instrumentCapacityLines(input.instrument),
      "Reserved for later instrumentation:",
      "An expected coaching text that was never created as its own occurrence. A paused schedule, a disabled weekday, and STOP are not that missing text. The send path does not keep a row for a text it never attempted.",
      "A failed goal save or failed win save outside onboarding. Onboarding save failures are in the diagnostic counts. Video playback failures are recorded from the player error event as a category only, with no error text.",
      ...coachingOutcomeLines(input.coachingOutcomes),
      "An expected coaching text that was never created is still not counted. These job rows are attempts that exist. They are not a reconstruction of texts the scheduler never started.",
      "Joining feedback or an exit interview to earlier behavior. Those rows have no subscription id, so this report does not invent one. Written answers are not copied.",
      "Projected lifetime value and cost per lasting member. Entered spend is not observed revenue.",
      goalCountLimit,
      "Victory Room and Film Room before October 28, 2026, and surface visits before October 31, 2026. That absence is unmeasured.",
      "Personality labels, a churn score, and any new survey or customer message. None of those are calculated.",
    ],
  };
}

function monthLines(label: string, members: DerivedMembership[], nowMs: number): string[] {
  if (members.length === 0) return [`${label}: no members in this read.`];
  const byMonth = new Map<string, DerivedMembership[]>();
  for (const member of members) {
    const month = utcMonth(member.startMs);
    const list = byMonth.get(month) ?? [];
    list.push(member);
    byMonth.set(month, list);
  }
  const lines: string[] = [];
  for (const month of [...byMonth.keys()].sort()) {
    const group = byMonth.get(month) ?? [];
    const parts = [`${label} ${month}: ${group.length} starts.`];
    for (const day of HORIZONS) {
      const counts = countOutcomes(group, nowMs, day);
      const mature = counts.retained + counts.ended + counts.rejoined;
      if (day > 365 && mature === 0 && counts.unknown === 0) continue;
      parts.push(formatCounts(counts, day));
    }
    if (label.startsWith("Annual")) {
      const annual = annualStatus(group);
      parts.push(
        `Continuing ${annual.continuing}. Ended ${annual.ended}. Unknown ${annual.unknown}. Continuing is not a renewal.`
      );
    }
    lines.push(parts.join(" "));
  }
  return lines;
}

function trialLines(trials: DerivedTrial[]): string[] {
  if (trials.length === 0) return ["Trial attempts: no attempts in this read."];
  const byMonth = new Map<string, DerivedTrial[]>();
  for (const trial of trials) {
    const month = utcMonth(trial.clockMs);
    const list = byMonth.get(month) ?? [];
    list.push(trial);
    byMonth.set(month, list);
  }
  const lines = [
    "Trial rows are attempts. One person can have more than one attempt. Converted is a later paid invoice on that attempt. It is not Day-30 retention.",
  ];
  for (const month of [...byMonth.keys()].sort()) {
    const group = byMonth.get(month) ?? [];
    const count = (outcome: DerivedTrial["outcome"]) => group.filter((trial) => trial.outcome === outcome).length;
    lines.push(
      `Trial attempts ${month}: ${group.length}. Converted ${count("converted")}. Running ${count("running")}. Canceled ${count("canceled")}. Ended unpaid ${count("ended_unpaid")}. Unresolved ${count("unresolved")}.`
    );
  }
  return lines;
}

function eraLines(input: DerivedRetentionInput): string[] {
  const eras = [
    { label: "First paid start before 2026-10-28", from: Number.NEGATIVE_INFINITY, until: V2_EVENT_TRACKING_START_MS },
    {
      label: "First paid start from 2026-10-28 until before the lifetime-memory index",
      from: V2_EVENT_TRACKING_START_MS,
      until: JOURNEY_MEMORY_INDEX_FLOOR_MS,
    },
    {
      label: "First paid start on or after the lifetime-memory index",
      from: JOURNEY_MEMORY_INDEX_FLOOR_MS,
      until: Number.POSITIVE_INFINITY,
    },
  ];
  const lines = [
    "Capability eras use the Victory Room and Film Room recording date and the lifetime-memory index date. A difference between eras is not proof that a capability caused retention to change.",
  ];
  const sourceByClerk = acquisitionMap(input);
  for (const era of eras) {
    const members = input.monthly.filter((member) => member.startMs >= era.from && member.startMs < era.until);
    const counts = countOutcomes(members, input.nowMs, 30);
    lines.push(`${era.label}: ${members.length} monthly members. ${formatCounts(counts, 30)}.`);
    if (!input.acquisitionReadable || members.length === 0) continue;
    const bySource = new Map<string, DerivedMembership[]>();
    for (const member of members) {
      const source = sourceLabel(sourceByClerk.get(member.clerkUserId)?.source);
      const list = bySource.get(source) ?? [];
      list.push(member);
      bySource.set(source, list);
    }
    let smaller = 0;
    for (const [source, group] of [...bySource.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (group.length < SMALL_SAMPLE) {
        smaller += group.length;
        continue;
      }
      lines.push(`${era.label}, source ${source}: ${group.length} members. ${formatCounts(countOutcomes(group, input.nowMs, 30), 30)}.`);
    }
    if (smaller > 0) {
      lines.push(
        `${era.label}, sources with fewer than ${SMALL_SAMPLE} members: ${smaller} members. No separate rate.`
      );
    }
  }
  return lines;
}

function featureLine(feature: FeatureSpec, input: DerivedRetentionInput, hits: HitIndex): string {
  if (feature.source === "product" && !input.productReady) {
    return `${feature.label}: not available. The goal read did not finish. That is not zero.`;
  }
  if (feature.source === "engagement" && !input.engagementReadable) {
    return `${feature.label}: not available. The engagement read did not finish. That is not zero.`;
  }
  if (input.withheldSignals.includes(feature.id)) {
    return `${feature.label}: not available. This read did not include that event. That is not zero.`;
  }
  const firstDays: number[] = [];
  const secondDays: number[] = [];
  const eventCounts: number[] = [];
  const distinctDays: number[] = [];
  let members = 0;
  let repeat = 0;
  let multiWeek = 0;
  const recency: number[] = [];
  let openWith = 0;
  let openWithout = 0;
  let openUnmeasured = 0;
  let usedRetained = 0;
  let usedMature = 0;
  let unusedRetained = 0;
  let unusedMature = 0;
  let landmarkImmature = 0;
  let notCovered = 0;
  for (const member of activityMembers(input)) {
    const times = eventsDuring(hits, member, feature.id);
    const covered = feature.floor == null || member.startMs >= feature.floor;
    if (times.length > 0) {
      members += 1;
      if (times.length >= 2) repeat += 1;
      firstDays.push(daysAfter(member.startMs, times[0]));
      if (times[1] != null) secondDays.push(daysAfter(member.startMs, times[1]));
      eventCounts.push(times.length);
      const days = new Set(times.map(utcDay));
      distinctDays.push(days.size);
      if (new Set(times.map(utcWeek)).size >= 2) multiWeek += 1;
    }
    if (member.open && member.endKnown) {
      if (times.length > 0) {
        openWith += 1;
        const last = times[times.length - 1];
        if (last <= input.nowMs) recency.push(daysAfter(last, input.nowMs));
      } else if (!covered) openUnmeasured += 1;
      else openWithout += 1;
    }
    if (!subscribedAt(member, 30) || input.nowMs < member.startMs + 30 * DAY_MS) continue;
    if (!covered) {
      notCovered += 1;
      continue;
    }
    const outcome = outcomeAt(member, input.nowMs, 60);
    if (outcome === "immature") {
      landmarkImmature += 1;
      continue;
    }
    const used = times.some((at) => at >= member.startMs && at < member.startMs + 30 * DAY_MS);
    const mature = outcome === "retained" || outcome === "ended" || outcome === "rejoined";
    if (!mature) continue;
    if (used) {
      usedMature += 1;
      if (outcome === "retained") usedRetained += 1;
    } else {
      unusedMature += 1;
      if (outcome === "retained") unusedRetained += 1;
    }
  }
  const sample =
    (usedMature > 0 && usedMature < SMALL_SAMPLE) || (unusedMature > 0 && unusedMature < SMALL_SAMPLE)
      ? " Small sample."
      : "";
  const note = feature.note ? ` ${feature.note}` : "";
  return [
    `${feature.label}: members ${members}. Repeat ${repeat}.`,
    `Median days to first ${medianText(firstDays)}. Median days to second ${medianText(secondDays)}.`,
    `Median events ${medianText(eventCounts)}. Median distinct UTC days ${medianText(distinctDays)}. Two or more UTC weeks ${multiWeek}.`,
    `Open members with a recorded event ${openWith}. Median days since the last one ${medianText(recency)}. Open members with no recorded event ${openWithout}. Open members who started before recording and have no event ${openUnmeasured}.`,
    `Still subscribed at day 30 and old enough for day 60: recorded ${rate(usedRetained, usedMature)}; not recorded ${rate(unusedRetained, unusedMature)}. Not yet day 60: ${landmarkImmature}. First 30 days began before recording: ${notCovered}.${sample}${note}`,
  ].join(" ");
}

function goalCycleLines(input: DerivedRetentionInput, goals: GoalIndex): string[] {
  if (!input.productReady) {
    return [
      "Goal cycle: not available. The goal read did not finish. That is not zero. Silence is not a miss. A yes is not a completed goal.",
    ];
  }
  const established = new Set<string>();
  const firstYes = new Set<string>();
  const secondYes = new Set<string>();
  const afterMiss = new Set<string>();
  const completed = new Set<string>();
  const another = new Set<string>();
  const partial = new Set<string>();
  const abandoned = new Set<string>();
  for (const member of activityMembers(input)) {
    const commitments = goals.byClerk.get(member.clerkUserId);
    if (!commitments) continue;
    let earliestCompletion: number | null = null;
    const laterStarts: number[] = [];
    for (const node of commitments.values()) {
      const starts = node.established.filter((at) => duringMembership(at, member));
      if (starts.length === 0) continue;
      const first = starts[0];
      established.add(member.clerkUserId);
      laterStarts.push(first);
      const yes = node.yes.filter((at) => duringMembership(at, member) && at >= first);
      if (yes.length >= 1) firstYes.add(member.clerkUserId);
      if (yes.length >= 2) secondYes.add(member.clerkUserId);
      const nos = node.no.filter((at) => duringMembership(at, member) && at >= first);
      if (nos.some((no) => yes.some((at) => at > no))) afterMiss.add(member.clerkUserId);
      const dones = node.completed.filter((at) => duringMembership(at, member) && at >= first);
      if (dones.length > 0) {
        completed.add(member.clerkUserId);
        const at = dones[0];
        if (earliestCompletion == null || at < earliestCompletion) earliestCompletion = at;
      }
      if (node.partial.some((at) => duringMembership(at, member) && at >= first)) partial.add(member.clerkUserId);
      if (node.abandoned.some((at) => duringMembership(at, member) && at >= first)) {
        abandoned.add(member.clerkUserId);
      }
    }
    if (
      earliestCompletion != null &&
      laterStarts.some((at) => at > earliestCompletion)
    ) {
      another.add(member.clerkUserId);
    }
  }
  return [
    "Goal cycle uses the goal id on events already loaded. A yes is a recorded action, not a completed goal. A no is a recorded miss. Silence is not a miss. A partial is neither a miss nor a completion.",
    `Established a goal during the first paid period: ${established.size}. Later yes on that same goal: ${firstYes.size}. Second yes on that same goal: ${secondYes.size}.`,
    `Recorded no and a later yes on that same goal: ${afterMiss.size}. Completed-goal event: ${completed.size}. A different goal established after that completion: ${another.size}.`,
    `Partial on an established goal: ${partial.size}. Abandoned-goal event: ${abandoned.size}. Loaded goal events with no goal id, left out of the cycle: ${goals.unlinked}.`,
  ];
}

function consistencyLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (!input.engagementReadable || !input.productReady) {
    return [
      "Consistency is not available because the engagement or goal read did not finish. That is not zero. A quiet member is not counted as a failure.",
    ];
  }
  const open = activityMembers(input).filter((member) => member.open && member.endKnown);
  const since = { none: 0, recent: 0, week: 0, older: 0 };
  const last7 = { zero: 0, one: 0, few: 0, many: 0 };
  const last30 = { zero: 0, few: 0, some: 0, many: 0 };
  const streaks: number[] = [];
  let streak4 = 0;
  let rising = 0;
  let falling = 0;
  let flat = 0;
  let silentBoth = 0;
  let returned = 0;
  let comparable = 0;
  for (const member of open) {
    const times = interactionTimes(hits, member).filter((at) => at <= input.nowMs);
    const last = times.length === 0 ? null : times[times.length - 1];
    if (last == null) since.none += 1;
    else {
      const days = daysAfter(last, input.nowMs);
      if (days <= 6) since.recent += 1;
      else if (days <= 29) since.week += 1;
      else since.older += 1;
    }
    const days7 = distinctDaysIn(times, input.nowMs - 7 * DAY_MS, input.nowMs);
    if (days7 === 0) last7.zero += 1;
    else if (days7 === 1) last7.one += 1;
    else if (days7 <= 3) last7.few += 1;
    else last7.many += 1;
    const days30 = distinctDaysIn(times, input.nowMs - 30 * DAY_MS, input.nowMs);
    if (days30 === 0) last30.zero += 1;
    else if (days30 <= 3) last30.few += 1;
    else if (days30 <= 9) last30.some += 1;
    else last30.many += 1;
    const streak = consecutiveWeeks(times, input.nowMs);
    streaks.push(streak);
    if (streak >= 4) streak4 += 1;
    if (input.nowMs - member.startMs >= 60 * DAY_MS) {
      comparable += 1;
      const recent = distinctDaysIn(times, input.nowMs - 30 * DAY_MS, input.nowMs);
      const prior = distinctDaysIn(times, input.nowMs - 60 * DAY_MS, input.nowMs - 30 * DAY_MS);
      if (recent === 0 && prior === 0) silentBoth += 1;
      else if (recent > prior) rising += 1;
      else if (recent < prior) falling += 1;
      else flat += 1;
    }
    if (last != null && input.nowMs - last <= 14 * DAY_MS && times.length >= 2) {
      const previous = times[times.length - 2];
      if (last - previous >= 14 * DAY_MS) returned += 1;
    }
  }
  return [
    `Open monthly members: ${open.length}. Days since the last recorded interaction: none recorded ${since.none}, 0–6 days ${since.recent}, 7–29 days ${since.week}, 30 or more days ${since.older}. None recorded is not dissatisfaction. Victory Room and Film Room before October 28, 2026 are not in the interaction list.`,
    `Recorded active UTC days in the last 7 days: 0 ${last7.zero}, 1 ${last7.one}, 2–3 ${last7.few}, 4–7 ${last7.many}. Last 30 days: 0 ${last30.zero}, 1–3 ${last30.few}, 4–9 ${last30.some}, 10 or more ${last30.many}. These bands are descriptive. They are not a proven minimum.`,
    `Consecutive UTC weeks with a recorded interaction, allowing the current week to be empty: median ${medianText(streaks)}. Four or more weeks ${streak4}.`,
    `Open members at least 60 days old, distinct active days in the latest 30 days versus the 30 days before: more ${rising}, fewer ${falling}, same and at least one recorded day ${flat}, no recorded day in either period ${silentBoth}. Compared ${comparable}.`,
    `Open members with a recorded interaction in the last 14 days and at least 14 days since the one before it: ${returned}. That is a return after a gap. It is not a personality.`,
  ];
}

function platformLines(input: DerivedRetentionInput): string[] {
  if (input.platformStatus === "not_in_calculation") {
    return ["Web, iOS, and Android interaction days are not in this calculation. That is not zero."];
  }
  if (input.platformStatus === "unavailable") {
    return ["Web, iOS, and Android rows could not be read. That is not zero. A missing visit is not a failed visit."];
  }
  const monthly = new Set(activityMembers(input).map((member) => member.clerkUserId));
  const platforms = new Map<string, Set<string>>();
  const days = new Map<string, Set<string>>();
  const memberDays = {
    web: new Set<string>(),
    ios: new Set<string>(),
    android: new Set<string>(),
  };
  for (const row of input.platformRows) {
    const floor = row.signal === "surface" ? SURFACE_TRACKING_START_MS : V2_EVENT_TRACKING_START_MS;
    if (row.atMs < floor || !monthly.has(row.clerkUserId)) continue;
    const set = platforms.get(row.clerkUserId) ?? new Set<string>();
    set.add(row.platform);
    platforms.set(row.clerkUserId, set);
    const daySet = days.get(row.clerkUserId) ?? new Set<string>();
    daySet.add(utcDay(row.atMs));
    days.set(row.clerkUserId, daySet);
    if (row.platform === "web" || row.platform === "ios" || row.platform === "android") {
      memberDays[row.platform].add(`${row.clerkUserId}|${utcDay(row.atMs)}`);
    }
  }
  const groups = { ios: [] as DerivedMembership[], android: [] as DerivedMembership[], web: [] as DerivedMembership[], several: [] as DerivedMembership[], unknown: [] as DerivedMembership[] };
  for (const member of activityMembers(input)) {
    const set = platforms.get(member.clerkUserId);
    if (!set || set.size === 0) continue;
    const known = [...set].filter((platform) => platform !== "unknown");
    if (known.length >= 2) groups.several.push(member);
    else if (known.length === 1 && known[0] === "ios") groups.ios.push(member);
    else if (known.length === 1 && known[0] === "android") groups.android.push(member);
    else if (known.length === 1 && known[0] === "web") groups.web.push(member);
    else groups.unknown.push(member);
  }
  const dayValues = [...days.values()].map((set) => set.size);
  return [
    "Platform rows are events already loaded. Victory Room and Film Room count from October 28, 2026. Surface visits count from October 31, 2026. Same-day dedupe already happened. A member with no row is not listed as a platform. A play is not minutes watched.",
    `Monthly members with a recorded platform: iOS only ${groups.ios.length}, Android only ${groups.android.length}, web only ${groups.web.length}, two or more known platforms ${groups.several.length}, unknown platform only ${groups.unknown.length}. Median distinct UTC days among members with a row: ${medianText(dayValues)}. Distinct recorded member-days: web ${memberDays.web.size}, iOS ${memberDays.ios.size}, Android ${memberDays.android.size}. One member on one UTC day on one platform is one day. It is not a session and it is not a heartbeat.`,
    earlyPlatformSentence(input),
  ];
}

function earlyPlatformSentence(input: DerivedRetentionInput): string {
  const groups = {
    ios: [] as DerivedMembership[],
    android: [] as DerivedMembership[],
    web: [] as DerivedMembership[],
    several: [] as DerivedMembership[],
    unknown: [] as DerivedMembership[],
  };
  let noRecorded = 0;
  let insufficient = 0;
  let endedBefore = 0;
  let notYet = 0;
  let unknownEnd = 0;
  for (const member of activityMembers(input)) {
    if (!member.endKnown) {
      unknownEnd += 1;
      continue;
    }
    if (!subscribedAt(member, 30)) {
      if (!member.open && member.endMs != null && member.endMs < member.startMs + 30 * DAY_MS) endedBefore += 1;
      continue;
    }
    if (member.startMs < SURFACE_TRACKING_START_MS) {
      insufficient += 1;
      continue;
    }
    const outcome = outcomeAt(member, input.nowMs, 60);
    if (outcome === "immature") {
      notYet += 1;
      continue;
    }
    if (outcome !== "retained" && outcome !== "ended" && outcome !== "rejoined") continue;
    const seen = new Set<string>();
    for (const row of input.platformRows) {
      if (row.clerkUserId !== member.clerkUserId) continue;
      const floor = row.signal === "surface" ? SURFACE_TRACKING_START_MS : V2_EVENT_TRACKING_START_MS;
      if (row.atMs < floor || row.atMs < member.startMs || row.atMs >= member.startMs + 30 * DAY_MS) continue;
      seen.add(row.platform);
    }
    if (seen.size === 0) {
      noRecorded += 1;
      continue;
    }
    const known = [...seen].filter((platform) => platform !== "unknown");
    if (known.length >= 2) groups.several.push(member);
    else if (known.length === 1 && known[0] === "ios") groups.ios.push(member);
    else if (known.length === 1 && known[0] === "android") groups.android.push(member);
    else if (known.length === 1 && known[0] === "web") groups.web.push(member);
    else groups.unknown.push(member);
  }
  return `Day 60 platform comparison uses monthly members only. Annual members are not in these rates. The class uses platform events from paid start until day 30, and only when that window begins on or after October 31, 2026, the member was subscribed through day 30, and the day-60 outcome is mature. Victory Room and Film Room count from October 28, 2026. Surface visits count from October 31, 2026. An event on day 30 or later does not change the class. iOS only ${platformRate(groups.ios, input.nowMs)}. Android only ${platformRate(groups.android, input.nowMs)}. Web only ${platformRate(groups.web, input.nowMs)}. Two or more ${platformRate(groups.several, input.nowMs)}. Unknown platform only ${platformRate(groups.unknown, input.nowMs)}. No recorded platform event in that covered window: ${noRecorded}. That is not web-only. Insufficient platform coverage: ${insufficient}. A window that begins before October 31, 2026 is not classified. Not yet day 60: ${notYet}. Unknown end: ${unknownEnd}. Ended before day 30: ${endedBefore}. Removed or unreadable history is not in this comparison. This is not a comparison with members who have no recorded visit.`;
}

function preferenceTenureLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (input.preferenceStatus === "not_in_calculation") {
    return ["Current preference compared with tenure is not in this calculation. That is not zero."];
  }
  if (input.preferenceStatus === "unavailable") {
    return ["Current preference compared with tenure is not available. The preference read did not finish. That is not zero."];
  }
  const byClerk = new Map(input.preferences.map((row) => [row.clerkUserId, row]));
  const groups = new Map<PreferenceKind, DerivedMembership[]>();
  let missing = 0;
  for (const member of activityMembers(input)) {
    if (!member.open || !member.endKnown) continue;
    const pref = byClerk.get(member.clerkUserId);
    if (!pref) {
      missing += 1;
      continue;
    }
    const list = groups.get(pref.kind) ?? [];
    list.push(member);
    groups.set(pref.kind, list);
  }
  const order: PreferenceKind[] = [
    "product_default",
    "no_row",
    "explicit_default",
    "customized",
    "paused",
    "invalid",
  ];
  const lines = [
    "The schedule split is in member success. The lines below use today's preference beside current tenure and a recorded attributed reply in the last 30 calendar days. Today's preference is not the preference at signup.",
  ];
  for (const kind of order) {
    const members = groups.get(kind) ?? [];
    if (members.length === 0) continue;
    const tenure = members.map((member) => daysAfter(member.startMs, input.nowMs));
    const replies = input.engagementReadable
      ? members.filter((member) =>
          (hits.get(member.clerkUserId)?.get("coaching_reply") ?? []).some(
            (at) => at >= input.nowMs - 30 * DAY_MS && at <= input.nowMs
          )
        ).length
      : null;
    lines.push(
      `${preferenceLabel(kind)}: open monthly ${members.length}. Median tenure ${medianText(tenure)}. Attributed coaching reply in the last 30 calendar days: ${replies == null ? "not available" : String(replies)}.`
    );
  }
  if (!input.engagementReadable) {
    lines.push("The reply half of this comparison is not available because the engagement read did not finish.");
  }
  if (missing > 0) {
    lines.push(`Open monthly members with no preference classification: ${missing}. That is not a product default.`);
  }
  return lines;
}

function earlyLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (!input.engagementReadable) {
    return [
      "Early recorded activity is not available. The engagement read did not finish. That is not zero. This is separate from the earlier Day-30 comparison.",
    ];
  }
  const population = activityMembers(input).filter(
    (member) => subscribedAt(member, 30) && input.nowMs >= member.startMs + 30 * DAY_MS
  );
  const lines = [
    `Early groups use monthly members still subscribed at day 30: ${population.length}. Later retention is day 60 and only after that window. Not yet day 60 stays out of the rate. These groups are descriptive. They are not a proven minimum effective engagement. The earlier Day-30 comparison stays in its own section.`,
    "Member-level lifetime-memory exposure, and whether those members are still subscribed 30 days later, is in the member-success note. Unknown metadata is not in that comparison.",
  ];
  const replyReady = !input.withheldSignals.includes("coaching_reply");
  const winReady = !input.withheldSignals.includes("goal_win");
  const proudReady = !input.withheldSignals.includes("proud_moment");
  if (replyReady) {
    lines.push(...countBands(population, input.nowMs, hits, "coaching_reply", "Attributed coaching replies in the first 30 paid days"));
  } else {
    lines.push("Attributed coaching replies in the first 30 paid days: not available. That is not zero.");
  }
  if (winReady) {
    lines.push(...countBands(population, input.nowMs, hits, "goal_win", "Goal Wins in the first 30 paid days"));
  } else {
    lines.push("Goal Wins in the first 30 paid days: not available. That is not zero.");
  }
  if (proudReady) {
    lines.push(...countBands(population, input.nowMs, hits, "proud_moment", "Proud Moments in the first 30 paid days"));
  } else {
    lines.push("Proud Moments in the first 30 paid days: not available. That is not zero.");
  }
  return lines;
}

function patternLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (!input.engagementReadable || !input.productReady) {
    return [
      "Recorded behavior patterns are not available because the engagement or goal read did not finish. A partial list would place members in the wrong group. That is not zero.",
    ];
  }
  const population = activityMembers(input).filter(
    (member) => subscribedAt(member, 30) && input.nowMs >= member.startMs + 30 * DAY_MS
  );
  const omitted = input.withheldSignals.filter((id) =>
    ["welcome_video", "film_room_played", "goal_win", "proud_moment", "ask_pat", "program_start", "program_complete", "victory_room_visited", "coaching_reply", "reply"].includes(id)
  );
  const groups = new Map<string, DerivedMembership[]>();
  for (const member of population) {
    const label = patternLabel(member, hits, new Set(input.withheldSignals));
    const list = groups.get(label) ?? [];
    list.push(member);
    groups.set(label, list);
  }
  const order = [
    "Multi-feature participation",
    "Learning-oriented participation",
    "Accountability-oriented participation",
    "Attributed coaching reply",
    "Other non-compliance inbound",
    "Other single recorded feature",
    "Accepted coaching text only",
    "Insufficient recorded coverage",
    "No recorded participation",
  ];
  const lines = [
    "Each member is in one group from recorded events in the first 30 paid days. A later event does not move the group. The groups are observable patterns, not personalities or motives. A quiet member is not assumed to have read every text.",
    "Precedence is one group only: three or more participation kinds, then learning, then accountability, then an attributed coaching reply, then another non-compliance inbound, then one other recorded feature, then an accepted coaching text with no participation, then insufficient coverage, then no recorded participation. An accepted text is exposure, not participation. An inbound at the same time as an attributed reply is that reply, not a second conversation.",
    "Film Room and Victory Room are measurable only when the whole first 30 paid days begin on or after October 28, 2026. A withheld event is also unmeasured. Either one places a member with no recorded participation in insufficient coverage. That is not no recorded participation.",
    omitted.length > 0
      ? `These events were not loaded and are not used to place a member: ${omitted.join(", ")}. That is not zero.`
      : "No pattern event was withheld in this read.",
  ];
  for (const label of order) {
    const members = groups.get(label) ?? [];
    lines.push(`${label}: ${members.length}. ${day60Summary(members, input.nowMs)}`);
  }
  return lines;
}

function longevityLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (!input.engagementReadable) {
    return ["Earlier behavior of long memberships is not available. The engagement read did not finish. That is not zero."];
  }
  const lines = [
    "Long memberships are compared on the first 30 paid days with members who had also reached day 30 and later ended before the milestone. A member who ended on or after day 180 or day 365 stays on the still-subscribed side. Rejoined and unknown ends are in neither side. This is not the earlier Day-30 comparison.",
  ];
  for (const day of [180, 365]) {
    for (const signal of [
      { id: "coaching_reply", label: "an attributed coaching reply" },
      { id: "goal_win", label: "a Goal Win" },
      { id: "proud_moment", label: "a Proud Moment" },
    ]) {
      if (input.withheldSignals.includes(signal.id)) {
        lines.push(`Day ${day}, ${signal.label}: not available. That is not zero.`);
        continue;
      }
      const stayed: DerivedMembership[] = [];
      const ended: DerivedMembership[] = [];
      for (const member of activityMembers(input)) {
        if (!subscribedAt(member, 30) || input.nowMs < member.startMs + day * DAY_MS) continue;
        const outcome = outcomeAt(member, input.nowMs, day);
        if (outcome === "retained") stayed.push(member);
        else if (outcome === "ended") ended.push(member);
      }
      const has = (member: DerivedMembership) =>
        eventsDuring(hits, member, signal.id).some((at) => at >= member.startMs && at < member.startMs + 30 * DAY_MS);
      lines.push(
        `Still subscribed at day ${day}: ${stayed.length}, with ${signal.label} in the first 30 paid days ${stayed.filter(has).length}. Subscribed at day 30 and ended before day ${day}: ${ended.length}, with ${signal.label} in that same window ${ended.filter(has).length}.`
      );
    }
  }
  return lines;
}

function leavingLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  const ended = input.monthly.filter((member) => !member.open && member.endKnown && member.endMs != null);
  const bands = [
    { label: "under 14 days", min: 0, max: 14 },
    { label: "14–29 days", min: 14, max: 30 },
    { label: "30–59 days", min: 30, max: 60 },
    { label: "60–119 days", min: 60, max: 120 },
    { label: "120–179 days", min: 120, max: 180 },
    { label: "180–364 days", min: 180, max: 365 },
    { label: "365 days or more", min: 365, max: Number.POSITIVE_INFINITY },
  ];
  const lines = [
    "Endings below are the first continuous monthly period. A later rejoin is not a second row. Voluntary is Stripe cancellation_requested. Payment failure is payment_failed. A past-due or billing-paused subscription that has not ended is not in these counts.",
  ];
  for (const kind of ["voluntary", "payment", "other", "unknown_reason"] as const) {
    const group = ended.filter((member) => endingKind(member) === kind);
    const bandText = bands
      .map((band) => {
        const count = group.filter((member) => {
          const age = Math.floor(((member.endMs ?? member.startMs) - member.startMs) / DAY_MS);
          return age >= band.min && age < band.max;
        }).length;
        return `${band.label} ${count}`;
      })
      .join(", ");
    lines.push(`${endingLabel(kind)}: ${group.length}. Age at the end: ${bandText}.`);
  }
  const hiddenVoluntary = input.monthly.filter(
    (member) => endingKind(member) === "voluntary" && !member.activityEligible
  ).length;
  if (hiddenVoluntary > 0) {
    lines.push(
      `Voluntary endings left out of the activity windows because stored history was removed or unreadable: ${hiddenVoluntary}. That is not inactivity.`
    );
  }
  if (!input.engagementReadable) {
    lines.push("Activity before a voluntary ending is not available. The engagement read did not finish. That is not zero.");
    lines.push(...feedbackJoinLine());
    return lines;
  }
  for (const days of WINDOW_DAYS) {
    const match = matchVoluntaryWindow(activityMembers(input), hits, days, input.nowMs, new Set(input.withheldSignals));
    lines.push(
      `Voluntary endings, last ${days} membership days before the end. Leavers ${match.leavers}. Unique continuing members: ${match.uniqueStayers}. Matched observations: ${match.observations}. Endings shorter than ${days} days, left out: ${match.tooShort}. A continuing member can match more than one ending. These are observations, not unique members, except the unique continuing count. Accepted is not confirmed delivery. No recorded reply is not dissatisfaction.`
    );
    for (const signal of match.signals) {
      if (signal.withheld) {
        lines.push(`${signal.label}: not available. That is not zero.`);
        continue;
      }
      lines.push(
        `${signal.label}: leavers ${signal.leaverHits} of ${signal.leaversCovered}. Observations ${signal.observationHits} of ${signal.observationsCovered}. Left out because the window began before recording: leavers ${signal.leaversUncovered}, observations ${signal.observationsUncovered}.`
      );
    }
  }
  lines.push(
    "Payment-failure, other known, and unknown endings stay in the counts above. They are not mixed into the voluntary comparison."
  );
  lines.push(...feedbackJoinLine());
  return lines;
}

function feedbackLines(feedback: FeedbackCountFacts | null): string[] {
  if (feedback == null || feedback.status === "not_in_calculation") {
    return ["Optional feedback counts were not included in this calculation. That is not zero. Written answers are not copied."];
  }
  if (feedback.status === "unavailable") {
    return [feedback.note || "Optional feedback counts could not be read. That is not zero. Written answers are not copied."];
  }
  return [
    feedback.note,
    `Day 7 completion rows: ${num(feedback.day7Completion)}. Day 7 promoter-seed rows: ${num(feedback.day7PromoterSeed)}. Day 8 detractor rows: ${num(feedback.day8Detractor)}. Day 14 completion rows: ${num(feedback.day14Completion)}. Day 30 story-permission rows: ${num(feedback.day30StoryPermission)}.`,
    `Ask Pat helpful rows: ${num(feedback.askPatHelpful)}. Ask Pat not-helpful rows: ${num(feedback.askPatUnhelpful)}. Ask Pat missing-answer rows: ${num(feedback.askPatMissing)}. The written follow-up is not copied.`,
    `Friction-type rows: ${num(feedback.frictionRows)}. Ask Pat and some Day 14 and Day 8 rows are also friction rows. They are not additional people. Weekly Feedback is a view of this table, not a separate survey.`,
    "Exit-interview counts remain in the cancellation section above this block. This list does not attach a feedback row to a subscription.",
  ];
}

function acquisitionLines(input: DerivedRetentionInput, hits: HitIndex): string[] {
  if (!input.acquisitionReadable) {
    return [
      "Source, campaign, content, and landing page could not be joined. They are not filled in. Trial conversion and later retention by source are not available. That is not zero.",
    ];
  }
  const sourceByClerk = acquisitionMap(input);
  const lines = [
    "Source, campaign, content, and landing page use the first stored attribution row for a member. A higher rate is an observation. It is not an experiment result. Missing attribution stays Unknown. A failed attribution read is not labeled Unknown.",
    "Conversion rates by source describe attempts with recorded attribution. Missing attribution may not be random, and attribution coverage may differ by trial outcome. Recorded conversions for one source are not proof that every attempt from that source converted.",
  ];
  lines.push(...groupedAcquisition(input, hits, sourceByClerk, "source", true));
  lines.push(...groupedAcquisition(input, hits, sourceByClerk, "campaign", true));
  lines.push(...groupedAcquisition(input, hits, sourceByClerk, "content", true));
  if (input.landingReadable) lines.push(...groupedAcquisition(input, hits, sourceByClerk, "landing", true));
  else lines.push("Landing page could not be joined. It is not filled in.");
  lines.push(...trialSourceLines(input, sourceByClerk));
  return lines;
}

function spendLines(spend: EnteredSpendFacts | null): string[] {
  if (spend == null || spend.status === "not_in_calculation") {
    return [
      "Entered ad spend was not included in this calculation. That is not zero, not observed membership revenue, and not a projected lifetime value.",
    ];
  }
  if (spend.status === "unavailable") {
    return [
      spend.note ||
        "Entered ad spend could not be read. Missing spend is unavailable, not zero. It is not observed membership revenue.",
    ];
  }
  return [spend.note];
}

function groupedAcquisition(
  input: DerivedRetentionInput,
  hits: HitIndex,
  sourceByClerk: Map<string, DerivedAcquisition>,
  field: "source" | "campaign" | "content" | "landing",
  withEngagement: boolean
): string[] {
  const groups = new Map<string, DerivedMembership[]>();
  for (const member of input.monthly) {
    const value = attributionValue(sourceByClerk.get(member.clerkUserId), field);
    const list = groups.get(value) ?? [];
    list.push(member);
    groups.set(value, list);
  }
  if (groups.size === 0) return [`${attributionTitle(field)}: no monthly members in this read.`];
  const title = attributionTitle(field);
  return [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([label, members]) => {
      const d30 = countOutcomes(members, input.nowMs, 30);
      const d90 = countOutcomes(members, input.nowMs, 90);
      const eligible = members.filter(
        (member) => subscribedAt(member, 30) && input.nowMs >= member.startMs + 30 * DAY_MS
      );
      const engagement = withEngagement
        ? engagementClause(
            eligible.filter((member) => member.activityEligible),
            eligible.length,
            hits,
            input
          )
        : "";
      const sample = d30.retained + d30.ended + d30.rejoined;
      const small = sample > 0 && sample < SMALL_SAMPLE ? " Small sample." : "";
      return `${title} ${label}: ${members.length} monthly members. ${formatCounts(d30, 30)} ${formatCounts(d90, 90)}.${engagement}${small}`;
    });
}

function trialSourceLines(input: DerivedRetentionInput, sourceByClerk: Map<string, DerivedAcquisition>): string[] {
  if (input.trials.length === 0) return ["Trial attempts by source: no attempts in this read."];
  const groups = new Map<string, DerivedTrial[]>();
  for (const trial of input.trials) {
    const row = trial.clerkUserId ? sourceByClerk.get(trial.clerkUserId) : undefined;
    const label = trial.clerkUserId ? sourceLabel(row?.source) : "No member id";
    const list = groups.get(label) ?? [];
    list.push(trial);
    groups.set(label, list);
  }
  const lines = [
    "Trial attempts by source. Attempts are not people. Converted is not Day-30 paid retention.",
  ];
  for (const [label, group] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    const converted = group.filter((trial) => trial.outcome === "converted").length;
    lines.push(`${label}: attempts ${group.length}. Converted ${converted}. Running ${group.filter((trial) => trial.outcome === "running").length}. Canceled ${group.filter((trial) => trial.outcome === "canceled").length}. Ended unpaid ${group.filter((trial) => trial.outcome === "ended_unpaid").length}. Unresolved ${group.filter((trial) => trial.outcome === "unresolved").length}.`);
  }
  return lines;
}

function engagementClause(
  visible: DerivedMembership[],
  subscribed: number,
  hits: HitIndex,
  input: DerivedRetentionInput
): string {
  if (!input.engagementReadable) return " Feature participation is not available.";
  const count = (signal: string) =>
    input.withheldSignals.includes(signal)
      ? "not available"
      : String(
          visible.filter((member) =>
            eventsDuring(hits, member, signal).some((at) => at >= member.startMs && at < member.startMs + 30 * DAY_MS)
          ).length
        );
  return ` Still subscribed at day 30: ${subscribed}. History available ${visible.length}. Attributed coaching reply in the first 30 paid days ${count("coaching_reply")}. Goal Win ${count("goal_win")}. Proud Moment ${count("proud_moment")}.`;
}

function activityMembers(input: DerivedRetentionInput): DerivedMembership[] {
  return input.monthly.filter((member) => member.activityEligible);
}

const LEAVING_SIGNALS: { id: string; label: string; floor: number | null }[] = [
  { id: "coaching", label: "Accepted coaching text", floor: null },
  { id: "coaching_reply", label: "Attributed coaching reply", floor: null },
  { id: "goal_win", label: "Goal Win", floor: null },
  { id: "proud_moment", label: "Proud Moment", floor: null },
  { id: "ask_pat", label: "Ask Pat", floor: null },
  { id: "victory_room_visited", label: "Victory Room", floor: V2_EVENT_TRACKING_START_MS },
  { id: "film_room_played", label: "Film Room play", floor: V2_EVENT_TRACKING_START_MS },
  { id: "program_start", label: "Mini-program start", floor: null },
  { id: "program_complete", label: "Mini-program completion", floor: null },
];

function matchVoluntaryWindow(
  members: DerivedMembership[],
  hits: HitIndex,
  days: number,
  nowMs: number,
  withheld: Set<string>
): {
  leavers: number;
  observations: number;
  uniqueStayers: number;
  tooShort: number;
  signals: {
    label: string;
    withheld: boolean;
    leaverHits: number;
    leaversCovered: number;
    leaversUncovered: number;
    observationHits: number;
    observationsCovered: number;
    observationsUncovered: number;
  }[];
} {
  const cache = new Map<number, { observations: number; ids: string[]; signals: { hits: number; covered: number; uncovered: number }[] }>();
  let leavers = 0;
  let tooShort = 0;
  let observations = 0;
  const unique = new Set<string>();
  const signals = LEAVING_SIGNALS.map((spec) => ({
    label: spec.label,
    withheld: withheld.has(spec.id),
    leaverHits: 0,
    leaversCovered: 0,
    leaversUncovered: 0,
    observationHits: 0,
    observationsCovered: 0,
    observationsUncovered: 0,
  }));
  for (const member of members) {
    const endMs = member.endMs;
    if (endingKind(member) !== "voluntary" || endMs == null) continue;
    const duration = endMs - member.startMs;
    if (duration < days * DAY_MS) {
      tooShort += 1;
      continue;
    }
    leavers += 1;
    const ownStart = endMs - days * DAY_MS;
    LEAVING_SIGNALS.forEach((spec, index) => {
      const signal = signals[index];
      if (!signal || signal.withheld) return;
      if (!windowCovered(ownStart, spec.floor)) {
        signal.leaversUncovered += 1;
        return;
      }
      signal.leaversCovered += 1;
      if (hasBetween(hits.get(member.clerkUserId)?.get(spec.id), ownStart, endMs)) signal.leaverHits += 1;
    });
    let matched = cache.get(duration);
    if (!matched) {
      matched = { observations: 0, ids: [], signals: LEAVING_SIGNALS.map(() => ({ hits: 0, covered: 0, uncovered: 0 })) };
      for (const other of members) {
        const at = other.startMs + duration;
        if (!continuedThrough(other, at, nowMs)) continue;
        matched.observations += 1;
        matched.ids.push(other.clerkUserId);
        const start = at - days * DAY_MS;
        LEAVING_SIGNALS.forEach((spec, index) => {
          const slot = matched?.signals[index];
          if (!slot || withheld.has(spec.id)) return;
          if (!windowCovered(start, spec.floor)) {
            slot.uncovered += 1;
            return;
          }
          slot.covered += 1;
          if (hasBetween(hits.get(other.clerkUserId)?.get(spec.id), start, at)) slot.hits += 1;
        });
      }
      cache.set(duration, matched);
    }
    observations += matched.observations;
    matched.signals.forEach((slot, index) => {
      const signal = signals[index];
      if (!signal || signal.withheld) return;
      signal.observationHits += slot.hits;
      signal.observationsCovered += slot.covered;
      signal.observationsUncovered += slot.uncovered;
    });
    for (const id of matched.ids) unique.add(id);
  }
  return { leavers, observations, uniqueStayers: unique.size, tooShort, signals };
}

function windowCovered(windowStart: number, floor: number | null): boolean {
  return floor == null || windowStart >= floor;
}

function countBands(
  members: DerivedMembership[],
  nowMs: number,
  hits: HitIndex,
  signal: string,
  label: string
): string[] {
  const bands = [
    { name: "0", test: (count: number) => count === 0 },
    { name: "1", test: (count: number) => count === 1 },
    { name: "2–3", test: (count: number) => count >= 2 && count <= 3 },
    { name: "4 or more", test: (count: number) => count >= 4 },
  ];
  return bands.map((band) => {
    const group = members.filter((member) =>
      band.test(
        eventsDuring(hits, member, signal).filter((at) => at >= member.startMs && at < member.startMs + 30 * DAY_MS)
          .length
      )
    );
    return `${label}, ${band.name}: ${group.length}. ${day60Summary(group, nowMs)} These counts are not a proven minimum.`;
  });
}

function patternLabel(member: DerivedMembership, hits: HitIndex, withheld: Set<string>): string {
  const inWindow = (signal: string, floor: number | null = null) =>
    eventsDuring(hits, member, signal).filter(
      (at) => at >= member.startMs && at < member.startMs + 30 * DAY_MS && (floor == null || at >= floor)
    );
  const has = (signal: string, floor: number | null = null) =>
    !withheld.has(signal) && inWindow(signal, floor).length > 0;
  const attributedTimes = new Set(has("coaching_reply") ? inWindow("coaching_reply") : []);
  const extraInbound = has("reply") && inWindow("reply").some((at) => !attributedTimes.has(at));
  const attributed = attributedTimes.size > 0;
  const accountability = has("accountability_yes") || has("goal_win");
  const learning =
    has("program_start") ||
    has("program_complete") ||
    has("welcome_video") ||
    has("film_room_played", V2_EVENT_TRACKING_START_MS);
  const ask = has("ask_pat");
  const proud = has("proud_moment");
  const victory = has("victory_room_visited", V2_EVENT_TRACKING_START_MS);
  const completed = has("goal_completed");
  const conversation = attributed || extraInbound;
  const flags = [conversation, accountability, learning, ask, proud, victory, completed].filter(Boolean).length;
  if (flags >= 3) return "Multi-feature participation";
  if (learning) return "Learning-oriented participation";
  if (accountability) return "Accountability-oriented participation";
  if (attributed && !extraInbound) return "Attributed coaching reply";
  if (extraInbound) return "Other non-compliance inbound";
  if (ask || proud || victory || completed) return "Other single recorded feature";
  if (has("coaching")) return "Accepted coaching text only";
  const fullyCovered = (signal: string, floor: number | null) =>
    !withheld.has(signal) && (floor == null || member.startMs >= floor);
  const uncovered =
    !fullyCovered("film_room_played", V2_EVENT_TRACKING_START_MS) ||
    !fullyCovered("victory_room_visited", V2_EVENT_TRACKING_START_MS) ||
    !fullyCovered("welcome_video", null) ||
    !fullyCovered("program_start", null) ||
    !fullyCovered("ask_pat", null) ||
    !fullyCovered("goal_win", null) ||
    !fullyCovered("proud_moment", null) ||
    !fullyCovered("coaching_reply", null) ||
    !fullyCovered("reply", null);
  if (uncovered) return "Insufficient recorded coverage";
  return "No recorded participation";
}

function day60Summary(members: DerivedMembership[], nowMs: number): string {
  const counts = countOutcomes(members, nowMs, 60);
  return `Day 60 ${formatCounts(counts, 60)}.`;
}

function platformRate(members: DerivedMembership[], nowMs: number): string {
  const eligible = members.filter((member) => subscribedAt(member, 30) && nowMs >= member.startMs + 30 * DAY_MS);
  return `${eligible.length} reached day 30. ${day60Summary(eligible, nowMs)}`;
}

function countOutcomes(members: DerivedMembership[], nowMs: number, day: number): DerivedCounts {
  const counts = blankCounts();
  for (const member of members) counts[outcomeAt(member, nowMs, day)] += 1;
  return counts;
}

function outcomeAt(member: DerivedMembership, nowMs: number, day: number): OutcomeName {
  const at = member.startMs + day * DAY_MS;
  if (nowMs < at) return "immature";
  if (!member.endKnown) return "unknown";
  if (member.open || (member.endMs != null && member.endMs >= at)) return "retained";
  return member.hasLater ? "rejoined" : "ended";
}

function annualStatus(members: DerivedMembership[]): { continuing: number; ended: number; unknown: number } {
  const counts = { continuing: 0, ended: 0, unknown: 0 };
  for (const member of members) {
    if (member.anyUnknown) counts.unknown += 1;
    else if (member.anyOpen) counts.continuing += 1;
    else counts.ended += 1;
  }
  return counts;
}

function subscribedAt(member: DerivedMembership, day: number): boolean {
  if (!member.endKnown) return false;
  const at = member.startMs + day * DAY_MS;
  return member.open || (member.endMs != null && member.endMs >= at);
}

function continuedThrough(member: DerivedMembership, atMs: number, nowMs: number): boolean {
  if (!member.endKnown || atMs < member.startMs || nowMs < atMs) return false;
  if (member.open) return true;
  return member.endMs != null && member.endMs > atMs;
}

function duringMembership(atMs: number, member: DerivedMembership): boolean {
  if (atMs < member.startMs) return false;
  if (!member.endKnown || member.open || member.endMs == null) return true;
  return atMs < member.endMs;
}

function endingKind(member: DerivedMembership): "voluntary" | "payment" | "other" | "unknown_reason" | "open" {
  if (member.open || !member.endKnown || member.endMs == null) return "open";
  if (member.reason === "cancellation_requested") return "voluntary";
  if (member.reason === "payment_failed") return "payment";
  if (member.reason) return "other";
  return "unknown_reason";
}

function endingLabel(kind: "voluntary" | "payment" | "other" | "unknown_reason"): string {
  if (kind === "voluntary") return "Voluntary endings";
  if (kind === "payment") return "Payment-failure endings";
  if (kind === "other") return "Other known endings";
  return "Unknown-reason endings";
}

type HitIndex = Map<string, Map<string, number[]>>;

function indexHits(hits: DerivedHit[]): HitIndex {
  const byClerk: HitIndex = new Map();
  for (const hit of hits) {
    if (!hit.clerkUserId || !Number.isFinite(hit.atMs)) continue;
    let signals = byClerk.get(hit.clerkUserId);
    if (!signals) {
      signals = new Map();
      byClerk.set(hit.clerkUserId, signals);
    }
    const list = signals.get(hit.signal) ?? [];
    list.push(hit.atMs);
    signals.set(hit.signal, list);
  }
  for (const signals of byClerk.values()) {
    for (const list of signals.values()) list.sort((left, right) => left - right);
  }
  return byClerk;
}

type GoalNode = {
  established: number[];
  yes: number[];
  no: number[];
  partial: number[];
  completed: number[];
  abandoned: number[];
};

type GoalIndex = { byClerk: Map<string, Map<string, GoalNode>>; unlinked: number };

function indexGoals(hits: DerivedHit[]): GoalIndex {
  const byClerk = new Map<string, Map<string, GoalNode>>();
  let unlinked = 0;
  for (const hit of hits) {
    const kind = goalKind(hit.signal);
    if (!kind) continue;
    if (!hit.commitmentId) {
      unlinked += 1;
      continue;
    }
    let commitments = byClerk.get(hit.clerkUserId);
    if (!commitments) {
      commitments = new Map();
      byClerk.set(hit.clerkUserId, commitments);
    }
    const node = commitments.get(hit.commitmentId) ?? emptyGoal();
    node[kind].push(hit.atMs);
    commitments.set(hit.commitmentId, node);
  }
  for (const commitments of byClerk.values()) {
    for (const node of commitments.values()) {
      node.established.sort((left, right) => left - right);
      node.yes.sort((left, right) => left - right);
      node.no.sort((left, right) => left - right);
      node.completed.sort((left, right) => left - right);
    }
  }
  return { byClerk, unlinked };
}

function goalKind(signal: string): keyof GoalNode | null {
  if (signal === "initial_goal") return "established";
  if (signal === "accountability_yes") return "yes";
  if (signal === "accountability_no") return "no";
  if (signal === "accountability_partial") return "partial";
  if (signal === "goal_completed") return "completed";
  if (signal === "goal_abandoned") return "abandoned";
  return null;
}

function emptyGoal(): GoalNode {
  return { established: [], yes: [], no: [], partial: [], completed: [], abandoned: [] };
}

const INTERACTION_SIGNALS = [
  "coaching",
  "coaching_reply",
  "reply",
  "accountability_yes",
  "accountability_no",
  "accountability_partial",
  "goal_win",
  "proud_moment",
  "ask_pat",
  "victory_room_visited",
  "film_room_played",
  "program_start",
  "program_complete",
  "onboarding",
  "welcome_video",
  "initial_goal",
  "goal_completed",
];

function interactionTimes(hits: HitIndex, member: DerivedMembership): number[] {
  const times: number[] = [];
  for (const signal of INTERACTION_SIGNALS) {
    for (const at of eventsDuring(hits, member, signal)) times.push(at);
  }
  times.sort((left, right) => left - right);
  return times;
}

function eventsDuring(hits: HitIndex, member: DerivedMembership, signal: string): number[] {
  const times = hits.get(member.clerkUserId)?.get(signal) ?? [];
  return times.filter((at) => duringMembership(at, member));
}

function hasBetween(times: number[] | undefined, start: number, end: number): boolean {
  if (!times) return false;
  for (const at of times) {
    if (at >= end) break;
    if (at >= start) return true;
  }
  return false;
}

function distinctDaysIn(times: number[], start: number, end: number): number {
  const days = new Set<string>();
  for (const at of times) {
    if (at >= end) break;
    if (at >= start) days.add(utcDay(at));
  }
  return days.size;
}

function consecutiveWeeks(times: number[], nowMs: number): number {
  const weeks = new Set(times.map(utcWeek));
  let cursor = nowMs;
  if (!weeks.has(utcWeek(cursor))) cursor -= 7 * DAY_MS;
  let streak = 0;
  while (weeks.has(utcWeek(cursor)) && streak < 520) {
    streak += 1;
    cursor -= 7 * DAY_MS;
  }
  return streak;
}

function acquisitionMap(input: DerivedRetentionInput): Map<string, DerivedAcquisition> {
  const byClerk = new Map<string, DerivedAcquisition>();
  if (!input.acquisitionReadable) return byClerk;
  for (const row of input.acquisition) {
    if (!byClerk.has(row.clerkUserId)) byClerk.set(row.clerkUserId, row);
  }
  return byClerk;
}

function attributionValue(
  row: DerivedAcquisition | undefined,
  field: "source" | "campaign" | "content" | "landing"
): string {
  if (field === "source") return sourceLabel(row?.source);
  const value = row?.[field];
  return value && value.trim() ? value.trim() : "Unknown";
}

function sourceLabel(source: string | null | undefined): string {
  return source && source.trim() ? source.trim() : "Unknown";
}

function attributionTitle(field: "source" | "campaign" | "content" | "landing"): string {
  if (field === "source") return "Source";
  if (field === "campaign") return "Campaign";
  if (field === "content") return "Acquisition content";
  return "Landing page";
}

function preferenceLabel(kind: PreferenceKind): string {
  if (kind === "product_default") return "Product default on a saved row";
  if (kind === "no_row") return "No preference row";
  if (kind === "explicit_default") return "Explicit schedule matching 7:00 every day";
  if (kind === "customized") return "Customized schedule";
  if (kind === "paused") return "Paused coaching";
  return "Invalid stored schedule";
}

function feedbackJoinLine(): string[] {
  return [
    "Feedback rows are not joined to these endings. A feedback row in this read has no subscription id, and this report does not invent one.",
  ];
}

function storedWinLines(wins: StoredWinFacts | null | undefined): string[] {
  if (wins == null || wins.status === "not_in_calculation") {
    return ["Stored Goal Wins and Proud Moments are not split in this calculation. That is not zero."];
  }
  if (wins.status !== "ready") {
    return ["The stored-win split could not be completed for every member. It is unavailable, not zero. Active-only achievement retention stays in its own section."];
  }
  return [
    `Stored Goal Wins: active ${wins.activeGoalWins}, hidden ${wins.hiddenGoalWins}, other status ${wins.otherGoalWins}. Goal Wins with no goal id ${wins.goalWinsWithoutGoal}. Those are not counted as a second goal. Members with stored Goal Wins on two or more goals: ${wins.membersWithTwoOrMoreGoals}. Hidden rows are historical records, not the active achievement count.`,
    `Stored Proud Moments: active and not an onboarding milestone ${wins.activeProudMoments}, hidden ${wins.hiddenProudMoments}, automatic onboarding milestones ${wins.onboardingProudMoments}. The voluntary accomplishment comparison uses active non-onboarding Proud Moments. This split does not.`,
  ];
}

function coachingOutcomeLines(facts: CoachingOutcomeFacts | null | undefined): string[] {
  if (facts == null || facts.status === "not_in_calculation") {
    return ["Inbound coaching job outcomes are not in this calculation. That is not zero."];
  }
  if (facts.status !== "ready") return [facts.note];
  return [
    facts.note,
    `Inbound coaching jobs: pending ${num(facts.pending)}, processing ${num(facts.processing)}, sent ${num(facts.sent)}, failed ${num(facts.failed)}, needs manual review ${num(facts.needsManualReview)}. Pending and processing are not terminal failures. Manual review is not a failed send. A failed job is the stored terminal status. It is not proof the member was silent, paused, or opted out.`,
  ];
}

function instrumentCapacityLines(read: InstrumentRead | null | undefined): string[] {
  const warnings = read?.capacityWarnings ?? [];
  if (warnings.length === 0) return [];
  return warnings;
}

function smsLine(
  sms: { accepted: number | null; delivered: number | null; failedOrUndelivered: number | null } | null
): string {
  if (!sms) return "Operational SMS counts remain in the journey section. Accepted is not confirmed delivery.";
  return `Operational SMS counts already in the journey section: provider-accepted ${num(sms.accepted)}, lifecycle status delivered ${num(sms.delivered)}, failed or undelivered ${num(sms.failedOrUndelivered)}. The lifecycle status is not a delivery callback. Accepted is not confirmed delivery. A row with no provider message id is in none of these counts. Historical accepted texts are not labeled delivered.`;
}

function deliveryEvidenceLine(evidence: DerivedRetentionInput["deliveryEvidence"]): string {
  if (evidence == null) {
    return "Delivery evidence is not in this calculation. Historical accepted texts are not confirmed delivered.";
  }
  if (evidence.status !== "ready") return evidence.note;
  return `Delivery evidence rows: provider acceptance ${num(evidence.accepted)}, carrier-reported delivery ${num(evidence.delivered)}, undelivered ${num(evidence.undelivered)}, failed ${num(evidence.failed)}, no evidence yet ${num(evidence.withoutEvidence)}. The denominator is rows with a delivery_state plus rows still empty. Carrier-reported delivery is not proof the member read the text and is not a guaranteed handset confirmation.`;
}

function formatCounts(counts: DerivedCounts, day: number): string {
  return `D${day} ${rate(counts.retained, counts.retained + counts.ended + counts.rejoined)}. Continuously retained ${counts.retained}. Ended ${counts.ended}. Rejoined ${counts.rejoined}. Unknown ${counts.unknown}. Not old enough ${counts.immature}.`;
}

function rate(retained: number, mature: number): string {
  if (mature <= 0) return "Not available";
  return `${Math.round((100 * retained) / mature)}% (${retained} of ${mature})`;
}

function medianText(values: number[]): string {
  if (values.length === 0) return "Not available";
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
  return `${value} among ${values.length}`;
}

function blankCounts(): DerivedCounts {
  return { retained: 0, ended: 0, rejoined: 0, unknown: 0, immature: 0 };
}

function daysAfter(start: number, at: number): number {
  return Math.floor((at - start) / DAY_MS);
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcMonth(ms: number): string {
  return utcDay(ms).slice(0, 7);
}

function utcWeek(ms: number): string {
  const date = new Date(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function num(value: number | null): string {
  return value == null ? "Not available" : String(value);
}

function emptyClass(clerkUserId: string, kind: PreferenceKind): CurrentPreferenceClass {
  return {
    clerkUserId,
    kind,
    enabledDays: null,
    clock: null,
    allDaysOff: false,
    weekdaysOff: false,
  };
}

function sameSchedule(left: SmsWeeklySchedule, right: SmsWeeklySchedule): boolean {
  return SMS_WEEKDAYS.every((day) => left[day] === right[day]);
}

function ownerOf(
  schedule: SmsWeeklySchedule,
  timezone: string | null | undefined,
  nowMs: number
): "morning_owner" | "evening_owner" | "both_owners" | "unresolved" | "none" {
  const minutes = SMS_WEEKDAYS.map((day) => schedule[day]).filter((minute): minute is number => minute != null);
  if (minutes.length === 0) return "none";
  const zone = timezone?.trim() ?? "";
  if (!zone) return "unresolved";
  const owners = minutes.map((minute) =>
    proactiveOwnerForSavedLocalMinute({ localMinute: minute, timeZone: zone, onMs: nowMs })
  );
  if (owners.some((owner) => owner == null)) return "unresolved";
  if (owners.every((owner) => owner === "morning")) return "morning_owner";
  if (owners.every((owner) => owner === "evening")) return "evening_owner";
  return "both_owners";
}

function filmIdentityLines(input: DerivedRetentionInput): string[] {
  if (input.platformStatus === "not_in_calculation") {
    return ["Film identities are not in this calculation. That is not zero."];
  }
  if (input.platformStatus === "unavailable") {
    return ["Film identities could not be read. That is not zero. A missing play is not a failed play."];
  }
  const daysByFilmMember = new Map<string, Set<string>>();
  let withId = 0;
  let withoutId = 0;
  const films = new Set<string>();
  const repeatMembers = new Set<string>();
  for (const row of input.platformRows) {
    if (row.signal !== "film_play" || row.atMs < V2_EVENT_TRACKING_START_MS) continue;
    if (!row.filmId) {
      withoutId += 1;
      continue;
    }
    withId += 1;
    films.add(row.filmId);
    const key = `${row.filmId}\n${row.clerkUserId}`;
    const days = daysByFilmMember.get(key) ?? new Set<string>();
    days.add(utcDay(row.atMs));
    daysByFilmMember.set(key, days);
    if (days.size >= 2) repeatMembers.add(row.clerkUserId);
  }
  return [
    `Film Room plays already loaded, from October 28, 2026: ${withId + withoutId}. Plays with a stored film id: ${withId}. Plays with no film id: ${withoutId}. Distinct film ids: ${films.size}. Members with the same film on two or more recorded days: ${repeatMembers.size}. A play is not completion. Individual titles are not listed.`,
  ];
}
