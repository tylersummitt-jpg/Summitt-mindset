/**
 * Morning TTO relationship packet — six sources for the one-shot Morning writer.
 */

import { supabaseServer } from "@/lib/supabase-server";
import { fetchLastAnyUserReplyAt } from "@/lib/sms-last-any-user-reply";
import {
  buildMorningExactThreadForPacket,
  formatAtLocal,
  type AnsweredUserMessageLink,
  type ExactThreadExcludedSource,
} from "@/lib/sms-recent-exact-thread-72h";
import { requireTylerTextOverviewDraftDayKey } from "@/lib/tyler-text-overview-draft-day-key";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { accomplishmentCalendarDay } from "@/lib/v2-victory-room-progress";
import { hashSmsSnippet } from "@/lib/v2-human-visible-sms/validate-human-visible-sms";
import { formatLaneWindowStartHhMm } from "@/lib/daily-sms-scheduling";
import { buildAuthoritativeActiveOverlaySnapshot } from "@/lib/sol-goal-change-temporary-revert";
import { getEffectiveCoachingAsk } from "@/lib/v2-adaptive-contract";
import { wholeCalendarDaysBetweenDayKeys } from "@/lib/v2-cadence";
import { loadCommitmentById, type ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { readStoredObjective } from "@/lib/v2-goal-objective";
import { readActiveGoals, readAllNonDeletedGoals } from "@/lib/v2-goal-operations";
import { quotePostgrestFilterValue } from "@/lib/v2-win-public-read";
import {
  appendFutureContextFingerprint,
  loadActiveFutureContext,
  type FutureContextView,
} from "@/lib/future-context";
import {
  getPendingResolutionOrNull,
  isPendingResolutionExpired,
  type V2SmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import { isQuotableIdentitySource } from "@/lib/v2-identity-anchor-validation";
import {
  mergeHistoricalEvidenceChronologically,
  type HistoricalEvidenceSlice,
} from "@/lib/historical-evidence";
import {
  fetchActiveDurableUserEvidenceRows,
  projectDurableUserEvidenceCarriers,
} from "@/lib/durable-user-evidence-load";
import {
  fetchHistoricalWinEvidenceSource,
  projectHistoricalWinEvidenceCarriers,
} from "@/lib/historical-win-evidence-load";
import { fetchCoachRelationshipMemorySnapshot } from "@/lib/coach-relationship-memory-load";
import type { LifetimeMemoryBoundaryState, LifetimeMemoryInterpreterView } from "@/lib/lifetime-memory";
import {
  omitExcludedAnsweredLinks,
  omitExcludedInboundSourceRows,
  omitExcludedThreadMessages,
  readLifetimeSourceExclusions,
} from "@/lib/lifetime-source-exclusions";

/** Intended SMS daypart for shared Sol coaching (Morning wrappers always pass "morning"). */
export type TtoMessageDaypart = "morning" | "evening";

const PROACTIVE_SAVED_GOAL_BUDGET = 12;
export const PROACTIVE_ACCOMPLISHMENTS_PER_GOAL = 4;
export const PROACTIVE_OUTCOMES_PER_GOAL = 5;

export const PROACTIVE_QUESTION_GOAL_ID_KEY = "proactive_question_goal_id";
export const OBJECTIVE_INQUIRY_GOAL_ID_KEY = "objective_inquiry_goal_id";
export const OBJECTIVE_INQUIRY_BODY_SHA256_KEY = "objective_inquiry_body_sha256";
export const PROACTIVE_QUESTION_BODY_SHA256_KEY = "proactive_question_body_sha256";
/** Full UTF-8 SHA-256 of the attributed body. The snippet key above stays a 200-unit hash. */
export const PROACTIVE_QUESTION_BODY_SHA256_FULL_KEY = "proactive_question_body_sha256_full";

export type ProactiveAccomplishmentKind = "goal_win" | "proud_moment";

export type ProactiveGoalAccomplishment = {
  win_id: string;
  occurred_on: string;
  grounded: string;
  /** Stored win_kind. Absent on packets built before this field. */
  kind?: ProactiveAccomplishmentKind | null;
  /**
   * False when the performance clock is unknown. Absent on packets built
   * before this field. A storage placeholder is not a verified occurrence time.
   */
  occurred_time_known?: boolean;
  /** Known performance time. Null when the performance time is unknown. */
  occurred_at?: string | null;
  /** When this completion evidence was recorded or last reliably observed. */
  recorded_at?: string | null;
};

/** A recent accomplishment with no coached goal. Not another goal. */
export type ProactiveIndependentAccomplishment = {
  win_id: string;
  occurred_on: string;
  grounded: string;
  kind: ProactiveAccomplishmentKind | null;
  occurred_time_known?: boolean;
  occurred_at?: string | null;
  recorded_at?: string | null;
};

export type ProactiveGoalOutcome = {
  id: string;
  event_type: string;
  /** Known occurrence time. Null when the linked Goal Win time is unknown. */
  occurred_at: string | null;
  occurred_time_known?: boolean;
  recorded_at?: string | null;
};

/**
 * Narrow Goal Win evidence law for Morning, Evening, and inbound coaching.
 * Does not change coaching personality or require congratulations.
 */
export const GOAL_WIN_EVIDENCE_LAW =
  "An authoritative active qualifying Goal Win is evidence of accomplishment for its member-local day, whether recorded by SMS, Victory Room, or the widget. A separate outcome event is not required. occurred_on is the accomplishment day. occurred_time_known false means the performance time is unknown; do not treat a storage placeholder, noon, recorded_at, or record creation time as the performance time. recorded_at is when the completion evidence was recorded or last reliably observed. A currently listed Goal Win is currently active; do not assume it was known or active before recorded_at. A previous-day Goal Win is not today's completion. A Proud Moment is not a Goal Win. A reflection alone is neither completion nor a miss. Do not direct the member to complete a same-day goal that already has a qualifying Goal Win as though it remains unfinished. Natural acknowledgment is optional.";

export type ProactiveCoachedGoal = {
  goal_id: string;
  statement: string;
  effective_ask: string;
  temporary_adjustment: {
    ask: string;
    expires_at: string | null;
  } | null;
  pending_change: {
    candidate_text: string;
    status: "awaiting_user_confirmation";
  } | null;
  outstanding_question: {
    text: string;
    source_message_sid: string;
    asked_at: string;
  } | null;
  recent_accomplishments: ProactiveGoalAccomplishment[];
  recent_outcomes: ProactiveGoalOutcome[];
  overarching_objective?: string | null;
  objective_posture?: string | null;
  cadence_kind?: "daily" | "non_daily";
  /**
   * When coaching of this goal started. Null when the stored start is unknown.
   * Not membership, subscription, or onboarding time.
   */
  started_at: string | null;
};

export type ProactiveSavedGoals = {
  complete: boolean;
  omitted_count: number;
    goals: Array<{
    goal_id: string;
    statement: string;
    status: string;
    overarching_objective?: string | null;
    objective_posture?: string | null;
    cadence_kind?: "daily" | "non_daily";
  }>;
};

function proactiveFact(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function readStoredProactiveQuestionGoal(
  metadata: Record<string, unknown> | null | undefined
): { goalId: string | null; bodySha256: string | null } {
  const goalId =
    typeof metadata?.[PROACTIVE_QUESTION_GOAL_ID_KEY] === "string"
      ? metadata[PROACTIVE_QUESTION_GOAL_ID_KEY].trim()
      : "";
  const bodySha256 =
    typeof metadata?.[PROACTIVE_QUESTION_BODY_SHA256_KEY] === "string"
      ? metadata[PROACTIVE_QUESTION_BODY_SHA256_KEY]
      : "";
  return { goalId: goalId || null, bodySha256: bodySha256 || null };
}

export function readStoredProactiveQuestionFullBody(
  metadata: Record<string, unknown> | null | undefined
): { goalId: string | null; bodySha256Full: string | null } {
  const goalId =
    typeof metadata?.[PROACTIVE_QUESTION_GOAL_ID_KEY] === "string"
      ? metadata[PROACTIVE_QUESTION_GOAL_ID_KEY].trim()
      : "";
  const bodySha256Full =
    typeof metadata?.[PROACTIVE_QUESTION_BODY_SHA256_FULL_KEY] === "string"
      ? metadata[PROACTIVE_QUESTION_BODY_SHA256_FULL_KEY].trim()
      : "";
  return { goalId: goalId || null, bodySha256Full: bodySha256Full || null };
}

export function readStoredObjectiveInquiry(
  metadata: Record<string, unknown> | null | undefined
): { goalId: string | null; bodySha256: string | null } {
  const goalId =
    typeof metadata?.[OBJECTIVE_INQUIRY_GOAL_ID_KEY] === "string"
      ? metadata[OBJECTIVE_INQUIRY_GOAL_ID_KEY].trim()
      : "";
  const bodySha256 =
    typeof metadata?.[OBJECTIVE_INQUIRY_BODY_SHA256_KEY] === "string"
      ? metadata[OBJECTIVE_INQUIRY_BODY_SHA256_KEY].trim()
      : "";
  return { goalId: goalId || null, bodySha256: bodySha256 || null };
}

/** The question counts only when the accepted body is the body that asked it. */
export function objectiveInquiryGoalIdForAcceptedBody(args: {
  metadata: Record<string, unknown> | null | undefined;
  acceptedBody: string;
  knownGoalIds: string[];
}): string | null {
  const stored = readStoredObjectiveInquiry(args.metadata);
  if (!stored.goalId || !stored.bodySha256) return null;
  if (stored.bodySha256 !== hashSmsSnippet(args.acceptedBody)) return null;
  return args.knownGoalIds.includes(stored.goalId) ? stored.goalId : null;
}

/**
 * Same string for generation, reconsideration, and send. Empty coaching is goals:v1.
 * An empty independent list leaves that string unchanged, so an existing draft
 * stays valid when the member has no new independent accomplishment.
 * A Goal Win keeps the previous win line. A Proud Moment on a goal adds its kind,
 * because that is a different fact from a Goal Win.
 */
export function proactiveGoalFactsFingerprint(
  goals: ProactiveCoachedGoal[],
  independent: readonly ProactiveIndependentAccomplishment[] = []
): string {
  const ordered = [...goals].sort((a, b) => a.goal_id.localeCompare(b.goal_id));
  const base =
    ordered.length === 0
      ? "goals:v1"
      : `goals:v1 ${ordered.map((goal) => proactiveGoalFingerprintLine(goal)).join(" || ")}`;
  if (independent.length === 0) return base;
  const lines = [...independent]
    .sort((a, b) => a.win_id.localeCompare(b.win_id))
    .map((item) => {
      const base = `${item.win_id}@${item.occurred_on}@${proactiveFact(item.grounded)}@${item.kind ?? ""}`;
      return appendAccomplishmentTimeFingerprint(base, item);
    });
  return `${base} || independent:v1 ${lines.join(",")}`;
}

function proactiveGoalFingerprintLine(goal: ProactiveCoachedGoal): string {
  // started_at is coaching context only. It is not part of this fingerprint.
  // Including it would invalidate in-flight drafts.
  const wins = [...goal.recent_accomplishments]
    .sort((a, b) => a.win_id.localeCompare(b.win_id))
    .map((win) => proactiveAccomplishmentFingerprint(win))
    .join(",");
  const outcomes = [...goal.recent_outcomes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((outcome) => proactiveOutcomeFingerprint(outcome))
    .join(",");
  const overlay = goal.temporary_adjustment
    ? `${proactiveFact(goal.temporary_adjustment.ask)}@${goal.temporary_adjustment.expires_at ?? ""}`
    : "";
  const line = [
    goal.goal_id,
    proactiveFact(goal.statement),
    proactiveFact(goal.effective_ask),
    overlay,
    proactiveFact(goal.pending_change?.candidate_text ?? ""),
    wins,
    outcomes,
  ].join(";");
  const objective =
    goal.objective_posture || goal.overarching_objective
      ? `${goal.objective_posture ?? ""}@${proactiveFact(goal.overarching_objective ?? "")}`
      : "";
  const base = objective ? `${line};${objective}` : line;
  return goal.cadence_kind === "non_daily" ? `${base};non_daily` : base;
}

export type MorningRelationshipPacket = {
  version: "morning_relationship_v1";
  /** Authoritative calendar day/daypart this SMS is for (draft_for_day_key). */
  message_for: {
    timezone: string;
    local_date: string;
    local_weekday: string;
    daypart: TtoMessageDaypart;
    /**
     * Scheduled convention: the effective local delivery minute.
     * Legacy lanes: the lane-window start. Not Twilio acceptance.
     */
    intended_receive_time_local: string;
    /** Present only when this generation was given a resolved schedule. */
    utc_instant?: string;
    administrative_batch_date?: string;
  };
  last_user_response: {
    at_utc: string | null;
    at_local: string | null;
    days_since: number | null;
    /** Calendar days already elapsed at generation. Omitted on Weekly loads. */
    days_since_at_generation?: number | null;
    never_replied: boolean;
  };
  preferred_name: string | null;
  current_goal: {
    text: string;
  };
  /**
   * Every actively coached goal. Empty is a deliberate member state.
   * Absent only on older packets built before this field existed.
   */
  coached_goals?: ProactiveCoachedGoal[];
  /**
   * Recent accomplishments with no coached goal, including Proud Moments.
   * Omitted when there are none. A failed read fails the packet.
   */
  independent_accomplishments?: ProactiveIndependentAccomplishment[];
  saved_goals?: ProactiveSavedGoals;
  /** Stable comparison of the coached-goal facts and future context. Not a ranking. */
  goal_facts_fingerprint?: string;
  /**
   * Optional Morning/Evening goal-day reflections. Weekly packets omit this.
   * Not part of goal_facts_fingerprint.
   */
  goal_day_reflections?: import("@/lib/v2-goal-day-reflection").CoachingGoalDayReflection[];
  /**
   * Active plans and circumstances. Omitted only on packets built before this field.
   * A failed read fails the packet. It is never an empty list.
   */
  future_context?: FutureContextView;
  /** Selected historical episodes for the writer. Absent when none were chosen. */
  lifetime_memory?: LifetimeMemoryInterpreterView | null;
  /** Present when this turn must not use a lifetime episode. Outranks the Brief. */
  lifetime_boundary?: LifetimeMemoryBoundaryState | null;
  current_identity: {
    text: string | null;
  };
  personal_context: Array<{
    type: string;
    value: string;
  }>;
  hard_state: {
    pending_goal_change: {
      candidate_text: string;
      status: "awaiting_user_confirmation";
    } | null;
  };
  /**
   * Dated historical evidence (then, not now). Not current state.
   * Live conversation is exact_thread.
   * User-message evidence + bounded Win candidates. One array.
   */
  historical_evidence: HistoricalEvidenceSlice;
  /**
   * Standing Coach–member relationship meaning. Null when no row / empty / load fail.
   * Morning / Evening / Weekly read only. Never write F from proactive lanes.
   */
  coach_relationship_memory: string | null;
  coach_relationship_memory_facts?: Array<{ text: string; updated_at: string | null }>;
  /** Read restrictions. Null means the restriction list could not be read. */
  subject_restrictions?: Array<{
    subject_id: string;
    text: string;
    restriction: "do_not_discuss" | "do_not_remember";
  }> | null;
  exact_thread: {
    window_days: 21;
    max_messages: 30;
    messages: Array<{
      sender: "coach" | "user";
      source_id?: string | null;
      sent_at_utc: string;
      sent_at_local: string;
      local_day_key: string;
      local_weekday: string;
      day_relation_to_message: string;
      body: string;
    }>;
    /** Writer-facing turns in-window removed by 30-turn and/or 12k budget caps. */
    omitted_older_turn_count: number;
  };
  /**
   * Deterministic USER inbound → Coach outbound pairings from sent inbound coach jobs.
   * Not inferred from exact_thread wording, adjacency, or timestamps.
   */
  answered_user_message_links: AnsweredUserMessageLink[];
  /**
   * Present only for reconsideration. Ordinary packet loads omit it.
   * The exact saved body the interpreter may keep or replace.
   */
  existing_saved_text?: {
    body: string | null;
    body_source: string | null;
    edited_by_tyler: boolean;
    edited_at: string | null;
    original_model_delivery?: {
      status: "known" | "unavailable";
      /** False when a later Tyler edit means this clock is not the saved body's context. */
      describes_saved_body: boolean;
      message_for: {
        timezone: string;
        local_date: string;
        local_weekday: string;
        daypart: string;
        intended_receive_time_local: string;
        utc_instant: string | null;
        administrative_batch_date: string | null;
      } | null;
    };
    /** Later clock at which this same body was affirmatively kept. Not policy retention. */
    latest_affirmed_delivery?: TtoSavedTextDeliveryContext | null;
    /** Delivery context bound to the current Tyler edit. Unavailable is explicit. */
    tyler_edit_delivery?: TtoSavedTextDeliveryContext | null;
  } | null;
  /**
   * Present only when message_for.local_date is Sunday.
   * Ordinary Monday–Saturday packets omit it.
   */
  sunday_coaching?: SundayCoachingContext;
};

export type SundayAccountabilityEvent = {
  id: string;
  event_type: "user_yes" | "user_no" | "user_partial";
  occurred_at: string;
  local_day_key: string;
  source: string | null;
  user_visible_proof_line: string | null;
};

export type SundayCoachingContext = {
  week_start_local_date: string;
  week_end_local_date: string;
  /** Generation clock. Not the later delivery instant. */
  information_available_through_utc: string;
  accountability_events: {
    status: "loaded" | "unavailable";
    events: SundayAccountabilityEvent[];
  };
  planned_interruption: {
    status: "active" | "none" | "unavailable";
    occurred_at: string | null;
    reason_category: string | null;
    resume_hint: string | null;
  };
};

/** Compact comparison record. Not a second packet. */
export type SundayContextEvidence = {
  accountability_status: "loaded" | "unavailable";
  accountability_event_ids: string[];
  accountability_fingerprint: string;
  interruption_status: "active" | "none" | "unavailable";
  interruption_occurred_at: string | null;
  interruption_reason_category: string | null;
  interruption_resume_hint: string | null;
};

export function sundayContextEvidenceFromCoaching(
  coaching: SundayCoachingContext
): SundayContextEvidence {
  const events =
    coaching.accountability_events.status === "loaded" ? coaching.accountability_events.events : [];
  const accountability_fingerprint = events
    .map((event) =>
      [
        event.id,
        event.event_type,
        event.occurred_at,
        event.local_day_key,
        event.source ?? "",
        event.user_visible_proof_line ?? "",
      ].join("|")
    )
    .sort()
    .join("\n");
  return {
    accountability_status: coaching.accountability_events.status,
    accountability_event_ids: events.map((event) => event.id).sort(),
    accountability_fingerprint,
    interruption_status: coaching.planned_interruption.status,
    interruption_occurred_at: coaching.planned_interruption.occurred_at,
    interruption_reason_category: coaching.planned_interruption.reason_category,
    interruption_resume_hint: coaching.planned_interruption.resume_hint,
  };
}

export function sundayContextChanged(args: {
  considered: SundayContextEvidence | null | undefined;
  current: SundayContextEvidence;
}): "unchanged" | "changed" | "unresolved" {
  if (
    args.current.accountability_status === "unavailable" ||
    args.current.interruption_status === "unavailable"
  ) {
    return "unresolved";
  }
  const prior = args.considered;
  if (
    !prior ||
    prior.accountability_status !== "loaded" ||
    prior.interruption_status === "unavailable"
  ) {
    return "changed";
  }
  if (prior.accountability_fingerprint !== args.current.accountability_fingerprint) return "changed";
  if (prior.interruption_status !== args.current.interruption_status) return "changed";
  if ((prior.interruption_occurred_at ?? "") !== (args.current.interruption_occurred_at ?? "")) {
    return "changed";
  }
  if (
    (prior.interruption_reason_category ?? "") !==
    (args.current.interruption_reason_category ?? "")
  ) {
    return "changed";
  }
  if ((prior.interruption_resume_hint ?? "") !== (args.current.interruption_resume_hint ?? "")) {
    return "changed";
  }
  return "unchanged";
}

export type TtoSavedTextDeliveryContext = {
  status: "known" | "unavailable";
  member_local_date: string | null;
  effective_local_minute: number | null;
  time_zone: string | null;
  utc_instant: string | null;
  owner: string | null;
};

/** Shared-assembler view: live Morning packets include slot time; Weekly compatibility omits it. */
export type MorningRelationshipPacketAssemblerView = Omit<
  MorningRelationshipPacket,
  "message_for"
> & {
  message_for: Omit<
    MorningRelationshipPacket["message_for"],
    "intended_receive_time_local"
  > & {
    intended_receive_time_local?: string;
  };
};

const PERSONAL_CONTEXT_PROFILE_FIELDS = [
  "responsibility",
  "partner_name",
  "children_summary",
  "relationship_status",
  "work_challenge",
  "physical_state",
  "health_goal",
  "energy_obstacles",
  "pressure_summary",
  "proud_of",
  "best_self_trigger",
] as const;

const PERSONAL_CONTEXT_VALUE_MAX = 200;
const IMPORTANT_PEOPLE_MAX = 8;

const PROFILE_SELECT =
  "preferred_name, identity_anchor_text, identity_source, responsibility, partner_name, children_summary, relationship_status, work_challenge, physical_state, health_goal, energy_obstacles, pressure_summary, proud_of, best_self_trigger";

function trimOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t ? t : null;
}

function capPersonalContextValue(value: string): string {
  const t = value.trim().replace(/\s+/g, " ");
  if (t.length <= PERSONAL_CONTEXT_VALUE_MAX) return t;
  return `${t.slice(0, PERSONAL_CONTEXT_VALUE_MAX - 1)}…`;
}

function normPersonKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Long English weekday for a YYYY-MM-DD local day key (calendar date, not generation clock). */
export function weekdayLongFromLocalDayKey(dayKey: string): string {
  const parts = dayKey.trim().split("-").map((x) => parseInt(x, 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return "Monday";
  }
  const [y, m, d] = parts;
  const date = new Date(Date.UTC(y!, m! - 1, d!, 12, 0, 0));
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: "UTC",
  }).format(date);
}

export function buildMorningMessageFor(args: {
  timezone: string;
  draftForDayKey: string;
  /** Defaults to morning — Evening wrappers pass "evening". */
  daypart?: TtoMessageDaypart;
  /**
   * Scheduled convention passes the effective local minute as HH:MM.
   * Omitted means the legacy lane-window start.
   */
  intendedReceiveTimeLocal?: string;
  utcInstant?: string;
  administrativeBatchDate?: string;
}): MorningRelationshipPacket["message_for"] {
  const local_date = args.draftForDayKey.trim();
  const daypart = args.daypart ?? "morning";
  const clock = args.intendedReceiveTimeLocal?.trim();
  const messageFor: MorningRelationshipPacket["message_for"] = {
    timezone: resolveUserTimezone(args.timezone),
    local_date,
    local_weekday: weekdayLongFromLocalDayKey(local_date),
    daypart,
    intended_receive_time_local: clock || formatLaneWindowStartHhMm(daypart),
  };
  if (args.utcInstant?.trim()) messageFor.utc_instant = args.utcInstant.trim();
  if (args.administrativeBatchDate?.trim()) {
    messageFor.administrative_batch_date = args.administrativeBatchDate.trim();
  }
  return messageFor;
}

function buildPersonalContext(args: {
  profile: Record<string, unknown> | null;
  importantPeople: Array<{ display_name: string; relationship_type: string }>;
}): Array<{ type: string; value: string }> {
  const out: Array<{ type: string; value: string }> = [];
  const seenPeople = new Set<string>();

  const partnerName = trimOrNull(args.profile?.partner_name);
  if (partnerName) {
    seenPeople.add(normPersonKey(partnerName));
  }

  for (const field of PERSONAL_CONTEXT_PROFILE_FIELDS) {
    const raw = trimOrNull(args.profile?.[field]);
    if (!raw) continue;
    out.push({ type: field, value: capPersonalContextValue(raw) });
  }

  let peopleAdded = 0;
  for (const person of args.importantPeople) {
    if (peopleAdded >= IMPORTANT_PEOPLE_MAX) break;
    const name = person.display_name.trim();
    if (!name) continue;
    const key = normPersonKey(name);
    if (seenPeople.has(key)) continue;
    seenPeople.add(key);
    const rel = person.relationship_type.trim();
    const value = rel ? `${name} (${rel})` : name;
    out.push({ type: "important_person", value: capPersonalContextValue(value) });
    peopleAdded += 1;
  }

  return out;
}

function pendingGoalChangeFromCommitment(
  commitment: ActiveV2CommitmentRow,
  nowMs: number
): MorningRelationshipPacket["hard_state"]["pending_goal_change"] {
  const pending = getPendingResolutionOrNull(commitment);
  if (!pending || isPendingResolutionExpired(commitment, nowMs)) return null;

  const payload = pending.payload;
  if (!payload || typeof payload !== "object") return null;

  const smsPayload = payload as V2SmsPendingResolutionPayload;
  if (smsPayload.sms_state !== "awaiting_confirmation") return null;

  const candidate = trimOrNull(smsPayload.candidate_behavior_statement);
  if (!candidate) return null;

  return {
    candidate_text: candidate,
    status: "awaiting_user_confirmation",
  };
}

function proactiveAccomplishmentKind(value: unknown): ProactiveAccomplishmentKind | null {
  return value === "goal_win" || value === "proud_moment" ? value : null;
}

function isoStamp(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function recordedAtFromWinRow(row: { created_at?: unknown; updated_at?: unknown }): string | null {
  const created = isoStamp(row.created_at);
  const updated = isoStamp(row.updated_at);
  if (created && updated) return updated > created ? updated : created;
  return updated ?? created;
}

function appendAccomplishmentTimeFingerprint(
  base: string,
  win: {
    occurred_time_known?: boolean;
    occurred_at?: string | null;
    recorded_at?: string | null;
  }
): string {
  let fact = base;
  if (win.occurred_time_known === false) fact += "@time_unknown";
  else if (typeof win.occurred_at === "string" && win.occurred_at) fact += `@${win.occurred_at}`;
  if (typeof win.recorded_at === "string" && win.recorded_at) fact += `@${win.recorded_at}`;
  return fact;
}

function proactiveAccomplishmentFingerprint(win: ProactiveGoalAccomplishment): string {
  const fact = `${win.win_id}@${win.occurred_on}@${proactiveFact(win.grounded)}`;
  const withKind = win.kind === "proud_moment" ? `${fact}@proud_moment` : fact;
  return appendAccomplishmentTimeFingerprint(withKind, win);
}

function proactiveOutcomeFingerprint(outcome: ProactiveGoalOutcome): string {
  const clock = outcome.occurred_at ?? "time_unknown";
  const fact = `${outcome.id}@${outcome.event_type}@${clock}`;
  return typeof outcome.recorded_at === "string" && outcome.recorded_at
    ? `${fact}@${outcome.recorded_at}`
    : fact;
}

export function qualifyingSameDayGoalWin(
  goal: Pick<ProactiveCoachedGoal, "recent_accomplishments">,
  localDate: string
): boolean {
  const day = localDate.trim();
  if (!day) return false;
  return goal.recent_accomplishments.some(
    (win) => win.kind !== "proud_moment" && win.occurred_on === day
  );
}

function proactiveAccomplishmentFromRow(
  row: {
    id?: unknown;
    occurred_at?: unknown;
    occurred_local_date?: unknown;
    occurred_time_known?: unknown;
    action_fact?: unknown;
    display_title?: unknown;
    win_kind?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
  },
  timeZone: string
): ProactiveGoalAccomplishment | null {
  const winId = typeof row.id === "string" ? row.id : "";
  if (!winId) return null;
  const grounded =
    (typeof row.action_fact === "string" && row.action_fact.trim()) ||
    (typeof row.display_title === "string" && row.display_title.trim()) ||
    "";
  const timeKnown = row.occurred_time_known !== false;
  const occurred =
    accomplishmentCalendarDay({
      occurredAt: typeof row.occurred_at === "string" ? row.occurred_at : null,
      occurredLocalDate: row.occurred_local_date,
      occurredTimeKnown: timeKnown,
      timeZone,
      timestampFallback: "known_time_only",
    }) ?? "";
  return {
    win_id: winId,
    occurred_on: occurred,
    grounded: grounded.slice(0, 180),
    kind: proactiveAccomplishmentKind(row.win_kind),
    occurred_time_known: timeKnown,
    occurred_at: timeKnown && typeof row.occurred_at === "string" ? row.occurred_at : null,
    recorded_at: recordedAtFromWinRow(row),
  };
}

export async function recentAccomplishmentsForGoal(
  clerkUserId: string,
  goalId: string,
  timeZone: string
): Promise<{ ok: true; wins: ProactiveGoalAccomplishment[] } | { ok: false; error: string }> {
  const { data, error } = await supabaseServer
    .from("v2_win")
    .select(
      "id, commitment_id, occurred_at, occurred_local_date, occurred_time_known, action_fact, display_title, win_kind, created_at, updated_at, source_event_id"
    )
    .eq("clerk_user_id", clerkUserId)
    .eq("commitment_id", goalId)
    .eq("status", "active")
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: true })
    .limit(PROACTIVE_ACCOMPLISHMENTS_PER_GOAL);
  if (error) return { ok: false, error: "database_failure" };
  const wins: ProactiveGoalAccomplishment[] = [];
  for (const row of data ?? []) {
    const commitmentId = (row as { commitment_id?: unknown }).commitment_id;
    if (commitmentId === null) continue;
    if (typeof commitmentId === "string" && commitmentId !== goalId) continue;
    const win = proactiveAccomplishmentFromRow(row, timeZone);
    if (win) wins.push(win);
  }
  return { ok: true, wins };
}

/** Automatic onboarding Victory Room rows. Not a member-authored accomplishment. */
export const AUTOMATIC_ONBOARDING_WIN_KEY_PREFIX = "win_v1:onboarding:";

export function isAutomaticOnboardingAccomplishmentKey(
  key: string | null | undefined
): boolean {
  return typeof key === "string" && key.startsWith(AUTOMATIC_ONBOARDING_WIN_KEY_PREFIX);
}

/**
 * Independent coaching accomplishments, applied before limit.
 * Null keys stay. The underscore is a literal, not a LIKE wildcard.
 * PostgREST turns * into %. The quoted value keeps the backslash.
 */
export function coachingIndependentAccomplishmentOrFilter(): string {
  const quoted = quotePostgrestFilterValue("win\\_v1:onboarding:*");
  return `idempotency_key.is.null,idempotency_key.not.like.${quoted}`;
}

/** Recent active accomplishments that are not attached to a goal. A failed read is not an empty list. */
export async function recentIndependentAccomplishments(args: {
  clerkUserId: string;
  timeZone: string;
}): Promise<
  { ok: true; accomplishments: ProactiveIndependentAccomplishment[] } | { ok: false; error: string }
> {
  const { data, error } = await supabaseServer
    .from("v2_win")
    .select(
      "id, commitment_id, occurred_at, occurred_local_date, occurred_time_known, action_fact, display_title, win_kind, created_at, updated_at"
    )
    .eq("clerk_user_id", args.clerkUserId)
    .eq("status", "active")
    .is("commitment_id", null)
    .or(coachingIndependentAccomplishmentOrFilter())
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: true })
    .limit(PROACTIVE_ACCOMPLISHMENTS_PER_GOAL);
  if (error) return { ok: false, error: "database_failure" };
  const accomplishments: ProactiveIndependentAccomplishment[] = [];
  for (const row of data ?? []) {
    if ((row as { commitment_id?: unknown }).commitment_id != null) continue;
    const win = proactiveAccomplishmentFromRow(row, args.timeZone);
    if (!win) continue;
    accomplishments.push({
      win_id: win.win_id,
      occurred_on: win.occurred_on,
      grounded: win.grounded,
      kind: win.kind ?? null,
      occurred_time_known: win.occurred_time_known,
      occurred_at: win.occurred_at ?? null,
      recorded_at: win.recorded_at ?? null,
    });
  }
  return { ok: true, accomplishments };
}

