/**
 * Inbound Hallway / Notebook packet — exact-thread truth for Sol interpreter + writer.
 * Does not call Morning TTO loaders (no draft_for_day_key / unsent drafts).
 */

import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase-server";
import {
  buildRecentExactThread72h,
  capMorningExactThreadMessages,
  timestampFromInboundMessageRow,
  type MorningExactThreadMessage,
  type RecentExactThread72hMessage,
  MORNING_TTO_THREAD_WINDOW_DAYS,
  MORNING_TTO_THREAD_WINDOW_HOURS,
  MORNING_TTO_THREAD_MAX_MESSAGES,
} from "@/lib/sms-recent-exact-thread-72h";
import { getDateKeyInTimezone, formatLocalHourMinute, resolveUserTimezone } from "@/lib/timezone";
import { accomplishmentCalendarDay } from "@/lib/v2-victory-room-progress";
import { readStoredObjective } from "@/lib/v2-goal-objective";
import {
  coachingGoalStartedAt,
  coachingIndependentAccomplishmentOrFilter,
  recentAccomplishmentsForGoal,
  recentOutcomesForGoal,
  weekdayLongFromLocalDayKey,
  type ProactiveGoalAccomplishment,
  type ProactiveGoalOutcome,
} from "@/lib/morning-tto-relationship-packet";
import { loadActiveFutureContext, type FutureContextView } from "@/lib/future-context";
import { memberLocalCalendar } from "@/lib/sol-goal-change-semantic";
import type { LifetimeMemoryBoundaryState, LifetimeMemoryInterpreterView } from "@/lib/lifetime-memory";
import {
  omitExcludedInboundSourceRows,
  omitExcludedThreadMessages,
  readLifetimeSourceExclusions,
} from "@/lib/lifetime-source-exclusions";
import { getEffectiveCoachingAsk } from "@/lib/v2-adaptive-contract";
import { buildAuthoritativeActiveOverlaySnapshot } from "@/lib/sol-goal-change-temporary-revert";
import {
  getRecentV2EventsForAi,
  loadCommitmentById,
  type ActiveV2CommitmentRow,
} from "@/lib/v2-commitment";
import {
  readActiveGoals,
  readAllNonDeletedGoals,
  readCoachedGoalCap,
  type MemberGoalRecord,
} from "@/lib/v2-goal-operations";
import {
  getPendingResolutionOrNull,
  isPendingResolutionExpired,
  type V2SmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import { isQuotableIdentitySource } from "@/lib/v2-identity-anchor-validation";
import { loadV2CommitmentSmsThreadMemory } from "@/lib/v2-commitment-sms-thread-memory";
import {
  EMPTY_INBOUND_MMS_D1_PENDING_CONTEXT,
  loadInboundMmsD1PendingContext,
  type InboundMmsD1PendingContext,
} from "@/lib/victory-media/inbound-mms-d1-pending-context";
import {
  inboundPendingMediaSourceFromD2c,
  loadInboundMmsD2cPendingContext,
} from "@/lib/victory-media/inbound-mms-d2c-pending-context";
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
import type { CoachRelationshipMemoryItem } from "@/lib/coach-relationship-memory";
import { buildTextScheduleNow, type TextScheduleNow } from "@/lib/inbound-text-schedule";
import { readV2UserSmsCommsPreferences, type V2UserSmsCommsPreferencesRead } from "@/lib/v2-sms-comms-preferences";
import { isValidIanaTimezone } from "@/lib/timezone";

export const INBOUND_RELATIONSHIP_PACKET_VERSION = "inbound_relationship_v1" as const;
export const INBOUND_SAVED_GOAL_CONTEXT_BUDGET = 40 as const;
export const INBOUND_RECENT_ACCOMPLISHMENT_LIMIT = 12 as const;

export type InboundOpenCoachQuestion = {
  text: string;
  expected_answer_type: string | null;
  pending: boolean;
  asked_at: string | null;
  source_message_sid: string | null;
};

export type InboundRecentAccomplishment = {
  win_id: string;
  goal_id: string | null;
  occurred_on: string;
  kind: string | null;
  grounded: string;
  occurred_time_known?: boolean;
  occurred_at?: string | null;
  recorded_at?: string | null;
};

export type InboundCoachedGoal = {
  goal_id: string;
  statement: string;
  effective_ask: string | null;
  pending_goal_change: {
    candidate_text: string;
    status: "awaiting_user_confirmation";
    operation: string | null;
  } | null;
  active_overlay?: {
    overlay_behavior_statement: string;
    overlay_expires_at: string;
    overlay_last_included_local_date: string | null;
  } | null;
  open_question: InboundOpenCoachQuestion | null;
  recent_wins: InboundRecentAccomplishment[];
  recent_outcomes?: ProactiveGoalOutcome[];
  overarching_objective?: string | null;
  objective_posture?: string | null;
  cadence_kind?: "daily" | "non_daily";
  /**
   * When coaching of this goal started. Null when the stored start is unknown.
   * Not membership, subscription, or onboarding time. Sent to the coaching models.
   */
  started_at: string | null;
  /** Same loaded row as statement. Not a coaching date. */
  updated_at?: string;
};

export type InboundSavedGoalRef = {
  goal_id: string;
  statement: string;
  status: string;
  pending_operation?: string | null;
  pending_candidate?: string | null;
  overarching_objective?: string | null;
  objective_posture?: string | null;
  cadence_kind?: "daily" | "non_daily";
  /** Same listed row as statement. Not sent to the model. */
  updated_at?: string;
};

export type InboundRelationshipPacket = {
  version: typeof INBOUND_RELATIONSHIP_PACKET_VERSION;
  message_for: {
    timezone: string;
    local_date: string;
    local_weekday: string;
    daypart: "inbound";
    /** Member-local HH:MM from the inbound receive clock (job.created_at / receivedAt). */
    current_local_time: string;
  };
  /** Monday-Sunday facts for this receive date. The model chooses the period. */
  local_calendar: {
    local_date: string;
    local_weekday: string;
    current_week_monday: string;
    current_week_sunday: string;
    upcoming_week_monday: string;
    upcoming_week_sunday: string;
  } | null;
  preferred_name: string | null;
  current_goal: {
    text: string;
  };
  coached_goals: InboundCoachedGoal[];
  goal_capacity: {
    cap: number;
    active_count: number;
    at_capacity: boolean;
  };
  saved_goals: {
    complete: boolean;
    omitted_count: number;
    goals: InboundSavedGoalRef[];
  };
  recent_accomplishments: InboundRecentAccomplishment[];
  current_identity: {
    text: string | null;
  };
  personal_context: Array<{
    type: string;
    value: string;
  }>;
  semantic_allocation?: {
    kind: "none" | "goal_plan" | "accountability" | "schedule" | "temporary" | "ambiguous";
    plan_id: string | null;
    goal_id: string | null;
  } | null;
  hard_state: {
    pending_goal_change: {
      candidate_text: string;
      status: "awaiting_user_confirmation";
      operation?: string | null;
    } | null;
    open_coach_question: {
      text: string;
      expected_answer_type: string | null;
      pending: boolean;
      asked_at: string | null;
      source_message_sid: string | null;
    } | null;
  };
  latest_inbound_text: string;
  latest_inbound_message_sid: string;
  /**
   * CODE-supplied pending image-only photo facts (D1 unresolved or D2c pending_user).
   * OpenAI decides relation. Never image bytes or Storage paths.
   * D2c includes awaiting_user + the exact clarification_body that was sent.
   */
  pending_media_context: InboundMmsD1PendingContext;
  /**
   * Dated historical evidence (then, not now). Not current state.
   * Live conversation is exact_thread.
   * User-message evidence + bounded Win candidates. One array.
   */
  historical_evidence: HistoricalEvidenceSlice;
  /**
   * Standing coaching facts learned in conversation. Null when empty, unread,
   * or withheld because subject restrictions could not be read.
   * After a successful mutation the same-turn writer receives the reloaded text.
   */
  coach_relationship_memory: string | null;
  /** Confirmed standing facts with the time each fact was saved. */
  coach_relationship_memory_facts?: Array<{ text: string; updated_at: string | null }>;
  /** Set after this turn's mutation. The writer uses it as the save receipt. */
  coach_relationship_memory_receipt?:
    | "none"
    | "applied_addition"
    | "applied_correction"
    | "applied_removal"
    | "validation_rejected"
    | "failed"
    | "applied_unverified"
    | "ambiguous";
  /**
   * Member subject restrictions. An array was read. Null means the read failed,
   * so standing memory and profile facts are omitted.
   */
  subject_restrictions?: Array<{
    subject_id: string;
    text: string;
    restriction: "do_not_discuss" | "do_not_remember";
  }> | null;
  /** Active plans and circumstances as of the inbound receive date. A failed read fails the packet. */
  future_context?: FutureContextView;
  /** Historical episodes. The interpreter sees candidates. The writer sees the selection. */
  lifetime_memory?: LifetimeMemoryInterpreterView | null;
  /** Present when this turn must not use a lifetime episode. Outranks the Brief. */
  lifetime_boundary?: LifetimeMemoryBoundaryState | null;
  /**
   * OLD active item rows with opaque IDs. Inbound interpreter/persist only.
   * Writer-facing packet must strip this field.
   */
  coach_relationship_memory_items: CoachRelationshipMemoryItem[];
  exact_thread: {
    window_days: 21;
    max_messages: 30;
    messages: MorningExactThreadMessage[];
    omitted_older_turn_count: number;
  };
  /** Current Daily Texts facts for this inbound. Absent only on older packet fixtures. */
  text_schedule_now?: TextScheduleNow;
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
): InboundCoachedGoal["pending_goal_change"] {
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
    operation: trimOrNull(smsPayload.sol_goal_intent),
  };
}

