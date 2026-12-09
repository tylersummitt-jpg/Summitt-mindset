/**
 * Customer-journey counts for the retention report.
 * Clocks and hits already exist. This does not read the database.
 */

import { V2_EVENT_TRACKING_START_MS } from "@/lib/retention-activity-periods";

const DAY_MS = 86_400_000;
const SMALL_SAMPLE = 15;

/** Must stay equal to LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE. Not imported here: that module is server-only. */
export const JOURNEY_MEMORY_INDEX_FLOOR_MS = Date.parse("2026-12-08T15:39:22.000Z");

export const JOURNEY_CHECKPOINTS = [0, 1, 7, 14, 30, 90, 120] as const;

export const JOURNEY_PERIODS = [
  { label: "Day 0", startDay: 0, endDayExclusive: 1 },
  { label: "Day 1", startDay: 1, endDayExclusive: 2 },
  { label: "Days 2–7", startDay: 2, endDayExclusive: 8 },
  { label: "Days 8–14", startDay: 8, endDayExclusive: 15 },
  { label: "Days 15–30", startDay: 15, endDayExclusive: 31 },
  { label: "Days 31–90", startDay: 31, endDayExclusive: 91 },
  { label: "Days 91–120", startDay: 91, endDayExclusive: 121 },
] as const;

export const JOURNEY_SIGNALS = [
  { id: "onboarding", label: "Onboarding completion" },
  { id: "first_recorded_activation", label: "First recorded goal activation" },
  { id: "new_active_goal", label: "New active goal creation" },
  { id: "new_saved_goal", label: "New saved goal creation" },
  { id: "welcome_video", label: "Welcome video engagement" },
  { id: "coaching", label: "Accepted coaching text" },
  { id: "reply", label: "Non-compliance inbound message" },
  { id: "coaching_reply", label: "Attributed coaching reply" },
  { id: "goal_win", label: "Goal Win" },
  { id: "proud_moment", label: "Proud Moment after onboarding" },
  { id: "onboarding_proud", label: "Onboarding Proud Moment" },
  { id: "goal_completed", label: "Completed goal" },
  { id: "victory_room_visited", label: "Victory Room visit" },
  { id: "film_room_played", label: "Film Room play" },
  { id: "ask_pat", label: "Ask Pat question" },
  { id: "program_start", label: "Mini-program start" },
  { id: "program_complete", label: "Mini-program completion" },
] as const;

const EARLY_COMPARISON_IDS = JOURNEY_SIGNALS.map((signal) => signal.id);

/**
 * Journey milestones from goal events already loaded.
 * initial_goal stays goal_created_active and goal_created_saved so the goal cycle does not change.
 * activated is a first-activation milestone only. It is not labeled as onboarding.
 */
export function goalEstablishmentHits(events: Array<{
  clerkUserId: string;
  atMs: number;
  eventType: string;
  commitmentId?: string | null;
}>): Array<{ clerkUserId: string; atMs: number; signal: string; commitmentId: string | null }> {
  const hits: Array<{ clerkUserId: string; atMs: number; signal: string; commitmentId: string | null }> = [];
  const first = new Map<string, { atMs: number; commitmentId: string | null }>();
  for (const event of events) {
    if (!event.clerkUserId || !Number.isFinite(event.atMs)) continue;
    const commitmentId = event.commitmentId ?? null;
    if (event.eventType === "goal_created_active" || event.eventType === "goal_created_saved") {
      hits.push({
        clerkUserId: event.clerkUserId,
        atMs: event.atMs,
        signal: "initial_goal",
        commitmentId,
      });
    }
    if (event.eventType === "goal_created_active") {
      hits.push({ clerkUserId: event.clerkUserId, atMs: event.atMs, signal: "new_active_goal", commitmentId });
    } else if (event.eventType === "goal_created_saved") {
      hits.push({ clerkUserId: event.clerkUserId, atMs: event.atMs, signal: "new_saved_goal", commitmentId });
    }
    if (event.eventType === "activated" || event.eventType === "goal_created_active") {
      const current = first.get(event.clerkUserId);
      if (!current || event.atMs < current.atMs) {
        first.set(event.clerkUserId, { atMs: event.atMs, commitmentId });
      }
    }
  }
  for (const [clerkUserId, activation] of first) {
    hits.push({
      clerkUserId,
      atMs: activation.atMs,
      signal: "first_recorded_activation",
      commitmentId: activation.commitmentId,
    });
  }
  return hits;
}

