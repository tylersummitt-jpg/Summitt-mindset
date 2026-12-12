/**
 * Sol Goal Change semantic result — structured interpretation only.
 *
 * AUTHORITY LAW:
 * Conversation context can explain what the member means. It cannot manufacture
 * server state. A prior Coach SMS such as "Do you want 10:30 to replace 9:30?"
 * is not actionable Goal Change pending. Only authoritative server pending
 * (passed in on the input) can be confirmed, rejected, or modified.
 *
 * Concurrent meanings are allowed: planned interruption and saved replace are
 * not mutually exclusive.
 *
 * This module does not write pending_resolution, mutate Current Goal, send SMS,
 * persist thread memory, or call the Goal Change RPC.
 */

import type { InboundRelationshipPacket } from "@/lib/inbound-relationship-packet";

export const SOL_GOAL_CHANGE_SEMANTIC_VERSION = "sol_goal_change_semantic_v1" as const;

export const SOL_GOAL_CHANGE_INTENTS = [
  "none",
  "possible_saved_replace",
  "saved_replace",
  "temporary_adjustment",
  "add_coached",
  "save_without_coaching",
  "refine",
  "pause",
  "complete",
  "reactivate",
  "delete",
] as const;

export type SolGoalChangeIntent = (typeof SOL_GOAL_CHANGE_INTENTS)[number];

export const SOL_GOAL_SEMANTIC_DISPOSITIONS = [
  "conversation",
  "exploration",
  "authorized",
  "missing_information",
  "proposal",
  "confirmation",
  "correction",
  "withdrawal",
  "incomplete",
] as const;

export type SolGoalSemanticDisposition = (typeof SOL_GOAL_SEMANTIC_DISPOSITIONS)[number];

export const SOL_GOAL_SEMANTIC_OPERATION_TYPES = [
  "create_active",
  "create_saved",
  "refine",
  "pause",
  "reactivate",
  "complete",
  "replace_new",
  "replace_saved",
  "delete",
  "purpose",
] as const;

export type SolGoalSemanticOperationType = (typeof SOL_GOAL_SEMANTIC_OPERATION_TYPES)[number];

export const SOL_GOAL_SEMANTIC_OPERATION_AUTHORITIES = [
  "authorized",
  "proposal",
  "missing",
  "explore",
] as const;

export type SolGoalSemanticOperationAuthority =
  (typeof SOL_GOAL_SEMANTIC_OPERATION_AUTHORITIES)[number];

/** Compact meaning. The server mints plan identity, versions, and authority. */
export type SolGoalSemanticOperation = {
  op_id: string;
  type: SolGoalSemanticOperationType;
  authority: SolGoalSemanticOperationAuthority;
  action: string | null;
  title: string | null;
  cadence: "daily" | "non_daily" | null;
  goal_id: string | null;
  alias: string | null;
  target_alias: string | null;
  incoming_goal_id: string | null;
  incoming_alias: string | null;
  purpose_posture: "established" | "none" | "declined" | "deferred" | "achieved" | null;
  purpose_text: string | null;
  depends_on: string[];
  missing: string | null;
  /**
   * Operations that must succeed together share a group.
   * A null group means those operations belong together.
   * Different groups are independent only when the member's meaning says so.
   */
  group: string | null;
};

/** Structured duration meaning only. Sol never outputs UTC or adaptive_ask_expires_at. */
export const SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS = [
  "unspecified",
  "remaining_local_day",
  "days",
  "local_week",
  "through_weekday",
  "until_weekday",
  "through_local_date",
  "until_local_date",
] as const;

export type SolGoalChangeTemporaryDurationKind =
  (typeof SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS)[number];

export const SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export type SolGoalChangeTemporaryWeekday =
  (typeof SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS)[number];

export const SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MIN = 1 as const;
export const SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MAX = 14 as const;

export const SOL_GOAL_CHANGE_PENDING_KINDS = [
  "commitment_replace",
  "commitment_tighten",
] as const;

export type SolGoalChangePendingKind = (typeof SOL_GOAL_CHANGE_PENDING_KINDS)[number];

export const SOL_GOAL_CHANGE_PENDING_SMS_STATES = [
  "awaiting_candidate",
  "awaiting_confirmation",
] as const;

export type SolGoalChangePendingSmsState =
  (typeof SOL_GOAL_CHANGE_PENDING_SMS_STATES)[number];

export const SOL_GOAL_CHANGE_CANDIDATE_MAX_CHARS = 280 as const;
export const SOL_GOAL_CHANGE_MEANING_SUMMARY_MAX_CHARS = 400 as const;
export const SOL_GOAL_CHANGE_THREAD_MAX_MESSAGES = 8 as const;
export const SOL_GOAL_CHANGE_THREAD_BODY_MAX_CHARS = 500 as const;

export type SolGoalChangeSemanticThreadMessage = {
  sender: "coach" | "user";
  body: string;
};

/**
 * Server-owned pending snapshot. Exact thread never substitutes for this.
 * `actionable` must already reflect SMS inbound pending rules (kind, source,
 * expiry, sms_state). This interpreter does not re-query the database.
 */
export type SolGoalChangeAuthoritativePending = {
  actionable: boolean;
  kind: SolGoalChangePendingKind | null;
  sms_state: SolGoalChangePendingSmsState | null;
  candidate_behavior_statement: string | null;
  /** Server pending source. Exact thread never substitutes. Optional for older callers. */
  source?: "sms_inbound" | null;
  /** Goal this pending belongs to when several goals are active. */
  goal_id?: string | null;
};

/**
 * Server-owned live temporary overlay snapshot. Proposal columns are never this.
 * Exact thread never substitutes. `active` must already reflect
 * isV2AdaptiveOverlayActive at semantic turn time.
 */
export type SolGoalChangeAuthoritativeActiveOverlay = {
  active: boolean;
  overlay_behavior_statement: string | null;
  overlay_expires_at: string | null;
  overlay_last_included_local_date: string | null;
};