function openCoachQuestionFromThreadMemory(
  memory: Awaited<ReturnType<typeof loadV2CommitmentSmsThreadMemory>>
): InboundRelationshipPacket["hard_state"]["open_coach_question"] {
  const text = memory?.open_question_text?.trim() ?? "";
  if (!text) return null;
  return {
    text,
    expected_answer_type: memory?.open_question_expected_answer_type?.trim() || null,
    pending: memory?.open_question_pending === true,
    asked_at: memory?.open_question_asked_at?.trim() || null,
    source_message_sid: memory?.open_question_source_message_sid?.trim() || null,
  };
}

export function parseInboundReceivedAtDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value.trim());
    if (Number.isFinite(d.getTime())) return d;
  }
  return null;
}

/**
 * Receive clock for inbound Sol. The canonical inbound receipt wins over the
 * coaching job's enqueue time. Job created_at is only the fallback when that
 * receipt row is missing.
 */
export async function resolveInboundReceivedAt(args: {
  receivedAt?: Date | string | null;
  messageSid: string;
  fallbackNow?: Date;
}): Promise<Date> {
  const sid = args.messageSid.trim();
  if (sid) {
    const { data } = await supabaseServer
      .from("sms_inbound_messages")
      .select("received_at, created_at, updated_at, inserted_at, metadata")
      .eq("message_sid", sid)
      .maybeSingle();
    if (data && typeof data === "object") {
      const ms = timestampFromInboundMessageRow(data as Record<string, unknown>);
      if (Number.isFinite(ms) && ms > 0) return new Date(ms);
    }
  }

  const fromArg = parseInboundReceivedAtDate(args.receivedAt);
  if (fromArg) return fromArg;

  const fallback = args.fallbackNow;
  if (fallback instanceof Date && Number.isFinite(fallback.getTime())) return fallback;
  return new Date();
}