export type JourneyPopulation = "monthly_paid" | "annual_paid" | "trial";

export type JourneyTrialOutcome =
  | "running"
  | "converted"
  | "canceled"
  | "ended_unpaid"
  | "unresolved";

export type JourneyMember = {
  key: string;
  clerkUserId: string | null;
  clockMs: number;
  population: JourneyPopulation;
  endMs: number | null;
  endKnown: boolean;
  open: boolean;
  deleted: boolean;
  unreadable: boolean;
  trialOutcome?: JourneyTrialOutcome;
  /** Payment time on this same subscription. Absent when this attempt did not convert. Null when it converted and the payment time is unknown. */
  convertedAtMs?: number | null;
  /**
   * End of this attempt's trial window. Null means the trial length is unknown.
   * Undefined means the caller did not supply one and the payment or end time is used.
   */
  attemptEndMs?: number | null;
};

export type JourneyHit = {
  clerkUserId: string;
  atMs: number;
  signal: string;
};

export type JourneySmsDelivery = {
  accepted: number | null;
  delivered: number | null;
  failedOrUndelivered: number | null;
  nonComplianceInbound: number | null;
};

export type CustomerJourney = {
  status: "ready" | "not_in_report";
  notes: string[];
  lines: string[];
};

export function customerJourneyNotInReport(): CustomerJourney {
  return {
    status: "not_in_report",
    notes: [],
    lines: [
      "CUSTOMER JOURNEY",
      "Journey counts are not in this saved report. That is not zero. Generate the report again.",
    ],
  };
}

export function buildCustomerJourney(args: {
  nowMs: number;
  members: JourneyMember[];
  hits: JourneyHit[];
  sms: JourneySmsDelivery;
  trialOmittedByCeiling: number;
  withheldSignals?: string[];
}): CustomerJourney {
  const notes = [
    "Day 0 is the first 24 hours. Day 1 is the next 24 hours. Cumulative includes every event from the clock through the end of that day. A period count is only that slice.",
    "Each checkpoint lists its own eligible, immature, ended, converted, and unobservable counts. Those counts are not added across days.",
    "Trial rows are attempts, not people. An earlier attempt does not inherit a later payment. Paid rows use the first continuous paid period.",
    "Deleted, missing Clerk id, unread history, and a feature before it was instrumented are unobservable, not inactivity. Goal Wins and later Proud Moments are active rows. Onboarding Proud Moments are separate. Hidden wins are excluded.",
    "Onboarding completion is the recorded intake time. It is not a goal event. First recorded goal activation is the earliest activated or goal_created_active event. It is not proof that event was onboarding. New active goal creation is goal_created_active. New saved goal creation is goal_created_saved. A created event without one of those is not counted. A goal event before this clock is not a new event in this period. Trial activation stays on the trial attempt. Active state already established at paid entry is in the simultaneous-goal lines, not as a new paid-period activation.",
    "These comparisons do not show that a feature caused someone to stay or to pay.",
  ];
  const withheld = new Set(args.withheldSignals ?? []);
  const indexed = indexJourneyHits(args.members, args.hits);
  const lines = ["CUSTOMER JOURNEY", ...notes];
  lines.push(smsLine(args.sms));
  if (args.trialOmittedByCeiling > 0) {
    lines.push(
      `${args.trialOmittedByCeiling} trial members were outside the product-history ceiling. They are not counted as inactive.`
    );
  }
  for (const population of ["monthly_paid", "annual_paid", "trial"] as const) {
    const members = args.members.filter((member) => member.population === population);
    lines.push(
      ...populationLines(
        population,
        members,
        indexed.hitsByMember,
        args.nowMs,
        withheld,
        population === "trial" ? indexed.ambiguousEvents : 0
      )
    );
  }
  lines.push(...eraLines(args.members.filter((member) => member.population === "monthly_paid")));
  return { status: "ready", notes, lines };
}

