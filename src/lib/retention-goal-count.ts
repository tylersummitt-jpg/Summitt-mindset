/**
 * Simultaneous active-goal history from commitment events already loaded.
 * No database read and no change to how goals are written.
 * Time before the first recorded activation is unknown, not zero.
 */

export const MULTI_GOAL_INDEX_MIGRATION_MS = Date.parse("2026-12-07T14:00:00.000Z");
/**
 * Paid start until the first recorded activation, when that activation is
 * within this lead. Those hours are unobserved. They are not zero goals.
 * This version time of the one-active index is not a verified deploy instant.
 */
export const ONBOARDING_ACTIVATION_LEAD_MS = 24 * 60 * 60 * 1000;

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const PATTERN_DAYS = 30;
const EARLY_DAYS = 7;
const CHANGE_WINDOW_DAYS = 14;
/** Descriptive label only. It is not a finding that change is a problem. */
const FREQUENT_CHANGES = 4;

export type GoalCountKind =
  | "activate"
  | "reactivate"
  | "pause"
  | "complete"
  | "abandon"
  | "supersede"
  | "delete"
  | "replace"
  | "saved"
  | "refine";

/** Machine identity from gp2:{plan}:{ordinal}/{groupSize}:{pair}:{opId}. */
export type GoalCompoundIdentity = {
  planId: string;
  ordinal: number;
  groupSize: number;
  pair: 0 | 1;
  opId: string;
  incoming: boolean;
};

export type GoalCountEvent = {
  clerkUserId: string;
  commitmentId: string | null;
  atMs: number;
  kind: GoalCountKind;
  eventId: string;
  /** Present only when the replacement event payload says role incoming. */
  replacementRole?: "incoming" | null;
  /** Set only for a well-formed gp2 request identity. */
  compound?: GoalCompoundIdentity | null;
  /** gp2: prefix that is not a well-formed compound identity. */
  malformedCompound?: boolean;
  /** Unchanged lifecycle or refinement. It completes a group and does not move the roster. */
  countNeutral?: boolean;
};

export type GoalCountMember = {
  clerkUserId: string;
  startMs: number;
  endMs: number | null;
  endKnown: boolean;
  open: boolean;
  hasLater: boolean;
  reason: string | null;
  anyOpen: boolean;
  anyUnknown: boolean;
  activityEligible: boolean;
};

export type GoalCountHit = {
  clerkUserId: string;
  atMs: number;
  signal: string;
  commitmentId?: string | null;
};

export type GoalSample = { atMs: number; count: number };

export type GoalCountTimeline = {
  clerkUserId: string;
  status: "known" | "partial" | "unknown";
  reason: string | null;
  knownFromMs: number | null;
  knownUntilMs: number | null;
  samples: GoalSample[];
  replacements: number;
  replacementAtMs: number[];
  completions: number;
  completionAtMs: number[];
  abandons: number;
  reactivations: number;
  maxCount: number;
  distinctActivated: number;
  distinctSaved: number;
  countChanges: number;
};

type CountChange = { atMs: number; from: number; to: number };

const UP = new Set<GoalCountKind>(["activate", "reactivate"]);
const DOWN = new Set<GoalCountKind>(["pause", "complete", "abandon", "supersede", "delete"]);

export function goalCountKind(eventType: string): GoalCountKind | null {
  switch (eventType) {
    case "goal_created_active":
    case "activated":
      return "activate";
    case "goal_reactivated":
    case "resumed":
      return "reactivate";
    case "goal_paused":
    case "paused":
      return "pause";
    case "goal_completed_by_member":
    case "completed":
      return "complete";
    case "abandoned":
      return "abandon";
    case "superseded":
      return "supersede";
    case "goal_soft_deleted":
      return "delete";
    case "goal_replaced":
      return "replace";
    case "goal_created_saved":
      return "saved";
    default:
      return null;
  }
}

const COMPOUND_REQUEST =
  /^gp2:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9][0-9]?)\/([1-9][0-9]?):([01]):([a-z][a-z0-9_]{0,15})$/i;

/**
 * Structural parse of a coordinator request id.
 * A gp2 prefix that does not match is malformed, not a standalone request.
 * Anything else is not a compound identity.
 */
export function parseCompoundGoalRequest(
  requestId: string | null | undefined
): GoalCompoundIdentity | "malformed" | null {
  if (!requestId) return null;
  if (!requestId.startsWith("gp2:")) return null;
  const match = COMPOUND_REQUEST.exec(requestId);
  if (!match) return "malformed";
  const ordinal = Number(match[2]);
  const groupSize = Number(match[3]);
  if (!Number.isInteger(ordinal) || !Number.isInteger(groupSize)) return "malformed";
  if (ordinal < 1 || groupSize < 1 || groupSize > 32 || ordinal > groupSize) return "malformed";
  return {
    planId: match[1].toLowerCase(),
    ordinal,
    groupSize,
    pair: match[4] === "1" ? 1 : 0,
    opId: match[5],
    incoming: false,
  };
}

/** PostgreSQL char_length counts Unicode characters. JavaScript string.length does not. */
export function pgCharLength(value: string): number {
  return Array.from(value).length;
}

export function canonicalGoalOpKey(clerkUserId: string, requestId: string, incoming: boolean): string {
  const body = `goal_op:v1:${pgCharLength(clerkUserId)}:${clerkUserId}:${pgCharLength(requestId)}:${requestId}`;
  return incoming ? `${body}:incoming` : body;
}

const COMPOUND_OPERATION: Record<string, string[]> = {
  goal_created_active: ["create_active"],
  goal_created_saved: ["create_saved"],
  goal_paused: ["pause"],
  goal_completed_by_member: ["complete"],
  goal_reactivated: ["reactivate"],
  goal_soft_deleted: ["soft_delete"],
  goal_replaced: ["replace"],
  goal_refined: ["goal_refine"],
  goal_refinement_unchanged: ["goal_refine"],
  goal_operation_unchanged: ["create_active", "create_saved", "pause", "complete", "reactivate", "soft_delete", "replace"],
};

/**
 * Compound events must match the canonical length-prefixed key.
 * A primary replacement has no role. The incoming event has role incoming and the :incoming suffix.
 * Standalone historical events are left to the caller.
 */
export function assessCompoundEvent(args: {
  clerkUserId: string;
  requestId: string | null;
  idempotencyKey: string | null;
  role: string | null;
  eventType: string;
  operation: string | null;
}): { compound: GoalCompoundIdentity | null; malformed: boolean; countNeutral: boolean; kind: GoalCountKind | null } {
  const parsed = parseCompoundGoalRequest(args.requestId);
  const neutral = args.eventType === "goal_operation_unchanged" || args.eventType === "goal_refined" || args.eventType === "goal_refinement_unchanged";
  const kind =
    args.eventType === "goal_refined" || args.eventType === "goal_refinement_unchanged" || args.eventType === "goal_operation_unchanged"
      ? "refine"
      : goalCountKind(args.eventType);
  if (parsed == null) return { compound: null, malformed: false, countNeutral: neutral, kind };
  if (parsed === "malformed" || !kind) return { compound: null, malformed: true, countNeutral: neutral, kind };
  const suffix = (args.idempotencyKey ?? "").endsWith(":incoming");
  const incomingRole = args.role === "incoming";
  if (incomingRole !== suffix || args.role != null && args.role !== "incoming") {
    return { compound: null, malformed: true, countNeutral: neutral, kind };
  }
  if (!args.requestId || !args.idempotencyKey || args.idempotencyKey !== canonicalGoalOpKey(args.clerkUserId, args.requestId, suffix)) {
    return { compound: null, malformed: true, countNeutral: neutral, kind };
  }
  const allowed = COMPOUND_OPERATION[args.eventType];
  if (!allowed || !args.operation || !allowed.includes(args.operation)) {
    return { compound: null, malformed: true, countNeutral: neutral, kind };
  }
  if ((parsed.pair === 1) !== (args.eventType === "goal_replaced")) {
    return { compound: null, malformed: true, countNeutral: neutral, kind };
  }
  return {
    compound: { ...parsed, incoming: suffix },
    malformed: false,
    countNeutral: neutral,
    kind,
  };
}

/**
 * Standalone history keeps an explicit incoming role.
 * A valid compound event uses its canonical suffix.
 * Malformed compound evidence does not fall back to standalone role interpretation.
 */
export function replacementRoleFromEvidence(args: {
  role: string | null;
  compoundIncoming: boolean | null;
  malformed: boolean;
}): "incoming" | null {
  if (args.malformed) return null;
  if (args.compoundIncoming != null) return args.compoundIncoming ? "incoming" : null;
  return args.role === "incoming" ? "incoming" : null;
}