function omitAccomplishmentsAlreadyOnGoals(
  goals: readonly ProactiveCoachedGoal[],
  independent: readonly ProactiveIndependentAccomplishment[]
): ProactiveIndependentAccomplishment[] {
  const seen = new Set(
    goals.flatMap((goal) => goal.recent_accomplishments.map((win) => win.win_id))
  );
  return independent.filter((item) => !seen.has(item.win_id));
}

export async function recentOutcomesForGoal(
  clerkUserId: string,
  goalId: string,
  timeZone: string
): Promise<{ ok: true; outcomes: ProactiveGoalOutcome[] } | { ok: false; error: string }> {
  const clerk = clerkUserId.trim();
  const goal = goalId.trim();
  const zone = timeZone.trim();
  if (!clerk || !goal || !zone) return { ok: false, error: "database_failure" };
  const { data, error } = await supabaseServer.rpc("v2_recent_goal_outcome_events", {
    p_clerk_user_id: clerk,
    p_commitment_id: goal,
    p_time_zone: zone,
    p_limit: PROACTIVE_OUTCOMES_PER_GOAL,
  });
  if (error) return { ok: false, error: "database_failure" };
  const rawOutcomes: Array<{ id: string; event_type: string; occurred_at: string }> = [];
  for (const row of data ?? []) {
    const id = typeof row.id === "string" ? row.id : "";
    const eventType = typeof row.event_type === "string" ? row.event_type : "";
    const occurredAt = typeof row.occurred_at === "string" ? row.occurred_at : "";
    if (!id || !eventType || !occurredAt) continue;
    rawOutcomes.push({ id, event_type: eventType, occurred_at: occurredAt });
  }
  const linked = await unknownTimeOutcomeLinks(clerk, goal, rawOutcomes.map((item) => item.id));
  if (!linked.ok) return linked;
  const outcomes: ProactiveGoalOutcome[] = rawOutcomes.map((item) => {
    const timeKnown = !linked.unknownEventIds.has(item.id);
    return {
      id: item.id,
      event_type: item.event_type,
      occurred_at: timeKnown ? item.occurred_at : null,
      occurred_time_known: timeKnown,
      recorded_at: linked.recordedAtByEventId.get(item.id) ?? null,
    };
  });
  return { ok: true, outcomes };
}