export type SolGoalChangeSemanticInput = {
  canonical_saved_behavior_statement: string;
  /** Effective coaching ask when it differs from canonical; otherwise null. */
  effective_coaching_ask: string | null;
  authoritative_pending: SolGoalChangeAuthoritativePending | null;
  /** Live applied overlay only. Null when overlay is inactive or absent. */
  authoritative_active_overlay: SolGoalChangeAuthoritativeActiveOverlay | null;
  latest_inbound_text: string;
  recent_exact_thread: SolGoalChangeSemanticThreadMessage[];
  /** Deterministic PI already known to the server for this turn, if any. */
  planned_interruption_known: boolean;
  /** Stored arrangements. Empty when none were supplied. Not the saved goal. */
  remembered_plans: Array<{
    context_id: string;
    version: number;
    meaning: string;
    local_date: string | null;
    local_date_end: string | null;
    timing_relation: string;
    goal_id: string | null;
  }>;
  timezone: string | null;
  local_daypart: string | null;
  /**
   * Member-local Monday–Sunday window. local_week is the current window only.
   * Null when the caller did not supply a local date and weekday.
   */
  local_calendar: {
    local_date: string;
    local_weekday: string;
    current_week_monday: string;
    current_week_sunday: string;
    upcoming_week_monday: string;
    upcoming_week_sunday: string;
  } | null;
  /** Ids the server actually supplied. Unknown model ids are cleared. */
  known_goal_ids?: string[];
  goal_roster?: Array<{
    goal_id: string;
    statement: string;
    status: string;
    effective_ask: string | null;
    pending_candidate?: string | null;
    pending_operation?: string | null;
    objective_posture?: string | null;
    overarching_objective?: string | null;
    cadence?: "daily" | "non_daily" | null;
    open_question?: string | null;
  }>;
  saved_goal_roster?: Array<{
    goal_id: string;
    statement: string;
    status: string;
    pending_candidate?: string | null;
    pending_operation?: string | null;
    objective_posture?: string | null;
    overarching_objective?: string | null;
    cadence?: "daily" | "non_daily" | null;
  }>;
  saved_roster?: { complete: boolean; omitted_count: number } | null;
  goal_capacity?: { cap: number; active_count: number; at_capacity: boolean } | null;
  /** Server-supplied pending plans. The model may copy a plan_id. It cannot mint one. */
  pending_goal_plans?: Array<{ plan_id: string; originating_message_sid: string; summary: string }>;
};

export type SolGoalChangeSemanticGoalChange = {
  intent: SolGoalChangeIntent;
  candidate_behavior_statement: string | null;
  needs_clarification: boolean;
  requires_confirmation: boolean;
  confirms_existing_pending: boolean;
  rejects_existing_pending: boolean;
  modifies_existing_pending_candidate: boolean;
  /**
   * Slice 7F-1 — member wants the live temporary overlay ended and canonical
   * coaching restored. Authority-gated: requires authoritative_active_overlay.active,
   * no actionable Goal Change pending, and no simultaneous saved/temp transition.
   */
  reverts_active_temporary_overlay: boolean;
  member_meaning_summary: string | null;
  /**
   * Structured temporary duration. Meaningful only when intent is
   * temporary_adjustment; otherwise unspecified with null details.
   */
  temporary_duration_kind: SolGoalChangeTemporaryDurationKind;
  temporary_duration_days: number | null;
  temporary_weekday: SolGoalChangeTemporaryWeekday | null;
  temporary_end_local_date: string | null;
  /** Existing goal this intent applies to. Null when the intent creates a new goal or there is none. */
  goal_id: string | null;
  /** Active goal that pauses when another goal is activated at capacity, or the outgoing goal of a replacement. */
  pause_goal_id: string | null;
  /**
   * Larger aim of an existing goal. Null means this turn does not change it.
   * Absent on interpretations stored before the field existed.
   */
  objective_posture?: "established" | "none" | "declined" | "deferred" | "achieved" | null;
  objective_text?: string | null;
  objective_goal_id?: string | null;
  /**
   * Agreed frequency for this turn. Null or absent means this turn does not
   * establish or change it. Older stored interpretations omit it.
   */
  cadence?: "daily" | "non_daily" | null;
};

export const SOL_GOAL_ANSWER_TARGET_KINDS = [
  "none",
  "goal_plan",
  "accountability",
  "schedule",
  "temporary",
  "ambiguous",
] as const;

export type SolGoalAnswerTarget = {
  kind: (typeof SOL_GOAL_ANSWER_TARGET_KINDS)[number];
  plan_id: string | null;
  goal_id: string | null;
};

export type SolGoalChangeSemanticConcurrentMeaning = {
  planned_interruption: boolean;
  accountability_update: boolean;
};

export type SolGoalChangeSemanticResult = {
  version: typeof SOL_GOAL_CHANGE_SEMANTIC_VERSION;
  goal_change: SolGoalChangeSemanticGoalChange;
  concurrent_meaning: SolGoalChangeSemanticConcurrentMeaning;
  /**
   * Absent on interpretations stored before multi-operation support.
   * Present means the model named every material goal instruction.
   */
  disposition?: SolGoalSemanticDisposition;
  operations?: SolGoalSemanticOperation[];
  /** Copied from a server-supplied pending plan. Never a minted id. */
  confirms_plan_id?: string | null;
  supersedes_plan_id?: string | null;
  /**
   * all_active is an explicit roster-wide authorization.
   * named means only the listed goals. Naming every current id is not all_active.
   */
  roster_scope?: "named" | "all_active" | null;
  /**
   * Which outstanding question this turn answers.
   * Absent only on interpretations stored before allocation existed.
   */
  answer_target?: SolGoalAnswerTarget;
};

export type SolGoalChangeSemanticParseFailure = {
  ok: false;
  result: null;
  error: "invalid_json" | "schema_validation_failed";
};

export type SolGoalChangeSemanticParseSuccess = {
  ok: true;
  result: SolGoalChangeSemanticResult;
};

export type SolGoalChangeSemanticParseResult =
  | SolGoalChangeSemanticParseSuccess
  | SolGoalChangeSemanticParseFailure;

const BARE_CONFIRMATION_RE =
  /^(yes|yep|yeah|yup|y|absolutely|sounds\s+good|ok|okay|sure|i\s+agree)\.?!?$/i;

/**
 * Conservative qualification / alteration signals on latest_inbound_text.
 * Vetoes CLEAN confirmation of the existing pending candidate only.
 * Not a Goal Change interpreter: does not set modify/reject/intent.
 */
const PENDING_CONFIRM_QUALIFICATION_RES: RegExp[] = [
  /\bbut\b/i,
  /\binstead\b/i,
  /\bexcept\b/i,
  /\bonly\b/i,
  /\bjust\s+not\b/i,
  /\bchange\s+it\s+to\b/i,
  /\bactually\b/i,
  /\bmake\s+it\b/i,
  /\brather\b/i,
];

function objectivePostureOrNull(value: unknown): SolGoalChangeSemanticGoalChange["objective_posture"] {
  if (value == null) return null;
  if (typeof value !== "string") return null;
  const posture = value.trim();
  if (
    posture === "established" ||
    posture === "none" ||
    posture === "declined" ||
    posture === "deferred" ||
    posture === "achieved"
  ) {
    return posture;
  }
  return null;
}