function populationLines(
  population: JourneyPopulation,
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  nowMs: number,
  withheld: Set<string>,
  ambiguousEvents = 0
): string[] {
  const title =
    population === "monthly_paid"
      ? "MONTHLY PAID JOURNEY"
      : population === "annual_paid"
        ? "ANNUAL PAID JOURNEY"
        : "TRIAL-START JOURNEY";
  if (members.length === 0) {
    return [
      title,
      population === "trial"
        ? "No trial attempts in this read."
        : "No members in this paid cohort.",
    ];
  }
  const people = new Set(members.map((member) => member.clerkUserId ?? member.key)).size;
  const lines = [
    title,
    population === "trial"
      ? `Trial attempts in this read: ${members.length}. Unique people: ${people}. ${trialOutcomeSentence(members)} Counts are attempts. An earlier attempt does not inherit a later payment.`
      : `Members in this paid cohort: ${members.length}. Annual time inside a prepaid year is not a renewal.`,
  ];
  if (population === "trial" && ambiguousEvents > 0) {
    lines.push(
      `${ambiguousEvents} events fell during more than one trial attempt. They are not assigned to an attempt.`
    );
  }
  for (const signal of JOURNEY_SIGNALS) {
    if (withheld.has(signal.id)) {
      lines.push(`${signal.label}: Unavailable. This read did not finish. Missing rows are not zero.`);
      continue;
    }
    lines.push(...checkpointLines(signal.label, members, hitsByMember, signal.id, nowMs));
    lines.push(periodLine(signal.label, members, hitsByMember, signal.id, nowMs));
  }
  if (population === "trial") lines.push(...trialComparisonLines(members, hitsByMember, nowMs));
  lines.push(...featureLines(population, members, hitsByMember));
  return lines;
}

function checkpointLines(
  label: string,
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  signal: string,
  nowMs: number
): string[] {
  return JOURNEY_CHECKPOINTS.map((day) => {
    const cell = checkpointCell(members, hitsByMember, signal, day, nowMs);
    const small = cell.eligible > 0 && cell.eligible < SMALL_SAMPLE ? " Small sample." : "";
    return `${label}. Day ${day} cumulative: ${cell.reached} of ${cell.eligible}. Immature ${cell.immature}. Ended before this checkpoint ${cell.endedBefore}, of whom ${cell.reachedThenEnded} had the event before ending. Converted before this checkpoint ${cell.convertedBefore}, of whom ${cell.reachedThenConverted} had the event before paying. That is not an early cancellation. Unobservable ${cell.unobservable}.${small}`;
  });
}

function periodLine(
  label: string,
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  signal: string,
  nowMs: number
): string {
  const cells = JOURNEY_PERIODS.map((period) =>
    periodCell(members, hitsByMember, signal, period.startDay, period.endDayExclusive, nowMs)
  );
  return `${label}, during ${JOURNEY_PERIODS.map((period) => period.label).join(", ")}: ${cells
    .map((cell) => `${cell.used} of ${cell.eligible}`)
    .join(", ")}. Period counts are not cumulative.`;
}

function trialOutcomeSentence(members: JourneyMember[]): string {
  const count = (outcome: JourneyTrialOutcome) =>
    members.filter((member) => member.trialOutcome === outcome).length;
  return `Converted ${count("converted")}. Canceled during the trial ${count("canceled")}. Ended unpaid ${count("ended_unpaid")}. Unresolved ${count("unresolved")}. Still running ${count("running")}.`;
}

type Cell = {
  reached: number;
  used: number;
  eligible: number;
  immature: number;
  endedBefore: number;
  reachedThenEnded: number;
  convertedBefore: number;
  reachedThenConverted: number;
  unobservable: number;
};

function checkpointCell(
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  signal: string,
  day: number,
  nowMs: number
): Cell {
  const checkpointEnd = (member: JourneyMember) => member.clockMs + (day + 1) * DAY_MS;
  return placeMembers(members, hitsByMember, signal, nowMs, checkpointEnd, (member) => member.clockMs);
}

