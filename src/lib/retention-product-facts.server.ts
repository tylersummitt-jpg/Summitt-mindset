import "server-only";

import {
  classifyOpenTextingPreferences,
  type CurrentPreferenceClass,
  type CurrentScheduleFacts,
} from "@/lib/retention-derived-facts";
import {
  productFactsNotInReport,
  RETENTION_DAY_MS,
  summarizeTextingPreferences,
  type RetentionHit,
  type RetentionProductFacts,
} from "@/lib/retention-intelligence";
import { assessCompoundEvent, replacementRoleFromEvidence, type GoalCountEvent } from "@/lib/retention-goal-count";
import { goalEstablishmentHits, JOURNEY_MEMORY_INDEX_FLOOR_MS } from "@/lib/retention-journey";
import { supabaseServer } from "@/lib/supabase-server";
import { isSmsComplianceOnlyInbound } from "@/lib/v2-commitment-sms-thread-memory";

const PAGE = 500;
const CEILING = 20000;

type PaidWindow = {
  startMs: number;
  endMs: number | null;
  open: boolean;
  endKnown: boolean;
};

function yesDuringMembership(
  clerk: string,
  atMs: number,
  windows: Map<string, PaidWindow[]> | undefined
): boolean {
  if (!windows) return true;
  const list = windows.get(clerk);
  if (!list || list.length === 0) return true;
  return list.some(
    (window) =>
      atMs >= window.startMs &&
      (window.open || !window.endKnown || window.endMs == null || atMs < window.endMs)
  );
}

const GOAL_EVENT_LABELS: Record<string, string> = {
  goal_created_active: "Additional or new coached goal recorded",
  goal_created_saved: "Saved goal recorded",
  goal_paused: "Goal pause recorded",
  goal_completed_by_member: "Goal completion recorded",
  goal_reactivated: "Goal reactivation recorded",
  goal_soft_deleted: "Goal deletion recorded",
  paused: "Older pause event",
  resumed: "Older resume event",
  completed: "Older completion event",
  abandoned: "Older abandoned event",
  superseded: "Older superseded event",
  activated: "Older activation event",
  goal_replaced: "Goal replacement recorded",
};

/**
 * Present-day goal rows and recorded events. A failed read stays unavailable.
 * Zero events are recorded rows, not a reconstruction of unlogged history.
 */
export async function loadRetentionProductFacts(args: {
  currentClerkIds: string[];
  historicalClerkIds: string[];
  paidStartByClerk: Map<string, number>;
  paidWindowsByClerk?: Map<string, PaidWindow[]>;
  historyRemovedClerkIds?: string[] | null;
  deadlineMs?: number;
}): Promise<
  RetentionProductFacts & {
    journeyHits: RetentionHit[];
    preferenceClasses: CurrentPreferenceClass[] | null;
    goalTransitions: GoalCountEvent[] | null;
  }
