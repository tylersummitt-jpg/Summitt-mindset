/**
 * Compact retention lines from the separate instrument read.
 * These events are not mixed into the capped visit read.
 */

export const INSTRUMENT_COVERAGE_NOTE =
  "These rows begin when the recorder is deployed. Earlier time is unmeasured, including earlier on the deploy day. Nothing is backfilled.";

export const INSTRUMENT_READ_GROUPS = [
  { id: "preference", pages: 2, types: ["sms_preference_changed", "sms_preference_confirmed"] },
  { id: "film", pages: 2, types: ["film_room_progress"] },
  { id: "lesson", pages: 1, types: ["lesson_completed"] },
  { id: "payment", pages: 2, types: ["payment_failed", "payment_recovered", "annual_renewal", "cancellation_reversed"] },
  { id: "operation", pages: 1, types: ["operation_failed"] },
] as const;

export type InstrumentGroup = (typeof INSTRUMENT_READ_GROUPS)[number]["id"];

export const INSTRUMENT_PAGE_ROWS = 500;

export function instrumentGroupCap(pages: number): number {
  return pages * INSTRUMENT_PAGE_ROWS;
}

/** Warn once an observed chunk reaches about three quarters of its own cap. */
export function instrumentCapacityWarning(pages: number, observedChunkRows: number): string | null {
  const cap = instrumentGroupCap(pages);
  const warnAt = Math.floor(cap * 0.75);
  if (observedChunkRows < warnAt) return null;
  return `Capacity warning: one 80-member chunk already has ${observedChunkRows} rows of a ${cap}-row group. The warning line is ${warnAt}. A full last page makes that group unavailable and does not drop the stored rows.`;
}
const DAY_MS = 86_400_000;
const FILM_LIST_LIMIT = 15;

export type InstrumentEvent = {
  clerkUserId: string;
  atMs: number;
  eventType: string;
  payload: Record<string, unknown>;
};

export type InstrumentRead = {
  status: "ready" | "unavailable" | "not_in_calculation";
  note: string;
  events: InstrumentEvent[];
  filmTitles: Record<string, string>;
  /** Absent means every group in a ready read was covered. */
  groups?: Partial<Record<InstrumentGroup, "ready" | "unavailable">>;
  capacityWarnings?: string[];
};

export function invoicePaidEventTypes(args: {
  priorFailure: boolean;
  billingReason: string | null;
  interval: "month" | "year" | "other";
}): Array<"payment_recovered" | "annual_renewal"> {
  const types: Array<"payment_recovered" | "annual_renewal"> = [];
  if (args.priorFailure) types.push("payment_recovered");
  if (args.billingReason === "subscription_cycle" && args.interval === "year") types.push("annual_renewal");
  return types;
}

/** Recovery is written before the failure row when payment was already observed. */
export function lateFailureEventTypes(args: {
  settled: boolean;
  annualCycle: boolean;
}): Array<"payment_recovered" | "annual_renewal" | "payment_failed"> {
  if (!args.settled) return ["payment_failed"];
  const types: Array<"payment_recovered" | "annual_renewal" | "payment_failed"> = ["payment_recovered"];
  if (args.annualCycle) types.push("annual_renewal");
  types.push("payment_failed");
  return types;
}

export type InstrumentMember = {
  clerkUserId: string;
  startMs: number;
  endMs: number | null;
  endKnown: boolean;
  open: boolean;
  reason: string | null;
};

export type OnboardingFriction = {
  status: "ready" | "unavailable" | "not_in_calculation";
  note: string;
  reached: number;
  saveFailed: number;
  completionFailed: number;
  clientError: number;
  validationBlocked: number;
  incompleteAttempts: number;
  matureAfterFailure: number;
  retainedAfterFailure: number;
};

export const INSTRUMENT_EVENT_TYPES = [
  "sms_preference_changed",
  "sms_preference_confirmed",
  "film_room_progress",
  "lesson_completed",
  "payment_failed",
  "payment_recovered",
  "annual_renewal",
  "cancellation_reversed",
  "operation_failed",
] as const;

type Hit = { clerkUserId: string; atMs: number; signal: string };