/**
 * Drop the current coalesced turn's USER rows from exact thread by SID identity.
 * Do not drop prior identical text from another SID.
 */
export function exactThreadExcludingCurrentTurnSids<
  T extends { role?: string; sender?: string; message_sid?: string | null },
>(messages: T[], currentTurnMessageSids: string[]): T[] {
  const sids = new Set(
    currentTurnMessageSids.map((s) => s.trim()).filter((s) => s.length > 0)
  );
  if (sids.size === 0) return messages;
  return messages.filter((m) => {
    const isUser = m.role === "user" || m.sender === "user";
    if (!isUser) return true;
    const sid = typeof m.message_sid === "string" ? m.message_sid.trim() : "";
    if (!sid) return true;
    return !sids.has(sid);
  });
}

export function hashInboundRelationshipThread(
  messages: MorningExactThreadMessage[]
): string {
  const raw = messages
    .map((m) => `${m.sender}|${m.sent_at_utc}|${m.body}`)
    .join("\n");
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export function previewInboundText(text: string, max = 280): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return t.slice(0, max);
}

export function hashInboundText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

async function readPreferenceForPacket(clerkUserId: string): Promise<V2UserSmsCommsPreferencesRead> {
  try {
    return await readV2UserSmsCommsPreferences(clerkUserId);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "preference_read_failed" };
  }
}