> {
  const unavailable = (
    reason: string
  ): RetentionProductFacts & {
    journeyHits: RetentionHit[];
    preferenceClasses: CurrentPreferenceClass[] | null;
    goalTransitions: GoalCountEvent[] | null;
  } => ({
    ...productFactsNotInReport(),
    status: "unavailable",
    reason,
    journeyHits: [],
    preferenceClasses: null,
    currentSchedule: null,
    goalTransitions: null,
  });
  if (args.deadlineMs != null && Date.now() >= args.deadlineMs) {
    return unavailable("Member-success counts did not finish. They are not shown as zero.");
  }
  if (args.historicalClerkIds.length === 0 && args.currentClerkIds.length === 0) {
    return {
      ...productFactsNotInReport(),
      status: "ready",
      reason: null,
      notes: ["No paid members were in this read."],
      journeyHits: [],
      preferenceClasses: [],
      currentSchedule: classifyOpenTextingPreferences([], [], Date.now()).schedule,
      goalTransitions: [],
    };
  }

  const goals =
    args.currentClerkIds.length === 0
      ? { ok: true, incomplete: false, missingColumn: false, rows: [] as Array<Record<string, unknown>> }
      : await readMemberRows(
          "v2_commitment",
          "id, clerk_user_id, status",
          args.currentClerkIds,
          args.deadlineMs,
          undefined,
          { excludeSoftDeleted: true }
        );
  const events = await readMemberRows(
    "v2_commitment_event",
    "id, clerk_user_id, commitment_id, event_type, occurred_at, idempotency_key, request_id:payload_json->>request_id, result_outcome:payload_json->>result_outcome, replacement_role:payload_json->>role, operation:payload_json->>operation",
    args.historicalClerkIds,
    args.deadlineMs,
    ["user_yes", "user_no", "user_partial", ...Object.keys(GOAL_EVENT_LABELS), "goal_refined", "goal_refinement_unchanged", "goal_operation_unchanged"]
  );
  const preferences = await readPreferenceCounts(args.currentClerkIds, args.deadlineMs);
  const lifetime = await readLifetimeSendCounts(
    args.historicalClerkIds,
    args.paidStartByClerk,
    args.paidWindowsByClerk,
    args.historyRemovedClerkIds ?? null,
    args.deadlineMs
  );
  const goalColumnMissing = goals.missingColumn === true;
  if ((!goals.ok && !goalColumnMissing) || !events.ok) {
    return {
      ...unavailable("Goal or accountability rows could not be fully read. They are not shown as zero."),
      pausedPreferenceMembers: preferences.paused,
      savedScheduleMembers: preferences.savedSchedule,
      defaultScheduleMembers: preferences.storedDefault,
      noPreferenceRowMembers: preferences.noRow,
      preferenceOpenChains: preferences.openChains,
      acceptedSendsWithLifetimeEvidence: lifetime.withEvidence,
      acceptedSendsWithoutLifetimeRecord: lifetime.withoutRecord,
      lifetimeReplyNote: lifetime.note,
      journeyHits: [],
      preferenceClasses: preferences.classes,
      currentSchedule: preferences.schedule,
      goalTransitions: null,
    };
  }

  const activeByMember = new Map<string, number>();
  const pausedMembers = new Set<string>();
  const completedMembers = new Set<string>();
  for (const row of goals.rows) {
    const clerk = text(row.clerk_user_id);
    const status = text(row.status);
    if (!clerk || !status) continue;
    if (status === "active") activeByMember.set(clerk, (activeByMember.get(clerk) ?? 0) + 1);
    if (status === "paused") pausedMembers.add(clerk);
    if (status === "completed") completedMembers.add(clerk);
  }
  const buckets = { zero: 0, one: 0, two: 0, three: 0, more: 0 };
  for (const clerk of args.currentClerkIds) {
    const count = activeByMember.get(clerk) ?? 0;
    if (count === 0) buckets.zero += 1;
    else if (count === 1) buckets.one += 1;
    else if (count === 2) buckets.two += 1;
    else if (count === 3) buckets.three += 1;
    else buckets.more += 1;
  }

  const journeyHits: RetentionHit[] = [];
  const eventMembers = new Map<string, Set<string>>();
  const eventCounts = new Map<string, number>();
  const yesAt = new Map<string, number>();
  const goalsByMember = new Map<string, Set<string>>();
  for (const row of events.rows) {
    const clerk = text(row.clerk_user_id);
    const eventType = text(row.event_type);
    if (!clerk || !eventType) continue;
    eventCounts.set(eventType, (eventCounts.get(eventType) ?? 0) + 1);
    const members = eventMembers.get(eventType) ?? new Set<string>();
    members.add(clerk);
    eventMembers.set(eventType, members);
    const occurredAt = Date.parse(text(row.occurred_at) ?? "");
    const commitmentId = text(row.commitment_id);
    if (
      Number.isFinite(occurredAt) &&
      (eventType === "goal_completed_by_member" || eventType === "completed")
    ) {
      journeyHits.push({ clerkUserId: clerk, atMs: occurredAt, signal: "goal_completed", commitmentId });
    }
    if (!events.incomplete && Number.isFinite(occurredAt)) {
      if (eventType === "user_yes") {
        journeyHits.push({ clerkUserId: clerk, atMs: occurredAt, signal: "accountability_yes", commitmentId });
      } else if (eventType === "user_no") {
        journeyHits.push({ clerkUserId: clerk, atMs: occurredAt, signal: "accountability_no", commitmentId });
      } else if (eventType === "user_partial") {
        journeyHits.push({ clerkUserId: clerk, atMs: occurredAt, signal: "accountability_partial", commitmentId });
      } else if (eventType === "abandoned") {
        journeyHits.push({ clerkUserId: clerk, atMs: occurredAt, signal: "goal_abandoned", commitmentId });
      }
    }
    if (eventType === "user_yes") {
      const at = Date.parse(text(row.occurred_at) ?? "");
      const start = args.paidStartByClerk.get(clerk);
      if (
        Number.isFinite(at) &&
        start != null &&
        at >= start &&
        yesDuringMembership(clerk, at, args.paidWindowsByClerk)
      ) {
        const current = yesAt.get(clerk);
        if (current == null || at < current) yesAt.set(clerk, at);
      }
    }
    if (
      (eventType === "user_yes" || eventType === "user_no" || eventType === "user_partial") &&
      text(row.commitment_id)
    ) {
      const goalsForMember = goalsByMember.get(clerk) ?? new Set<string>();
      goalsForMember.add(text(row.commitment_id) as string);
      goalsByMember.set(clerk, goalsForMember);
    }
  }
  journeyHits.push(...goalEstablishmentHits(events.rows.flatMap((row) => {
    const clerkUserId = text(row.clerk_user_id);
    const eventType = text(row.event_type);
    const atMs = Date.parse(text(row.occurred_at) ?? "");
    if (!clerkUserId || !eventType || !Number.isFinite(atMs)) return [];
    return [{ clerkUserId, atMs, eventType, commitmentId: text(row.commitment_id) }];
  })));
  let several = 0;
  for (const goalsForMember of goalsByMember.values()) {
    if (goalsForMember.size > 1) several += 1;
  }
  const yesDays: number[] = [];
  for (const [clerk, at] of yesAt) {
    const start = args.paidStartByClerk.get(clerk);
    if (start == null) continue;
    yesDays.push(Math.floor((at - start) / RETENTION_DAY_MS));
  }

  const countOf = (eventType: string) => eventCounts.get(eventType) ?? 0;
  const membersOf = (eventType: string) => eventMembers.get(eventType)?.size ?? 0;

  return {
    status: goals.incomplete || events.incomplete ? "unavailable" : "ready",
    reason: goalColumnMissing
      ? "Current goal counts are unavailable because deleted goals could not be excluded. They are not shown as zero."
      : goals.incomplete || events.incomplete
        ? "The goal read stopped at its bound. Counts are not shown as zero or as complete."
        : null,
    notes: [
      "Current goal and texting counts are Stripe members with an open paid chain. That includes past-due and paused chains. It is not product access and it does not include Apple. It is not everyone who has ever paid.",
      "Paused includes a saved uncoached goal and a paused coached goal. A soft-deleted goal is excluded. The event lines below are historical and still include members who later canceled.",
      "A zero event count means no row of that type was read. It does not prove the action never happened before the event existed.",
      "Yes, no, and partial are recorded outcomes. Silence is not a miss. There is no success percentage because there is no denominator of questions asked.",
      "A Goal Win is not counted here as a yes.",
      "Preference counts cover every open Stripe paid chain. A missing row uses the product default schedule. It is not a saved choice. A paused member is counted only as paused.",
      "Lifetime-memory counts use lifetime_evidence_ids on provider-accepted sends, including members who later canceled. A missing field is not proof that no memory was used. Fifteen sends is only the display threshold, not proof of an effect.",
    ],
    activeGoalMembers: goals.incomplete || goalColumnMissing ? null : buckets,
    pausedGoalMembers: goals.incomplete || goalColumnMissing ? null : pausedMembers.size,
    completedGoalMembers: goals.incomplete || goalColumnMissing ? null : completedMembers.size,
    goalEvents: events.incomplete
      ? []
      : Object.entries(GOAL_EVENT_LABELS).map(([eventType, label]) => ({
          label,
          members: membersOf(eventType),
          events: countOf(eventType),
        })),
    yesMembers: events.incomplete ? null : membersOf("user_yes"),
    yesEvents: events.incomplete ? null : countOf("user_yes"),
    noMembers: events.incomplete ? null : membersOf("user_no"),
    noEvents: events.incomplete ? null : countOf("user_no"),
    partialMembers: events.incomplete ? null : membersOf("user_partial"),
    partialEvents: events.incomplete ? null : countOf("user_partial"),
    membersWithOutcomesOnSeveralGoals: events.incomplete ? null : several,
    medianDaysToFirstYes:
      yesDays.length === 0
        ? "Not available. No yes during the first continuous paid period was read. A yes during a later rejoin is not included. That is not zero."
        : `${median(yesDays)} days among ${yesDays.length} members with a yes during the first continuous paid period. A yes during a later rejoin is not included. Members without one are not counted as slow.`,
    medianDaysToFirstAcceptedText:
      goals.incomplete || events.incomplete
        ? "Not available. This read did not finish. That is not zero."
        : "Calculated with the coaching texts in this report.",
    medianDaysToFirstCoachingReply:
      goals.incomplete || events.incomplete
        ? "Not available. This read did not finish. That is not zero."
        : "Calculated with the coaching replies in this report.",
    medianDaysToFirstGoalWin:
      goals.incomplete || events.incomplete
        ? "Not available. This read did not finish. That is not zero."
        : "Calculated with the Goal Wins in this report.",
    medianDaysToFirstProudMoment:
      goals.incomplete || events.incomplete
        ? "Not available. This read did not finish. That is not zero."
        : "Calculated with the Proud Moments in this report.",
    pausedPreferenceMembers: preferences.paused,
    savedScheduleMembers: preferences.savedSchedule,
    defaultScheduleMembers: preferences.storedDefault,
    noPreferenceRowMembers: preferences.noRow,
    preferenceOpenChains: preferences.openChains,
    journeyHits,
    preferenceClasses: preferences.classes,
    currentSchedule: preferences.schedule,
    acceptedSendsWithLifetimeEvidence: lifetime.withEvidence,
    acceptedSendsWithoutLifetimeRecord: lifetime.withoutRecord,
    lifetimeReplyNote: lifetime.note,
    goalTransitions: events.incomplete ? null : goalCountEvents(events.rows),
  };
}