export function buildGoalCountTimelines(events: GoalCountEvent[]): Map<string, GoalCountTimeline> {
  const byClerk = new Map<string, GoalCountEvent[]>();
  for (const event of events) {
    if (!event.clerkUserId) continue;
    const list = byClerk.get(event.clerkUserId) ?? [];
    list.push(event);
    byClerk.set(event.clerkUserId, list);
  }
  const timelines = new Map<string, GoalCountTimeline>();
  for (const [clerkUserId, list] of byClerk) {
    timelines.set(clerkUserId, replayGoalCount(clerkUserId, list));
  }
  return timelines;
}

export function describeGoalCounts(args: {
  nowMs: number;
  monthly: GoalCountMember[];
  annual: GoalCountMember[];
  hits: GoalCountHit[];
  transitions: GoalCountEvent[] | null | undefined;
}): { behavior: string[]; cancellation: string[]; limit: string } {
  if (args.transitions === undefined) {
    return {
      behavior: [
        "Simultaneous active-goal history was not supplied to this calculation. Missing history is unknown, not zero active goals.",
      ],
      cancellation: ["Goal behavior before cancellation was not supplied to this calculation."],
      limit: "Simultaneous active-goal history was not part of this calculation.",
    };
  }
  if (args.transitions === null) {
    return {
      behavior: [
        "Simultaneous active-goal history is unavailable because the goal-event read stopped. That is not zero active goals.",
      ],
      cancellation: [
        "Goal behavior before cancellation is unavailable because the goal-event read stopped.",
      ],
      limit:
        "Simultaneous active-goal history is unavailable when the 20,000-row goal-event read stops. The cap is unchanged. A stopped read is not zero.",
    };
  }

  const timelines = buildGoalCountTimelines(args.transitions);
  const hits = indexHits(args.hits);
  const monthly = eligible(args.monthly);
  const annual = eligible(args.annual);
  return {
    behavior: behaviorLines(args.nowMs, monthly, annual, timelines, hits),
    cancellation: cancellationLines(args.nowMs, monthly, timelines, hits),
    limit: LIMIT,
  };
}

const LIMIT =
  "Simultaneous active-goal counts use recorded activation, pause, resume, completion, abandonment, replacement, deletion, and reactivation events. Time before the first activation is unknown, not zero. Today's active count is not used as history. A created event without an activation is not an active goal. Legacy guided replacement could activate the new goal without a deactivation event for the old one. A replay that would show two active goals before the one-active index was dropped is unknown from that event. The goal-cycle lines still use goal_created_active and goal_created_saved. This count also uses activated, resumed, and goal_replaced. A replacement uses payload role incoming when that key is present. Event order is not a direction. A gp2 compound plan is one roster transition at the latest event time in that complete group. That time is the latest recorded lifecycle event, not the database commit time. An incomplete or inconsistent compound group stops the count from its earliest event and is not a partial roster. Prescribed frequency is not a historical series in this read, so wins are not divided by scheduled opportunities. Daily and non-daily goals are not separated. Silence is not a miss. The pattern rows include attributed replies, independent inbound, accountability, and active days from hits already loaded. Film Room, Victory Room, programs, and platform activity are not crossed with every goal pattern. The 20,000-row cap is unchanged.";

function behaviorLines(
  nowMs: number,
  monthly: GoalCountMember[],
  annual: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>
): string[] {
  const boundary = new Date(MULTI_GOAL_INDEX_MIGRATION_MS).toISOString();
  return [
    `Simultaneous active goals are reconstructed from recorded transitions. This is not today's count. Events that share a timestamp are applied together, so a replacement pair does not pass through zero. A complete gp2 compound plan is also one transition, at the latest event time in the group, not at each operation and not at a commit timestamp. An incomplete compound group stops history from its earliest event. A member is known from the first recorded activation until an inconsistent transition. Before that activation the count is unknown, not zero. A first activation within 24 hours after paid start is onboarding. Those hours are unobserved, not zero goals, and the first 7 and 30 paid-day patterns run from that activation through the membership day. An activation during a trial before paid start is already known at paid start. A first activation after 24 hours does not fill the earlier days. Two or more simultaneous goals are not reported before ${boundary}. That instant is the migration version time, not an independently verified production deployment instant.`,
    coverageLine("Monthly", monthly, timelines),
    coverageLine("Annual", annual, timelines),
    "A partial timeline keeps the known interval and stops at the inconsistent event. Later events for that member are not reconstructed and are not called zero. Today's active goals are not written backward over that gap. One later activation does not rebuild the whole roster. A consistent timeline is reconstructed from the first recorded activation, including a second active goal after the version time. A person who is not in these paid cohorts is not in these rows.",
    timeShareLine("Monthly", monthly, timelines, nowMs),
    timeShareLine("Annual", annual, timelines, nowMs),
    lifetimeLine(monthly, annual, timelines),
    ...patternBlock(nowMs, monthly, timelines, hits),
    earlyPatternLine(nowMs, monthly, timelines),
    timingLine(nowMs, monthly, timelines, hits),
    ...transitionLines(nowMs, monthly, timelines, hits),
    winLine(monthly, timelines, hits, nowMs),
    cycleLine(monthly, timelines, hits, nowMs),
    "These associations are descriptive. Adding or removing a goal is not shown here as the cause of a later renewal or cancellation.",
  ];
}

function coverageLine(
  label: string,
  members: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>
): string {
  let known = 0;
  let partial = 0;
  let unknown = 0;
  for (const member of members) {
    const status = timelines.get(member.clerkUserId)?.status ?? "unknown";
    if (status === "known") known += 1;
    else if (status === "partial") partial += 1;
    else unknown += 1;
  }
  return `${label} timelines: known ${known}, partial ${partial}, unknown ${unknown}. Unknown is not zero active goals. Partial stops at the first inconsistent transition and is not called consistent.`;
}

function timeShareLine(
  label: string,
  members: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  nowMs: number
): string {
  const totals = new Map<number, number>();
  let paid = 0;
  let membersWithTime = 0;
  for (const member of members) {
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline) continue;
    const share = timeByCount(timeline, member.startMs, observationEnd(member, timeline, nowMs));
    let memberPaid = 0;
    for (const [count, ms] of share) {
      totals.set(count, (totals.get(count) ?? 0) + ms);
      memberPaid += ms;
    }
    if (memberPaid > 0) {
      paid += memberPaid;
      membersWithTime += 1;
    }
  }
  if (paid <= 0) {
    return `${label} known paid time: no denominator. That is not zero days at every count.`;
  }
  const parts = [0, 1, 2, 3].map((count) => {
    const ms = totals.get(count) ?? 0;
    return `${count} goals ${days(ms)} days (${percent(ms, paid)})`;
  });
  const more = [...totals.entries()].filter(([count]) => count >= 4).reduce((sum, [, ms]) => sum + ms, 0);
  parts.push(`4 or more ${days(more)} days (${percent(more, paid)})`);
  return `${label} known paid time across ${membersWithTime} members, ${days(paid)} days: ${parts.join(", ")}. The denominator is known paid time only.`;
}

function lifetimeLine(
  monthly: GoalCountMember[],
  annual: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>
): string {
  const members = [...monthly, ...annual];
  let replacements = 0;
  let changes = 0;
  let reachedTwo = 0;
  let reachedThree = 0;
  let activated = 0;
  let saved = 0;
  let known = 0;
  const gaps: number[] = [];
  for (const member of members) {
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline || timeline.status === "unknown") continue;
    known += 1;
    replacements += timeline.replacements;
    changes += timeline.countChanges;
    if (timeline.maxCount >= 2) reachedTwo += 1;
    if (timeline.maxCount >= 3) reachedThree += 1;
    activated += timeline.distinctActivated;
    saved += timeline.distinctSaved;
    let previous: number | null = null;
    for (const sample of timeline.samples) {
      if (timeline.knownUntilMs != null && sample.atMs >= timeline.knownUntilMs) break;
      if (previous != null && sample.count !== countBefore(timeline, sample.atMs)) {
        gaps.push(sample.atMs - previous);
      }
      if (previous == null || sample.count !== countBefore(timeline, sample.atMs)) previous = sample.atMs;
    }
  }
  const gap = median(gaps);
  return `Known or partial timelines: ${known}. Distinct activated goals ${activated}. Saved goals ${saved}. A goal can be in both if it was saved and later activated. Reached two simultaneous ${reachedTwo}. Reached three ${reachedThree}. Count changes ${changes}. Atomic replacements with no count change ${replacements}. Median days between count changes ${gap == null ? "no denominator" : gap.toFixed(1)} among ${gaps.length} gaps. Replacements overlap the pattern rows below. They are not a separate retention class.`;
}