/** Same audience read Account uses. A thrown or failed query is unreadable, not Eastern. */
async function readAudienceTimezoneForPacket(
  clerkUserId: string
): Promise<{ timezone: string | null; unreadable: boolean }> {
  try {
    const { data, error } = await supabaseServer
      .from("sms_audience")
      .select("timezone")
      .eq("clerk_user_id", clerkUserId)
      .maybeSingle();
    if (error) return { timezone: null, unreadable: true };
    const timezone = (data as { timezone?: unknown } | null)?.timezone;
    return { timezone: typeof timezone === "string" ? timezone : null, unreadable: false };
  } catch {
    return { timezone: null, unreadable: true };
  }
}

async function textScheduleNowForPacket(args: {
  clerkUserId: string;
  clerkTimezone: unknown;
  now: Date;
}): Promise<TextScheduleNow> {
  const read = await readPreferenceForPacket(args.clerkUserId);
  const scheduleZone = read.ok ? read.row?.schedule_timezone?.trim() ?? "" : "";
  const clerkZone = typeof args.clerkTimezone === "string" ? args.clerkTimezone.trim() : "";
  const scheduleKnown = scheduleZone.length > 0 && isValidIanaTimezone(scheduleZone);
  const clerkKnown = clerkZone.length > 0 && isValidIanaTimezone(clerkZone);
  const audience =
    read.ok && !scheduleKnown && !clerkKnown
      ? await readAudienceTimezoneForPacket(args.clerkUserId)
      : { timezone: null, unreadable: false };
  return buildTextScheduleNow({
    read,
    clerkTimezone: args.clerkTimezone,
    audienceTimezone: audience.timezone,
    audienceUnreadable: audience.unreadable,
    now: args.now,
  });
}

function recordedAtFromWinRow(row: Record<string, unknown>): string | null {
  const created = typeof row.created_at === "string" && row.created_at.trim() ? row.created_at : null;
  const updated = typeof row.updated_at === "string" && row.updated_at.trim() ? row.updated_at : null;
  if (created && updated) return updated > created ? updated : created;
  return updated ?? created;
}

function inboundAccomplishmentFromRow(
  row: Record<string, unknown>,
  timeZone: string
): InboundRecentAccomplishment {
  const grounded =
    (typeof row.action_fact === "string" && row.action_fact.trim()) ||
    (typeof row.display_title === "string" && row.display_title.trim()) ||
    "";
  const occurred =
    accomplishmentCalendarDay({
      occurredAt: typeof row.occurred_at === "string" ? row.occurred_at : null,
      occurredLocalDate: row.occurred_local_date,
      occurredTimeKnown: row.occurred_time_known !== false,
      timeZone,
      timestampFallback: "known_time_only",
    }) ?? "";
  const timeKnown = row.occurred_time_known !== false;
  return {
    win_id: String(row.id),
    goal_id: typeof row.commitment_id === "string" ? row.commitment_id : null,
    occurred_on: occurred,
    kind: typeof row.win_kind === "string" ? row.win_kind : null,
    grounded: grounded.slice(0, 180),
    occurred_time_known: timeKnown,
    occurred_at: timeKnown && typeof row.occurred_at === "string" ? row.occurred_at : null,
    recorded_at: recordedAtFromWinRow(row),
  };
}

function inboundAccomplishmentFromProactive(
  goalId: string,
  win: ProactiveGoalAccomplishment
): InboundRecentAccomplishment {
  return {
    win_id: win.win_id,
    goal_id: goalId,
    occurred_on: win.occurred_on,
    kind: win.kind === "proud_moment" ? "proud_moment" : "goal_win",
    grounded: win.grounded,
    occurred_time_known: win.occurred_time_known,
    occurred_at: win.occurred_at ?? null,
    recorded_at: win.recorded_at ?? null,
  };
}