function goalCountEvents(rows: Array<Record<string, unknown>>): GoalCountEvent[] {
  const transitions: GoalCountEvent[] = [];
  for (const row of rows) {
    const eventType = text(row.event_type);
    const clerkUserId = text(row.clerk_user_id);
    if (!eventType || !clerkUserId) continue;
    const assessed = assessCompoundEvent({
      clerkUserId,
      requestId: text(row.request_id),
      idempotencyKey: text(row.idempotency_key),
      role: text(row.replacement_role),
      eventType,
      operation: text(row.operation),
    });
    if (!assessed.kind) continue;
    const outcome = text(row.result_outcome);
    transitions.push({
      clerkUserId,
      commitmentId: text(row.commitment_id),
      atMs: Date.parse(text(row.occurred_at) ?? ""),
      kind: assessed.kind,
      eventId: text(row.id) ?? "",
      replacementRole: replacementRoleFromEvidence({
        role: text(row.replacement_role),
        compoundIncoming: assessed.compound ? assessed.compound.incoming : null,
        malformed: assessed.malformed,
      }),
      compound: assessed.compound,
      malformedCompound: assessed.malformed,
      countNeutral: assessed.countNeutral || outcome === "unchanged",
    });
  }
  return transitions;
}

async function readPreferenceCounts(
  clerkIds: string[],
  deadlineMs?: number
): Promise<{
  paused: number | null;
  savedSchedule: number | null;
  storedDefault: number | null;
  noRow: number | null;
  openChains: number | null;
  classes: CurrentPreferenceClass[] | null;
  schedule: CurrentScheduleFacts | null;
}> {
  const empty = {
    paused: null,
    savedSchedule: null,
    storedDefault: null,
    noRow: null,
    openChains: null,
    classes: null,
    schedule: null,
  };
  if (deadlineMs != null && Date.now() >= deadlineMs) return empty;
  const rows = await readMemberRows(
    "v2_user_sms_comms_preferences",
    "clerk_user_id, pause_until, pause_indefinite, weekly_schedule, schedule_timezone",
    clerkIds,
    deadlineMs
  );
  if (!rows.ok || rows.incomplete) return empty;
  const nowMs = Date.now();
  const summary = summarizeTextingPreferences(
    clerkIds,
    rows.rows.map((row) => ({
      clerkUserId: text(row.clerk_user_id),
      pauseUntil: text(row.pause_until),
      pauseIndefinite: row.pause_indefinite === true,
      hasSchedule: row.weekly_schedule != null,
    })),
    nowMs
  );
  const classified = classifyOpenTextingPreferences(
    clerkIds,
    rows.rows.map((row) => ({
      clerkUserId: text(row.clerk_user_id),
      pauseUntil: text(row.pause_until),
      pauseIndefinite: row.pause_indefinite === true,
      weeklySchedule: row.weekly_schedule,
      scheduleTimezone: text(row.schedule_timezone),
    })),
    nowMs
  );
  if (classified.schedule) {
    const identities = await readMemberRows(
      "sms_identities",
      "clerk_user_id, sms_enabled, stopped_at",
      clerkIds,
      deadlineMs
    );
    if (identities.ok && !identities.incomplete) {
      const byClerk = new Map<string, { stopped: boolean; enabled: boolean }>();
      for (const row of identities.rows) {
        const clerk = text(row.clerk_user_id);
        if (!clerk) continue;
        const node = byClerk.get(clerk) ?? { stopped: false, enabled: false };
        if (row.stopped_at != null || row.sms_enabled === false) node.stopped = true;
        else if (row.sms_enabled === true) node.enabled = true;
        byClerk.set(clerk, node);
      }
      let consented = 0;
      let stopped = 0;
      let unknown = 0;
      for (const id of clerkIds) {
        const node = byClerk.get(id);
        if (!node) unknown += 1;
        else if (node.stopped) stopped += 1;
        else if (node.enabled) consented += 1;
        else unknown += 1;
      }
      classified.schedule.smsConsented = consented;
      classified.schedule.smsStopped = stopped;
      classified.schedule.smsConsentUnknown = unknown;
    }
  }
  return {
    paused: summary.paused,
    savedSchedule: summary.savedSchedule,
    storedDefault: summary.storedDefault,
    noRow: summary.noRow,
    openChains: summary.openChains,
    classes: classified.classes,
    schedule: classified.schedule,
  };
}