function trimOrNull(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim().replace(/\s+/g, " ");
  if (!t) return null;
  return t.length <= maxChars ? t : t.slice(0, maxChars);
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isIntent(value: unknown): value is SolGoalChangeIntent {
  return (
    typeof value === "string" &&
    (SOL_GOAL_CHANGE_INTENTS as readonly string[]).includes(value)
  );
}

function isTemporaryDurationKind(
  value: unknown
): value is SolGoalChangeTemporaryDurationKind {
  return (
    typeof value === "string" &&
    (SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS as readonly string[]).includes(value)
  );
}

function isTemporaryWeekday(value: unknown): value is SolGoalChangeTemporaryWeekday {
  return (
    typeof value === "string" &&
    (SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS as readonly string[]).includes(value)
  );
}

const STRUCTURED_LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseStructuredLocalDate(value: string | null): string | null {
  if (!value) return null;
  const match = STRUCTURED_LOCAL_DATE_RE.exec(value.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function clearedTemporaryDurationFields(): Pick<
  SolGoalChangeSemanticGoalChange,
  | "temporary_duration_kind"
  | "temporary_duration_days"
  | "temporary_weekday"
  | "temporary_end_local_date"
> {
  return {
    temporary_duration_kind: "unspecified",
    temporary_duration_days: null,
    temporary_weekday: null,
    temporary_end_local_date: null,
  };
}

/**
 * Structural clamps only. Does not read member English.
 * Inconsistent duration structure → unspecified + needs_clarification.
 */
export function normalizeSolGoalChangeTemporaryDuration(
  result: SolGoalChangeSemanticResult
): SolGoalChangeSemanticResult {
  const gc = result.goal_change;
  if (gc.intent !== "temporary_adjustment") {
    return {
      ...result,
      goal_change: {
        ...gc,
        ...clearedTemporaryDurationFields(),
      },
    };
  }

  const failClosed = (): SolGoalChangeSemanticResult => ({
    ...result,
    goal_change: {
      ...gc,
      ...clearedTemporaryDurationFields(),
      needs_clarification: true,
    },
  });

  const kind = gc.temporary_duration_kind;
  const days = gc.temporary_duration_days;
  const weekday = gc.temporary_weekday;
  const date = gc.temporary_end_local_date;

  if (kind === "unspecified" || kind === "remaining_local_day" || kind === "local_week") {
    if (days != null || weekday != null || date != null) return failClosed();
    return {
      ...result,
      goal_change: {
        ...gc,
        ...clearedTemporaryDurationFields(),
        temporary_duration_kind: kind,
        needs_clarification: kind === "unspecified" ? true : gc.needs_clarification,
      },
    };
  }

  if (kind === "days") {
    if (
      days == null ||
      !Number.isInteger(days) ||
      days < SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MIN ||
      days > SOL_GOAL_CHANGE_TEMPORARY_DURATION_DAYS_MAX
    ) {
      return failClosed();
    }
    if (weekday != null || date != null) return failClosed();
    return {
      ...result,
      goal_change: {
        ...gc,
        temporary_duration_kind: "days",
        temporary_duration_days: days,
        temporary_weekday: null,
        temporary_end_local_date: null,
      },
    };
  }

  if (kind === "through_weekday" || kind === "until_weekday") {
    if (!isTemporaryWeekday(weekday) || days != null || date != null) return failClosed();
    return {
      ...result,
      goal_change: {
        ...gc,
        temporary_duration_kind: kind,
        temporary_duration_days: null,
        temporary_weekday: weekday,
        temporary_end_local_date: null,
      },
    };
  }

  if (kind === "through_local_date" || kind === "until_local_date") {
    const validDate = parseStructuredLocalDate(date);
    if (!validDate || days != null || weekday != null) return failClosed();
    return {
      ...result,
      goal_change: {
        ...gc,
        temporary_duration_kind: kind,
        temporary_duration_days: null,
        temporary_weekday: null,
        temporary_end_local_date: validDate,
      },
    };
  }

  return failClosed();
}

function sanitizeThread(
  messages: SolGoalChangeSemanticThreadMessage[] | null | undefined,
  maxMessages: number | null
): SolGoalChangeSemanticThreadMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const bounded = maxMessages == null ? messages : messages.slice(-maxMessages);
  const out: SolGoalChangeSemanticThreadMessage[] = [];
  for (const m of bounded) {
    if (!m || (m.sender !== "coach" && m.sender !== "user")) continue;
    const body = trimOrNull(m.body, SOL_GOAL_CHANGE_THREAD_BODY_MAX_CHARS);
    if (!body) continue;
    out.push({ sender: m.sender, body });
  }
  return out;
}

/** Other Goal Change callers still use the short thread. The inbound packet is already bounded. */
function capThread(
  messages: SolGoalChangeSemanticThreadMessage[] | null | undefined
): SolGoalChangeSemanticThreadMessage[] {
  return sanitizeThread(messages, SOL_GOAL_CHANGE_THREAD_MAX_MESSAGES);
}

export function isBareGoalChangeConfirmationTurn(raw: string): boolean {
  return BARE_CONFIRMATION_RE.test(raw.trim());
}

/**
 * True when inbound introduces a material qualification, modification,
 * contradiction, or alternative to a pending candidate (new bar, exception,
 * restriction, "instead", "but make it …").
 *
 * Safety veto only: prefer not to clean-confirm so the server can clarify.
 * Ordinary confirmations including extra agreement words ("Yes, that sounds
 * perfect") stay false here.
 */
export function inboundHasMaterialGoalChangeConfirmationQualification(
  raw: string
): boolean {
  const t = raw.trim();
  if (!t) return false;
  if (isBareGoalChangeConfirmationTurn(t)) return false;
  return PENDING_CONFIRM_QUALIFICATION_RES.some((re) => re.test(t));
}

/**
 * True only when the server already has Goal Change pending that can be
 * confirmed, rejected, or modified. Exact thread never satisfies this.
 */
export function hasAuthoritativeGoalChangePending(
  pending: SolGoalChangeAuthoritativePending | null | undefined
): boolean {
  if (!pending || pending.actionable !== true) return false;
  if (pending.kind !== "commitment_replace" && pending.kind !== "commitment_tighten") {
    return false;
  }
  return (
    pending.sms_state === "awaiting_candidate" ||
    pending.sms_state === "awaiting_confirmation"
  );
}

export function pendingHasConfirmableCandidate(
  pending: SolGoalChangeAuthoritativePending | null | undefined
): boolean {
  if (!hasAuthoritativeGoalChangePending(pending) || !pending) return false;
  if (pending.sms_state !== "awaiting_confirmation") return false;
  return Boolean(pending.candidate_behavior_statement?.trim());
}

/**
 * Canonical mutation authority exists only after confirming server pending.
 * Conversational agreement with a prior Coach question is not authority.
 */
export function hasCanonicalGoalChangeMutationAuthority(
  result: SolGoalChangeSemanticResult
): boolean {
  return result.goal_change.confirms_existing_pending === true;
}

/**
 * Revert may authorize only as an exclusive overlay-restore meaning.
 * Any simultaneous saved-replace, temporary-adjustment, pending, or
 * clarification transition fails closed. Structured fields only.
 */
export function isExclusiveActiveOverlayRevertMeaning(
  g: SolGoalChangeSemanticGoalChange
): boolean {
  if (g.intent !== "none") return false;
  if (g.confirms_existing_pending) return false;
  if (g.rejects_existing_pending) return false;
  if (g.modifies_existing_pending_candidate) return false;
  if (g.needs_clarification) return false;
  if (g.candidate_behavior_statement?.trim()) return false;
  return true;
}

const WEEKDAY_INDEX_FROM_MONDAY: Record<string, number> = {
  Monday: 0,
  Tuesday: 1,
  Wednesday: 2,
  Thursday: 3,
  Friday: 4,
  Saturday: 5,
  Sunday: 6,
};

function shiftCalendarDate(dateKey: string, deltaDays: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Current Monday–Sunday week, plus the following Monday–Sunday week. */
export function memberLocalCalendar(
  localDate: string | null | undefined,
  localWeekday: string | null | undefined
): SolGoalChangeSemanticInput["local_calendar"] {
  const date = localDate?.trim() ?? "";
  const weekday = localWeekday?.trim() ?? "";
  const index = WEEKDAY_INDEX_FROM_MONDAY[weekday];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || index == null) return null;
  const monday = shiftCalendarDate(date, -index);
  const sunday = shiftCalendarDate(monday, 6);
  const upcomingMonday = shiftCalendarDate(sunday, 1);
  return {
    local_date: date,
    local_weekday: weekday,
    current_week_monday: monday,
    current_week_sunday: sunday,
    upcoming_week_monday: upcomingMonday,
    upcoming_week_sunday: shiftCalendarDate(upcomingMonday, 6),
  };
}

export function buildSolGoalChangeSemanticInput(args: {
  canonicalSavedBehaviorStatement: string;
  effectiveCoachingAsk?: string | null;
  authoritativePending?: SolGoalChangeAuthoritativePending | null;
  authoritativeActiveOverlay?: SolGoalChangeAuthoritativeActiveOverlay | null;
  latestInboundText: string;
  recentExactThread?: SolGoalChangeSemanticThreadMessage[] | null;
  plannedInterruptionKnown?: boolean;
  rememberedPlans?: SolGoalChangeSemanticInput["remembered_plans"];
  timezone?: string | null;
  localDaypart?: string | null;
  localDate?: string | null;
  localWeekday?: string | null;
  goalRoster?: SolGoalChangeSemanticInput["goal_roster"];
  savedGoalRoster?: SolGoalChangeSemanticInput["saved_goal_roster"];
  savedRoster?: SolGoalChangeSemanticInput["saved_roster"];
  goalCapacity?: SolGoalChangeSemanticInput["goal_capacity"];
}): SolGoalChangeSemanticInput {
  const canonical = args.canonicalSavedBehaviorStatement.trim();
  const effective = (args.effectiveCoachingAsk ?? "").trim();
  const overlay = args.authoritativeActiveOverlay ?? null;
  return {
    canonical_saved_behavior_statement: canonical,
    effective_coaching_ask:
      effective && effective !== canonical ? effective : null,
    authoritative_pending: args.authoritativePending ?? null,
    authoritative_active_overlay:
      overlay?.active === true
        ? {
            active: true,
            overlay_behavior_statement: overlay.overlay_behavior_statement?.trim() || null,
            overlay_expires_at: overlay.overlay_expires_at?.trim() || null,
            overlay_last_included_local_date:
              overlay.overlay_last_included_local_date?.trim() || null,
          }
        : null,
    latest_inbound_text: args.latestInboundText.trim(),
    recent_exact_thread: capThread(args.recentExactThread),
    planned_interruption_known: args.plannedInterruptionKnown === true,
    remembered_plans: args.rememberedPlans ?? [],
    timezone: args.timezone?.trim() || null,
    local_daypart: args.localDaypart?.trim() || null,
    local_calendar: memberLocalCalendar(args.localDate, args.localWeekday),
    goal_roster: args.goalRoster,
    saved_goal_roster: args.savedGoalRoster,
    saved_roster: args.savedRoster ?? null,
    goal_capacity: args.goalCapacity,
    known_goal_ids: [
      ...(args.goalRoster ?? []).map((goal) => goal.goal_id),
      ...(args.savedGoalRoster ?? []).map((goal) => goal.goal_id),
    ],
  };
}

/**
 * Compact input from an existing inbound packet plus server extras.
 * Does not build a new relationship packet.
 */
export function buildSolGoalChangeSemanticInputFromPacket(args: {
  packet: Pick<
    InboundRelationshipPacket,
    | "latest_inbound_text"
    | "exact_thread"
    | "current_goal"
    | "hard_state"
    | "message_for"
    | "coached_goals"
    | "saved_goals"
    | "goal_capacity"
  > & {
    future_context?: InboundRelationshipPacket["future_context"];
  };
  canonicalBehaviorStatement: string;
  authoritativePending?: SolGoalChangeAuthoritativePending | null;
  authoritativeActiveOverlay?: SolGoalChangeAuthoritativeActiveOverlay | null;
  plannedInterruptionKnown?: boolean;
}): SolGoalChangeSemanticInput {
  const suppliedPending = [
    ...args.packet.coached_goals.flatMap((goal) =>
      goal.pending_goal_change
        ? [
            {
              goal_id: goal.goal_id,
              candidate: goal.pending_goal_change.candidate_text,
            },
          ]
        : []
    ),
    ...args.packet.saved_goals.goals.flatMap((goal) =>
      goal.pending_operation || goal.pending_candidate
        ? [
            {
              goal_id: goal.goal_id,
              candidate: goal.pending_candidate ?? goal.statement,
            },
          ]
        : []
    ),
  ];
  const onlyPending = suppliedPending.length === 1 ? suppliedPending[0] : null;
  const hardPending =
    suppliedPending.length === 0 ? args.packet.hard_state.pending_goal_change : null;
  const fromPacket: SolGoalChangeAuthoritativePending | null = onlyPending
    ? {
        actionable: true,
        kind: "commitment_replace",
        sms_state: "awaiting_confirmation",
        candidate_behavior_statement: onlyPending.candidate,
        goal_id: onlyPending.goal_id,
      }
    : hardPending
      ? {
          actionable: true,
          kind: "commitment_replace",
          sms_state: "awaiting_confirmation",
          candidate_behavior_statement: hardPending.candidate_text,
          goal_id: null,
        }
      : null;
  const overlayGoal = args.packet.coached_goals.find((goal) => goal.active_overlay);
  const overlayFromPacket: SolGoalChangeAuthoritativeActiveOverlay | null = overlayGoal?.active_overlay
    ? {
        active: true,
        overlay_behavior_statement: overlayGoal.active_overlay.overlay_behavior_statement,
        overlay_expires_at: overlayGoal.active_overlay.overlay_expires_at,
        overlay_last_included_local_date: overlayGoal.active_overlay.overlay_last_included_local_date,
      }
    : null;

  const thread = args.packet.exact_thread.messages.map((m) => ({
    sender: m.sender,
    body: m.body,
  }));

  const built = buildSolGoalChangeSemanticInput({
    canonicalSavedBehaviorStatement: args.canonicalBehaviorStatement,
    effectiveCoachingAsk: args.packet.current_goal.text,
    authoritativePending: args.authoritativePending ?? fromPacket,
    authoritativeActiveOverlay: args.authoritativeActiveOverlay ?? overlayFromPacket,
    latestInboundText: args.packet.latest_inbound_text,
    recentExactThread: thread,
    plannedInterruptionKnown: args.plannedInterruptionKnown,
    rememberedPlans: (args.packet.future_context?.items ?? []).map((item) => ({
      context_id: item.context_id,
      version: item.version,
      meaning: item.meaning,
      local_date: item.local_date,
      local_date_end: item.local_date_end,
      timing_relation: item.timing_relation,
      goal_id: item.goal_id,
    })),
    timezone: args.packet.message_for.timezone,
    localDaypart: args.packet.message_for.daypart,
    localDate: args.packet.message_for.local_date,
    localWeekday: args.packet.message_for.local_weekday,
    goalRoster: args.packet.coached_goals.map((goal) => ({
      goal_id: goal.goal_id,
      statement: goal.statement,
      status: "active",
      effective_ask: goal.effective_ask,
      pending_candidate: goal.pending_goal_change?.candidate_text ?? null,
      pending_operation: goal.pending_goal_change?.operation ?? null,
      objective_posture: goal.objective_posture ?? null,
      overarching_objective: goal.overarching_objective ?? null,
      cadence: goal.cadence_kind ?? null,
      open_question: goal.open_question?.text ?? null,
    })),
    savedGoalRoster: args.packet.saved_goals.goals.map((goal) => ({
      goal_id: goal.goal_id,
      statement: goal.statement,
      status: goal.status,
      pending_candidate: goal.pending_candidate ?? null,
      pending_operation: goal.pending_operation ?? null,
      objective_posture: goal.objective_posture ?? null,
      overarching_objective: goal.overarching_objective ?? null,
      cadence: goal.cadence_kind ?? null,
    })),
    savedRoster: {
      complete: args.packet.saved_goals.complete,
      omitted_count: args.packet.saved_goals.omitted_count,
    },
    goalCapacity: args.packet.goal_capacity,
  });
  return {
    ...built,
    recent_exact_thread: sanitizeThread(thread, null),
  };
}

function emptyResult(): SolGoalChangeSemanticResult {
  return {
    version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
    goal_change: {
      intent: "none",
      candidate_behavior_statement: null,
      needs_clarification: false,
      requires_confirmation: false,
      confirms_existing_pending: false,
      rejects_existing_pending: false,
      modifies_existing_pending_candidate: false,
      reverts_active_temporary_overlay: false,
      member_meaning_summary: null,
      goal_id: null,
      pause_goal_id: null,
      objective_posture: null,
      objective_text: null,
      objective_goal_id: null,
      ...clearedTemporaryDurationFields(),
    },
    concurrent_meaning: {
      planned_interruption: false,
      accountability_update: false,
    },
  };
}

function parseTemporaryDurationFields(
  g: Record<string, unknown>
): Pick<
  SolGoalChangeSemanticGoalChange,
  | "temporary_duration_kind"
  | "temporary_duration_days"
  | "temporary_weekday"
  | "temporary_end_local_date"
> | null {
  if (g.temporary_duration_kind == null) {
    // Older fixtures omit duration fields; default unspecified.
  } else if (!isTemporaryDurationKind(g.temporary_duration_kind)) {
    return null;
  }

  if (
    g.temporary_duration_days != null &&
    (typeof g.temporary_duration_days !== "number" ||
      !Number.isInteger(g.temporary_duration_days))
  ) {
    return null;
  }

  if (g.temporary_weekday != null && !isTemporaryWeekday(g.temporary_weekday)) {
    return null;
  }

  if (g.temporary_end_local_date != null && typeof g.temporary_end_local_date !== "string") {
    return null;
  }

  const dateRaw =
    typeof g.temporary_end_local_date === "string"
      ? g.temporary_end_local_date.trim() || null
      : null;

  return {
    temporary_duration_kind: isTemporaryDurationKind(g.temporary_duration_kind)
      ? g.temporary_duration_kind
      : "unspecified",
    temporary_duration_days:
      typeof g.temporary_duration_days === "number" ? g.temporary_duration_days : null,
    temporary_weekday: isTemporaryWeekday(g.temporary_weekday) ? g.temporary_weekday : null,
    temporary_end_local_date: dateRaw,
  };
}

function parseRawShape(raw: unknown): SolGoalChangeSemanticResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.version !== SOL_GOAL_CHANGE_SEMANTIC_VERSION) return null;

  const gc = o.goal_change;
  const cm = o.concurrent_meaning;
  if (!gc || typeof gc !== "object" || Array.isArray(gc)) return null;
  if (!cm || typeof cm !== "object" || Array.isArray(cm)) return null;

  const g = gc as Record<string, unknown>;
  const c = cm as Record<string, unknown>;
  if (!isIntent(g.intent)) return null;

  const needsClarification = asBoolean(g.needs_clarification);
  const requiresConfirmation = asBoolean(g.requires_confirmation);
  const confirms = asBoolean(g.confirms_existing_pending);
  const rejects = asBoolean(g.rejects_existing_pending);
  const modifies = asBoolean(g.modifies_existing_pending_candidate);
  const revertsOverlay =
    g.reverts_active_temporary_overlay == null
      ? false
      : asBoolean(g.reverts_active_temporary_overlay);
  const interruption = asBoolean(c.planned_interruption);
  const accountability = asBoolean(c.accountability_update);
  if (
    needsClarification == null ||
    requiresConfirmation == null ||
    confirms == null ||
    rejects == null ||
    modifies == null ||
    revertsOverlay == null ||
    interruption == null ||
    accountability == null
  ) {
    return null;
  }

  if (g.candidate_behavior_statement != null && typeof g.candidate_behavior_statement !== "string") {
    return null;
  }
  if (g.member_meaning_summary != null && typeof g.member_meaning_summary !== "string") {
    return null;
  }
  const cadence =
    g.cadence == null
      ? null
      : g.cadence === "daily" || g.cadence === "non_daily"
        ? g.cadence
        : undefined;
  if (cadence === undefined) return null;

  const duration = parseTemporaryDurationFields(g);
  if (!duration) return null;
  const multi = parseMultiOperationFields(o);
  if (multi === null || !multi.present) return null;
  const { present: _present, ...compound } = multi;

  return normalizeSolGoalChangeTemporaryDuration({
    version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
    goal_change: {
      intent: g.intent,
      candidate_behavior_statement: trimOrNull(
        g.candidate_behavior_statement,
        SOL_GOAL_CHANGE_CANDIDATE_MAX_CHARS
      ),
      needs_clarification: needsClarification,
      requires_confirmation: requiresConfirmation,
      confirms_existing_pending: confirms,
      rejects_existing_pending: rejects,
      modifies_existing_pending_candidate: modifies,
      reverts_active_temporary_overlay: revertsOverlay,
      member_meaning_summary: trimOrNull(
        g.member_meaning_summary,
        SOL_GOAL_CHANGE_MEANING_SUMMARY_MAX_CHARS
      ),
      goal_id: trimOrNull(g.goal_id, 80),
      pause_goal_id: trimOrNull(g.pause_goal_id, 80),
      objective_posture: objectivePostureOrNull(g.objective_posture),
      objective_text: trimOrNull(g.objective_text, 500),
      objective_goal_id: trimOrNull(g.objective_goal_id, 80),
      ...(cadence ? { cadence } : {}),
      ...duration,
    },
    concurrent_meaning: {
      planned_interruption: interruption,
      accountability_update: accountability,
    },
    ...compound,
  });
}

