/**
 * Overarching objective on an existing goal.
 * The supporting action, goal id, and Goal Wins stay put.
 * Inbound writes require the member-turn token. A newer objective is not overwritten.
 */

import { supabaseServer } from "@/lib/supabase-server";
import { loadCommitmentById } from "@/lib/v2-commitment";
import { refreshUnsentTtoDraftsAfterRelationshipChange } from "@/lib/sol-goal-change-tto-draft-refresh";
import type { AcceptedCoachingDecision } from "@/lib/inbound-sol-accepted-decision";

export const GOAL_OBJECTIVE_POSTURES = [
  "established",
  "none",
  "declined",
  "deferred",
  "achieved",
] as const;

export type GoalObjectivePosture = (typeof GOAL_OBJECTIVE_POSTURES)[number];

export type StoredGoalObjective = {
  overarchingObjective: string | null;
  objectivePosture: GoalObjectivePosture | null;
};

const POSTURE_SET = new Set<string>(GOAL_OBJECTIVE_POSTURES);

export function readStoredObjective(row: {
  overarching_objective?: unknown;
  objective_posture?: unknown;
}): StoredGoalObjective {
  const rawPosture = typeof row.objective_posture === "string" ? row.objective_posture.trim() : "";
  const rawText = typeof row.overarching_objective === "string" ? row.overarching_objective.trim() : "";
  if (rawPosture === "established" || rawPosture === "achieved") {
    return rawText.length >= 2
      ? { objectivePosture: rawPosture, overarchingObjective: rawText }
      : { objectivePosture: null, overarchingObjective: null };
  }
  if (rawPosture === "none" || rawPosture === "declined" || rawPosture === "deferred") {
    return { objectivePosture: rawPosture, overarchingObjective: null };
  }
  return { objectivePosture: null, overarchingObjective: null };
}

export function normalizeObjectiveRequest(
  posture: string | null | undefined,
  text: string | null | undefined
): { posture: GoalObjectivePosture; text: string | null } | null {
  const raw = typeof posture === "string" ? posture.trim() : "";
  if (!POSTURE_SET.has(raw)) return null;
  const collapsed = (text ?? "").trim().replace(/\s+/g, " ");
  if (raw === "established" || raw === "achieved") {
    if (collapsed.length < 2 || collapsed.length > 500) return null;
    return { posture: raw, text: collapsed };
  }
  return { posture: raw as GoalObjectivePosture, text: null };
}

function sameObjective(
  posture: string | null,
  text: string | null,
  otherPosture: string | null,
  otherText: string | null
): boolean {
  return posture === otherPosture && (text ?? null) === (otherText ?? null);
}

/** Discovery placeholders may still receive the member's answer. A settled member posture may not. */
export function objectiveWriteDecision(args: {
  seenPosture: string | null;
  seenText: string | null;
  livePosture: string | null;
  liveText: string | null;
  requestedPosture: string | null;
  requestedText: string | null;
}): "replay" | "apply" | "refuse" {
  const requested = normalizeObjectiveRequest(args.requestedPosture, args.requestedText);
  if (!requested) return "refuse";
  if (sameObjective(args.livePosture, args.liveText, requested.posture, requested.text)) return "replay";
  if (sameObjective(args.livePosture, args.liveText, args.seenPosture, args.seenText)) return "apply";
  const placeholder = (posture: string | null) => posture == null || posture === "deferred";
  if (placeholder(args.livePosture) && placeholder(args.seenPosture)) return "apply";
  return "refuse";
}

export type ObjectiveApplyOutcome =
  | "applied"
  | "replayed"
  | "stale"
  | "skipped"
  | "not_found"
  | "conflict_deleted"
  | "conflict_status"
  | "turn_lost"
  | "account_deletion_blocked"
  | "invalid_input"
  | "sms_consent"
  | "receipt_missing"
  | "failed";