function patternBlock(
  nowMs: number,
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>
): string[] {
  const eligibleStart = monthly.filter((member) => member.startMs >= MULTI_GOAL_INDEX_MIGRATION_MS);
  const tooEarly = monthly.length - eligibleStart.length;
  const endedEarly = eligibleStart.filter((member) => endedBefore(member, PATTERN_DAYS));
  const matureWindow = eligibleStart.filter(
    (member) => !endedBefore(member, PATTERN_DAYS) && subscribedThrough(member, PATTERN_DAYS)
  );
  const groups = new Map<string, GoalCountMember[]>();
  let unknownWindow = 0;
  for (const member of matureWindow) {
    const timeline = timelines.get(member.clerkUserId);
    const span = classificationWindow(timeline, member.startMs, member.startMs + PATTERN_DAYS * DAY);
    if (!span) {
      unknownWindow += 1;
      continue;
    }
    const key = patternKey(timeline, span.from, span.to);
    const list = groups.get(key) ?? [];
    list.push(member);
    groups.set(key, list);
  }
  const rows = [
    ["steady-0", "Consistently zero"],
    ["steady-1", "Consistently one"],
    ["steady-2", "Consistently two"],
    ["steady-3", "Consistently three"],
    ["above-limit", "Outside the three-goal limit"],
    ["frequent", "Frequently changing"],
    ["changed", "Changed count"],
  ] as const;
  return [
    `First 30 paid days, monthly members who started on or after the multi-goal version time and were still subscribed through day 30. The observed window starts at paid start, or at the first activation when that activation is within 24 hours. Later goal changes are not used. Precedence: any count of four or more is outside the three-goal product limit, then ${FREQUENT_CHANGES} or more count changes, then one unchanged count, then any other change. ${FREQUENT_CHANGES} is a descriptive label, not a finding that change is a problem. Attributed replies are coaching_reply hits. Independent inbound is a reply at a different time. Accountability events are recorded yes, no, and partial. An active day is a UTC day in the observed window with one of those or a Goal Win. Annual members are not in these rates.`,
    ...rows.map(([key, label]) => patternRow(label, groups.get(key) ?? [], timelines, hits, nowMs, PATTERN_DAYS, [60, 90, 180])),
    `Started before multiple goals could be stored: monthly ${tooEarly}. They are not in the rows above.`,
    `Ended before day 30: monthly ${endedEarly.length}. They are not in the rows above and are not counted as zero wins.`,
    `First 30 days not fully known: monthly ${unknownWindow}. They are not classified as consistently any count.`,
  ];
}

function earlyPatternLine(
  nowMs: number,
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>
): string {
  const ready = monthly.filter((member) => {
    if (member.startMs < MULTI_GOAL_INDEX_MIGRATION_MS || !subscribedThrough(member, EARLY_DAYS)) return false;
    return classificationWindow(timelines.get(member.clerkUserId), member.startMs, member.startMs + EARLY_DAYS * DAY) != null;
  });
  const keyFor = (member: GoalCountMember) => {
    const span = classificationWindow(
      timelines.get(member.clerkUserId),
      member.startMs,
      member.startMs + EARLY_DAYS * DAY
    );
    return span ? patternKey(timelines.get(member.clerkUserId), span.from, span.to) : "unclassified";
  };
  const one = ready.filter((member) => keyFor(member) === "steady-1");
  const two = ready.filter((member) => keyFor(member) === "steady-2");
  const three = ready.filter((member) => keyFor(member) === "steady-3");
  const above = ready.filter((member) => keyFor(member) === "above-limit");
  const changed = ready.filter((member) => {
    const key = keyFor(member);
    return key === "changed" || key === "frequent";
  });
  return `First 7 paid days versus later D30, same onboarding rule, still subscribed through day 7. The 14-day classification window is not a separate table. Consistently one: ${compactOutcome(one, nowMs, 30)}. Consistently two: ${compactOutcome(two, nowMs, 30)}. Consistently three: ${compactOutcome(three, nowMs, 30)}. Outside the three-goal limit: ${compactOutcome(above, nowMs, 30)}. Any count change: ${compactOutcome(changed, nowMs, 30)}.`;
}

function timingLine(
  nowMs: number,
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>
): string {
  const ready = monthly.filter(
    (member) =>
      member.startMs >= MULTI_GOAL_INDEX_MIGRATION_MS &&
      subscribedThrough(member, PATTERN_DAYS) &&
      classificationWindow(timelines.get(member.clerkUserId), member.startMs, member.startMs + PATTERN_DAYS * DAY) !=
        null
  );
  const bands = [
    ["days 0–7", (day: number) => day >= 0 && day < 8],
    ["days 8–14", (day: number) => day >= 8 && day < 15],
    ["days 15–30", (day: number) => day >= 15 && day < 30],
  ] as const;
  const grouped = new Map<string, GoalCountMember[]>(bands.map(([label]) => [label, []]));
  const stillOne: GoalCountMember[] = [];
  const alreadyTwo: GoalCountMember[] = [];
  const winsBefore: number[] = [];
  const daysToTwo: number[] = [];
  const daysToThree: number[] = [];
  const winsBeforeThree: number[] = [];
  let zeroWinsBefore = 0;
  let zeroWinsBeforeThree = 0;
  let reachedTwo = 0;
  const reachedThree: GoalCountMember[] = [];
  const belowThree: GoalCountMember[] = [];
  for (const member of ready) {
    const timeline = timelines.get(member.clerkUserId);
    const span = classificationWindow(timeline, member.startMs, member.startMs + PATTERN_DAYS * DAY);
    if (!timeline || !span) continue;
    const opening = countAt(timeline, span.from);
    const third = firstCountAtLeast(timeline, 3, span.to);
    if (third == null) belowThree.push(member);
    else {
      reachedThree.push(member);
      if (third >= member.startMs) {
        daysToThree.push((third - member.startMs) / DAY);
        const beforeThird = (hits.get(member.clerkUserId) ?? []).filter(
          (hit) => hit.signal === "goal_win" && hit.atMs >= span.from && hit.atMs < third
        ).length;
        winsBeforeThree.push(beforeThird);
        if (beforeThird === 0) zeroWinsBeforeThree += 1;
      }
    }
    const second = firstCountAtLeast(timeline, 2, span.to);
    if (opening != null && opening >= 2) {
      alreadyTwo.push(member);
      continue;
    }
    if (second == null) {
      if (patternKey(timeline, span.from, span.to) === "steady-1") stillOne.push(member);
      continue;
    }
    reachedTwo += 1;
    const day = (second - member.startMs) / DAY;
    daysToTwo.push(day);
    const band = bands.find(([, test]) => test(day));
    if (band) grouped.get(band[0])?.push(member);
    if (opening === 1) {
      const before = winsBetween(hits, member, timeline, span.from, second, 1);
      winsBefore.push(before);
      if (before === 0) zeroWinsBefore += 1;
    }
  }
  const bandText = bands
    .map(([label]) => `${label}: ${compactOutcome(grouped.get(label) ?? [], nowMs, 60)}`)
    .join(". ");
  const beforeMedian = median(winsBefore);
  const twoDays = median(daysToTwo);
  const threeDays = median(daysToThree);
  const beforeThird = median(winsBeforeThree);
  return `Second and third simultaneous goals during the first 30 paid days, among members still subscribed through day 30. Everyone in this comparison had already reached day 30, so a later add is not given a survival advantage. ${bandText}. Still one at day 30: ${compactOutcome(stillOne, nowMs, 60)}. Already two when the observed window opened: members ${alreadyTwo.length}. Members who reached two: ${reachedTwo}. Median membership days to first reach two: ${twoDays == null ? "no denominator" : twoDays.toFixed(1)}. Median Goal Wins while one goal was active, before that second goal: ${beforeMedian == null ? "no denominator" : beforeMedian.toFixed(1)}. Zero wins before the second goal: ${zeroWinsBefore}. That is not a prerequisite. Median membership days to first reach three: ${threeDays == null ? "no denominator" : threeDays.toFixed(1)}. Median Goal Wins before that third goal: ${beforeThird == null ? "no denominator" : beforeThird.toFixed(1)}. Zero wins before the third goal: ${zeroWinsBeforeThree}. Reached three during the first 30 paid days: ${compactOutcome(reachedThree, nowMs, 60)}. Still below three at day 30: ${compactOutcome(belowThree, nowMs, 60)}. A win count is not a prerequisite for adding a goal.`;
}