const PARTICIPATION = new Set([
  "coaching_reply",
  "goal_win",
  "proud_moment",
  "ask_pat",
  "victory_room_visited",
  "film_room_played",
  "program_start",
  "program_complete",
  "lesson_completed",
]);

export function preferenceInstrumentLines(
  read: InstrumentRead | null | undefined,
  members: InstrumentMember[],
  hits: Hit[],
  nowMs: number
): string[] {
  if (read == null || read.status === "not_in_calculation") {
    return ["Preference-change history is not in this calculation. That is not zero."];
  }
  if (read.status === "unavailable" || read.groups?.preference === "unavailable") {
    return [read.status === "unavailable" ? read.note : "Preference history exceeded its own read. It is unavailable, not zero. Other instrument groups stay separate."];
  }
  const changes = read.events.filter((event) => event.eventType === "sms_preference_changed");
  const confirmations = read.events.filter((event) => event.eventType === "sms_preference_confirmed");
  const custom = changes.filter((event) => fieldList(event).includes("weekly_schedule"));
  const pauses = changes.filter((event) => isPause(event));
  const resumes = changes.filter((event) => isResume(event));
  const byMember = countByMember(changes);
  const repeats = [...byMember.values()].filter((count) => count >= 2).length;
  const starts = new Map(members.map((member) => [member.clerkUserId, member.startMs]));
  const firstCustomDays: number[] = [];
  for (const [clerk, list] of groupByMember(custom)) {
    const start = starts.get(clerk);
    const first = list.map((event) => event.atMs).sort((a, b) => a - b)[0];
    if (start == null || first == null || first < start) continue;
    firstCustomDays.push(Math.floor((first - start) / DAY_MS));
  }
  const windows = beforeAfter(changes, hits, nowMs);
  return [
    `Preference history ${INSTRUMENT_COVERAGE_NOTE} It is not reconstructed from updated_at. Today's saved schedule is not this history. A failed history write is warned and is not proof that no change occurred.`,
    `Members who confirmed the unchanged default: ${uniqueMembers(confirmations)}. Members with a recorded schedule change: ${uniqueMembers(custom)}. Median days from paid start to the first recorded schedule change: ${medianText(firstCustomDays)}.`,
    `Recorded schedule changes: ${custom.length}. Recorded pauses: ${pauses.length}. Recorded resumes: ${resumes.length}. Members with two or more recorded preference changes: ${repeats}.`,
    `Engagement in the 14 days before a recorded change versus the 14 days after, only when those 14 days have already ended. Observations ${windows.observations}. Unique members ${windows.members}. More recorded participation after ${windows.more}. Fewer ${windows.fewer}. Same ${windows.same}. This is an association. It is not a cause. An accepted text is not participation.`,
  ];
}

export function filmInstrumentLines(
  read: InstrumentRead | null | undefined,
  plays: Array<{ clerkUserId: string; atMs: number; filmId: string | null }>,
  members: InstrumentMember[],
  nowMs: number
): string[] {
  const playLines = filmPlayLines(plays, read?.filmTitles ?? {});
  if (read == null || read.status === "not_in_calculation") {
    return [...playLines, "Film Room 75 percent and completion events are not in this calculation. That is not zero."];
  }
  if (read.status === "unavailable" || read.groups?.film === "unavailable") {
    return [
      ...playLines,
      read.status === "unavailable"
        ? read.note
        : "Film Room progress exceeded its own read. It is unavailable, not zero. Plays already loaded stay above. Other instrument groups stay separate.",
    ];
  }
  const progress = read.events.filter((event) => event.eventType === "film_room_progress");
  const at75 = progress.filter((event) => text(event.payload.milestone) === "reached_75");
  const ended = progress.filter((event) => text(event.payload.milestone) === "ended");
  const retention = laterFilmRetention(ended, members, nowMs);
  return [
    ...playLines,
    "A 75 percent event means the player reported that position. It is not proof that every preceding second was watched. A play is not completion.",
    `Recorded 75 percent positions: ${at75.length}, unique members ${uniqueMembers(at75)}. Recorded playback completions: ${ended.length}, unique members ${uniqueMembers(ended)}. ${INSTRUMENT_COVERAGE_NOTE}`,
    retention,
  ];
}