async function readLifetimeSendCounts(
  clerkIds: string[],
  paidStartByClerk: Map<string, number>,
  paidWindowsByClerk: Map<string, PaidWindow[]> | undefined,
  removedClerkIds: string[] | null,
  deadlineMs?: number
): Promise<{ withEvidence: number | null; withoutRecord: number | null; note: string }> {
  const withheld =
    "Not enough completed reply windows with a recorded lifetime-memory reference. The display threshold is 15 sends on each side. That is not proof of an effect. A quiet member needs an observable 14 days before the send. A reply is one non-compliance inbound within 36 hours or until the next accepted text. A text whose reply window is still open is not counted as unanswered. Missing metadata, a Tyler edit, and deleted history are not in either side.";
  const sends = await readMemberRows(
    "sms_send_events",
    "id, clerk_user_id, status, message_sid, metadata",
    clerkIds,
    deadlineMs
  );
  if (!sends.ok || sends.incomplete) {
    return {
      withEvidence: null,
      withoutRecord: null,
      note: "Accepted-send memory fields could not be fully read. They are not shown as zero.",
    };
  }
  const accepted: Array<{ clerk: string; at: number | null; kind: "reference" | "none" | "tyler" | "unknown" }> = [];
  let withEvidence = 0;
  let withoutRecord = 0;
  for (const row of sends.rows) {
    const status = text(row.status);
    const clerk = text(row.clerk_user_id);
    if (!clerk || !text(row.message_sid) || status === "failed" || status === "undelivered") continue;
    const metadata =
      row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : null;
    const kind = acceptedEvidenceKind(metadata);
    const at = sentAtMs(metadata);
    if (kind === "reference") withEvidence += 1;
    if (kind === "unknown") withoutRecord += 1;
    accepted.push({ clerk, at, kind });
  }
  const exposure = memoryExposureSentence(accepted, paidStartByClerk, paidWindowsByClerk);
  if (withEvidence < 15) {
    return { withEvidence, withoutRecord, note: withheld + exposure };
  }
  const inbound = await readMemberRows(
    "sms_inbound_messages",
    "clerk_user_id, received_at, raw_body, message_sid",
    clerkIds,
    deadlineMs
  );
  if (!inbound.ok || inbound.incomplete) {
    return {
      withEvidence,
      withoutRecord,
      note: "The exposure count was read, but the reply comparison could not be fully read. No percentage is shown." + exposure,
    };
  }
  const replies = new Map<string, number[]>();
  for (const row of inbound.rows) {
    const clerk = text(row.clerk_user_id);
    const at = Date.parse(text(row.received_at) ?? "");
    const body = typeof row.raw_body === "string" ? row.raw_body : "";
    if (!clerk || !Number.isFinite(at) || isSmsComplianceOnlyInbound(body)) continue;
    const list = replies.get(clerk) ?? [];
    list.push(at);
    replies.set(clerk, list);
  }
  if (removedClerkIds == null) {
    return {
      withEvidence,
      withoutRecord,
      note:
        "Deleted-member history could not be listed, so reply and quiet comparisons are not shown. Unknown evidence stays out of both sides." +
        exposure,
    };
  }
  const removed = new Set(removedClerkIds);
  const byClerk = new Map<string, Array<{ at: number; kind: "reference" | "none" | "tyler" | "unknown" }>>();
  for (const send of accepted) {
    if (send.at == null) continue;
    const list = byClerk.get(send.clerk) ?? [];
    list.push({ at: send.at, kind: send.kind });
    byClerk.set(send.clerk, list);
  }
  const now = Date.now();
  const replyWindowMs = 36 * 60 * 60 * 1000;
  const quietWindowMs = 14 * 24 * 60 * 60 * 1000;
  const sides = {
    used: { sends: 0, replies: 0, quietSends: 0, quietReplies: 0 },
    none: { sends: 0, replies: 0, quietSends: 0, quietReplies: 0 },
  };
  for (const [clerk, list] of byClerk) {
    if (removed.has(clerk)) continue;
    list.sort((a, b) => a.at - b.at);
    const memberReplies = (replies.get(clerk) ?? []).sort((a, b) => a - b);
    const usedReplyAt = new Set<number>();
    const paidStart = paidStartByClerk.get(clerk);
    for (let index = 0; index < list.length; index += 1) {
      const send = list[index];
      if (!send || (send.kind !== "reference" && send.kind !== "none")) continue;
      const nextAt = list[index + 1]?.at ?? Number.POSITIVE_INFINITY;
      const replyBy = Math.min(send.at + replyWindowMs, nextAt);
      const replyAt = memberReplies.find((at) => !usedReplyAt.has(at) && at > send.at && at <= replyBy);
      if (replyAt == null && now < replyBy) continue;
      if (replyAt != null) usedReplyAt.add(replyAt);
      const side = send.kind === "reference" ? sides.used : sides.none;
      side.sends += 1;
      if (replyAt != null) side.replies += 1;
      const quietObservable =
        paidStart != null &&
        paidStart <= send.at - quietWindowMs &&
        !memberReplies.some((at) => at < send.at && at >= send.at - quietWindowMs);
      if (quietObservable) {
        side.quietSends += 1;
        if (replyAt != null) side.quietReplies += 1;
      }
    }
  }
  if (sides.used.sends < 15 || sides.none.sends < 15) {
    return { withEvidence, withoutRecord, note: withheld + exposure };
  }
  const rate = (repliesCount: number, sendsCount: number) =>
    `${Math.round((repliesCount / sendsCount) * 100)}% (${repliesCount} of ${sendsCount})`;
  const quiet =
    sides.used.quietSends >= 15 && sides.none.quietSends >= 15
      ? `Previously quiet for an observable 14 days, then a reply after a recorded reference: ${rate(sides.used.quietReplies, sides.used.quietSends)}. Previously quiet, then a reply after a text recorded as none: ${rate(sides.none.quietReplies, sides.none.quietSends)}.`
      : "The 14-day quiet comparison does not have 15 completed windows on both sides, so no quiet percentage is shown.";
  return {
    withEvidence,
    withoutRecord,
    note: `Recorded reference then a reply: ${rate(sides.used.replies, sides.used.sends)}. Recorded as none, then a reply: ${rate(sides.none.replies, sides.none.sends)}. ${quiet} Unknown evidence, Tyler edits, open reply windows, and deleted history are excluded. Fifteen sends is not proof of an effect.${exposure}`,
  };
}