function transitionLines(
  nowMs: number,
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>
): string[] {
  const wanted = ["0 to 1", "1 to 2", "1 to 3", "2 to 3", "3 to 2", "3 to 1", "2 to 1", "1 to 0"];
  const buckets = new Map<string, { observations: number; members: Set<string>; before: number; after: number; usable: number; ended: number; immature: number }>();
  for (const label of wanted) buckets.set(label, blankBucket());
  const replacements = blankBucket();
  for (const member of monthly) {
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline || timeline.status === "unknown") continue;
    const seen = new Set<string>();
    for (const change of countChanges(timeline)) {
      const label = `${change.from} to ${change.to}`;
      const bucket = buckets.get(label) ?? blankBucket();
      buckets.set(label, bucket);
      observeWindow(bucket, member, timeline, change.atMs, nowMs, hits, seen);
    }
    for (const atMs of timeline.replacementAtMs) {
      if (timeline.knownUntilMs != null && atMs >= timeline.knownUntilMs) continue;
      observeWindow(replacements, member, timeline, atMs, nowMs, hits, seen);
    }
  }
  const lines = [
    "Within-member 14-day windows compare Goal Wins before and after one transition. The window is used only when both sides are known, the member was subscribed for both sides, and no other count change or replacement falls inside it. A member who ends before the after-window is counted separately and is not entered as zero wins. 7-day and 30-day windows are not separate tables.",
  ];
  for (const label of wanted) {
    const bucket = buckets.get(label);
    if (!bucket || bucket.observations === 0) continue;
    lines.push(bucketLine(label, bucket));
  }
  if (replacements.observations > 0) lines.push(bucketLine("Replacement, count unchanged", replacements));
  if (lines.length === 1) lines.push("No recorded count change or replacement had a 14-day observation.");
  return lines;
}

function winLine(
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>,
  nowMs: number
): string {
  const byCount = new Map<number, { wins: number; memberMs: number; goalMs: number; memberWins: number[] }>();
  let spread = 0;
  let concentrated = 0;
  let multi = 0;
  const streaks: number[] = [];
  let partials = 0;
  let misses = 0;
  let recovered = 0;
  let membersWithMiss = 0;
  for (const member of monthly) {
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline || timeline.status === "unknown" || timeline.knownFromMs == null) continue;
    const end = observationEnd(member, timeline, nowMs);
    const share = timeByCount(timeline, member.startMs, end);
    const memberHits = (hits.get(member.clerkUserId) ?? []).filter(
      (hit) => hit.atMs >= member.startMs && hit.atMs < end && countAt(timeline, hit.atMs) != null
    );
    const goalsWithWins = new Set<string>();
    const winTimes: number[] = [];
    for (const hit of memberHits) {
      if (hit.signal === "goal_win") {
        const count = countAt(timeline, hit.atMs);
        if (count == null) continue;
        const node = byCount.get(count) ?? { wins: 0, memberMs: 0, goalMs: 0, memberWins: [] };
        node.wins += 1;
        byCount.set(count, node);
        winTimes.push(hit.atMs);
        if (hit.commitmentId) goalsWithWins.add(hit.commitmentId);
      } else if (hit.signal === "accountability_partial") partials += 1;
      else if (hit.signal === "accountability_no") misses += 1;
    }
    for (const [count, ms] of share) {
      const node = byCount.get(count) ?? { wins: 0, memberMs: 0, goalMs: 0, memberWins: [] };
      node.memberMs += ms;
      node.goalMs += ms * count;
      byCount.set(count, node);
    }
    for (const [count, node] of byCount) {
      if ((share.get(count) ?? 0) > 0) {
        const wins = memberHits.filter((hit) => hit.signal === "goal_win" && countAt(timeline, hit.atMs) === count).length;
        node.memberWins.push(wins);
      }
    }
    if (timeline.maxCount >= 2) {
      multi += 1;
      if (goalsWithWins.size >= 2) spread += 1;
      else if (goalsWithWins.size === 1) concentrated += 1;
    }
    if (winTimes.length > 0) streaks.push(longestStreak(winTimes, timeline.knownFromMs));
    const recoveredMember = recoveredAfterMiss(memberHits, end);
    if (recoveredMember.hadMiss) membersWithMiss += 1;
    if (recoveredMember.recovered) recovered += 1;
  }
  const pieces = [0, 1, 2, 3].map((count) => {
    const node = byCount.get(count);
    if (!node || node.memberMs <= 0) return `${count} active: no denominator`;
    const mid = median(node.memberWins);
    return `${count} active: wins ${node.wins}, wins/member-week ${perWeek(node.wins, node.memberMs)}, wins/active-goal-week ${count === 0 ? "no denominator" : perWeek(node.wins, node.goalMs)}, median wins/member ${mid == null ? "no denominator" : mid.toFixed(1)}`;
  });
  const streak = median(streaks);
  return `Stored Goal Wins during known paid time, including hidden rows, at occurred_at. A yes is not a Goal Win. ${pieces.join(". ")}. Members with two or more simultaneous goals and wins on two or more goals: ${spread} of ${multi}. Wins on only one of those goals: ${concentrated} of ${multi}. Median longest run of epoch weeks with a Goal Win: ${streak == null ? "no denominator" : streak.toFixed(1)} among ${streaks.length}. Recorded partials ${partials}. Recorded misses ${misses} across ${membersWithMiss} members. A later yes on the same goal ${recovered}. Silence is not a miss.`;
}

function cycleLine(
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>,
  nowMs: number
): string {
  let completedThenActivated = 0;
  let repeated = 0;
  let finishedAtZero = 0;
  const toFirst: number[] = [];
  const toNext: number[] = [];
  let zeroWins = 0;
  let zeroMs = 0;
  for (const member of monthly) {
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline || timeline.status === "unknown") continue;
    const changes = countChanges(timeline);
    const followed = timeline.completionAtMs.filter((at) =>
      changes.some((change) => change.atMs > at && change.to > change.from)
    );
    if (followed.length > 0) completedThenActivated += 1;
    if (followed.length >= 2) repeated += 1;
    const last = timeline.samples[timeline.samples.length - 1];
    if (last && last.count === 0 && timeline.completionAtMs.includes(last.atMs)) finishedAtZero += 1;
    const firstWin = (hits.get(member.clerkUserId) ?? []).find(
      (hit) => hit.signal === "goal_win" && countAt(timeline, hit.atMs) != null
    );
    if (timeline.knownFromMs != null && firstWin && firstWin.atMs >= timeline.knownFromMs) {
      toFirst.push((firstWin.atMs - timeline.knownFromMs) / DAY);
    }
    for (const at of timeline.completionAtMs) {
      const next = changes.find((change) => change.atMs > at && change.to > change.from);
      if (next) toNext.push((next.atMs - at) / DAY);
    }
    const end = observationEnd(member, timeline, nowMs);
    const share = timeByCount(timeline, member.startMs, end);
    zeroMs += share.get(0) ?? 0;
    zeroWins += (hits.get(member.clerkUserId) ?? []).filter(
      (hit) => hit.signal === "goal_win" && hit.atMs >= member.startMs && hit.atMs < end && countAt(timeline, hit.atMs) === 0
    ).length;
  }
  const first = median(toFirst);
  const next = median(toNext);
  return `Goal cycle, known monthly timelines. Median days from activation to the first stored Goal Win: ${first == null ? "no denominator" : first.toFixed(1)} among ${toFirst.length}. Completed a goal and later raised the active count: ${completedThenActivated}. Did that twice: ${repeated}. Completed down to zero active goals: ${finishedAtZero}. Median days from a completion to the next increase: ${next == null ? "no denominator" : next.toFixed(1)} among ${toNext.length}. Known time at zero: ${days(zeroMs)} days, with ${zeroWins} stored Goal Wins during it. A count of wins is not a completed goal. Completion, abandonment, pause, and deletion stay separate.`;
}