function parseMultiOperationFields(raw: Record<string, unknown>): {
  present: boolean;
  disposition?: SolGoalSemanticDisposition;
  operations?: SolGoalSemanticOperation[];
  confirms_plan_id?: string | null;
  supersedes_plan_id?: string | null;
  roster_scope?: "named" | "all_active" | null;
  answer_target?: SolGoalAnswerTarget;
} | null {
  const required = ["disposition", "operations", "confirms_plan_id", "supersedes_plan_id", "roster_scope", "answer_target"] as const;
  const present = required.every((key) => key in raw);
  const extra: {
    present: boolean;
    disposition?: SolGoalSemanticDisposition;
    operations?: SolGoalSemanticOperation[];
    confirms_plan_id?: string | null;
    supersedes_plan_id?: string | null;
    roster_scope?: "named" | "all_active" | null;
    answer_target?: SolGoalAnswerTarget;
  } = { present };
  if (!present) return extra;
  if ("disposition" in raw) {
    if (
      typeof raw.disposition !== "string" ||
      !(SOL_GOAL_SEMANTIC_DISPOSITIONS as readonly string[]).includes(raw.disposition)
    ) {
      return null;
    }
    extra.disposition = raw.disposition as SolGoalSemanticDisposition;
  }
  if ("operations" in raw) {
    if (!Array.isArray(raw.operations) || raw.operations.length > 32) return null;
    const operations: SolGoalSemanticOperation[] = [];
    for (const item of raw.operations) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      if (typeof row.op_id !== "string" || !/^[a-z][a-z0-9_]{0,15}$/.test(row.op_id)) return null;
      if (
        typeof row.type !== "string" ||
        !(SOL_GOAL_SEMANTIC_OPERATION_TYPES as readonly string[]).includes(row.type)
      ) {
        return null;
      }
      if (
        typeof row.authority !== "string" ||
        !(SOL_GOAL_SEMANTIC_OPERATION_AUTHORITIES as readonly string[]).includes(row.authority)
      ) {
        return null;
      }
      if (!Array.isArray(row.depends_on) || row.depends_on.some((dep) => typeof dep !== "string")) return null;
      const textOrNull = (value: unknown, max: number): string | null | undefined => {
        if (value == null) return null;
        if (typeof value !== "string") return undefined;
        return trimOrNull(value, max);
      };
      const action = textOrNull(row.action, 4000);
      const title = textOrNull(row.title, 200);
      const goalId = textOrNull(row.goal_id, 80);
      const alias = textOrNull(row.alias, 16);
      const targetAlias = textOrNull(row.target_alias, 16);
      const incomingGoalId = textOrNull(row.incoming_goal_id, 80);
      const incomingAlias = textOrNull(row.incoming_alias, 16);
      const purposeText = textOrNull(row.purpose_text, 500);
      const missing = textOrNull(row.missing, 200);
      if (
        action === undefined ||
        title === undefined ||
        goalId === undefined ||
        alias === undefined ||
        targetAlias === undefined ||
        incomingGoalId === undefined ||
        incomingAlias === undefined ||
        purposeText === undefined ||
        missing === undefined
      ) {
        return null;
      }
      const cadence =
        row.cadence == null ? null : row.cadence === "daily" || row.cadence === "non_daily" ? row.cadence : undefined;
      if (cadence === undefined) return null;
      const posture = row.purpose_posture == null ? null : objectivePostureOrNull(row.purpose_posture);
      if (posture === undefined || (row.purpose_posture != null && posture == null)) return null;
      if (!("group" in row)) return null;
      const group = textOrNull(row.group, 16);
      if (group === undefined) return null;
      if (group != null && !/^[a-z][a-z0-9_]{0,15}$/.test(group)) return null;
      operations.push({
        op_id: row.op_id,
        type: row.type as SolGoalSemanticOperationType,
        authority: row.authority as SolGoalSemanticOperationAuthority,
        action,
        title,
        cadence,
        goal_id: goalId,
        alias,
        target_alias: targetAlias,
        incoming_goal_id: incomingGoalId,
        incoming_alias: incomingAlias,
        purpose_posture: posture,
        purpose_text: purposeText,
        depends_on: row.depends_on as string[],
        missing,
        group,
      });
    }
    extra.operations = operations;
  }
  for (const key of ["confirms_plan_id", "supersedes_plan_id"] as const) {
    if (!(key in raw)) continue;
    if (raw[key] != null && typeof raw[key] !== "string") return null;
    extra[key] = trimOrNull(raw[key], 80);
  }
  if ("roster_scope" in raw) {
    if (raw.roster_scope == null) extra.roster_scope = null;
    else if (raw.roster_scope === "named" || raw.roster_scope === "all_active") extra.roster_scope = raw.roster_scope;
    else return null;
  }
  if ("answer_target" in raw) {
    const target = parseAnswerTarget(raw.answer_target);
    if (!target) return null;
    extra.answer_target = target;
  }
  return extra;
}