function memoryExposureSentence(
  accepted: Array<{ clerk: string; at: number | null; kind: "reference" | "none" | "tyler" | "unknown" }>,
  paidStartByClerk: Map<string, number>,
  paidWindowsByClerk: Map<string, PaidWindow[]> | undefined
): string {
  const first = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const send of accepted) {
    if (send.kind !== "reference" || send.at == null || send.at < JOURNEY_MEMORY_INDEX_FLOOR_MS) continue;
    counts.set(send.clerk, (counts.get(send.clerk) ?? 0) + 1);
    const prior = first.get(send.clerk);
    if (prior == null || send.at < prior) first.set(send.clerk, send.at);
  }
  const days: number[] = [];
  for (const [clerk, at] of first) {
    const start = paidStartByClerk.get(clerk);
    if (start == null || start > at) continue;
    days.push(Math.floor((at - start) / 86_400_000));
  }
  const repeats = [...counts.values()].filter((count) => count >= 2).length;
  const sorted = [...days].sort((left, right) => left - right);
  const median =
    sorted.length === 0
      ? "Not available"
      : `${sorted.length % 2 === 0 ? Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : sorted[Math.floor(sorted.length / 2)]} among ${sorted.length}`;
  const later = memoryLaterRetention(accepted, paidWindowsByClerk);
  return ` Recorded memory-reference members since December 8, 2026: ${first.size}. Members with two or more recorded references: ${repeats}. Median days from paid start to the first recorded reference: ${median}. Sends before that date are not in this member count. Recorded none stays separate from unknown. A recorded reference is not proof the coaching was perceived as personal.${later}`;
}

