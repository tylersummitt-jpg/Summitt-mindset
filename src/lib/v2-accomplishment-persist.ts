import "server-only";

import { supabaseServer } from "@/lib/supabase-server";

/**
 * Shared accomplishment writer for SMS, Victory Room, and later interfaces.
 *
 * Victory Room reporting and applicable manual wins call this.
 * Coach Pat, inbound SMS, and onboarding do not.
 *
 * attribution is supplied by the caller. This module does not infer it.
 *   accountability_reply: answer to one Coach Pat question, identified by that
 *     question's outbound SID and asked-at. The reply SID is a different value.
 *   independent: a yes, no, or partial reported without a pending question.
 *   explicit: a historical Goal Win or a Proud Moment, with no check-in event.
 *
 * A completed batch can contain rejected items.
 *   recorded: a new win was inserted.
 *   outcome_recorded: a new accountability event was inserted for a win that
 *     already existed. That win was not rewritten.
 *   replayed: this same request was already saved. Current win fields are
 *     returned after any member edit.
 *   recognized: an existing win was read and nothing was written.
 *   hidden: that existing or replayed win is still hidden.
 *
 * recognitionMode is the caller's existing user_identified or coach_recognized
 * value. This module does not choose it from wording.
 */

export const ACCOMPLISHMENT_BATCH_MAX = 20;

export type AccomplishmentKind = "goal_win" | "proud_moment" | "missed" | "partial";
export type AccomplishmentAttribution = "accountability_reply" | "independent" | "explicit";
export type AccomplishmentSource = "sms_inbound" | "system_event" | "manual";
export type AccomplishmentRecognitionMode = "user_identified" | "coach_recognized";
export type AccomplishmentWinStatus = "active" | "hidden";

export type AccomplishmentInput = {
  kind: AccomplishmentKind;
  accomplishmentId: string;
  attribution: AccomplishmentAttribution;
  commitmentId: string | null;
  occurredAt: string;
  actionFact?: string | null;
  displayTitle?: string | null;
  displayBody?: string | null;
  whyMeaningful?: string | null;
  supportingQuote?: string | null;
  sourceType: AccomplishmentSource;
  sourceMessageSid?: string | null;
  sourceMessageId?: string | null;
  /** Required when inserting a new win. Not inferred. */
  recognitionMode?: AccomplishmentRecognitionMode | null;
  /** True only when displayBody came from the interpreter, not the grounded-action fallback. */
  displayBodyIsArchivalDetail?: boolean | null;
  /** Member-local day. Null when the day was not established. */
  occurrenceLocalDate?: string | null;
  /** False when occurredAt is a storage convention, not a known clock time. */
  occurredTimeKnown?: boolean | null;
  /** Outbound SID of the Coach Pat question. Not the inbound reply SID. */
  questionSourceMessageSid?: string | null;
  questionAskedAt?: string | null;
  /** Read an existing win by id. Does not assign this request's id to that win. */
  existingWinId?: string | null;
  /**
   * Server-authorized "mark this goal accomplished on this local day."
   * Not a feature flag. Absent for explicit additional reports.
   */
  goalDayCompletion?: boolean | null;
  /** Inclusive UTC start and exclusive UTC end of that member-local day. */
  dayRangeStart?: string | null;
  dayRangeEnd?: string | null;
};

export type AccomplishmentRejection =
  | "invalid_input"
  | "not_found"
  | "conflict_deleted"
  | "conflict_obsolete_question"
  | "conflict_status"
  | "account_deletion_blocked"
  | "idempotency_conflict"
  | "conflict_cadence";

export type AccomplishmentCurrent = {
  winId: string;
  commitmentId: string | null;
  occurredAt: string;
  winStatus: AccomplishmentWinStatus;
  winKind: "goal_win" | "proud_moment";
};

export type SavedAccomplishment = {
  status: "recorded" | "outcome_recorded" | "replayed" | "recognized" | "hidden";
  outcome: "recorded" | "outcome_recorded" | "replayed" | "recognized" | "missed" | "partial";
  index: number;
  winId: string | null;
  eventId: string | null;
  commitmentId: string | null;
  occurredAt: string;
  winStatus: AccomplishmentWinStatus | null;
  winKind: "goal_win" | "proud_moment" | null;
  idempotencyKey: string | null;
};

export type AccomplishmentItemResult =
  | SavedAccomplishment
  | {
      status: "rejected";
      outcome: AccomplishmentRejection;
      index: number;
      current: AccomplishmentCurrent | null;
    }
  | { status: "failed"; outcome: "persistence_failed"; index: number };