async function unknownTimeOutcomeLinks(
  clerkUserId: string,
  goalId: string,
  eventIds: string[]
): Promise<
  | {
      ok: true;
      unknownEventIds: Set<string>;
      recordedAtByEventId: Map<string, string>;
    }
  | { ok: false; error: string }
> {
  const unknownEventIds = new Set<string>();
  const recordedAtByEventId = new Map<string, string>();
  if (eventIds.length === 0) {
    return { ok: true, unknownEventIds, recordedAtByEventId };
  }
  const [{ data: wins, error: winError }, { data: events, error: eventError }] = await Promise.all([
    supabaseServer
      .from("v2_win")
      .select("source_event_id, occurred_time_known, status")
      .eq("clerk_user_id", clerkUserId)
      .eq("commitment_id", goalId)
      .eq("status", "active")
      .in("source_event_id", eventIds),
    supabaseServer
      .from("v2_commitment_event")
      .select("id, created_at")
      .eq("clerk_user_id", clerkUserId)
      .eq("commitment_id", goalId)
      .in("id", eventIds),
  ]);
  if (winError || eventError) return { ok: false, error: "database_failure" };
  for (const row of wins ?? []) {
    const eventId = typeof row.source_event_id === "string" ? row.source_event_id : "";
    if (eventId && row.occurred_time_known === false) unknownEventIds.add(eventId);
  }
  for (const row of events ?? []) {
    const id = typeof row.id === "string" ? row.id : "";
    const recordedAt = isoStamp(row.created_at);
    if (id && recordedAt) recordedAtByEventId.set(id, recordedAt);
  }
  return { ok: true, unknownEventIds, recordedAtByEventId };
}