function memoryLaterRetention(
  accepted: Array<{ clerk: string; at: number | null; kind: "reference" | "none" | "tyler" | "unknown" }>,
  paidWindowsByClerk: Map<string, PaidWindow[]> | undefined
): string {
  if (!paidWindowsByClerk) {
    return " Later retention after a recorded memory reference is not in this calculation. That is not zero.";
  }
  const now = Date.now();
  const firstOf = (kind: "reference" | "none") => {
    const first = new Map<string, number>();
    for (const send of accepted) {
      if (send.kind !== kind || send.at == null || send.at < JOURNEY_MEMORY_INDEX_FLOOR_MS) continue;
      const prior = first.get(send.clerk);
      if (prior == null || send.at < prior) first.set(send.clerk, send.at);
    }
    return first;
  };
  const summarize = (kind: "reference" | "none", label: string) => {
    let mature = 0;
    let retained = 0;
    for (const [clerk, at] of firstOf(kind)) {
      if (now < at + 30 * 86_400_000) continue;
      const windows = paidWindowsByClerk.get(clerk);
      if (!windows || windows.length === 0) continue;
      const checkpoint = at + 30 * 86_400_000;
      const known = windows.some((window) => window.open || window.endKnown);
      if (!known) continue;
      mature += 1;
      const still = windows.some(
        (window) => window.open || (window.endKnown && window.endMs != null && window.endMs >= checkpoint)
      );
      if (still) retained += 1;
    }
    if (mature === 0) return `${label}: no paid member has 30 days after the first such send yet.`;
    return `${label}: still subscribed 30 days later ${retained} of ${mature}.`;
  };
  return ` ${summarize("reference", "After the first recorded memory reference")} ${summarize("none", "After the first recorded none")} This is not a cause. Unknown metadata is in neither side.`;
}