function cancellationLines(
  nowMs: number,
  monthly: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>
): string[] {
  const voluntary = monthly.filter((member) => endingKind(member) === "voluntary");
  let known = 0;
  let fell = 0;
  let zero = 0;
  let noWin = 0;
  let completedWithoutNext = 0;
  const comparisons: Array<{ band: number; ageMs: number }> = [];
  for (const member of voluntary) {
    if (member.endMs == null) continue;
    const from = member.endMs - CHANGE_WINDOW_DAYS * DAY;
    const to = member.endMs;
    const timeline = timelines.get(member.clerkUserId);
    if (!timeline || !windowKnown(timeline, from, to) || member.startMs > from) continue;
    known += 1;
    if (countFell(timeline, from, to)) fell += 1;
    if ((timeByCount(timeline, from, to).get(0) ?? 0) > 0) zero += 1;
    const wins = (hits.get(member.clerkUserId) ?? []).some(
      (hit) => hit.signal === "goal_win" && hit.atMs >= from && hit.atMs < to
    );
    if (!wins) noWin += 1;
    const completed = timeline.completionAtMs.some((at) => at >= from && at < to);
    const raised = countChanges(timeline).some((change) => change.atMs > (timeline.completionAtMs.find((at) => at >= from && at < to) ?? to) && change.atMs < to && change.to > change.from);
    if (completed && !raised) completedWithoutNext += 1;
    comparisons.push({ band: Math.floor((to - member.startMs) / (30 * DAY)), ageMs: to - member.startMs });
  }
  let observations = 0;
  let fellObservations = 0;
  let noWinObservations = 0;
  const continuerIds = new Set<string>();
  for (const comparison of comparisons) {
    for (const member of monthly) {
      const at = member.startMs + comparison.ageMs;
      const from = at - CHANGE_WINDOW_DAYS * DAY;
      const timeline = timelines.get(member.clerkUserId);
      if (Math.floor(comparison.ageMs / (30 * DAY)) !== comparison.band) continue;
      if (!continuedPast(member, at, nowMs) || member.startMs > from) continue;
      if (!timeline || !windowKnown(timeline, from, at)) continue;
      observations += 1;
      continuerIds.add(member.clerkUserId);
      if (countFell(timeline, from, at)) fellObservations += 1;
      const wins = (hits.get(member.clerkUserId) ?? []).some(
        (hit) => hit.signal === "goal_win" && hit.atMs >= from && hit.atMs < at
      );
      if (!wins) noWinObservations += 1;
    }
  }
  return [
    `Final 14 membership days before a voluntary ending, where that window is fully known. Members ${known}. Active count fell ${fell}. Any time with zero active goals ${zero}. No stored Goal Win in the window ${noWin}. Completed a goal and did not raise the active count before the ending ${completedWithoutNext}.`,
    `Continuing members in the same 30-day age band, still subscribed after the matched age, with that 14-day window fully known: ${continuerIds.size} members, ${observations} observations. Count fell ${fellObservations}. No stored Goal Win ${noWinObservations}. Payment-failure endings are not in these rows. This is not a churn score.`,
  ];
}

function patternRow(
  label: string,
  members: GoalCountMember[],
  timelines: Map<string, GoalCountTimeline>,
  hits: Map<string, GoalCountHit[]>,
  nowMs: number,
  windowDays: number,
  horizons: number[]
): string {
  if (members.length === 0) return `${label}: members 0. No win rate and no retention rate.`;
  let wins = 0;
  let goalMs = 0;
  let memberMs = 0;
  let replies = 0;
  let independent = 0;
  let accountability = 0;
  let activeDays = 0;
  const memberWins: number[] = [];
  for (const member of members) {
    const timeline = timelines.get(member.clerkUserId);
    const span = classificationWindow(timeline, member.startMs, member.startMs + windowDays * DAY);
    if (!timeline || !span) continue;
    const own = (hits.get(member.clerkUserId) ?? []).filter((hit) => hit.atMs >= span.from && hit.atMs < span.to);
    const goalWins = own.filter((hit) => hit.signal === "goal_win");
    wins += goalWins.length;
    memberWins.push(goalWins.length);
    memberMs += span.to - span.from;
    for (const [count, ms] of timeByCount(timeline, span.from, span.to)) goalMs += ms * count;
    const engagement = engagementIn(own);
    replies += engagement.replies;
    independent += engagement.independent;
    accountability += engagement.accountability;
    activeDays += engagement.activeDays;
  }
  const mid = median(memberWins);
  const rates = horizons.map((day) => horizonText(members, nowMs, day)).join(" ");
  return `${label}: members ${members.length}. Wins/member-week ${perWeek(wins, memberMs)}. Wins/active-goal-week ${perWeek(wins, goalMs)}. Median wins in the window ${mid == null ? "no denominator" : mid.toFixed(1)}. Attributed replies ${replies}. Independent inbound ${independent}. Accountability events ${accountability}. Active days ${activeDays}. ${rates}`;
}

function compactOutcome(members: GoalCountMember[], nowMs: number, day: number): string {
  if (members.length === 0) return "members 0";
  return `members ${members.length}. ${horizonText(members, nowMs, day)}`;
}

function horizonText(members: GoalCountMember[], nowMs: number, day: number): string {
  const counts = { retained: 0, ended: 0, rejoined: 0, unknown: 0, immature: 0 };
  for (const member of members) counts[outcomeAt(member, nowMs, day)] += 1;
  const mature = counts.retained + counts.ended + counts.rejoined;
  if (mature === 0) return `D${day} mature 0. Not old enough ${counts.immature}. Unknown end ${counts.unknown}.`;
  return `D${day} retained ${counts.retained} of ${mature} mature. Ended ${counts.ended}. Rejoined ${counts.rejoined}. Not old enough ${counts.immature}. Unknown end ${counts.unknown}.`;
}

function bucketLine(label: string, bucket: ReturnType<typeof blankBucket>): string {
  const before = bucket.usable > 0 ? (bucket.before / bucket.usable).toFixed(2) : "no denominator";
  const after = bucket.usable > 0 ? (bucket.after / bucket.usable).toFixed(2) : "no denominator";
  return `${label}: observations ${bucket.observations}, members ${bucket.members.size}. Usable 14-day windows ${bucket.usable}. Mean Goal Wins before ${before}, after ${after}. Ended before the after-window ${bucket.ended}. Not old enough for the after-window ${bucket.immature}.`;
}

function observeWindow(
  bucket: ReturnType<typeof blankBucket>,
  member: GoalCountMember,
  timeline: GoalCountTimeline,
  atMs: number,
  nowMs: number,
  hits: Map<string, GoalCountHit[]>,
  seen: Set<string>
): void {
  bucket.observations += 1;
  bucket.members.add(member.clerkUserId);
  const from = atMs - CHANGE_WINDOW_DAYS * DAY;
  const to = atMs + CHANGE_WINDOW_DAYS * DAY;
  if (!windowKnown(timeline, from, to) || member.startMs > from) return;
  const crowded = countChanges(timeline).some((change) => change.atMs !== atMs && change.atMs > from && change.atMs < to);
  const otherReplacement = timeline.replacementAtMs.some((time) => time !== atMs && time > from && time < to);
  if (crowded || otherReplacement) return;
  if (!member.endKnown) return;
  if (!member.open && member.endMs != null && member.endMs < to) {
    bucket.ended += 1;
    return;
  }
  if (nowMs < to) {
    bucket.immature += 1;
    return;
  }
  if (seen.has(`${member.clerkUserId}:${atMs}`)) return;
  seen.add(`${member.clerkUserId}:${atMs}`);
  const own = hits.get(member.clerkUserId) ?? [];
  bucket.before += own.filter((hit) => hit.signal === "goal_win" && hit.atMs >= from && hit.atMs < atMs).length;
  bucket.after += own.filter((hit) => hit.signal === "goal_win" && hit.atMs >= atMs && hit.atMs < to).length;
  bucket.usable += 1;
}

function blankBucket() {
  return {
    observations: 0,
    members: new Set<string>(),
    before: 0,
    after: 0,
    usable: 0,
    ended: 0,
    immature: 0,
  };
}