async function outstandingQuestionForGoal(
  goalId: string
): Promise<
  | { ok: true; question: ProactiveCoachedGoal["outstanding_question"] }
  | { ok: false; error: string }
> {
  const { data, error } = await supabaseServer
    .from("v2_commitment_sms_thread_memory")
    .select(
      "open_question_pending, open_question_text, open_question_source_message_sid, open_question_asked_at"
    )
    .eq("commitment_id", goalId)
    .maybeSingle();
  if (error) return { ok: false, error: "database_failure" };
  if (!data || data.open_question_pending !== true) return { ok: true, question: null };
  const text = typeof data.open_question_text === "string" ? data.open_question_text.trim() : "";
  const sid =
    typeof data.open_question_source_message_sid === "string"
      ? data.open_question_source_message_sid.trim()
      : "";
  const askedAt =
    typeof data.open_question_asked_at === "string" ? data.open_question_asked_at.trim() : "";
  if (!text || !sid || !askedAt) return { ok: true, question: null };
  return { ok: true, question: { text, source_message_sid: sid, asked_at: askedAt } };
}

export function coachingGoalStartedAt(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

async function proactiveGoalFromCommitment(args: {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow;
  nowMs: number;
  timezone: string;
}): Promise<{ ok: true; goal: ProactiveCoachedGoal } | { ok: false; error: string }> {
  const [wins, outcomes, question] = await Promise.all([
    recentAccomplishmentsForGoal(args.clerkUserId, args.commitment.id, args.timezone),
    recentOutcomesForGoal(args.clerkUserId, args.commitment.id, args.timezone),
    outstandingQuestionForGoal(args.commitment.id),
  ]);
  if (!wins.ok) return wins;
  if (!outcomes.ok) return outcomes;
  if (!question.ok) return question;
  const statement = args.commitment.behavior_statement.trim();
  const effective = getEffectiveCoachingAsk(args.commitment, args.nowMs).trim() || statement;
  const objective = readStoredObjective(args.commitment);
  const overlay = buildAuthoritativeActiveOverlaySnapshot(
    args.commitment,
    args.nowMs,
    args.timezone
  );
  return {
    ok: true,
    goal: {
      goal_id: args.commitment.id,
      statement,
      effective_ask: effective,
      temporary_adjustment:
        overlay?.active && overlay.overlay_behavior_statement
          ? {
              ask: overlay.overlay_behavior_statement,
              expires_at: overlay.overlay_expires_at,
            }
          : null,
      pending_change: pendingGoalChangeFromCommitment(args.commitment, args.nowMs),
      outstanding_question: question.question,
      recent_accomplishments: wins.wins,
      recent_outcomes: outcomes.outcomes,
      overarching_objective: objective.overarchingObjective,
      objective_posture: objective.objectivePosture,
      ...(args.commitment.cadence_kind === "daily" || args.commitment.cadence_kind === "non_daily"
        ? { cadence_kind: args.commitment.cadence_kind }
        : {}),
      started_at: coachingGoalStartedAt(args.commitment.started_at),
    },
  };
}

/**
 * Every actively coached goal for proactive Coach Pat.
 * A successful empty list is goals:v1. A failed read is not an empty list.
 */
export async function readProactiveCoachedGoals(args: {
  clerkUserId: string;
  nowMs: number;
  timezone?: string | null;
  /** Delivery local date. Date relations use this clock, not the generation wall clock. */
  memberLocalDate?: string | null;
}): Promise<
  | {
      ok: true;
      goals: ProactiveCoachedGoal[];
      saved: ProactiveSavedGoals;
      independent: ProactiveIndependentAccomplishment[];
      fingerprint: string;
      future: FutureContextView;
    }
  | { ok: false; error: string }
> {
  const zone = args.timezone ?? "America/New_York";
  const [active, allGoals, independentRead] = await Promise.all([
    readActiveGoals(args.clerkUserId),
    readAllNonDeletedGoals(args.clerkUserId),
    recentIndependentAccomplishments({ clerkUserId: args.clerkUserId, timeZone: zone }),
  ]);
  if (!active.ok) return { ok: false, error: active.error };
  if (!allGoals.ok) return { ok: false, error: allGoals.error };
  if (!independentRead.ok) return { ok: false, error: independentRead.error };

  const goals: ProactiveCoachedGoal[] = [];
  for (const listed of active.goals) {
    const loaded = await loadCommitmentById({
      clerkUserId: args.clerkUserId,
      commitmentId: listed.id,
    });
    if (!loaded.ok) return { ok: false, error: loaded.error };
    if (!loaded.commitment || loaded.commitment.status !== "active") {
      return { ok: false, error: "database_failure" };
    }
    const built = await proactiveGoalFromCommitment({
      clerkUserId: args.clerkUserId,
      commitment: loaded.commitment,
      nowMs: args.nowMs,
      timezone: args.timezone ?? "America/New_York",
    });
    if (!built.ok) return built;
    if (!built.goal.effective_ask) return { ok: false, error: "missing_current_goal" };
    goals.push(built.goal);
  }
  goals.sort((a, b) => a.goal_id.localeCompare(b.goal_id));

  const savedOnly = allGoals.goals.filter((goal) => goal.status !== "active");
  const savedSlice = savedOnly.slice(0, PROACTIVE_SAVED_GOAL_BUDGET);
  const saved: ProactiveSavedGoals = {
    complete: savedOnly.length <= PROACTIVE_SAVED_GOAL_BUDGET,
    omitted_count: savedOnly.length <= PROACTIVE_SAVED_GOAL_BUDGET ? 0 : savedOnly.length - savedSlice.length,
    goals: savedSlice.map((goal) => ({
      goal_id: goal.id,
      statement: goal.behaviorStatement,
      status: goal.status,
      overarching_objective: goal.overarchingObjective ?? null,
      objective_posture: goal.objectivePosture ?? null,
      ...(goal.cadenceKind === "daily" || goal.cadenceKind === "non_daily"
        ? { cadence_kind: goal.cadenceKind }
        : {}),
    })),
  };
  const asOf =
    args.memberLocalDate && /^\d{4}-\d{2}-\d{2}$/.test(args.memberLocalDate)
      ? args.memberLocalDate
      : getDateKeyInTimezone(new Date(args.nowMs), zone);
  const future = await loadActiveFutureContext({
    clerkUserId: args.clerkUserId,
    asOfLocalDate: asOf,
    timezone: zone,
    presentation: "proactive",
  });
  if (!future.ok) return { ok: false, error: future.error };
  const independent = omitAccomplishmentsAlreadyOnGoals(goals, independentRead.accomplishments);
  return {
    ok: true,
    goals,
    saved,
    independent,
    future: future.view,
    fingerprint: appendFutureContextFingerprint(
      proactiveGoalFactsFingerprint(goals, independent),
      future.fingerprint
    ),
  };
}

export async function loadMorningRelationshipPacket(args: {
  clerkUserId: string;
  timezone: string;
  now?: Date;
  /** Accountability / send day for this draft — required; never inferred from local hour. */
  draftForDayKey: string;
  commitmentId?: string | null;
  /** Defaults to morning — Evening wrappers pass "evening". */
  daypart?: TtoMessageDaypart;
  /** Scheduled convention only. Legacy callers omit this and keep the lane clock. */
  intendedReceiveTimeLocal?: string;
  utcInstant?: string;
  administrativeBatchDate?: string;
  /** Drop conversation records whose event time is after generation now. */
  boundConversationAtNow?: boolean;
}): Promise<
  | {
      ok: true;
      packet: MorningRelationshipPacket;
      commitmentId: string;
      conversationReadAt: string;
      excludedSourceIds: ExactThreadExcludedSource[];
    }
  | { ok: false; error: string }
> {
  const now = args.now ?? new Date();
  const nowMs = now.getTime();
  const tz = resolveUserTimezone(args.timezone);

  let draftForDayKey: string;
  try {
    draftForDayKey = requireTylerTextOverviewDraftDayKey(args.draftForDayKey);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "invalid_draft_for_day_key",
    };
  }

  const message_for = buildMorningMessageFor({
    timezone: tz,
    draftForDayKey,
    daypart: args.daypart ?? "morning",
    intendedReceiveTimeLocal: args.intendedReceiveTimeLocal,
    utcInstant: args.utcInstant,
    administrativeBatchDate: args.administrativeBatchDate,
  });

  let coachedGoals: ProactiveCoachedGoal[];
  let savedGoals: ProactiveSavedGoals;
  let independentAccomplishments: ProactiveIndependentAccomplishment[];
  let fingerprint: string;
  let futureContext: FutureContextView;
  if (args.commitmentId) {
    const { data, error } = await supabaseServer
      .from("v2_commitment")
      .select("*")
      .eq("id", args.commitmentId)
      .maybeSingle();
    if (error) return { ok: false, error: "database_failure" };
    if (!data) return { ok: false, error: "no_active_commitment" };
    const built = await proactiveGoalFromCommitment({
      clerkUserId: args.clerkUserId,
      commitment: data as ActiveV2CommitmentRow,
      nowMs,
      timezone: tz,
    });
    if (!built.ok) return { ok: false, error: built.error };
    if (!built.goal.effective_ask) return { ok: false, error: "missing_current_goal" };
    coachedGoals = [built.goal];
    savedGoals = { complete: true, omitted_count: 0, goals: [] };
    const future = await loadActiveFutureContext({
      clerkUserId: args.clerkUserId,
      asOfLocalDate: draftForDayKey,
      timezone: tz,
      presentation: "proactive",
    });
    if (!future.ok) return { ok: false, error: future.error };
    const independent = await recentIndependentAccomplishments({
      clerkUserId: args.clerkUserId,
      timeZone: tz,
    });
    if (!independent.ok) return { ok: false, error: independent.error };
    futureContext = future.view;
    independentAccomplishments = omitAccomplishmentsAlreadyOnGoals(
      coachedGoals,
      independent.accomplishments
    );
    fingerprint = appendFutureContextFingerprint(
      proactiveGoalFactsFingerprint(coachedGoals, independentAccomplishments),
      future.fingerprint
    );
  } else {
    const facts = await readProactiveCoachedGoals({
      clerkUserId: args.clerkUserId,
      nowMs,
      timezone: tz,
      memberLocalDate: draftForDayKey,
    });
    if (!facts.ok) return { ok: false, error: facts.error };
    coachedGoals = facts.goals;
    futureContext = facts.future;
    savedGoals = facts.saved;
    independentAccomplishments = facts.independent;
    fingerprint = facts.fingerprint;
  }
  const soleGoal = coachedGoals.length === 1 ? coachedGoals[0] : null;
  const pendingGoals = coachedGoals.filter((goal) => goal.pending_change);

  const conversationReadAt = new Date().toISOString();
  const [
    { data: profile },
    { data: importantPeopleRows },
    lastReplyAt,
    exactThread,
    evidenceRows,
    winSource,
    coachRelationshipMemory,
    exclusions,
  ] = await Promise.all([
      supabaseServer
        .from("user_profiles")
        .select(PROFILE_SELECT)
        .eq("clerk_user_id", args.clerkUserId)
        .maybeSingle(),
      supabaseServer
        .from("important_people")
        .select("display_name, relationship_type")
        .eq("clerk_user_id", args.clerkUserId)
        .eq("is_active", true)
        .is("removed_at", null),
      fetchLastAnyUserReplyAt(args.clerkUserId),
      buildMorningExactThreadForPacket({
        clerkUserId: args.clerkUserId,
        commitmentId: soleGoal?.goal_id ?? null,
        timezone: tz,
        messageForLocalDate: message_for.local_date,
        now,
        excludeAfterMs: args.boundConversationAtNow === true ? now.getTime() : undefined,
      }),
      fetchActiveDurableUserEvidenceRows(args.clerkUserId),
      fetchHistoricalWinEvidenceSource(args.clerkUserId),
      fetchCoachRelationshipMemorySnapshot(args.clerkUserId),
      readLifetimeSourceExclusions(args.clerkUserId),
    ]);

  if (exactThread.retrieval_incomplete) {
    return { ok: false, error: "conversation_retrieval_incomplete" };
  }
  const threadMessages = omitExcludedThreadMessages(exactThread.messages, exclusions);
  const answeredLinks = omitExcludedAnsweredLinks(exactThread.answered_user_message_links, exclusions);
  const visibleEvidence = omitExcludedInboundSourceRows(evidenceRows, exclusions);
  const visibleWins = omitExcludedInboundSourceRows(winSource.wins, exclusions);

  const identityRaw = trimOrNull(profile?.identity_anchor_text);
  const identitySource =
    typeof profile?.identity_source === "string" ? profile.identity_source.trim() : null;
  const identityText =
    identityRaw && isQuotableIdentitySource(identitySource) ? identityRaw : null;

  const importantPeople: Array<{ display_name: string; relationship_type: string }> = [];
  for (const row of importantPeopleRows ?? []) {
    const display_name = typeof row.display_name === "string" ? row.display_name.trim() : "";
    const relationship_type =
      typeof row.relationship_type === "string" ? row.relationship_type.trim() : "";
    if (!display_name) continue;
    importantPeople.push({ display_name, relationship_type });
  }

  let atLocal: string | null = null;
  let daysSince: number | null = null;
  if (lastReplyAt) {
    const replyDate = new Date(lastReplyAt);
    atLocal = formatAtLocal(replyDate, tz);
    const replyDayKey = getDateKeyInTimezone(replyDate, tz);
    // Relative to the Morning message day (not generation clock).
    daysSince = wholeCalendarDaysBetweenDayKeys(replyDayKey, message_for.local_date);
  }

  const packet: MorningRelationshipPacket = {
    version: "morning_relationship_v1",
    message_for,
    last_user_response: {
      at_utc: lastReplyAt,
      at_local: atLocal,
      days_since: daysSince,
      never_replied: lastReplyAt == null,
    },
    preferred_name: trimOrNull(profile?.preferred_name),
    current_goal: { text: soleGoal?.effective_ask ?? "" },
    coached_goals: coachedGoals,
    ...(independentAccomplishments.length > 0
      ? { independent_accomplishments: independentAccomplishments }
      : {}),
    saved_goals: savedGoals,
    goal_facts_fingerprint: fingerprint,
    future_context: futureContext,
    current_identity: { text: identityText },
    personal_context:
      exclusions.status === "ready"
        ? buildPersonalContext({
            profile: (profile as Record<string, unknown> | null) ?? null,
            importantPeople,
          })
        : [],
    hard_state: {
      pending_goal_change: pendingGoals.length === 1 ? pendingGoals[0]?.pending_change ?? null : null,
    },
    coach_relationship_memory:
      exclusions.status === "ready" ? coachRelationshipMemory.rendered : null,
    coach_relationship_memory_facts:
      exclusions.status === "ready"
        ? coachRelationshipMemory.items.map((item) => ({
            text: item.text,
            updated_at: item.updated_at ?? null,
          }))
        : [],
    subject_restrictions: exclusions.status === "ready" ? exclusions.subjects ?? [] : null,
    historical_evidence: mergeHistoricalEvidenceChronologically(
      projectDurableUserEvidenceCarriers({
        rows: visibleEvidence,
        timezone: tz,
        survivingExactThreadMessageSids: exactThread.surviving_message_sids,
      }),
      projectHistoricalWinEvidenceCarriers({
        currentChapter: {
          id: soleGoal?.goal_id ?? "",
          behavior_statement: soleGoal?.statement ?? "",
        },
        priorChapters: winSource.priors,
        wins: visibleWins,
        timezone: tz,
        survivingExactThreadMessageSids: exactThread.surviving_message_sids,
        unlabeledChapterIds: winSource.unlabeledChapterIds,
      })
    ),
    exact_thread: {
      window_days: exactThread.window_days,
      max_messages: exactThread.max_messages,
      messages: threadMessages,
      omitted_older_turn_count: exactThread.omitted_older_turn_count,
    },
    answered_user_message_links: answeredLinks,
  };

  return {
    ok: true,
    packet,
    commitmentId: soleGoal?.goal_id ?? "",
    conversationReadAt,
    excludedSourceIds: exactThread.excluded_source_ids,
  };
}