function parseAnswerTarget(value: unknown): SolGoalAnswerTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.kind !== "string" || !(SOL_GOAL_ANSWER_TARGET_KINDS as readonly string[]).includes(row.kind)) {
    return null;
  }
  if (row.plan_id != null && typeof row.plan_id !== "string") return null;
  if (row.goal_id != null && typeof row.goal_id !== "string") return null;
  return {
    kind: row.kind as SolGoalAnswerTarget["kind"],
    plan_id: typeof row.plan_id === "string" ? row.plan_id.trim() || null : null,
    goal_id: typeof row.goal_id === "string" ? row.goal_id.trim() || null : null,
  };
}

function suppliedGoalPendings(input: SolGoalChangeSemanticInput): Array<{
  goal_id: string;
  operation: SolGoalChangeIntent | null;
  candidate: string | null;
}> {
  const rows = [
    ...(input.goal_roster ?? []).map((goal) => ({
      goal_id: goal.goal_id,
      operation: goal.pending_operation?.trim() || null,
      candidate: goal.pending_candidate?.trim() || null,
    })),
    ...(input.saved_goal_roster ?? []).map((goal) => ({
      goal_id: goal.goal_id,
      operation: goal.pending_operation?.trim() || null,
      candidate: goal.pending_candidate?.trim() || null,
    })),
  ];
  return rows.flatMap((row) => {
    if (!row.operation && !row.candidate) return [];
    const operation = (SOL_GOAL_CHANGE_INTENTS as readonly string[]).includes(row.operation ?? "")
      ? (row.operation as SolGoalChangeIntent)
      : null;
    return [{ goal_id: row.goal_id, operation, candidate: row.candidate }];
  });
}