export function replayGoalCount(clerkUserId: string, events: GoalCountEvent[]): GoalCountTimeline {
  const timeline = blankTimeline(clerkUserId);
  const ordered = [...events].sort((left, right) => left.atMs - right.atMs || left.eventId.localeCompare(right.eventId));
  if (ordered.some((event) => (event.kind !== "refine" && !event.commitmentId) || !Number.isFinite(event.atMs))) {
    timeline.reason = "A transition had no goal id or no time. The count is unknown, not zero.";
    return timeline;
  }
  const folded = foldCompoundPlans(ordered);
  const active = new Set<string>();
  const activated = new Set<string>();
  const saved = new Set<string>();
  let started = false;
  let stopped = false;
  const halt = (atMs: number, reason: string) => {
    stopped = true;
    timeline.reason = reason;
    if (!started) {
      timeline.status = "unknown";
      timeline.samples = [];
      timeline.knownFromMs = null;
    } else {
      timeline.status = "partial";
      timeline.knownUntilMs = atMs;
    }
  };
  const steps = rosterSteps(folded.standalone, folded.bundles);
  for (const step of steps) {
    if (stopped) break;
    if (step.kind === "compound") {
      const before = new Set(active);
      const scratchActive = new Set(active);
      const scratchActivated = new Set(activated);
      const scratchSaved = new Set(saved);
      const scratchTimeline = blankTimeline(clerkUserId);
      scratchTimeline.replacements = timeline.replacements;
      scratchTimeline.completions = timeline.completions;
      scratchTimeline.abandons = timeline.abandons;
      scratchTimeline.reactivations = timeline.reactivations;
      scratchTimeline.replacementAtMs = [...timeline.replacementAtMs];
      scratchTimeline.completionAtMs = [...timeline.completionAtMs];
      let nextStarted = started;
      let failed: { reason: string } | null = null;
      for (const ordinalEvents of step.ordinals) {
        const applied = applyRosterGroup({
          group: ordinalEvents,
          active: scratchActive,
          activated: scratchActivated,
          saved: scratchSaved,
          timeline: scratchTimeline,
          atMs: ordinalEvents[0]?.atMs ?? step.atMs,
          commit: false,
          started: nextStarted,
        });
        if (!applied.ok) {
          failed = applied;
          break;
        }
        nextStarted = applied.started;
      }
      if (failed) {
        halt(step.minAtMs, failed.reason);
        break;
      }
      active.clear();
      for (const id of scratchActive) active.add(id);
      activated.clear();
      for (const id of scratchActivated) activated.add(id);
      saved.clear();
      for (const id of scratchSaved) saved.add(id);
      timeline.replacements = scratchTimeline.replacements;
      timeline.completions = scratchTimeline.completions;
      timeline.abandons = scratchTimeline.abandons;
      timeline.reactivations = scratchTimeline.reactivations;
      timeline.replacementAtMs = scratchTimeline.replacementAtMs;
      timeline.completionAtMs = scratchTimeline.completionAtMs;
      const changed = before.size !== scratchActive.size || [...before].some((id) => !scratchActive.has(id));
      if (changed) {
        commitSample(timeline, step.atMs, scratchActive.size, started);
        started = true;
      }
      continue;
    }
    const applied = applyRosterGroup({
      group: step.events,
      active,
      activated,
      saved,
      timeline,
      atMs: step.atMs,
      commit: true,
      started,
    });
    if (!applied.ok) {
      halt(step.atMs, applied.reason);
      break;
    }
    started = applied.started;
  }
  if (!stopped && folded.poisonAtMs != null) {
    halt(
      folded.poisonAtMs,
      "A compound plan is missing or inconsistent. The count is unknown from that event, not a partial roster."
    );
  }
  timeline.distinctActivated = activated.size;
  timeline.distinctSaved = saved.size;
  if (!started && !stopped) {
    timeline.status = "unknown";
    timeline.reason = "No activation was recorded. That is not zero active goals.";
  }
  return timeline;
}

function applyRosterGroup(args: {
  group: GoalCountEvent[];
  active: Set<string>;
  activated: Set<string>;
  saved: Set<string>;
  timeline: GoalCountTimeline;
  atMs: number;
  commit: boolean;
  started: boolean;
}): { ok: true; started: boolean } | { ok: false; reason: string } {
  for (const event of args.group) {
    if (event.kind === "saved" && event.commitmentId) args.saved.add(event.commitmentId);
  }
  const rest = args.group.filter(
    (event) =>
      event.kind !== "saved" &&
      event.kind !== "refine" &&
      !(event.compound && event.countNeutral)
  );
  if (rest.length === 0) return { ok: true, started: args.started };
  const replaces = rest.filter((event) => event.kind === "replace");
  const others = rest.filter((event) => event.kind !== "replace");
  const next = new Set(args.active);
  if (replaces.length > 0) {
    if (others.length > 0 || replaces.length !== 2 || replaces[0]?.commitmentId === replaces[1]?.commitmentId) {
      return { ok: false, reason: "A replacement was not one same-time pair. The count is unknown from that time, not zero." };
    }
    const direction = replacementDirection(replaces, next);
    if (!direction) {
      return {
        ok: false,
        reason:
          "A replacement pair did not identify one active outgoing goal. Direction is not taken from event order. The count is unknown from that time, not zero.",
      };
    }
    next.delete(direction.outgoing);
    next.add(direction.incoming);
    if (next.size > 1 && args.atMs < MULTI_GOAL_INDEX_MIGRATION_MS) {
      return {
        ok: false,
        reason: "The replay reached more than one active goal before the one-active index was dropped. That count is unknown, not two.",
      };
    }
    if (!args.commit && next.size > 3) {
      return { ok: false, reason: "A compound plan would leave more than three active goals. The count is unknown from that time, not four." };
    }
    args.active.clear();
    for (const id of next) args.active.add(id);
    args.activated.add(direction.incoming);
    args.timeline.replacements += 1;
    args.timeline.replacementAtMs.push(args.atMs);
    if (args.commit) commitSample(args.timeline, args.atMs, args.active.size, args.started);
    return { ok: true, started: true };
  }
  const ups = rest.filter((event) => UP.has(event.kind));
  const downs = rest.filter((event) => DOWN.has(event.kind));
  if (ups.length > 0 && downs.length > 0) {
    return { ok: false, reason: "Activation and deactivation share a timestamp and are not a replacement pair. The count is unknown from that time." };
  }
  if (ups.length === 0 && downs.length === 0) {
    return { ok: false, reason: "A transition could not be applied. The count is unknown from that time, not zero." };
  }
  if (ups.length > 0) {
    for (const event of ups) {
      const id = event.commitmentId ?? "";
      const firstSavedActivation = event.kind === "reactivate" && args.saved.has(id) && !args.activated.has(id);
      if (event.kind === "reactivate" && !args.active.has(id) && !args.activated.has(id) && !firstSavedActivation) {
        return { ok: false, reason: "A resume named a goal with no earlier activation. The count is unknown from that time, not zero." };
      }
    }
    let reactivated = 0;
    for (const event of ups) {
      const id = event.commitmentId ?? "";
      const firstSavedActivation = event.kind === "reactivate" && args.saved.has(id) && !args.activated.has(id);
      if (event.kind === "reactivate" && !next.has(id) && !firstSavedActivation) reactivated += 1;
      next.add(id);
    }
    if (next.size > 1 && args.atMs < MULTI_GOAL_INDEX_MIGRATION_MS) {
      return {
        ok: false,
        reason: "The replay reached more than one active goal before the one-active index was dropped. That count is unknown, not two.",
      };
    }
    if (!args.commit && next.size > 3) {
      return { ok: false, reason: "A compound plan would leave more than three active goals. The count is unknown from that time, not four." };
    }
    args.active.clear();
    for (const id of next) {
      args.active.add(id);
      args.activated.add(id);
    }
    args.timeline.reactivations += reactivated;
    if (args.commit) commitSample(args.timeline, args.atMs, args.active.size, args.started);
    return { ok: true, started: true };
  }
  for (const event of downs) {
    const id = event.commitmentId ?? "";
    const knownInactive = !next.has(id) && (args.saved.has(id) || args.activated.has(id));
    if (!next.has(id) && !knownInactive) {
      return {
        ok: false,
        reason:
          "A pause, completion, abandonment, or deletion named a goal that was not recorded as active. The count is unknown from that time, not zero.",
      };
    }
  }
  for (const event of downs) {
    const id = event.commitmentId ?? "";
    if (next.has(id)) next.delete(id);
    if (event.kind === "complete") {
      args.timeline.completions += 1;
      args.timeline.completionAtMs.push(args.atMs);
    }
    if (event.kind === "abandon") args.timeline.abandons += 1;
  }
  const unchanged = next.size === args.active.size && [...args.active].every((id) => next.has(id));
  args.active.clear();
  for (const id of next) args.active.add(id);
  if (unchanged && !args.started) return { ok: true, started: false };
  if (args.commit) commitSample(args.timeline, args.atMs, args.active.size, args.started);
  return { ok: true, started: true };
}

type CompoundBundle = { atMs: number; minAtMs: number; ordinals: GoalCountEvent[][] };