export async function applyGoalObjective(args: {
  clerkUserId: string;
  commitmentId: string;
  posture: string | null;
  text: string | null;
  expectedUpdatedAt: string;
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<{ outcome: ObjectiveApplyOutcome; updatedAt: string | null }> {
  const requested = normalizeObjectiveRequest(args.posture, args.text);
  const expected = args.expectedUpdatedAt.trim();
  if (!requested || !expected || !args.commitmentId.trim() || !args.clerkUserId.trim()) {
    return { outcome: "invalid_input", updatedAt: null };
  }
  const messageSid = args.turn?.messageSid?.trim() ?? "";
  const saved = await supabaseServer.rpc(
    messageSid ? "v2_apply_sms_goal_objective" : "v2_apply_goal_objective",
    {
    p_clerk_user_id: args.clerkUserId.trim(),
    p_commitment_id: args.commitmentId.trim(),
    p_posture: requested.posture,
    p_objective_text: requested.text,
    p_expected_updated_at: expected,
    p_turn_message_sid: messageSid || null,
    p_turn_token: args.turn?.token?.trim() || null,
  });
  if (saved.error) return { outcome: "failed", updatedAt: null };
  const row = (Array.isArray(saved.data) ? saved.data[0] : saved.data) as
    | { outcome?: string; current_updated_at?: string | null }
    | null;
  const outcome = row?.outcome;
  const known: ObjectiveApplyOutcome[] = [
    "applied",
    "replayed",
    "stale",
    "not_found",
    "conflict_deleted",
    "conflict_status",
    "turn_lost",
    "account_deletion_blocked",
    "invalid_input",
    "sms_consent",
    "receipt_missing",
  ];
  if (!outcome || !known.includes(outcome as ObjectiveApplyOutcome)) {
    return { outcome: "failed", updatedAt: null };
  }
  const updatedAt = typeof row?.current_updated_at === "string" ? row.current_updated_at : null;
  if (outcome === "applied") {
    await refreshUnsentTtoDraftsAfterRelationshipChange({ clerkUserId: args.clerkUserId });
  }
  return { outcome: outcome as ObjectiveApplyOutcome, updatedAt };
}

function bindingFromDecision(decision: AcceptedCoachingDecision): {
  goalId: string;
  seenPosture: string | null;
  seenText: string | null;
} | null {
  const raw = decision.objective_binding;
  if (!raw || typeof raw !== "object") return null;
  const goalId = typeof raw.goal_id === "string" ? raw.goal_id.trim() : "";
  if (!goalId) return null;
  const seenPosture = raw.seen_posture == null ? null : String(raw.seen_posture);
  const seenText = raw.seen_text == null ? null : String(raw.seen_text);
  return { goalId, seenPosture, seenText };
}

/**
 * Applies an objective already accepted on this inbound turn.
 * A missing turn token writes nothing. A newer member objective writes nothing.
 * historicalCreateReplay limits recovery to a goal with no recorded purpose.
 * It does not change the placeholder rule used for a new conversation.
 */
export async function applyAcceptedObjectiveUpdate(args: {
  clerkUserId: string;
  decision: AcceptedCoachingDecision;
  turn?: { messageSid: string; token: string | null } | null;
  historicalCreateReplay?: boolean;
}): Promise<ObjectiveApplyOutcome> {
  const change = args.decision.goal_change?.goal_change;
  const requested = normalizeObjectiveRequest(change?.objective_posture, change?.objective_text);
  const binding = bindingFromDecision(args.decision);
  if (!requested || !binding || binding.goalId !== (change?.objective_goal_id ?? "").trim()) {
    return "skipped";
  }
  if (!args.turn?.token?.trim()) return "skipped";
  const loaded = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: binding.goalId,
  });
  if (!loaded.ok) return "failed";
  if (!loaded.commitment?.updated_at) return "not_found";
  const live = readStoredObjective(loaded.commitment);
  const decision = objectiveWriteDecision({
    seenPosture: binding.seenPosture,
    seenText: binding.seenText,
    livePosture: live.objectivePosture,
    liveText: live.overarchingObjective,
    requestedPosture: requested.posture,
    requestedText: requested.text,
  });
  if (decision === "replay") return "replayed";
  if (decision === "refuse") return "stale";
  // A recorded posture, including deferred, is a member decision.
  // Historical recovery may fill only a goal that has none.
  if (args.historicalCreateReplay && live.objectivePosture != null) return "stale";
  const applied = await applyGoalObjective({
    clerkUserId: args.clerkUserId,
    commitmentId: binding.goalId,
    posture: requested.posture,
    text: requested.text,
    expectedUpdatedAt: loaded.commitment.updated_at,
    turn: args.turn,
  });
  return applied.outcome;
}
