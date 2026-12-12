/**
 * Durable accepted interpretation for one inbound MessageSid.
 * Written before goal or accomplishment mutations.
 * A technical retry reads this row and does not replace it with a later model run.
 */

import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase-server";
import type { InboundCoachingBriefV1 } from "@/lib/inbound-sol-coaching-brief";
import type { LifetimeMemoryInterpreterView } from "@/lib/lifetime-memory";
import type { SolGoalChangeSemanticResult } from "@/lib/sol-goal-change-semantic";

export const ACCEPTED_COACHING_DECISION_VERSION = "inbound_sol_decision_v1" as const;

/** The pending row the member actually confirmed, captured once before any mutation. */
export type AcceptedPendingBinding = {
  commitment_id: string;
  inbound_message_sid: string;
  candidate: string;
  expected_updated_at: string;
  intent: string;
  outgoing_commitment_id: string | null;
  outgoing_expected_updated_at: string | null;
};

/** Final outbound body and the goal question that belongs to that body. */
export type AcceptedOutboundReply = {
  body: string;
  question_goal_id: string | null;
  photo_requested: boolean;
  candidate_photo_win_id: string | null;
  /** Evidence used in this body. Present only when the sent body matches the writer body. */
  lifetime_evidence_ids?: string[];
  /**
   * Set only when this body was written as the acknowledgement of the boundary
   * on this same turn. An empty evidence list is not this flag.
   */
  boundary_acknowledgement?: boolean;
};

export type AcceptedCoachingDecision = {
  version: typeof ACCEPTED_COACHING_DECISION_VERSION;
  goal_change: SolGoalChangeSemanticResult | null;
  /**
   * Successful interpretation that does not by itself execute.
   * Present means Call 1 finished. Absent means it has not succeeded.
   */
  goal_interpretation?: SolGoalChangeSemanticResult | null;
  goal_request_id: string;
  brief: InboundCoachingBriefV1 | null;
  accomplishment_ids: string[];
  /** Accomplishment ids whose coaching-memory and blocker consequences finished. */
  consequences_applied?: string[];
  /** Increases on each accepted write. Competing processing cannot replace an older revision. */
  revision?: number;
  /** Present, including null, once this turn has bound the pending it interpreted. */
  pending_binding?: AcceptedPendingBinding | null;
  /**
   * Server-persisted compound plan. Absent on ordinary singular decisions.
   * A receipt is not stored through this field. The database strips caller receipts.
   */
  goal_plan_authorization?: Record<string, unknown> | null;
  goal_plan_pending?: { plan_id: string; created_at: string; expires_at: string } | null;
  goal_plan_question?: {
    plan_id: string;
    body_sha256: string;
    body?: string;
    confirmation_text?: string;
  } | null;
  goal_plan_confirmed_origin?: { plan_id: string; originating_message_sid: string } | null;
  goal_plan_predecessors?: Record<string, { status: "superseded" | "withdrawn"; plan_id: string }> | null;
  /** One immutable exceptional held set from this turn. Not an executor. */
  goal_plan_held?: Record<string, unknown> | null;
  outbound_reply?: AcceptedOutboundReply | null;
  /** Episodes the brief was allowed to select. Restored on retry unless a boundary or deletion forbids it. */
  lifetime_evidence_snapshot?: LifetimeMemoryInterpreterView | null;
  /**
   * Objective state this turn saw before it wrote. A later member objective is not overwritten.
   * Absent when this turn does not change an objective.
   */
  objective_binding?: {
    goal_id: string;
    seen_posture: string | null;
    seen_text: string | null;
  } | null;
  /**
   * Database-generated Daily Texts execution receipt. Absent on decisions
   * stored before this field existed. The application carries the receipt
   * returned by the preference operation. It does not invent one.
   */
  text_schedule_result?: TextScheduleExecutionReceipt;
  /**
   * Frozen preference operation from the snapshot at accept time.
   * A retry uses this plan. It does not rebuild the comparison from a later read.
   */
  text_schedule_plan?: {
    version: "text_schedule_plan_v1";
    inquiry: "none" | "read";
    commit: Record<string, unknown> | null;
    withheld: "unreadable" | null;
  };
  /**
   * Set when an exceptional lane accepted this stop or pause judgment.
   * Absent on ordinary and historical decisions. Not a new database column.
   */
  exceptional_stop_lane?: "identity_edit" | "relationship_exit" | "pending_completion";
  /**
   * Execution fact for a pause requested on an exceptional lane.
   * Absent when no pause was requested or the receipt already proves it was saved.
   */
  exceptional_pause_disposition?: "failed" | "unconfirmed";
  /**
   * Exact temporary instruction this turn accepted. The application writes it
   * after the existing temporary contract passes, including the expiration the
   * date-aware code calculated. A plan authorization does not create it.
   * Raw interpretation does not create it.
   */
  temporary_authority?: {
    operation: "activate" | "replace" | "withdraw" | "accept" | "decline" | "reserve";
    goal_id: string;
    candidate: string;
    expires_at: string | null;
    /** Goal revision this instruction was accepted against. A newer identical text is not this instruction. */
    goal_updated_at?: string | null;
  } | null;
  /**
   * Written by the overlay withdrawal function after the goal change commits.
   * A later save carries the stored object. The application does not invent it.
   */
  overlay_execution?: {
    withdraw?: {
      commitment_id: string;
      text: string;
      message_sid: string;
    };
  };
};