function clampGoalObjective(
  result: SolGoalChangeSemanticResult,
  input: SolGoalChangeSemanticInput
): SolGoalChangeSemanticResult {
  const gc = result.goal_change;
  const known = new Set((input.known_goal_ids ?? []).map((id) => id.trim()).filter(Boolean));
  const goalId = gc.objective_goal_id?.trim() || null;
  const posture = objectivePostureOrNull(gc.objective_posture);
  const text = (gc.objective_text ?? "").trim().replace(/\s+/g, " ");
  const clear = () => {
    gc.objective_posture = null;
    gc.objective_text = null;
    gc.objective_goal_id = null;
  };
  if (!posture || !goalId || !known.has(goalId)) {
    clear();
    return result;
  }
  if (posture === "established" || posture === "achieved") {
    if (text.length < 2) {
      clear();
      return result;
    }
    gc.objective_posture = posture;
    gc.objective_text = text.slice(0, 500);
    gc.objective_goal_id = goalId;
    return result;
  }
  gc.objective_posture = posture;
  gc.objective_text = null;
  gc.objective_goal_id = goalId;
  return result;
}

/**
 * Deterministic authority overlay. Model output may describe conversation;
 * these flags cannot invent pending that the server did not supply.
 * A qualified / modified inbound cannot survive as clean pending confirmation
 * even if the model set confirms_existing_pending true.
 */