function periodCell(
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  signal: string,
  startDay: number,
  endDayExclusive: number,
  nowMs: number
): Cell {
  return placeMembers(
    members,
    hitsByMember,
    signal,
    nowMs,
    (member) => member.clockMs + endDayExclusive * DAY_MS,
    (member) => member.clockMs + startDay * DAY_MS
  );
}

function placeMembers(
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  signal: string,
  nowMs: number,
  windowEnd: (member: JourneyMember) => number,
  windowStart: (member: JourneyMember) => number
): Cell {
  const cell: Cell = {
    reached: 0,
    used: 0,
    eligible: 0,
    immature: 0,
    endedBefore: 0,
    reachedThenEnded: 0,
    convertedBefore: 0,
    reachedThenConverted: 0,
    unobservable: 0,
  };
  for (const member of members) {
    if (member.deleted || member.unreadable || !member.clerkUserId) {
      cell.unobservable += 1;
      continue;
    }
    const end = windowEnd(member);
    const start = windowStart(member);
    const hits = memberHits(hitsByMember, member);
    const occurred = hits.some((hit) => eventInWindow(hit, member, signal, start, end));
    if (member.trialOutcome === "converted" && (member.convertedAtMs == null || member.attemptEndMs === null)) {
      cell.unobservable += 1;
      continue;
    }
    if (member.convertedAtMs != null && member.convertedAtMs < end) {
      cell.convertedBefore += 1;
      if (occurred) cell.reachedThenConverted += 1;
      continue;
    }
    if (nowMs < end) {
      cell.immature += 1;
      continue;
    }
    if (!member.endKnown) {
      cell.unobservable += 1;
      continue;
    }
    if (!member.open && member.endMs != null && member.endMs < end) {
      cell.endedBefore += 1;
      if (occurred) cell.reachedThenEnded += 1;
      continue;
    }
    if (signalTrackedFrom(signal) != null && start < (signalTrackedFrom(signal) as number)) {
      cell.unobservable += 1;
      continue;
    }
    cell.eligible += 1;
    if (occurred) {
      cell.reached += 1;
      cell.used += 1;
    }
  }
  return cell;
}

function eventInWindow(
  hit: JourneyHit,
  member: JourneyMember,
  signal: string,
  start: number,
  end: number
): boolean {
  if (hit.signal !== signal) return false;
  if (hit.atMs < start || hit.atMs >= end || hit.atMs < member.clockMs) return false;
  const cap = attemptCap(member);
  if (cap === "unknown") return false;
  if (cap != null && hit.atMs >= cap) return false;
  return true;
}

function countedJourneyHit(hit: JourneyHit, member: JourneyMember, signal: string): boolean {
  if (hit.signal !== signal || hit.atMs < member.clockMs) return false;
  const cap = attemptCap(member);
  if (cap === "unknown") return false;
  if (cap != null && hit.atMs >= cap) return false;
  return true;
}

function memberHits(hitsByMember: Map<string, JourneyHit[]>, member: JourneyMember): JourneyHit[] {
  const key = member.population === "trial" ? member.key : member.clerkUserId;
  if (!key) return [];
  return hitsByMember.get(key) ?? [];
}

function indexJourneyHits(
  members: JourneyMember[],
  hits: JourneyHit[]
): { hitsByMember: Map<string, JourneyHit[]>; ambiguousEvents: number } {
  const trials = members.filter((member) => member.population === "trial" && member.clerkUserId);
  const hitsByMember = new Map<string, JourneyHit[]>();
  let ambiguousEvents = 0;
  const push = (key: string, hit: JourneyHit) => {
    const list = hitsByMember.get(key) ?? [];
    list.push(hit);
    hitsByMember.set(key, list);
  };
  for (const hit of hits) {
    push(hit.clerkUserId, hit);
    const matched = trials.filter((member) => hitInAttempt(hit, member));
    if (matched.length > 1) {
      ambiguousEvents += 1;
      continue;
    }
    const attempt = matched[0];
    if (attempt && attempt.key !== hit.clerkUserId) push(attempt.key, hit);
  }
  return { hitsByMember, ambiguousEvents };
}