async function loadIndependentInboundAccomplishments(args: {
  clerkUserId: string;
  timeZone: string;
}): Promise<
  | { ok: true; wins: InboundRecentAccomplishment[] }
  | { ok: false; error: "recent_accomplishments_unreadable" }
> {
  const { data, error } = await supabaseServer
    .from("v2_win")
    .select("id, commitment_id, occurred_at, occurred_local_date, occurred_time_known, action_fact, display_title, win_kind, created_at, updated_at")
    .eq("clerk_user_id", args.clerkUserId)
    .eq("status", "active")
    .is("commitment_id", null)
    .or(coachingIndependentAccomplishmentOrFilter())
    .order("occurred_at", { ascending: false })
    .limit(INBOUND_RECENT_ACCOMPLISHMENT_LIMIT);
  if (error) return { ok: false, error: "recent_accomplishments_unreadable" };
  return {
    ok: true,
    wins: ((data ?? []) as Array<Record<string, unknown>>).map((row) =>
      inboundAccomplishmentFromRow(row, args.timeZone)
    ),
  };
}

export async function loadInboundRelationshipPacket(args: {
  clerkUserId: string;
  timezone: string;
  commitment: ActiveV2CommitmentRow | null;
  latestInboundText: string;
  latestInboundMessageSid: string;
  /** Job enqueue time. The canonical inbound receipt replaces it when present. */
  receivedAt?: Date | string | null;
  /** Current coalesced turn SIDs: split-suppressed + newest claimed job. */
  currentTurnMessageSids?: string[];
  /** Last-resort clock only when receivedAt and inbound-message timestamp are missing. */
  now?: Date;
  /** Raw Clerk timezone. A missing value is unknown, not Eastern. */
  clerkTimezone?: unknown;
}): Promise<
  | { ok: true; packet: InboundRelationshipPacket; receivedAt: Date }
  | { ok: false; error: string }