export function lessonInstrumentLines(
  read: InstrumentRead | null | undefined,
  members: InstrumentMember[] = [],
  nowMs = 0
): string[] {
  if (read == null || read.status === "not_in_calculation") {
    return ["Lesson completions are not in this calculation. That is not zero. The mini-program row is not a lesson history."];
  }
  if (read.status === "unavailable" || read.groups?.lesson === "unavailable") {
    return [read.status === "unavailable" ? read.note : "Lesson completions exceeded their own read. They are unavailable, not zero. Other instrument groups stay separate."];
  }
  const lessons = read.events.filter((event) => event.eventType === "lesson_completed");
  const finishedPrograms = lessons.filter((event) => event.payload.mini_program_completed === true);
  const repeats = [...countByMember(lessons, (event) => `${event.clerkUserId}:${text(event.payload.lesson_id)}`).values()].filter(
    (count) => count >= 2
  ).length;
  return [
    `Lesson completions are recorded when a member advances or finishes a mini-program. ${INSTRUMENT_COVERAGE_NOTE} The current lesson pointer is not this history. A missing event is not proof the lesson was not completed.`,
    `Lesson completions ${lessons.length}. Unique members ${uniqueMembers(lessons)}. Same lesson recorded again ${repeats}. Mini-program completions in these events ${finishedPrograms.length}.`,
    laterObservedRetention(lessons, members, nowMs, "the first recorded lesson completion"),
  ];
}

export function paymentInstrumentLines(
  read: InstrumentRead | null | undefined,
  members: InstrumentMember[]
): string[] {
  if (read == null || read.status === "not_in_calculation") {
    return ["Payment-failure episodes are not in this calculation. Historical recovery remains unavailable."];
  }
  if (read.status === "unavailable" || read.groups?.payment === "unavailable") {
    return [read.status === "unavailable" ? read.note : "Payment episodes exceeded their own read. They are unavailable, not zero. Other instrument groups stay separate."];
  }
  const failed = read.events.filter((event) => event.eventType === "payment_failed");
  const recovered = new Set(
    read.events.filter((event) => event.eventType === "payment_recovered").map((event) => text(event.payload.invoice_id))
  );
  const ended = new Set(
    members.filter((member) => !member.open && member.reason === "payment_failed").map((member) => member.clerkUserId)
  );
  let pending = 0;
  let unrecovered = 0;
  for (const event of failed) {
    const invoiceId = text(event.payload.invoice_id);
    if (invoiceId && recovered.has(invoiceId)) continue;
    if (ended.has(event.clerkUserId)) unrecovered += 1;
    else pending += 1;
  }
  const renewals = read.events.filter((event) => event.eventType === "annual_renewal").length;
  const reversals = read.events.filter((event) => event.eventType === "cancellation_reversed").length;
  return [
    `Payment episodes use one invoice id, including later retries of that invoice. ${INSTRUMENT_COVERAGE_NOTE} Recovery is a later successful payment of that same invoice. A yearly subscription cycle that failed and then paid is both a recovered episode and an annual renewal. A yearly cycle that paid with no failure is an annual renewal only. A monthly renewal with no failure is neither. History before this recorder is unavailable.`,
    `Payment-failure episodes ${failed.length}. Recovered on the same invoice ${recovered.size}. Still open or not a payment-failure ending ${pending}. Unrecovered where the membership ended for payment failure ${unrecovered}. Annual renewal payments ${renewals}. Cancellation reversals ${reversals}.`,
  ];
}

export function onboardingFrictionLines(friction: OnboardingFriction | null | undefined): string[] {
  if (friction == null || friction.status === "not_in_calculation") {
    return ["Onboarding diagnostics are not in this calculation. That is not zero."];
  }
  if (friction.status === "unavailable") return [friction.note];
  return [
    friction.note,
    `Onboarding steps reached ${friction.reached}. Incomplete attempts with no recorded advance and no recorded failure ${friction.incompleteAttempts}. Validation blocks ${friction.validationBlocked}. Those blocks are not technical failures. Save failures ${friction.saveFailed}. Completion failures ${friction.completionFailed}. Client errors ${friction.clientError}. A step reached within the last day, with no failure, stays pending. It is not abandonment.`,
    friction.matureAfterFailure === 0
      ? "No paid member has 30 days after a recorded onboarding save, completion, or client failure yet. That is not zero retention. A validation block is not in this comparison."
      : `Still subscribed 30 days after a recorded onboarding save, completion, or client failure: ${friction.retainedAfterFailure} of ${friction.matureAfterFailure} paid members. Members who never became paid are not in this denominator. This is not a cause.`,
    "App loading failures stay in the technical section already on this page. Silence, a pause, a disabled weekday, and STOP are not technical failures. An expected text that was never created is not established from these rows.",
  ];
}