function acceptedEvidenceKind(
  metadata: Record<string, unknown> | null
): "reference" | "none" | "tyler" | "unknown" {
  if (!metadata) return "unknown";
  const association = metadata.lifetime_evidence_association;
  if (association === "tyler_edit") return "tyler";
  if (association === "recorded_none") return "none";
  if (association === "recorded_reference") return "reference";
  if (!Object.prototype.hasOwnProperty.call(metadata, "lifetime_evidence_ids")) return "unknown";
  const ids = metadata.lifetime_evidence_ids;
  if (!Array.isArray(ids)) return "unknown";
  return ids.length > 0 ? "reference" : "none";
}

function memberRows(data: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (row): row is Record<string, unknown> =>
      row != null && typeof row === "object" && !Array.isArray(row)
  );
}

function sentAtMs(metadata: Record<string, unknown> | null): number | null {
  const raw = metadata?.sent_at;
  const parsed = Date.parse(typeof raw === "string" ? raw : "");
  return Number.isFinite(parsed) ? parsed : null;
}

async function readMemberRows(
  table: string,
  columns: string,
  clerkIds: string[],
  deadlineMs?: number,
  eventTypes?: string[],
  options?: { excludeSoftDeleted?: boolean }
): Promise<{ ok: boolean; incomplete: boolean; missingColumn: boolean; rows: Array<Record<string, unknown>> }> {
  const rows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < clerkIds.length; index += 80) {
    const group = clerkIds.slice(index, index + 80);
    let from = 0;
    let groupCount = 0;
    while (groupCount < CEILING) {
      if (deadlineMs != null && Date.now() >= deadlineMs) {
        return { ok: false, incomplete: true, missingColumn: false, rows: [] };
      }
      const orderColumn = columns.startsWith("id,") ? "id" : "clerk_user_id";
      let query = supabaseServer
        .from(table)
        .select(columns)
        .in("clerk_user_id", group)
        .order(orderColumn, { ascending: true });
      if (eventTypes && eventTypes.length > 0) query = query.in("event_type", eventTypes);
      if (options?.excludeSoftDeleted) query = query.is("member_deleted_at", null);
      const { data, error } = await query.range(from, from + PAGE - 1);
      if (error) {
        const missingColumn =
          options?.excludeSoftDeleted === true && /member_deleted_at/i.test(error.message);
        return { ok: false, incomplete: true, missingColumn, rows: [] };
      }
      const batch = memberRows(data);
      rows.push(...batch);
      groupCount += batch.length;
      if (batch.length < PAGE) break;
      if (groupCount >= CEILING) return { ok: true, incomplete: true, missingColumn: false, rows };
      from += PAGE;
    }
  }
  return { ok: true, incomplete: false, missingColumn: false, rows };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