> {
  const latestInboundText = args.latestInboundText.trim();
  const latestInboundMessageSid = args.latestInboundMessageSid.trim();

  if (!latestInboundText) {
    return { ok: false, error: "missing_latest_inbound_text" };
  }
  if (!latestInboundMessageSid) {
    return { ok: false, error: "missing_latest_inbound_message_sid" };
  }

  const receivedAt = await resolveInboundReceivedAt({
    receivedAt: args.receivedAt,
    messageSid: latestInboundMessageSid,
    fallbackNow: args.now,
  });
  const receivedAtMs = receivedAt.getTime();
  const tz = resolveUserTimezone(args.timezone);
  const local_date = getDateKeyInTimezone(receivedAt, tz);
  const currentTurnMessageSids = [
    ...(args.currentTurnMessageSids ?? []),
    latestInboundMessageSid,
  ];

  const [activeGoals, allGoals, capRead] = await Promise.all([
    readActiveGoals(args.clerkUserId),
    readAllNonDeletedGoals(args.clerkUserId),
    readCoachedGoalCap(),
  ]);
  if (!activeGoals.ok) return { ok: false, error: activeGoals.error };
  if (!allGoals.ok) return { ok: false, error: allGoals.error };
  if (!capRead.ok) return { ok: false, error: capRead.error };

  const activeRows: ActiveV2CommitmentRow[] = [];
  const questionByGoal = new Map<string, InboundOpenCoachQuestion | null>();
  for (const goal of activeGoals.goals) {
    const loaded = await loadCommitmentById({
      clerkUserId: args.clerkUserId,
      commitmentId: goal.id,
    });
    if (!loaded.ok) return { ok: false, error: loaded.error };
    if (!loaded.commitment) continue;
    const listed = allGoals.goals.find((goal) => goal.id === loaded.commitment?.id);
    if (
      !loaded.commitment.updated_at ||
      (listed &&
        (listed.updatedAt !== loaded.commitment.updated_at ||
          listed.behaviorStatement !== loaded.commitment.behavior_statement))
    ) {
      return { ok: false, error: "database_failure" };
    }
    activeRows.push(loaded.commitment);
    questionByGoal.set(
      loaded.commitment.id,
      openCoachQuestionFromThreadMemory(
        await loadV2CommitmentSmsThreadMemory({ commitmentId: loaded.commitment.id })
      )
    );
  }

  const severalActiveGoals = activeRows.length > 1;
  const contextGoal = severalActiveGoals
    ? null
    : activeRows.length === 1
      ? activeRows[0]!
      : args.commitment;
  const threadEvents = severalActiveGoals
    ? (await Promise.all(activeRows.map((row) => getRecentV2EventsForAi(row.id)))).flat()
    : null;
  const goalText = contextGoal
    ? getEffectiveCoachingAsk(contextGoal, receivedAtMs).trim() || contextGoal.behavior_statement.trim()
    : "";

  const [
    { data: profile },
    { data: importantPeopleRows },
    timeline,
    evidenceRows,
    winSource,
    coachRelationshipMemorySnapshot,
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
      buildRecentExactThread72h({
        clerkUserId: args.clerkUserId,
        commitmentId: severalActiveGoals ? null : contextGoal?.id ?? null,
        ...(threadEvents ? { preloadedCheckSentEvents: threadEvents } : {}),
        timezone: tz,
        now: receivedAt,
        causalNotAfter: receivedAt,
        causalMessageSid: latestInboundMessageSid,
        windowHours: MORNING_TTO_THREAD_WINDOW_HOURS,
        preserveUserBodyFormatting: true,
      }),
      fetchActiveDurableUserEvidenceRows(args.clerkUserId),
      fetchHistoricalWinEvidenceSource(args.clerkUserId),
      fetchCoachRelationshipMemorySnapshot(args.clerkUserId),
      readLifetimeSourceExclusions(args.clerkUserId),
    ]);

  const identityRaw = trimOrNull(profile?.identity_anchor_text);
  const identitySource =
    typeof profile?.identity_source === "string" ? profile.identity_source.trim() : null;
  const identityText =
    identityRaw && isQuotableIdentitySource(identitySource) ? identityRaw : null;

  const importantPeople = Array.isArray(importantPeopleRows)
    ? importantPeopleRows.map((row) => ({
        display_name: typeof row.display_name === "string" ? row.display_name : "",
        relationship_type:
          typeof row.relationship_type === "string" ? row.relationship_type : "",
      }))
    : [];

  const threadWithoutCurrent = exactThreadExcludingCurrentTurnSids(
    timeline.messages as RecentExactThread72hMessage[],
    currentTurnMessageSids
  );
  const exactThread = capMorningExactThreadMessages(threadWithoutCurrent, {
    timezone: tz,
    nowMs: receivedAtMs,
    messageForLocalDate: local_date,
    options: { messageForLocalDate: local_date },
  });
  const threadMessages = omitExcludedThreadMessages(exactThread.messages, exclusions, {
    keepSourceIds: currentTurnMessageSids,
  });
  const visibleEvidence = omitExcludedInboundSourceRows(evidenceRows, exclusions);
  const visibleWins = omitExcludedInboundSourceRows(winSource.wins, exclusions);

  let pending_media_context: InboundMmsD1PendingContext =
    EMPTY_INBOUND_MMS_D1_PENDING_CONTEXT;
  try {
    const d2c = await loadInboundMmsD2cPendingContext({
      clerkUserId: args.clerkUserId,
      currentMessageSid: latestInboundMessageSid,
      now: receivedAt,
    });
    const source = inboundPendingMediaSourceFromD2c(d2c);
    if (source === "error") {
      pending_media_context = EMPTY_INBOUND_MMS_D1_PENDING_CONTEXT;
    } else if (source === "clarification" && d2c !== "error") {
      pending_media_context = d2c;
    } else if (source === "d1") {
      pending_media_context = await loadInboundMmsD1PendingContext({
        clerkUserId: args.clerkUserId,
        currentMessageSid: latestInboundMessageSid,
        now: receivedAt,
      });
    }
  } catch {
    pending_media_context = EMPTY_INBOUND_MMS_D1_PENDING_CONTEXT;
  }

  const winsByGoal = new Map<string, InboundRecentAccomplishment[]>();
  const outcomesByGoal = new Map<string, ProactiveGoalOutcome[]>();
  const independent = await loadIndependentInboundAccomplishments({
    clerkUserId: args.clerkUserId,
    timeZone: tz,
  });
  if (!independent.ok) return { ok: false, error: independent.error };
  for (const row of activeRows) {
    const [wins, outcomes] = await Promise.all([
      recentAccomplishmentsForGoal(args.clerkUserId, row.id, tz),
      recentOutcomesForGoal(args.clerkUserId, row.id, tz),
    ]);
    if (!wins.ok) return { ok: false, error: wins.error };
    if (!outcomes.ok) return { ok: false, error: outcomes.error };
    winsByGoal.set(
      row.id,
      wins.wins.map((win) => inboundAccomplishmentFromProactive(row.id, win))
    );
    outcomesByGoal.set(row.id, outcomes.outcomes);
  }
  const seenAccomplishmentIds = new Set<string>();
  const recentAccomplishments: InboundRecentAccomplishment[] = [];
  for (const win of [
    ...independent.wins,
    ...activeRows.flatMap((row) => winsByGoal.get(row.id) ?? []),
  ]) {
    if (seenAccomplishmentIds.has(win.win_id)) continue;
    seenAccomplishmentIds.add(win.win_id);
    recentAccomplishments.push(win);
  }
  const coachedGoals: InboundCoachedGoal[] = activeRows.map((row) => {
    const effective = getEffectiveCoachingAsk(row, receivedAtMs).trim();
    const statement = row.behavior_statement.trim();
    const overlay = buildAuthoritativeActiveOverlaySnapshot(row, receivedAtMs, tz);
    const objective = readStoredObjective(row);
    return {
      goal_id: row.id,
      statement,
      effective_ask: effective && effective !== statement ? effective : null,
      pending_goal_change: pendingGoalChangeFromCommitment(row, receivedAtMs),
      active_overlay: overlay?.active
        ? {
            overlay_behavior_statement: overlay.overlay_behavior_statement ?? "",
            overlay_expires_at: overlay.overlay_expires_at ?? "",
            overlay_last_included_local_date: overlay.overlay_last_included_local_date,
          }
        : null,
      open_question: questionByGoal.get(row.id) ?? null,
      recent_wins: winsByGoal.get(row.id) ?? [],
      recent_outcomes: outcomesByGoal.get(row.id) ?? [],
      overarching_objective: objective.overarchingObjective,
      objective_posture: objective.objectivePosture,
      ...(row.cadence_kind === "daily" || row.cadence_kind === "non_daily"
        ? { cadence_kind: row.cadence_kind }
        : {}),
      started_at: coachingGoalStartedAt(row.started_at),
      updated_at: row.updated_at ?? undefined,
    };
  });
  const pendingQuestions = coachedGoals
    .map((goal) => goal.open_question)
    .filter((question): question is InboundOpenCoachQuestion => question?.pending === true);
  const savedOnly = allGoals.goals.filter((goal) => goal.status !== "active");
  const savedComplete = savedOnly.length <= INBOUND_SAVED_GOAL_CONTEXT_BUDGET;
  const savedSlice = savedOnly.slice(0, INBOUND_SAVED_GOAL_CONTEXT_BUDGET);
  const savedPendingById = new Map<string, { operation: string; candidate: string }>();
  if (savedSlice.length > 0) {
    const { data: savedRows, error: savedPendingError } = await supabaseServer
      .from("v2_commitment")
      .select(
        "id, pending_resolution_kind, pending_resolution_payload, pending_resolution_created_at, pending_resolution_expires_at"
      )
      .eq("clerk_user_id", args.clerkUserId)
      .in(
        "id",
        savedSlice.map((goal) => goal.id)
      );
    if (savedPendingError) return { ok: false, error: "database_failure" };
    for (const row of savedRows ?? []) {
      const pending = pendingGoalChangeFromCommitment(
        row as ActiveV2CommitmentRow,
        receivedAtMs
      );
      if (!pending?.operation) continue;
      savedPendingById.set(String(row.id), {
        operation: pending.operation,
        candidate: pending.candidate_text,
      });
    }
  }

  const future = await loadActiveFutureContext({
    clerkUserId: args.clerkUserId,
    asOfLocalDate: local_date,
    timezone: tz,
    presentation: "reactive",
  });
  if (!future.ok) return { ok: false, error: future.error };

  const packet: InboundRelationshipPacket = {
    version: INBOUND_RELATIONSHIP_PACKET_VERSION,
    message_for: {
      timezone: tz,
      local_date,
      local_weekday: weekdayLongFromLocalDayKey(local_date),
      daypart: "inbound",
      current_local_time: formatLocalHourMinute(receivedAt, tz),
    },
    local_calendar: memberLocalCalendar(local_date, weekdayLongFromLocalDayKey(local_date)),
    preferred_name: trimOrNull(profile?.preferred_name),
    current_goal: { text: coachedGoals.length === 1 ? goalText || "(none)" : "" },
    coached_goals: coachedGoals,
    goal_capacity: {
      cap: capRead.cap,
      active_count: activeGoals.goals.length,
      at_capacity: activeGoals.goals.length >= capRead.cap,
    },
    saved_goals: {
      complete: savedComplete,
      omitted_count: savedComplete ? 0 : savedOnly.length - savedSlice.length,
      goals: savedSlice.map((goal: MemberGoalRecord) => {
        const pending = savedPendingById.get(goal.id);
        return {
          goal_id: goal.id,
          statement: goal.behaviorStatement,
          status: goal.status,
          pending_operation: pending?.operation ?? null,
          pending_candidate: pending?.candidate ?? null,
          overarching_objective: goal.overarchingObjective ?? null,
          objective_posture: goal.objectivePosture ?? null,
          ...(goal.cadenceKind === "daily" || goal.cadenceKind === "non_daily"
            ? { cadence_kind: goal.cadenceKind }
            : {}),
          updated_at: goal.updatedAt,
        };
      }),
    },
    recent_accomplishments: recentAccomplishments,
    current_identity: { text: identityText },
    personal_context:
      exclusions.status === "ready"
        ? buildPersonalContext({
            profile: (profile as Record<string, unknown> | null) ?? null,
            importantPeople,
          })
        : [],
    hard_state: {
      pending_goal_change: (() => {
        const pendingGoals = coachedGoals.filter((goal) => goal.pending_goal_change);
        return pendingGoals.length === 1 ? pendingGoals[0]?.pending_goal_change ?? null : null;
      })(),
      open_coach_question: pendingQuestions.length === 1 ? pendingQuestions[0] ?? null : null,
    },
    latest_inbound_text: latestInboundText,
    latest_inbound_message_sid: latestInboundMessageSid,
    pending_media_context,
    coach_relationship_memory:
      exclusions.status === "ready" ? coachRelationshipMemorySnapshot.rendered : null,
    coach_relationship_memory_facts:
      exclusions.status === "ready"
        ? coachRelationshipMemorySnapshot.items.map((item) => ({
            text: item.text,
            updated_at: item.updated_at ?? null,
          }))
        : [],
    subject_restrictions: exclusions.status === "ready" ? exclusions.subjects ?? [] : null,
    future_context: future.view,
    coach_relationship_memory_items:
      exclusions.status === "ready" ? coachRelationshipMemorySnapshot.items : [],
    historical_evidence: mergeHistoricalEvidenceChronologically(
      projectDurableUserEvidenceCarriers({
        rows: visibleEvidence,
        timezone: tz,
        survivingExactThreadMessageSids: exactThread.surviving_message_sids,
      }),
      projectHistoricalWinEvidenceCarriers({
        currentChapter: {
          id: contextGoal?.id ?? "",
          behavior_statement: contextGoal?.behavior_statement ?? "",
        },
        priorChapters: winSource.priors,
        wins: visibleWins,
        timezone: tz,
        survivingExactThreadMessageSids: exactThread.surviving_message_sids,
        unlabeledChapterIds: winSource.unlabeledChapterIds,
      })
    ),
    exact_thread: {
      window_days: MORNING_TTO_THREAD_WINDOW_DAYS,
      max_messages: MORNING_TTO_THREAD_MAX_MESSAGES,
      messages: threadMessages,
      omitted_older_turn_count: exactThread.omitted_older_turn_count,
    },
    text_schedule_now: await textScheduleNowForPacket({
      clerkUserId: args.clerkUserId,
      clerkTimezone: args.clerkTimezone,
      now: receivedAt,
    }),
  };

  return { ok: true, packet, receivedAt };
}