function hitInAttempt(hit: JourneyHit, member: JourneyMember): boolean {
  if (hit.clerkUserId !== member.clerkUserId || hit.atMs < member.clockMs) return false;
  const cap = attemptCap(member);
  if (cap === "unknown") return false;
  if (cap != null && hit.atMs >= cap) return false;
  return true;
}

/** Null is an open attempt. "unknown" means the attempt boundary cannot be read. */
function attemptCap(member: JourneyMember): number | null | "unknown" {
  if (member.population !== "trial") {
    if (!member.open && member.endMs != null) return member.endMs;
    return null;
  }
  if (member.trialOutcome === "converted" && (member.convertedAtMs == null || member.attemptEndMs === null)) {
    return "unknown";
  }
  if (member.trialOutcome !== "converted" && member.trialOutcome !== "running" && !member.endKnown) {
    return "unknown";
  }
  const caps: number[] = [];
  if (member.attemptEndMs != null && Number.isFinite(member.attemptEndMs)) caps.push(member.attemptEndMs);
  if (member.convertedAtMs != null && Number.isFinite(member.convertedAtMs)) caps.push(member.convertedAtMs);
  if (!member.open && member.endMs != null) caps.push(member.endMs);
  if (caps.length === 0) return null;
  return Math.min(...caps);
}

function signalTrackedFrom(signal: string): number | null {
  if (signal === "victory_room_visited" || signal === "film_room_played") return V2_EVENT_TRACKING_START_MS;
  return null;
}

export function journeyCoverageIsSummedAcrossCheckpoints(lines: readonly string[]): boolean {
  return lines.some(
    (line) => /before the checkpoint \d/.test(line) && !line.includes("this checkpoint")
  );
}

function featureLines(
  population: JourneyPopulation,
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>
): string[] {
  const lines: string[] = [];
  const observable = members.filter(
    (member) => member.clerkUserId && !member.deleted && !member.unreadable && member.endKnown
  );
  lines.push(
    `${populationLabel(population)} feature use on or after the clock, among ${observable.length} observable members. A member who never has the event is not confirmed inactive when the event was not instrumented.`
  );
  for (const signal of JOURNEY_SIGNALS) {
    let membersUsed = 0;
    let repeat = 0;
    let events = 0;
    let notInstrumented = 0;
    let unknownConversion = 0;
    for (const member of observable) {
      if (member.trialOutcome === "converted" && (member.convertedAtMs == null || member.attemptEndMs === null)) {
        unknownConversion += 1;
        continue;
      }
      const matched = memberHits(hitsByMember, member).filter((hit) =>
        countedJourneyHit(hit, member, signal.id)
      );
      if (
        signalTrackedFrom(signal.id) != null &&
        member.clockMs < (signalTrackedFrom(signal.id) as number) &&
        matched.length === 0
      ) {
        notInstrumented += 1;
        continue;
      }
      events += matched.length;
      if (matched.length > 0) membersUsed += 1;
      if (matched.length > 1) repeat += 1;
    }
    const denominator = observable.length - notInstrumented - unknownConversion;
    lines.push(
      `${populationLabel(population)}, ${signal.label}: ${membersUsed} members, ${events} events, ${repeat} members more than once. Recorded among ${denominator} members.${notInstrumented > 0 ? ` ${notInstrumented} members started before this event was recorded and had no later event. They are not non-users.` : ""}${unknownConversion > 0 ? ` ${unknownConversion} converted trials have no payment time. Their events are not counted as trial activity.` : ""}`
    );
  }
  return lines;
}