export type TextSchedulePartOutcome =
  | "none"
  | "saved"
  | "already_set"
  | "failed"
  | "stale"
  | "clarify";

/** Authoritative snapshot written by the inbound preference transaction. */
export type TextScheduleExecutionReceipt = {
  version: "text_schedule_result_v1";
  message_sid: string;
  anchored_at: string;
  outcomes: {
    schedule: TextSchedulePartOutcome;
    pause: TextSchedulePartOutcome;
    timezone: TextSchedulePartOutcome;
    cadence: TextSchedulePartOutcome;
  };
  saved: {
    weekly_schedule: Record<string, number | null> | null;
    schedule_timezone: string | null;
    pause_until: string | null;
    pause_indefinite: boolean;
    cadence_override: string | null;
    weekend_send_policy: string | null;
  };
};

/**
 * Carry the revision and database receipt onto the next accepted-decision save.
 * A null execution removes any receipt the caller attached, so an ordinary save
 * cannot introduce execution proof the database did not generate.
 */
/**
 * Keep a database-authored withdrawal receipt. A caller-supplied overlay_execution
 * is not execution evidence. When the stored decision has none, the next save
 * cannot introduce one.
 */
export function keepStoredOverlayReceipt<T extends AcceptedCoachingDecision>(
  next: T,
  stored: AcceptedCoachingDecision | null | undefined
): T {
  const { overlay_execution: _supplied, ...rest } = next;
  if (!stored?.overlay_execution) return rest as T;
  return { ...rest, overlay_execution: stored.overlay_execution } as T;
}

export function carryTextScheduleResult<T extends AcceptedCoachingDecision>(
  decision: T,
  executed: { revision: number; text_schedule_result: TextScheduleExecutionReceipt } | null
): T {
  const { text_schedule_result: _omitted, ...rest } = decision;
  if (!executed) return rest as T;
  return {
    ...rest,
    revision: executed.revision,
    text_schedule_result: executed.text_schedule_result,
  } as T;
}

export function stableRequestUuid(parts: string): string {
  const hex = createHash("sha256").update(parts).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  const variantNibble = Number.parseInt(hex[16] ?? "0", 16);
  hex[16] = ["8", "9", "a", "b"][variantNibble % 4] ?? "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPendingBinding(value: unknown): value is AcceptedPendingBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    isText(row.commitment_id) &&
    isText(row.inbound_message_sid) &&
    typeof row.candidate === "string" &&
    isText(row.expected_updated_at) &&
    isText(row.intent) &&
    (row.outgoing_commitment_id == null || isText(row.outgoing_commitment_id)) &&
    (row.outgoing_expected_updated_at == null || isText(row.outgoing_expected_updated_at))
  );
}

function isOutboundReply(value: unknown): value is AcceptedOutboundReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.body === "string" &&
    row.body.trim().length > 0 &&
    (row.question_goal_id == null || isText(row.question_goal_id)) &&
    typeof row.photo_requested === "boolean" &&
    (row.candidate_photo_win_id == null || isText(row.candidate_photo_win_id))
  );
}

function isDecision(value: unknown): value is AcceptedCoachingDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.version !== ACCEPTED_COACHING_DECISION_VERSION) return false;
  if (typeof row.goal_request_id !== "string" || !row.goal_request_id.trim()) return false;
  if (!Array.isArray(row.accomplishment_ids)) return false;
  if (!row.accomplishment_ids.every((id) => typeof id === "string" && id.trim())) return false;
  if (row.goal_change != null && (typeof row.goal_change !== "object" || Array.isArray(row.goal_change))) {
    return false;
  }
  if (row.brief != null && (typeof row.brief !== "object" || Array.isArray(row.brief))) return false;
  if (
    row.consequences_applied != null &&
    (!Array.isArray(row.consequences_applied) ||
      !row.consequences_applied.every((id) => typeof id === "string" && id.trim()))
  ) {
    return false;
  }
  if (
    row.revision != null &&
    (typeof row.revision !== "number" || !Number.isInteger(row.revision) || row.revision < 0)
  ) {
    return false;
  }
  if (row.pending_binding != null && !isPendingBinding(row.pending_binding)) return false;
  if (row.outbound_reply != null && !isOutboundReply(row.outbound_reply)) return false;
  return true;
}