export function operationFailureRetentionLine(
  read: InstrumentRead | null | undefined,
  members: InstrumentMember[],
  nowMs: number
): string {
  if (read == null || read.status === "not_in_calculation") {
    return "Video playback failures are not in this calculation. That is not zero.";
  }
  if (read.status === "unavailable" || read.groups?.operation === "unavailable") {
    return read.status === "unavailable"
      ? read.note
      : "Video playback failures exceeded their own read. They are unavailable, not zero. Other instrument groups stay separate.";
  }
  const failures = read.events.filter(
    (event) => event.eventType === "operation_failed" && text(event.payload.category) === "video_playback"
  );
  const byClerk = new Map(members.map((member) => [member.clerkUserId, member]));
  const seen = new Set<string>();
  let mature = 0;
  let retained = 0;
  for (const event of failures) {
    if (seen.has(event.clerkUserId)) continue;
    const member = byClerk.get(event.clerkUserId);
    if (!member || nowMs < event.atMs + 30 * DAY_MS) continue;
    seen.add(event.clerkUserId);
    mature += 1;
    const checkpoint = event.atMs + 30 * DAY_MS;
    if (member.open || (member.endKnown && member.endMs != null && member.endMs >= checkpoint)) retained += 1;
  }
  if (mature === 0) {
    return `Recorded video playback failures ${failures.length}. No paid member has 30 days after one yet. A playback error is not a play and is not proof the member left.`;
  }
  return `Recorded video playback failures ${failures.length}. Still subscribed 30 days after the first recorded playback failure: ${retained} of ${mature}. This is not a cause.`;
}

function filmPlayLines(
  plays: Array<{ clerkUserId: string; atMs: number; filmId: string | null }>,
  titles: Record<string, string>
): string[] {
  const byFilm = new Map<string, { members: Set<string>; plays: number; days: Map<string, Set<string>> }>();
  let missing = 0;
  for (const play of plays) {
    if (!play.filmId) {
      missing += 1;
      continue;
    }
    const node = byFilm.get(play.filmId) ?? { members: new Set<string>(), plays: 0, days: new Map<string, Set<string>>() };
    node.plays += 1;
    node.members.add(play.clerkUserId);
    const days = node.days.get(play.clerkUserId) ?? new Set<string>();
    days.add(new Date(play.atMs).toISOString().slice(0, 10));
    node.days.set(play.clerkUserId, days);
    byFilm.set(play.filmId, node);
  }
  const ranked = [...byFilm.entries()].sort(
    (left, right) => right[1].members.size - left[1].members.size || right[1].plays - left[1].plays || left[0].localeCompare(right[0])
  );
  const shown = ranked.slice(0, FILM_LIST_LIMIT);
  const lines = [
    `Film plays already loaded with an id: ${plays.length - missing}. Plays with no id: ${missing}. Distinct films ${byFilm.size}.`,
  ];
  if (shown.length === 0) {
    lines.push("No stored film id is in this read.");
    return lines;
  }
  lines.push(
    shown
      .map(([id, node]) => {
        const repeat = [...node.days.values()].filter((days) => days.size >= 2).length;
        const title = titles[id] ? `${titles[id]} (${id})` : id;
        return `${title}: viewers ${node.members.size}, plays ${node.plays}, members on two or more days ${repeat}`;
      })
      .join(". ") + "."
  );
  if (ranked.length > shown.length) {
    lines.push(`Other films not listed: ${ranked.length - shown.length}. They remain in the distinct-film count.`);
  }
  return lines;
}