function trialComparisonLines(
  members: JourneyMember[],
  hitsByMember: Map<string, JourneyHit[]>,
  nowMs: number
): string[] {
  const lines: string[] = [];
  const resolved = members.filter(
    (member) =>
      member.trialOutcome === "converted" ||
      member.trialOutcome === "canceled" ||
      member.trialOutcome === "ended_unpaid"
  );
  lines.push(
    "Trial conversion comparisons use resolved trials only. Running and unresolved trials are not failures. The event must fall in the first 24 hours and before payment. A trial that ends or converts inside those 24 hours is not given a shorter window and is not called inactive."
  );
  for (const signalId of EARLY_COMPARISON_IDS) {
    const label = JOURNEY_SIGNALS.find((signal) => signal.id === signalId)?.label ?? signalId;
    let usedConverted = 0;
    let used = 0;
    let unusedConverted = 0;
    let unused = 0;
    let immature = 0;
    let convertedEarly = 0;
    let endedEarly = 0;
    let unknownConversion = 0;
    for (const member of resolved) {
      if (!member.clerkUserId || member.deleted || member.unreadable) continue;
      if (member.trialOutcome === "converted" && (member.convertedAtMs == null || member.attemptEndMs === null)) {
        unknownConversion += 1;
        continue;
      }
      const dayEnd = member.clockMs + DAY_MS;
      if (member.convertedAtMs != null && member.convertedAtMs < dayEnd) {
        convertedEarly += 1;
        continue;
      }
      if (!member.open && member.endMs != null && member.endMs < dayEnd) {
        endedEarly += 1;
        continue;
      }
      if (nowMs < dayEnd) {
        immature += 1;
        continue;
      }
      const did = memberHits(hitsByMember, member).some(
        (hit) =>
          hit.signal === signalId &&
          hit.atMs >= member.clockMs &&
          hit.atMs < dayEnd &&
          (member.convertedAtMs == null || hit.atMs < member.convertedAtMs)
      );
      const converted = member.trialOutcome === "converted";
      if (did) {
        used += 1;
        if (converted) usedConverted += 1;
      } else {
        unused += 1;
        if (converted) unusedConverted += 1;
      }
    }
    lines.push(
      `${label} during the first 24 hours of the trial, then converted: ${usedConverted} of ${used}. Without that event: ${unusedConverted} of ${unused}. Not old enough for 24 hours: ${immature}. Converted before 24 hours: ${convertedEarly}. Ended before 24 hours: ${endedEarly}. Conversion time unknown: ${unknownConversion}.${used < SMALL_SAMPLE || unused < SMALL_SAMPLE ? " Small sample." : ""} This is not proof the event caused payment.`
    );
  }
  return lines;
}

function eraLines(members: JourneyMember[]): string[] {
  const beforeEvents = members.filter((member) => member.clockMs < V2_EVENT_TRACKING_START_MS).length;
  const afterEvents = members.length - beforeEvents;
  const beforeMemory = members.filter((member) => member.clockMs < JOURNEY_MEMORY_INDEX_FLOOR_MS).length;
  const afterMemory = members.length - beforeMemory;
  return [
    `Monthly members with a first paid start before October 28, 2026: ${beforeEvents}. On or after that date: ${afterEvents}. Victory Room and Film Room were not recorded before that date.`,
    `Monthly members with a first paid start before December 8, 2026 15:39:22 UTC: ${beforeMemory}. On or after that floor: ${afterMemory}. That is the lifetime-memory indexing floor. It is not a claim that the release changed retention.`,
  ];
}

function smsLine(sms: JourneySmsDelivery): string {
  const text = (value: number | null) => (value == null ? "Not available" : String(value));
  return `Coaching texts in this read: accepted ${text(sms.accepted)}. Confirmed delivered ${text(sms.delivered)}. Failed or undelivered ${text(sms.failedOrUndelivered)}. Non-compliance inbound messages ${text(sms.nonComplianceInbound)}. Accepted means a provider message id and a status other than failed, undelivered, or send_failed. Confirmed delivered means the stored status is exactly delivered. The coaching send records sent when the provider accepts. It does not record a later delivered callback. Sent is not confirmed delivery. A missing read is not zero.`;
}

function populationLabel(population: JourneyPopulation): string {
  if (population === "monthly_paid") return "Monthly";
  if (population === "annual_paid") return "Annual";
  return "Trial-start";
}

export function formatCustomerJourney(journey: CustomerJourney | undefined): string[] {
  if (!journey || journey.status !== "ready") return customerJourneyNotInReport().lines;
  if (journeyCoverageIsSummedAcrossCheckpoints(journey.lines)) {
    return [
      "CUSTOMER JOURNEY",
      "This saved report added the same attempts across checkpoints. That sum is not a count of people or attempts. Generate the report again. It is not zero.",
    ];
  }
  return journey.lines;
}