export async function loadAcceptedCoachingDecision(
  messageSid: string
): Promise<
  | { ok: true; decision: AcceptedCoachingDecision | null }
  | { ok: false; error: "database_failure" }
> {
  const sid = messageSid.trim();
  if (!sid) return { ok: true, decision: null };
  const { data, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("accepted_coaching_decision")
    .eq("message_sid", sid)
    .maybeSingle();
  if (error) return { ok: false, error: "database_failure" };
  const raw = data?.accepted_coaching_decision;
  if (raw == null) return { ok: true, decision: null };
  if (!isDecision(raw)) return { ok: false, error: "database_failure" };
  return { ok: true, decision: raw };
}

export async function saveAcceptedCoachingDecision(args: {
  messageSid: string;
  decision: AcceptedCoachingDecision;
  /** Null only for the first write, while the column is still null. */
  expectedRevision: number | null;
  /** Present for a claimed inbound turn. A stale or expired token cannot write. */
  turnToken?: string | null;
}): Promise<{ ok: true; revision: number } | { ok: false; error: "database_failure" | "conflict" }> {
  const sid = args.messageSid.trim();
  if (!sid) return { ok: false, error: "database_failure" };
  const loaded = await loadAcceptedCoachingDecision(sid);
  if (!loaded.ok) return { ok: false, error: "database_failure" };
  const revision = (args.expectedRevision ?? 0) + 1;
  const stored: AcceptedCoachingDecision = {
    ...keepStoredOverlayReceipt(args.decision, loaded.decision),
    revision,
  };
  const turnToken = args.turnToken?.trim() || "";
  if (!turnToken) {
    const saved = await supabaseServer.rpc("v2_save_tokenless_accepted_decision", {
      p_message_sid: sid,
      p_decision: stored,
      p_expected_revision: args.expectedRevision,
    });
    if (saved.error) return { ok: false, error: "database_failure" };
    if (typeof saved.data !== "number") return { ok: false, error: "conflict" };
    return { ok: true, revision: saved.data };
  }
  if (turnToken) {
    const saved = await supabaseServer.rpc("v2_save_inbound_accepted_decision", {
      p_message_sid: sid,
      p_turn_token: turnToken,
      p_decision: stored,
      p_expected_revision: args.expectedRevision,
    });
    if (saved.error) return { ok: false, error: "database_failure" };
    if (typeof saved.data !== "number") return { ok: false, error: "conflict" };
    return { ok: true, revision: saved.data };
  }
  let query = supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      accepted_coaching_decision: stored,
      updated_at: new Date().toISOString(),
    })
    .eq("message_sid", sid)
    .eq("status", "processing");
  if (args.expectedRevision == null) {
    query = query.is("accepted_coaching_decision", null);
  } else if (args.expectedRevision === 0) {
    query = query.or(
      "accepted_coaching_decision->>revision.is.null,accepted_coaching_decision->>revision.eq.0"
    );
  } else {
    query = query.eq("accepted_coaching_decision->>revision", String(args.expectedRevision));
  }
  const { data, error } = await query.select("message_sid").maybeSingle();
  if (error) return { ok: false, error: "database_failure" };
  if (!data?.message_sid) return { ok: false, error: "conflict" };
  return { ok: true, revision };
}

function sameTemporaryAuthority(
  stored: NonNullable<AcceptedCoachingDecision["temporary_authority"]> | null | undefined,
  proposed: NonNullable<AcceptedCoachingDecision["temporary_authority"]>
): boolean {
  if (!stored) return false;
  return stored.operation === proposed.operation
    && stored.goal_id === proposed.goal_id
    && stored.candidate === proposed.candidate
    && stored.expires_at === proposed.expires_at
    && (stored.goal_updated_at ?? null) === (proposed.goal_updated_at ?? null);
}

export async function persistTemporaryAuthority(args: {
  messageSid: string;
  turnToken: string;
  authority: NonNullable<AcceptedCoachingDecision["temporary_authority"]>;
}): Promise<{ ok: true } | { ok: false }> {
  const current = await loadAcceptedCoachingDecision(args.messageSid);
  if (!current.ok || !current.decision) return { ok: false };
  const saved = await saveAcceptedCoachingDecision({
    messageSid: args.messageSid,
    decision: { ...current.decision, temporary_authority: args.authority },
    expectedRevision: current.decision.revision ?? 0,
    turnToken: args.turnToken,
  });
  if (!saved.ok) return { ok: false };
  const reread = await loadAcceptedCoachingDecision(args.messageSid);
  if (!reread.ok || !reread.decision || reread.decision.revision !== saved.revision) return { ok: false };
  return sameTemporaryAuthority(reread.decision.temporary_authority, args.authority)
    ? { ok: true }
    : { ok: false };
}