function foldCompoundPlans(events: GoalCountEvent[]): {
  standalone: GoalCountEvent[];
  bundles: CompoundBundle[];
  poisonAtMs: number | null;
} {
  let poisonAtMs: number | null = null;
  const note = (atMs: number) => {
    if (poisonAtMs == null || atMs < poisonAtMs) poisonAtMs = atMs;
  };
  for (const event of events) {
    if (event.malformedCompound && Number.isFinite(event.atMs)) note(event.atMs);
  }
  const byPlan = new Map<string, GoalCountEvent[]>();
  const standalone: GoalCountEvent[] = [];
  for (const event of events) {
    if (event.malformedCompound) continue;
    if (!event.compound) {
      standalone.push(event);
      continue;
    }
    const list = byPlan.get(event.compound.planId) ?? [];
    list.push(event);
    byPlan.set(event.compound.planId, list);
  }
  const bundles: CompoundBundle[] = [];
  for (const list of byPlan.values()) {
    const minAt = Math.min(...list.map((event) => event.atMs));
    if (compoundGroupProblem(list)) {
      note(minAt);
      continue;
    }
    const maxAt = Math.max(...list.map((event) => event.atMs));
    if (standalone.some((event) => event.atMs > minAt && event.atMs < maxAt)) {
      note(minAt);
      continue;
    }
    const ordinals = new Map<number, GoalCountEvent[]>();
    for (const event of list) {
      const ordinal = event.compound?.ordinal ?? 0;
      const group = ordinals.get(ordinal) ?? [];
      group.push(event);
      ordinals.set(ordinal, group);
    }
    bundles.push({
      atMs: maxAt,
      minAtMs: minAt,
      ordinals: [...ordinals.entries()]
        .sort((left, right) => left[0] - right[0])
        .map((entry) => entry[1]),
    });
  }
  if (poisonAtMs == null) return { standalone, bundles, poisonAtMs };
  return {
    standalone: standalone.filter((event) => event.atMs < poisonAtMs!),
    bundles: bundles.filter((bundle) => bundle.atMs < poisonAtMs! && bundle.minAtMs < poisonAtMs!),
    poisonAtMs,
  };
}

function compoundGroupProblem(events: GoalCountEvent[]): boolean {
  const size = events[0]?.compound?.groupSize;
  const planId = events[0]?.compound?.planId;
  if (size == null || !planId) return true;
  if (events.some((event) => event.compound?.groupSize !== size || event.compound?.planId !== planId)) return true;
  const byOrdinal = new Map<number, GoalCountEvent[]>();
  for (const event of events) {
    const ordinal = event.compound?.ordinal;
    if (ordinal == null) return true;
    const group = byOrdinal.get(ordinal) ?? [];
    group.push(event);
    byOrdinal.set(ordinal, group);
  }
  if (byOrdinal.size !== size) return true;
  const ordinalByOp = new Map<string, number>();
  for (const event of events) {
    const opId = event.compound?.opId;
    const ordinal = event.compound?.ordinal;
    if (!opId || ordinal == null) return true;
    const prior = ordinalByOp.get(opId);
    if (prior != null && prior !== ordinal) return true;
    ordinalByOp.set(opId, ordinal);
  }
  for (let ordinal = 1; ordinal <= size; ordinal += 1) {
    const group = byOrdinal.get(ordinal);
    if (!group) return true;
    const pair = group[0]?.compound?.pair;
    const opId = group[0]?.compound?.opId;
    if (group.some((event) => event.compound?.pair !== pair || event.compound?.opId !== opId)) return true;
    if (pair === 0 && group.some((event) => event.kind === "replace")) return true;
    if (pair === 1) {
      if (group.length !== 2 || group.some((event) => event.kind !== "replace")) return true;
      const incoming = group.filter((event) => event.replacementRole === "incoming" || event.compound?.incoming);
      if (incoming.length !== 1) return true;
      if (!group[0]?.commitmentId || group[0]?.commitmentId === group[1]?.commitmentId) return true;
    } else if (group.length !== 1) {
      return true;
    }
  }
  return false;
}

function rosterSteps(
  standalone: GoalCountEvent[],
  bundles: CompoundBundle[]
): Array<
  | { kind: "events"; atMs: number; events: GoalCountEvent[] }
  | { kind: "compound"; atMs: number; minAtMs: number; ordinals: GoalCountEvent[][] }
> {
  const groups: GoalCountEvent[][] = [];
  for (const event of standalone) {
    const last = groups[groups.length - 1];
    if (last && last[0]?.atMs === event.atMs) last.push(event);
    else groups.push([event]);
  }
  const steps: Array<
    | { kind: "events"; atMs: number; events: GoalCountEvent[] }
    | { kind: "compound"; atMs: number; minAtMs: number; ordinals: GoalCountEvent[][] }
  > = [
    ...groups.map((events) => ({ kind: "events" as const, atMs: events[0]?.atMs ?? 0, events })),
    ...bundles.map((bundle) => ({
      kind: "compound" as const,
      atMs: bundle.atMs,
      minAtMs: bundle.minAtMs,
      ordinals: bundle.ordinals,
    })),
  ];
  steps.sort((left, right) => left.atMs - right.atMs || (left.kind === "compound" ? -1 : 1));
  return steps;
}

function commitSample(timeline: GoalCountTimeline, atMs: number, count: number, started: boolean): void {
  if (!started) {
    timeline.status = "known";
    timeline.reason = null;
    timeline.knownFromMs = atMs;
  }
  const previous = timeline.samples[timeline.samples.length - 1];
  if (previous && previous.count === count) return;
  if (previous && previous.count !== count) timeline.countChanges += 1;
  timeline.samples.push({ atMs, count });
  if (count > timeline.maxCount) timeline.maxCount = count;
}

function blankTimeline(clerkUserId: string): GoalCountTimeline {
  return {
    clerkUserId,
    status: "unknown",
    reason: "No activation was recorded. That is not zero active goals.",
    knownFromMs: null,
    knownUntilMs: null,
    samples: [],
    replacements: 0,
    replacementAtMs: [],
    completions: 0,
    completionAtMs: [],
    abandons: 0,
    reactivations: 0,
    maxCount: 0,
    distinctActivated: 0,
    distinctSaved: 0,
    countChanges: 0,
  };
}

function countChanges(timeline: GoalCountTimeline): CountChange[] {
  const changes: CountChange[] = [];
  let previous: GoalSample | null = null;
  for (const sample of timeline.samples) {
    if (timeline.knownUntilMs != null && sample.atMs >= timeline.knownUntilMs) break;
    if (previous && previous.count !== sample.count) {
      changes.push({ atMs: sample.atMs, from: previous.count, to: sample.count });
    }
    previous = sample;
  }
  return changes;
}

function countBefore(timeline: GoalCountTimeline, atMs: number): number | null {
  let count: number | null = null;
  for (const sample of timeline.samples) {
    if (sample.atMs >= atMs) break;
    count = sample.count;
  }
  return count;
}

export function countAt(timeline: GoalCountTimeline, atMs: number): number | null {
  if (timeline.knownFromMs == null || atMs < timeline.knownFromMs) return null;
  if (timeline.knownUntilMs != null && atMs >= timeline.knownUntilMs) return null;
  let count: number | null = null;
  for (const sample of timeline.samples) {
    if (sample.atMs > atMs) break;
    count = sample.count;
  }
  return count;
}

function windowKnown(timeline: GoalCountTimeline | undefined, from: number, to: number): boolean {
  if (!timeline || timeline.status === "unknown" || timeline.knownFromMs == null) return false;
  if (timeline.knownFromMs > from) return false;
  if (timeline.knownUntilMs != null && timeline.knownUntilMs < to) return false;
  return true;
}

function patternKey(timeline: GoalCountTimeline | undefined, from: number, to: number): string {
  if (!timeline) return "unclassified";
  const startCount = countAt(timeline, from);
  if (startCount == null) return "unclassified";
  const values = new Set<number>([startCount]);
  let changes = 0;
  let previous = startCount;
  for (const sample of timeline.samples) {
    if (sample.atMs <= from || sample.atMs >= to) continue;
    if (sample.count !== previous) changes += 1;
    previous = sample.count;
    values.add(sample.count);
  }
  if ([...values].some((count) => count >= 4)) return "above-limit";
  if (changes >= FREQUENT_CHANGES) return "frequent";
  if (values.size === 1) return `steady-${startCount}`;
  return "changed";
}