export function applySolGoalChangeSemanticAuthorityLaws(
  parsed: SolGoalChangeSemanticResult,
  input: SolGoalChangeSemanticInput
): SolGoalChangeSemanticResult {
  const pending = input.authoritative_pending;
  const inbound = input.latest_inbound_text.trim();
  const bareYes = isBareGoalChangeConfirmationTurn(inbound);

  const next: SolGoalChangeSemanticResult = {
    version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
    goal_change: { ...parsed.goal_change },
    concurrent_meaning: {
      planned_interruption: parsed.concurrent_meaning.planned_interruption,
      accountability_update: parsed.concurrent_meaning.accountability_update,
    },
    disposition: parsed.disposition,
    operations: parsed.operations?.map((operation) => ({ ...operation })),
    confirms_plan_id: parsed.confirms_plan_id ?? null,
    supersedes_plan_id: parsed.supersedes_plan_id ?? null,
    roster_scope: parsed.roster_scope ?? null,
    answer_target: parsed.answer_target ?? { kind: "ambiguous", plan_id: null, goal_id: null },
  };

  const known = new Set((input.known_goal_ids ?? []).map((id) => id.trim()).filter(Boolean));
  if (next.goal_change.goal_id && !known.has(next.goal_change.goal_id)) {
    next.goal_change.goal_id = null;
    next.goal_change.needs_clarification = true;
  }
  if (next.goal_change.pause_goal_id && !known.has(next.goal_change.pause_goal_id)) {
    next.goal_change.pause_goal_id = null;
    next.goal_change.needs_clarification = true;
  }

  const supplied = suppliedGoalPendings(input);
  const namedPending =
    supplied.find((goal) => goal.goal_id === next.goal_change.goal_id) ?? null;
  const namedRosterPending = namedPending?.candidate ?? null;
  const hasPending = hasAuthoritativeGoalChangePending(pending) || supplied.length > 0;
  const confirmable = pendingHasConfirmableCandidate(pending) || Boolean(namedRosterPending);

  next.goal_change.reverts_active_temporary_overlay =
    next.goal_change.reverts_active_temporary_overlay === true &&
    input.authoritative_active_overlay?.active === true &&
    !hasPending &&
    isExclusiveActiveOverlayRevertMeaning(next.goal_change);

  if (!hasPending) {
    next.goal_change.confirms_existing_pending = false;
    next.goal_change.rejects_existing_pending = false;
    next.goal_change.modifies_existing_pending_candidate = false;
    if (
      bareYes &&
      (next.goal_change.intent === "saved_replace" ||
        next.goal_change.intent === "possible_saved_replace")
    ) {
      next.goal_change.intent = "none";
      next.goal_change.candidate_behavior_statement = null;
      next.goal_change.requires_confirmation = false;
      next.goal_change.needs_clarification = false;
    }
    return sealInterpretedGoalChange(next, input);
  }

  if (!confirmable) {
    next.goal_change.confirms_existing_pending = false;
  }

  if (inboundHasMaterialGoalChangeConfirmationQualification(inbound)) {
    next.goal_change.confirms_existing_pending = false;
  }

  if (next.goal_change.modifies_existing_pending_candidate) {
    next.goal_change.confirms_existing_pending = false;
    next.goal_change.rejects_existing_pending = false;
  }

  if (next.goal_change.rejects_existing_pending) {
    next.goal_change.confirms_existing_pending = false;
    next.goal_change.modifies_existing_pending_candidate = false;
    next.goal_change.candidate_behavior_statement = null;
  }

  if (bareYes && supplied.length > 1) {
    next.goal_change.intent = "none";
    next.goal_change.goal_id = null;
    next.goal_change.pause_goal_id = null;
    next.goal_change.confirms_existing_pending = false;
    next.goal_change.rejects_existing_pending = false;
    next.goal_change.modifies_existing_pending_candidate = false;
    next.goal_change.candidate_behavior_statement = null;
    next.goal_change.requires_confirmation = false;
    next.goal_change.needs_clarification = true;
    return sealInterpretedGoalChange(next, input);
  }

  const onlyPending = supplied.length === 1 ? supplied[0] : null;
  const onlyOperation = onlyPending?.operation ?? null;
  const bareYesConfirmsOnlyPending =
    bareYes &&
    onlyOperation != null &&
    Boolean(onlyPending?.candidate) &&
    !next.goal_change.rejects_existing_pending &&
    !next.goal_change.modifies_existing_pending_candidate &&
    !inboundHasMaterialGoalChangeConfirmationQualification(inbound);
  if (bareYesConfirmsOnlyPending && onlyPending && onlyOperation) {
    next.goal_change.intent = onlyOperation;
    next.goal_change.goal_id = onlyPending.goal_id;
    next.goal_change.confirms_existing_pending = true;
    next.goal_change.requires_confirmation = false;
    next.goal_change.needs_clarification = false;
    next.goal_change.candidate_behavior_statement = onlyPending.candidate;
  }

  const sameStoredOperation =
    !bareYesConfirmsOnlyPending &&
    namedPending?.operation != null &&
    next.goal_change.intent === namedPending.operation &&
    !next.goal_change.modifies_existing_pending_candidate &&
    !next.goal_change.rejects_existing_pending &&
    !inboundHasMaterialGoalChangeConfirmationQualification(inbound);
  if (sameStoredOperation && namedPending) {
    next.goal_change.confirms_existing_pending = true;
    next.goal_change.requires_confirmation = false;
    next.goal_change.needs_clarification = false;
    next.goal_change.candidate_behavior_statement = namedPending.candidate;
  }

  if (
    next.goal_change.confirms_existing_pending &&
    !next.goal_change.candidate_behavior_statement &&
    (pending?.candidate_behavior_statement || namedRosterPending)
  ) {
    next.goal_change.candidate_behavior_statement = (
      pending?.candidate_behavior_statement || namedRosterPending || ""
    ).trim();
  }

  return sealInterpretedGoalChange(next, input);
}