function laterObservedRetention(
  events: InstrumentEvent[],
  members: InstrumentMember[],
  nowMs: number,
  label: string
): string {
  const byClerk = new Map(members.map((member) => [member.clerkUserId, member]));
  let mature = 0;
  let retained = 0;
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.clerkUserId)) continue;
    const member = byClerk.get(event.clerkUserId);
    if (!member) continue;
    if (nowMs < event.atMs + 30 * DAY_MS) continue;
    seen.add(event.clerkUserId);
    mature += 1;
    const checkpoint = event.atMs + 30 * DAY_MS;
    if (member.open || (member.endKnown && member.endMs != null && member.endMs >= checkpoint)) retained += 1;
  }
  if (mature === 0) {
    return `Later retention after ${label}: no paid member has 30 days after it yet. That is not zero retention.`;
  }
  return `Still subscribed 30 days after ${label}: ${retained} of ${mature}. This is not a cause.`;
}

function laterFilmRetention(ended: InstrumentEvent[], members: InstrumentMember[], nowMs: number): string {
  const line = laterObservedRetention(ended, members, nowMs, "the first recorded completion");
  if (line.startsWith("Later retention")) {
    return "Later retention after a recorded completion: no member has 30 days after that completion yet. That is not zero retention.";
  }
  return `${line} Reaching the end position is not proof every preceding second was watched.`;
}

function beforeAfter(changes: InstrumentEvent[], hits: Hit[], nowMs: number): {
  observations: number;
  members: number;
  more: number;
  fewer: number;
  same: number;
} {
  const byClerk = new Map<string, Hit[]>();
  for (const hit of hits) {
    if (!PARTICIPATION.has(hit.signal)) continue;
    const list = byClerk.get(hit.clerkUserId) ?? [];
    list.push(hit);
    byClerk.set(hit.clerkUserId, list);
  }
  let observations = 0;
  let more = 0;
  let fewer = 0;
  let same = 0;
  const members = new Set<string>();
  for (const event of changes) {
    if (nowMs < event.atMs + 14 * DAY_MS) continue;
    observations += 1;
    members.add(event.clerkUserId);
    const before = countHits(byClerk.get(event.clerkUserId) ?? [], event.atMs - 14 * DAY_MS, event.atMs);
    const after = countHits(byClerk.get(event.clerkUserId) ?? [], event.atMs, event.atMs + 14 * DAY_MS);
    if (after > before) more += 1;
    else if (after < before) fewer += 1;
    else same += 1;
  }
  return { observations, members: members.size, more, fewer, same };
}

function countHits(hits: Hit[], start: number, end: number): number {
  let count = 0;
  for (const hit of hits) {
    if (hit.atMs >= start && hit.atMs < end) count += 1;
  }
  return count;
}

function isPause(event: InstrumentEvent): boolean {
  const fields = fieldList(event);
  if (fields.includes("pause") || fields.includes("pause_until") || fields.includes("pause_indefinite")) {
    return event.payload.pause_indefinite === true || text(event.payload.pause_until) != null;
  }
  return false;
}

function isResume(event: InstrumentEvent): boolean {
  const fields = fieldList(event);
  if (!fields.includes("pause") && !fields.includes("pause_until") && !fields.includes("pause_indefinite")) return false;
  return event.payload.pause_indefinite === false && text(event.payload.pause_until) == null;
}

function fieldList(event: InstrumentEvent): string[] {
  const fields = event.payload.fields;
  if (!Array.isArray(fields)) return [];
  return fields.filter((field): field is string => typeof field === "string");
}

function uniqueMembers(events: InstrumentEvent[]): number {
  return new Set(events.map((event) => event.clerkUserId)).size;
}

function countByMember(events: InstrumentEvent[], keyOf?: (event: InstrumentEvent) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    const key = keyOf ? keyOf(event) : event.clerkUserId;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function groupByMember(events: InstrumentEvent[]): Map<string, InstrumentEvent[]> {
  const groups = new Map<string, InstrumentEvent[]>();
  for (const event of events) {
    const list = groups.get(event.clerkUserId) ?? [];
    list.push(event);
    groups.set(event.clerkUserId, list);
  }
  return groups;
}

function medianText(values: number[]): string {
  if (values.length === 0) return "Not available";
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
  return `${value} among ${values.length}`;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