export type RecordAccomplishmentsResult =
  | { status: "completed"; items: AccomplishmentItemResult[] }
  | { status: "rejected"; outcome: "invalid_input" | "account_deletion_blocked" | "sms_consent" | "receipt_missing" }
  | { status: "failed"; error: "database_failure" }
  | { status: "invalid_response"; error: "invalid_database_response" };

const SAVED = new Set([
  "recorded",
  "outcome_recorded",
  "replayed",
  "recognized",
  "missed",
  "partial",
]);
const REJECTED = new Set<AccomplishmentRejection>([
  "invalid_input",
  "not_found",
  "conflict_deleted",
  "conflict_obsolete_question",
  "conflict_status",
  "account_deletion_blocked",
  "idempotency_conflict",
  "conflict_cadence",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function rawText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rawIndex(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function rawWinStatus(value: unknown): AccomplishmentWinStatus | null {
  return value === "active" || value === "hidden" ? value : null;
}

function rawWinKind(value: unknown): "goal_win" | "proud_moment" | null {
  return value === "goal_win" || value === "proud_moment" ? value : null;
}

function logDatabaseFailure(error: { code?: string }): void {
  const code = typeof error.code === "string" && error.code.length > 0 ? error.code : "unknown";
  console.error("[v2-accomplishment-persist] database_failure", { scope: "record", code });
}

function payloadItem(item: AccomplishmentInput): Record<string, unknown> {
  return {
    kind: item.kind,
    accomplishment_id: item.accomplishmentId,
    attribution: item.attribution,
    commitment_id: item.commitmentId,
    occurred_at: item.occurredAt,
    action_fact: item.actionFact ?? null,
    display_title: item.displayTitle ?? null,
    display_body: item.displayBody ?? null,
    display_body_is_archival_detail: item.displayBodyIsArchivalDetail === true,
    occurrence_local_date: item.occurrenceLocalDate ?? null,
    occurred_time_known: item.occurredTimeKnown !== false,
    why_meaningful: item.whyMeaningful ?? null,
    supporting_quote: item.supportingQuote ?? null,
    source_type: item.sourceType,
    recognition_mode: item.recognitionMode ?? null,
    source_message_sid: item.sourceMessageSid ?? null,
    source_message_id: item.sourceMessageId ?? null,
    question_source_message_sid: item.questionSourceMessageSid ?? null,
    question_asked_at: item.questionAskedAt ?? null,
    existing_win_id: item.existingWinId ?? null,
    goal_day_completion: item.goalDayCompletion === true,
    day_range_start: item.dayRangeStart ?? null,
    day_range_end: item.dayRangeEnd ?? null,
  };
}

function currentFromRow(row: Record<string, unknown>): AccomplishmentCurrent | null {
  const winId = rawText(row.result_win_id);
  const occurredAt = rawText(row.result_occurred_at);
  const winStatus = rawWinStatus(row.result_status);
  const winKind = rawWinKind(row.result_win_kind);
  if (!winId || !occurredAt || !winStatus || !winKind) return null;
  return {
    winId,
    commitmentId: rawText(row.result_commitment_id),
    occurredAt,
    winStatus,
    winKind,
  };
}

function mapItem(
  row: Record<string, unknown>,
  index: number
): AccomplishmentItemResult | null {
  const outcome = rawText(row.outcome);
  const rowIndex = rawIndex(row.item_index);
  if (!outcome || rowIndex !== index) return null;
  if (outcome === "persistence_failed") {
    return { status: "failed", outcome: "persistence_failed", index };
  }
  if (REJECTED.has(outcome as AccomplishmentRejection)) {
    return {
      status: "rejected",
      outcome: outcome as AccomplishmentRejection,
      index,
      current: outcome === "idempotency_conflict" ? currentFromRow(row) : null,
    };
  }
  if (!SAVED.has(outcome)) return null;
  const winKind = rawWinKind(row.result_win_kind);
  if (rawText(row.result_win_kind) !== null && winKind === null) return null;
  const occurredAt = rawText(row.result_occurred_at);
  if (!occurredAt) return null;
  const winStatus = rawWinStatus(row.result_status);
  const savedOutcome =
    outcome === "missed" || outcome === "partial" || outcome === "outcome_recorded" || outcome === "recognized"
      ? outcome
      : outcome === "replayed"
        ? "replayed"
        : "recorded";
  const status =
    (outcome === "replayed" || outcome === "recognized") && winStatus === "hidden"
      ? "hidden"
      : outcome === "recognized"
        ? "recognized"
        : outcome === "replayed"
          ? "replayed"
          : outcome === "outcome_recorded"
            ? "outcome_recorded"
            : "recorded";
  return {
    status,
    outcome: savedOutcome,
    index,
    winId: rawText(row.result_win_id),
    eventId: rawText(row.result_event_id),
    commitmentId: rawText(row.result_commitment_id),
    occurredAt,
    winStatus,
    winKind,
    idempotencyKey: rawText(row.result_idempotency_key),
  };
}

function savedItemMatchesRequest(item: SavedAccomplishment, request: AccomplishmentInput): boolean {
  if (!item.idempotencyKey) return false;
  if (request.kind === "missed" || request.kind === "partial") {
    return (
      (item.status === "recorded" || item.status === "replayed") &&
      item.winId === null &&
      item.eventId !== null &&
      item.commitmentId === request.commitmentId &&
      item.winKind === null &&
      item.winStatus === null &&
      (item.status === "replayed" ? item.outcome === "replayed" : item.outcome === request.kind)
    );
  }
  if (item.winId === null || item.winKind !== request.kind) return false;
  if (item.status === "outcome_recorded") {
    return (
      request.existingWinId === item.winId &&
      request.attribution !== "explicit" &&
      item.eventId !== null &&
      item.winStatus !== null &&
      item.commitmentId === request.commitmentId
    );
  }
  if (item.outcome === "recognized") {
    if (request.goalDayCompletion === true) {
      return (
        item.winId !== null &&
        item.eventId === null &&
        item.winStatus === "active" &&
        item.winKind === "goal_win" &&
        item.commitmentId === request.commitmentId
      );
    }
    return request.existingWinId === item.winId && item.eventId === null && item.winStatus !== null;
  }
  if (item.status === "hidden") return item.outcome === "replayed" && item.winStatus === "hidden";
  if (item.status === "replayed") return item.winStatus === "active";
  if (item.status !== "recorded" || item.winStatus !== "active") return false;
  if (request.kind === "proud_moment") return item.commitmentId === null && item.eventId === null;
  if (item.commitmentId !== request.commitmentId) return false;
  const wantsEvent = request.attribution === "accountability_reply" || request.attribution === "independent";
  return wantsEvent ? item.eventId !== null : item.eventId === null;
}

export async function recordAccomplishments(args: {
  clerkUserId: string;
  items: AccomplishmentInput[];
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<RecordAccomplishmentsResult> {
  if (args.clerkUserId.trim() === "" || !Array.isArray(args.items)) {
    return { status: "rejected", outcome: "invalid_input" };
  }
  if (args.items.length < 1 || args.items.length > ACCOMPLISHMENT_BATCH_MAX) {
    return { status: "rejected", outcome: "invalid_input" };
  }

  const smsSid =
    args.turn?.messageSid?.trim() ||
    args.items.find((item) => item.sourceType === "sms_inbound" && item.sourceMessageSid)?.sourceMessageSid?.trim() ||
    "";
  const { data, error } = await supabaseServer.rpc(
    smsSid ? "v2_record_accomplishments_sms" : "v2_record_accomplishments",
    {
    p_clerk_user_id: args.clerkUserId,
    p_items: args.items.map(payloadItem),
    ...(smsSid
      ? { p_turn_message_sid: smsSid, p_turn_token: args.turn?.token ?? null }
      : {}),
  });
  if (error) {
    logDatabaseFailure(error);
    return { status: "failed", error: "database_failure" };
  }

  const rows = Array.isArray(data) ? data : data ? [data] : [];
  if (rows.length === 1) {
    const only = asRecord(rows[0]);
    const outcome = rawText(only?.outcome);
    if (outcome === "turn_lost" && only?.item_index == null) {
      throw new Error("inbound_turn_lost");
    }
    if (
      (outcome === "invalid_input" ||
        outcome === "account_deletion_blocked" ||
        outcome === "sms_consent" ||
        outcome === "receipt_missing") &&
      only?.item_index == null
    ) {
      return { status: "rejected", outcome };
    }
  }
  if (rows.length !== args.items.length) {
    return { status: "invalid_response", error: "invalid_database_response" };
  }

  const items: AccomplishmentItemResult[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = asRecord(rows[i]);
    const request = args.items[i];
    if (!row || !request) return { status: "invalid_response", error: "invalid_database_response" };
    const mapped = mapItem(row, i);
    if (!mapped) return { status: "invalid_response", error: "invalid_database_response" };
    if (
      mapped.status !== "rejected" &&
      mapped.status !== "failed" &&
      !savedItemMatchesRequest(mapped, request)
    ) {
      return { status: "invalid_response", error: "invalid_database_response" };
    }
    items.push(mapped);
  }
  return { status: "completed", items };
}