function sealInterpretedGoalChange(
  next: SolGoalChangeSemanticResult,
  input: SolGoalChangeSemanticInput
): SolGoalChangeSemanticResult {
  const suppliedPlans = new Set((input.pending_goal_plans ?? []).map((plan) => plan.plan_id));
  if (next.confirms_plan_id && !suppliedPlans.has(next.confirms_plan_id)) next.confirms_plan_id = null;
  if (next.supersedes_plan_id && !suppliedPlans.has(next.supersedes_plan_id)) next.supersedes_plan_id = null;
  if (next.roster_scope !== "named" && next.roster_scope !== "all_active") next.roster_scope = null;
  const target = next.answer_target ?? { kind: "ambiguous" as const, plan_id: null, goal_id: null };
  if (target.kind === "goal_plan" && (!target.plan_id || !suppliedPlans.has(target.plan_id))) {
    next.answer_target = { kind: "ambiguous", plan_id: null, goal_id: null };
  } else {
    next.answer_target = target;
  }
  if (next.answer_target.kind !== "goal_plan") next.confirms_plan_id = null;
  if (next.answer_target.kind === "goal_plan" && next.confirms_plan_id && next.confirms_plan_id !== next.answer_target.plan_id) {
    next.confirms_plan_id = null;
  }
  if (next.answer_target.kind === "ambiguous") {
    next.answer_target = { kind: "ambiguous", plan_id: null, goal_id: null };
    next.supersedes_plan_id = null;
  }
  const known = new Set((input.known_goal_ids ?? []).map((id) => id.trim()).filter(Boolean));
  if (next.operations) {
    next.operations = next.operations.map((operation) => {
      const unknownTarget = Boolean(operation.goal_id && !known.has(operation.goal_id));
      const unknownIncoming = Boolean(operation.incoming_goal_id && !known.has(operation.incoming_goal_id));
      if (!unknownTarget && !unknownIncoming) return operation;
      return {
        ...operation,
        authority: "missing" as const,
        missing: operation.missing?.trim() || (unknownIncoming ? "which saved goal" : "which goal"),
      };
    });
  }
  return normalizeSolGoalChangeTemporaryDuration(clampGoalObjective(next, input));
}

export function parseSolGoalChangeSemanticResult(
  raw: unknown,
  input: SolGoalChangeSemanticInput
): SolGoalChangeSemanticParseResult {
  const parsed = parseRawShape(raw);
  if (!parsed) {
    return { ok: false, result: null, error: "schema_validation_failed" };
  }
  return {
    ok: true,
    result: applySolGoalChangeSemanticAuthorityLaws(parsed, input),
  };
}

export function parseSolGoalChangeSemanticJson(
  text: string,
  input: SolGoalChangeSemanticInput
): SolGoalChangeSemanticParseResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, result: null, error: "invalid_json" };
  }
  let json: unknown;
  try {
    json = JSON.parse(trimmed) as unknown;
  } catch {
    return { ok: false, result: null, error: "invalid_json" };
  }
  return parseSolGoalChangeSemanticResult(json, input);
}

export function emptySolGoalChangeSemanticResult(): SolGoalChangeSemanticResult {
  return emptyResult();
}

export function accomplishmentSurvivesAllocation(
  allocation: SolGoalAnswerTarget | null | undefined,
  item: { attribution?: string | null }
): boolean {
  const kind = allocation?.kind ?? "none";
  if (item.attribution === "explicit" || item.attribution === "independent") return true;
  if (kind === "ambiguous" || kind === "goal_plan" || kind === "schedule" || kind === "temporary") return false;
  return true;
}

export function allocationAllowsSchedule(allocation: SolGoalAnswerTarget | null | undefined): boolean {
  const kind = allocation?.kind ?? "none";
  return kind === "none" || kind === "schedule";
}

/**
 * A schedule decision the brief already separated from goal meaning.
 * This is not an English reading of the member's text.
 */
export type ScheduleInstructionEvidence = {
  inquiry: string;
  schedule: string;
  time_authority: string;
  pause: string;
  timezone_action: string;
};

function explicitScheduleInstruction(schedule: ScheduleInstructionEvidence): boolean {
  if (schedule.inquiry === "read") return false;
  if (schedule.pause === "until" || schedule.pause === "indefinite" || schedule.pause === "resume") return true;
  if (schedule.timezone_action === "set") return true;
  if (schedule.schedule === "none" || schedule.schedule === "clarify") return false;
  return schedule.time_authority === "stated" || schedule.time_authority === "default";
}

/**
 * An explicit schedule instruction survives an ambiguous allocation.
 * A default clock does not survive while a question is still unresolved.
 * A brief that records no schedule instruction cannot authorize a change.
 */
export function independentScheduleSurvivesAllocation(
  allocation: SolGoalAnswerTarget | null | undefined,
  schedule: ScheduleInstructionEvidence | null | undefined,
  unresolvedQuestion: boolean,
): boolean {
  if (allocationAllowsSchedule(allocation)) return true;
  if (!schedule || !explicitScheduleInstruction(schedule)) return false;
  const kind = allocation?.kind ?? "none";
  // A stated clock, an explicit pause or resume, or a timezone change in this
  // brief is an independent instruction. An ambiguous yes does not become one
  // unless the brief itself records that instruction. Default is not a stated
  // clock, so it does not survive an unresolved question.
  if (kind === "ambiguous" && unresolvedQuestion && schedule.time_authority === "default") {
    return false;
  }
  return true;
}

export function allocationAllowsTemporary(allocation: SolGoalAnswerTarget | null | undefined): boolean {
  const kind = allocation?.kind ?? "none";
  return kind === "none" || kind === "temporary";
}