function classificationWindow(
  timeline: GoalCountTimeline | undefined,
  from: number,
  to: number
): { from: number; to: number } | null {
  if (!timeline || timeline.status === "unknown" || timeline.knownFromMs == null) return null;
  if (timeline.knownUntilMs != null && timeline.knownUntilMs < to) return null;
  if (timeline.knownFromMs <= from) return { from, to };
  const gap = timeline.knownFromMs - from;
  if (gap <= ONBOARDING_ACTIVATION_LEAD_MS && timeline.knownFromMs < to) {
    return { from: timeline.knownFromMs, to };
  }
  return null;
}

function replacementDirection(
  replaces: GoalCountEvent[],
  active: Set<string>
): { outgoing: string; incoming: string } | null {
  const incomingMarked = replaces.filter((event) => event.replacementRole === "incoming");
  if (incomingMarked.length > 1) return null;
  const left = replaces[0]?.commitmentId ?? "";
  const right = replaces[1]?.commitmentId ?? "";
  if (!left || !right || left === right) return null;
  if (incomingMarked.length === 1) {
    const incoming = incomingMarked[0]?.commitmentId ?? "";
    const outgoing = incoming === left ? right : left;
    if (!incoming || !outgoing || active.has(incoming) || !active.has(outgoing)) return null;
    return { outgoing, incoming };
  }
  const leftActive = active.has(left);
  const rightActive = active.has(right);
  if (leftActive === rightActive) return null;
  return leftActive ? { outgoing: left, incoming: right } : { outgoing: right, incoming: left };
}

function engagementIn(hits: GoalCountHit[]): {
  replies: number;
  independent: number;
  accountability: number;
  activeDays: number;
} {
  const replyTimes = new Set(hits.filter((hit) => hit.signal === "coaching_reply").map((hit) => hit.atMs));
  const days = new Set<string>();
  let independent = 0;
  let accountability = 0;
  for (const hit of hits) {
    if (hit.signal === "reply" && !replyTimes.has(hit.atMs)) independent += 1;
    if (hit.signal === "accountability_yes" || hit.signal === "accountability_no" || hit.signal === "accountability_partial") {
      accountability += 1;
    }
    if (
      hit.signal === "coaching_reply" ||
      hit.signal === "reply" ||
      hit.signal === "accountability_yes" ||
      hit.signal === "accountability_no" ||
      hit.signal === "accountability_partial" ||
      hit.signal === "goal_win"
    ) {
      days.add(new Date(hit.atMs).toISOString().slice(0, 10));
    }
  }
  return { replies: replyTimes.size, independent, accountability, activeDays: days.size };
}

function firstCountAtLeast(timeline: GoalCountTimeline, count: number, beforeMs: number): number | null {
  for (const sample of timeline.samples) {
    if (sample.atMs >= beforeMs) break;
    if (timeline.knownUntilMs != null && sample.atMs >= timeline.knownUntilMs) break;
    if (sample.count >= count) return sample.atMs;
  }
  return null;
}

function timeByCount(timeline: GoalCountTimeline, from: number, to: number): Map<number, number> {
  const totals = new Map<number, number>();
  if (timeline.knownFromMs == null || to <= from) return totals;
  const start = Math.max(from, timeline.knownFromMs);
  const end = timeline.knownUntilMs == null ? to : Math.min(to, timeline.knownUntilMs);
  if (end <= start) return totals;
  let count: number | null = null;
  let cursor = start;
  for (const sample of timeline.samples) {
    if (sample.atMs > end) break;
    if (sample.atMs <= cursor) {
      count = sample.count;
      continue;
    }
    if (count == null) {
      cursor = sample.atMs;
      count = sample.count;
      continue;
    }
    totals.set(count, (totals.get(count) ?? 0) + (sample.atMs - cursor));
    cursor = sample.atMs;
    count = sample.count;
  }
  if (count != null && cursor < end) totals.set(count, (totals.get(count) ?? 0) + (end - cursor));
  return totals;
}

function observationEnd(member: GoalCountMember, timeline: GoalCountTimeline, nowMs: number): number {
  if (timeline.status === "partial" && timeline.knownUntilMs != null) return timeline.knownUntilMs;
  if (!member.endKnown) return timeline.samples[timeline.samples.length - 1]?.atMs ?? timeline.knownFromMs ?? member.startMs;
  if (member.open || member.endMs == null) return nowMs;
  return member.endMs;
}

function subscribedThrough(member: GoalCountMember, day: number): boolean {
  if (!member.endKnown) return false;
  const at = member.startMs + day * DAY;
  return member.open || (member.endMs != null && member.endMs >= at);
}

function endedBefore(member: GoalCountMember, day: number): boolean {
  if (!member.endKnown || member.open || member.endMs == null) return false;
  return member.endMs < member.startMs + day * DAY;
}

function continuedPast(member: GoalCountMember, atMs: number, nowMs: number): boolean {
  if (!member.endKnown || nowMs < atMs || atMs < member.startMs) return false;
  if (member.open) return true;
  return member.endMs != null && member.endMs > atMs;
}

function outcomeAt(
  member: GoalCountMember,
  nowMs: number,
  day: number
): "retained" | "ended" | "rejoined" | "unknown" | "immature" {
  const at = member.startMs + day * DAY;
  if (nowMs < at) return "immature";
  if (!member.endKnown) return "unknown";
  if (member.open || (member.endMs != null && member.endMs >= at)) return "retained";
  return member.hasLater ? "rejoined" : "ended";
}

function endingKind(member: GoalCountMember): "voluntary" | "payment" | "other" | "open" {
  if (member.open || !member.endKnown || member.endMs == null) return "open";
  if (member.reason === "cancellation_requested") return "voluntary";
  if (member.reason === "payment_failed") return "payment";
  return "other";
}

function countFell(timeline: GoalCountTimeline, from: number, to: number): boolean {
  let previous = countAt(timeline, from);
  if (previous == null) return false;
  for (const sample of timeline.samples) {
    if (sample.atMs <= from || sample.atMs >= to) continue;
    if (sample.count < previous) return true;
    previous = sample.count;
  }
  return false;
}

function winsBetween(
  hits: Map<string, GoalCountHit[]>,
  member: GoalCountMember,
  timeline: GoalCountTimeline,
  from: number,
  to: number,
  count: number
): number {
  return (hits.get(member.clerkUserId) ?? []).filter(
    (hit) => hit.signal === "goal_win" && hit.atMs >= from && hit.atMs < to && countAt(timeline, hit.atMs) === count
  ).length;
}

function recoveredAfterMiss(hits: GoalCountHit[], end: number): { hadMiss: boolean; recovered: boolean } {
  const byGoal = new Map<string, { no: number[]; yes: number[] }>();
  for (const hit of hits) {
    if (!hit.commitmentId || hit.atMs >= end) continue;
    if (hit.signal !== "accountability_no" && hit.signal !== "accountability_yes") continue;
    const node = byGoal.get(hit.commitmentId) ?? { no: [], yes: [] };
    if (hit.signal === "accountability_no") node.no.push(hit.atMs);
    else node.yes.push(hit.atMs);
    byGoal.set(hit.commitmentId, node);
  }
  let hadMiss = false;
  let recovered = false;
  for (const node of byGoal.values()) {
    if (node.no.length === 0) continue;
    hadMiss = true;
    if (node.no.some((at) => node.yes.some((yes) => yes > at))) recovered = true;
  }
  return { hadMiss, recovered };
}

function longestStreak(times: number[], origin: number): number {
  const weeks = [...new Set(times.map((at) => Math.floor((at - origin) / WEEK)))].sort((left, right) => left - right);
  let best = 0;
  let run = 0;
  let previous: number | null = null;
  for (const week of weeks) {
    run = previous != null && week === previous + 1 ? run + 1 : 1;
    previous = week;
    if (run > best) best = run;
  }
  return best;
}

function indexHits(hits: GoalCountHit[]): Map<string, GoalCountHit[]> {
  const byClerk = new Map<string, GoalCountHit[]>();
  for (const hit of hits) {
    if (!hit.clerkUserId || !Number.isFinite(hit.atMs)) continue;
    const list = byClerk.get(hit.clerkUserId) ?? [];
    list.push(hit);
    byClerk.set(hit.clerkUserId, list);
  }
  return byClerk;
}

function eligible(members: GoalCountMember[]): GoalCountMember[] {
  return members.filter((member) => member.activityEligible && member.clerkUserId);
}

function days(ms: number): string {
  return (ms / DAY).toFixed(1);
}

function percent(part: number, total: number): string {
  if (total <= 0) return "no denominator";
  return `${((100 * part) / total).toFixed(1)}%`;
}

function perWeek(count: number, ms: number): string {
  if (ms <= 0) return "no denominator";
  return (count / (ms / WEEK)).toFixed(2);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
