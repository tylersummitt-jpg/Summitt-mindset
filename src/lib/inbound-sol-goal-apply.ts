/**
 * Connect an accepted goal-change interpretation to runGoalOperation.
 * Code checks ids, capacity, and versions. It does not interpret English.
 */

import { normalizeIntakeWhitespace } from "@/lib/v2-commitment-intake-validation";
import { V2_COMMITMENT_INTAKE_TITLE_MAX } from "@/lib/v2-commitment-intake-validation";
import {
  loadCommitmentById,
  releaseObsoleteBlockerWindowForRefine,
  type ActiveV2CommitmentRow,
} from "@/lib/v2-commitment";
import {
  readActiveGoals,
  readAllNonDeletedGoals,
  readCoachedGoalCap,
  readGoalForMember,
  runGoalOperation,
  goalOperationRecordAccepted,
  type GoalOperationInput,
} from "@/lib/v2-goal-operations";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import {
  clearPendingResolution,
  getPendingResolutionOrNull,
  isSmsInboundPendingResolutionActionable,
  setPendingResolution,
  type V2PendingResolutionPayload,
  type V2SmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import { decisionCarriesGoalPlan } from "@/lib/goal-plan-contract";
import { supabaseServer } from "@/lib/supabase-server";
import {
  mapGoalPlanExecutionResult,
  SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
  type SolGoalChangeConfirmationAuthorization,
} from "@/lib/sol-goal-change-confirmation-guard";
import type { SolGoalChangeSemanticResult } from "@/lib/sol-goal-change-semantic";
import {
  applyAcceptedObjectiveUpdate,
  normalizeObjectiveRequest,
  type ObjectiveApplyOutcome,
} from "@/lib/v2-goal-objective";
import { refreshUnsentTtoDraftsAfterRelationshipChange } from "@/lib/sol-goal-change-tto-draft-refresh";
import type {
  AcceptedCoachingDecision,
  AcceptedPendingBinding,
} from "@/lib/inbound-sol-accepted-decision";
import { runSolGoalChangePendingConfirmForInbound } from "@/lib/sol-goal-change-pending-confirm";
import { runSolTemporaryOverlayConfirmForInbound } from "@/lib/sol-goal-change-temporary-confirm";
import {
  isSolOwnedReplaceAwaitingCandidatePending,
  runSolGoalChangeAwaitingCandidateForInbound,
} from "@/lib/sol-goal-change-awaiting-candidate";
import {
  isSolOwnedTemporaryAwaitingCandidatePending,
  isSolOwnedTemporaryOverlayPending,
} from "@/lib/sol-goal-change-temporary-pending";

const IMMEDIATE = new Set(["add_coached", "save_without_coaching"]);
const CONFIRMED_LIFECYCLE = new Set([
  "refine",
  "pause",
  "complete",
  "reactivate",
  "delete",
  "saved_replace",
]);

function agreedCadence(value: unknown): "daily" | "non_daily" | null {
  return value === "daily" || value === "non_daily" ? value : null;
}

function titleFor(statement: string): string {
  const normalized = normalizeIntakeWhitespace(statement);
  if (normalized.length <= V2_COMMITMENT_INTAKE_TITLE_MAX) return normalized;
  return normalized.slice(0, V2_COMMITMENT_INTAKE_TITLE_MAX).trim();
}

function unauthorized(statement = ""): SolGoalChangeConfirmationAuthorization {
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    canonical_behavior_statement: statement,
    mutation_result: "unchanged",
  };
}

function asPendingOperation(
  intent: string | null | undefined
): SolGoalChangeConfirmationAuthorization["pending_operation"] {
  switch (intent) {
    case "add_coached":
    case "save_without_coaching":
    case "refine":
    case "pause":
    case "complete":
    case "reactivate":
    case "delete":
    case "replace":
      return intent;
    default:
      return null;
  }
}

function appliedAuth(args: {
  operation: NonNullable<SolGoalChangeConfirmationAuthorization["applied_operation"]>;
  statement: string;
  previous: string | null;
  goalId: string | null;
  previousGoalId: string | null;
}): SolGoalChangeConfirmationAuthorization {
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    goal_change_apply_authorized: true,
    goal_change_confirmation_authorized: false,
    canonical_behavior_statement: args.statement,
    previous_behavior_statement: args.previous,
    previous_commitment_id: args.previousGoalId,
    active_commitment_id: args.goalId,
    pending_cleared: true,
    pending_state: null,
    applied_operation: args.operation,
    pending_operation: null,
    mutation_result: "applied",
  };
}

function pendingAuth(
  statement: string,
  candidate: string | null,
  outgoingGoalRequired = false,
  operation: SolGoalChangeConfirmationAuthorization["pending_operation"] = null,
  result?: "pending" | "needs_choice"
): SolGoalChangeConfirmationAuthorization {
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    goal_change_confirmation_authorized: true,
    canonical_behavior_statement: statement,
    candidate_behavior_statement: candidate,
    pending_state: "awaiting_confirmation",
    pending_operation: operation,
    mutation_result: result ?? (outgoingGoalRequired ? "needs_choice" : "pending"),
    ...(outgoingGoalRequired ? { outgoing_goal_required: true } : {}),
  };
}

function smsSolPayload(
  payload: V2PendingResolutionPayload | null | undefined
): V2SmsPendingResolutionPayload | null {
  if (!payload || payload.source !== "sms_inbound") return null;
  return payload;
}

function sameText(left: string | null | undefined, right: string | null | undefined): boolean {
  return normalizeIntakeWhitespace(left ?? "") === normalizeIntakeWhitespace(right ?? "");
}

function bindingMatches(
  binding: AcceptedPendingBinding | null | undefined,
  host: ActiveV2CommitmentRow,
  payload: V2SmsPendingResolutionPayload
): binding is AcceptedPendingBinding {
  if (!binding) return false;
  if (binding.commitment_id !== host.id) return false;
  if (binding.inbound_message_sid !== (payload.inbound_message_sid ?? "").trim()) return false;
  if (binding.intent !== (payload.sol_goal_intent ?? "")) return false;
  return sameText(binding.candidate, payload.candidate_behavior_statement);
}

type ExecutionObservation = "verified" | "differs" | "unavailable";

/**
 * Current-state reread. It does not decide whether the mutation committed.
 * A failed read is unavailable. A row that does not match is differs.
 */
async function observeCurrent(args: {
  clerkUserId: string;
  goalId: string;
  expectAbsent?: boolean;
  status?: string;
  statement?: string | null;
  cadence?: "daily" | "non_daily" | null;
  title?: string | null;
}): Promise<ExecutionObservation> {
  const read = await readGoalForMember(args.clerkUserId, args.goalId);
  if (!read.ok) return "unavailable";
  if (args.expectAbsent) return read.goal ? "differs" : "verified";
  if (!read.goal || (args.status && read.goal.status !== args.status)) return "differs";
  if (args.statement && !sameText(read.goal.behaviorStatement, args.statement)) return "differs";
  if (args.cadence && read.goal.cadenceKind !== args.cadence) return "differs";
  if (args.title && !sameText(read.goal.title, args.title)) return "differs";
  const row = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: args.goalId,
  });
  if (!row.ok) return "unavailable";
  if (!row.commitment) return "differs";
  if (isSmsInboundPendingResolutionActionable(row.commitment)) return "differs";
  return "verified";
}

function unknownExecution(statement = ""): SolGoalChangeConfirmationAuthorization {
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    canonical_behavior_statement: statement,
    mutation_result: "unknown",
    execution_observation: "unknown",
  };
}

/**
 * Refresh unsent drafts from the live roster after a real commit.
 * A verified replay may recover a refresh the first attempt did not finish.
 * An unchanged receipt and an unverified replay do not. The refresh does not
 * write goal wording.
 */
function shouldReconsiderDrafts(
  status: "applied" | "replayed" | "unchanged",
  observation: ExecutionObservation
): boolean {
  if (status === "applied") return true;
  return status === "replayed" && observation === "verified";
}

async function settleAcceptedOperation(args: {
  clerkUserId: string;
  status: "applied" | "replayed" | "unchanged";
  observation: ExecutionObservation;
  operation: NonNullable<SolGoalChangeConfirmationAuthorization["applied_operation"]>;
  statement: string;
  previous: string | null;
  goalId: string | null;
  previousGoalId: string | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  if (args.status === "unchanged") {
    const verified = args.observation === "verified";
    return {
      ...unauthorized(verified ? args.statement : ""),
      mutation_result: "unchanged",
      execution_observation: args.observation,
      applied_operation: args.operation,
      active_commitment_id: verified ? args.goalId : null,
      previous_behavior_statement: args.previous,
      previous_commitment_id: args.previousGoalId,
    };
  }
  if (shouldReconsiderDrafts(args.status, args.observation)) {
    await refreshDrafts(args.clerkUserId);
  }
  if (args.observation === "verified") {
    return {
      ...appliedAuth({
        operation: args.operation,
        statement: args.statement,
        previous: args.previous,
        goalId: args.goalId,
        previousGoalId: args.previousGoalId,
      }),
      mutation_result: args.status === "replayed" ? "replayed" : "applied",
      execution_observation: "verified",
    };
  }
  return {
    ...unauthorized(""),
    mutation_result: "recorded",
    execution_observation: args.observation,
    applied_operation: args.operation,
    previous_behavior_statement: args.previous,
    previous_commitment_id: args.previousGoalId,
  };
}

export async function capturePendingBinding(args: {
  clerkUserId: string;
  semantic: SolGoalChangeSemanticResult;
}): Promise<AcceptedPendingBinding | null> {
  const hosts = await findActionablePendingHosts(args.clerkUserId, await eligibleGoalIds(args.clerkUserId));
  const goalId = args.semantic.goal_change.goal_id;
  const host = goalId
    ? hosts.find((row) => row.id === goalId) ?? null
    : hosts.length === 1
      ? hosts[0] ?? null
      : null;
  if (!host) return null;
  const payload = getPendingResolutionOrNull(host)?.payload;
  if (!payload || payload.source !== "sms_inbound" || !payload.sol_goal_intent) return null;
  const sid = payload.inbound_message_sid?.trim() ?? "";
  if (!sid || !host.updated_at) return null;
  const semanticCandidate = normalizeIntakeWhitespace(
    args.semantic.goal_change.candidate_behavior_statement ?? ""
  );
  const payloadCandidate = normalizeIntakeWhitespace(payload.candidate_behavior_statement ?? "");
  if (semanticCandidate && semanticCandidate !== payloadCandidate) return null;
  if (
    args.semantic.goal_change.confirms_existing_pending &&
    payload.sol_goal_intent !== args.semantic.goal_change.intent &&
    args.semantic.goal_change.intent !== "none"
  ) {
    return null;
  }
  const pauseId = args.semantic.goal_change.pause_goal_id;
  let outgoingId: string | null = null;
  let outgoingVersion: string | null = null;
  if (pauseId && pauseId === host.id) {
    outgoingId = pauseId;
    outgoingVersion = host.updated_at;
  } else if (pauseId) {
    outgoingId = pauseId;
    if (
      payload.sol_pause_goal_id === pauseId &&
      typeof payload.sol_pause_expected_updated_at === "string" &&
      payload.sol_pause_expected_updated_at.trim()
    ) {
      outgoingVersion = payload.sol_pause_expected_updated_at.trim();
    } else {
      const outgoing = await readGoalForMember(args.clerkUserId, pauseId);
      if (!outgoing.ok) throw new Error("goal_read_failed");
      outgoingVersion = outgoing.goal?.updatedAt ?? null;
    }
  }
  return {
    commitment_id: host.id,
    inbound_message_sid: sid,
    candidate: payloadCandidate || semanticCandidate,
    expected_updated_at: host.updated_at,
    intent: payload.sol_goal_intent,
    outgoing_commitment_id: outgoingId,
    outgoing_expected_updated_at: outgoingVersion,
  };
}

function writerObjectiveOutcome(
  outcome: ObjectiveApplyOutcome
): NonNullable<SolGoalChangeConfirmationAuthorization["objective_outcome"]> {
  if (
    outcome === "applied" ||
    outcome === "replayed" ||
    outcome === "stale" ||
    outcome === "skipped"
  ) {
    return outcome;
  }
  return "unsuccessful";
}

function clarificationAuth(
  semantic: SolGoalChangeSemanticResult
): SolGoalChangeConfirmationAuthorization {
  const summary = semantic.goal_change.member_meaning_summary?.trim() || null;
  return {
    ...unauthorized(),
    mutation_result: "unchanged",
    ...(summary ? { goal_change_clarification_summary: summary } : {}),
  };
}

function unchangedClarification(
  decision: { goal_interpretation?: SolGoalChangeSemanticResult | null }
): SolGoalChangeConfirmationAuthorization {
  const interpreted = decision.goal_interpretation;
  const summary =
    interpreted?.goal_change.needs_clarification === true
      ? interpreted.goal_change.member_meaning_summary?.trim() || ""
      : "";
  if (!summary) return unauthorized();
  return { ...unauthorized(), goal_change_clarification_summary: summary };
}

/**
 * The goal operation uses the version captured before this turn wrote.
 * The objective write happens after that, on the named goal, and does not
 * move the aim onto whichever other goal happens to be active.
 */
async function finishWithObjective(
  args: {
    clerkUserId: string;
    decision: AcceptedCoachingDecision;
    turn?: { messageSid: string; token: string | null } | null;
  },
  auth: SolGoalChangeConfirmationAuthorization
): Promise<SolGoalChangeConfirmationAuthorization> {
  const change = args.decision.goal_change?.goal_change;
  const requested = normalizeObjectiveRequest(change?.objective_posture, change?.objective_text);
  if (!change || !requested) return auth;
  const named = change.objective_goal_id?.trim() || "";
  let decision = args.decision;
  let goalId = named;
  if (!named) {
    const created =
      auth.goal_change_apply_authorized === true &&
      (auth.applied_operation === "create_active" ||
        auth.applied_operation === "create_saved" ||
        auth.applied_operation === "replace")
        ? auth.active_commitment_id?.trim() || ""
        : "";
    if (!created) {
      return {
        ...auth,
        objective_outcome: "skipped",
        objective_goal_id: null,
        objective_posture: requested.posture,
        objective_text: requested.text,
      };
    }
    goalId = created;
    const goalChange = decision.goal_change;
    if (!goalChange) return auth;
    decision = {
      ...decision,
      objective_binding: { goal_id: created, seen_posture: null, seen_text: null },
      goal_change: {
        ...goalChange,
        goal_change: { ...goalChange.goal_change, objective_goal_id: created },
      },
    };
  }
  const outcome = await applyAcceptedObjectiveUpdate({
    clerkUserId: args.clerkUserId,
    decision,
    turn: args.turn,
    historicalCreateReplay: !named && auth.mutation_result === "replayed",
  });
  if (outcome === "failed") throw new Error("objective_write_failed");
  return {
    ...auth,
    objective_outcome: writerObjectiveOutcome(outcome),
    objective_goal_id: goalId || null,
    objective_posture: requested.posture,
    objective_text: requested.text,
  };
}

async function applyStoredGoalPlan(args: {
  clerkUserId: string;
  messageSid: string;
  decision: AcceptedCoachingDecision;
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const stored = args.decision.goal_plan_authorization;
  const state = stored && typeof stored === "object" ? String((stored as { state?: unknown }).state ?? "") : "";
  const planId = stored && typeof stored === "object" ? String((stored as { plan_id?: unknown }).plan_id ?? "") : "";
  if (state === "pending") {
    return {
      ...unauthorized(),
      goal_change_confirmation_authorized: true,
      goal_change_apply_authorized: false,
      pending_state: "awaiting_confirmation",
      pending_operation: "delete",
      mutation_result: "pending",
      goal_plan: { plan_id: planId, outcome: "pending" },
    };
  }
  if (state !== "authorized" || !args.turn?.token || args.decision.revision == null) {
    return {
      ...unauthorized(),
      mutation_result: "unknown",
      goal_plan: { plan_id: planId, outcome: "unknown" },
    };
  }
  const executed = await supabaseServer.rpc("v2_execute_goal_plan", {
    p_clerk_user_id: args.clerkUserId,
    p_message_sid: args.messageSid,
    p_turn_token: args.turn.token,
    p_expected_revision: args.decision.revision,
  });
  if (executed.error || !executed.data || typeof executed.data !== "object") {
    return {
      ...unauthorized(),
      mutation_result: "unknown",
      goal_plan: { plan_id: planId, outcome: "unknown" },
    };
  }
  return mapGoalPlanExecutionResult(executed.data, planId);
}

export async function applyAcceptedGoalChange(args: {
  clerkUserId: string;
  messageSid: string;
  inboundText: string;
  decision: AcceptedCoachingDecision;
  onboardingCompleted: boolean;
  timezone?: string | null;
  plannedInterruptionKnown?: boolean;
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  // A stored plan uses the coordinator. The singular path must not also run it.
  if (decisionCarriesGoalPlan(args.decision)) {
    if (!args.onboardingCompleted) return unauthorized();
    return applyStoredGoalPlan(args);
  }
  const semantic = args.decision.goal_change;
  if (!args.onboardingCompleted) return unauthorized();
  if (!semantic) return unchangedClarification(args.decision);
  const goalAuth = await applyAcceptedGoalOperation(args);
  return finishWithObjective(args, goalAuth);
}

async function applyAcceptedGoalOperation(args: {
  clerkUserId: string;
  messageSid: string;
  inboundText: string;
  decision: AcceptedCoachingDecision;
  onboardingCompleted: boolean;
  timezone?: string | null;
  plannedInterruptionKnown?: boolean;
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const semantic = args.decision.goal_change;
  if (!semantic || !args.onboardingCompleted) return unauthorized();
  if (
    semantic.goal_change.needs_clarification &&
    !semantic.goal_change.goal_id &&
    !semantic.goal_change.confirms_existing_pending &&
    !semantic.goal_change.rejects_existing_pending
  ) {
    const hosts = await findActionablePendingHosts(
      args.clerkUserId,
      await eligibleGoalIds(args.clerkUserId)
    );
    if (hosts.length > 1) {
      return pendingAuth("", null, false, null, "needs_choice");
    }
  }
  const intent = semantic.goal_change.intent;
  if (intent === "none" || intent === "temporary_adjustment" || intent === "possible_saved_replace") {
    if (semantic.goal_change.needs_clarification && intent === "none") {
      return clarificationAuth(semantic);
    }
    return unauthorized();
  }
  if (
    semantic.goal_change.needs_clarification &&
    (semantic.goal_change.confirms_existing_pending ||
      semantic.goal_change.rejects_existing_pending ||
      semantic.goal_change.modifies_existing_pending_candidate)
  ) {
    return clarificationAuth(semantic);
  }

  const active = await readActiveGoals(args.clerkUserId);
  const cap = await readCoachedGoalCap();
  if (!active.ok || !cap.ok) throw new Error("goal_read_failed");
  const activeIds = new Set(active.goals.map((goal) => goal.id));

  const pendingHosts = await findActionablePendingHosts(
    args.clerkUserId,
    await eligibleGoalIds(args.clerkUserId)
  );
  const pendingHost = semantic.goal_change.goal_id
    ? pendingHosts.find((host) => host.id === semantic.goal_change.goal_id) ?? null
    : pendingHosts.length === 1
      ? pendingHosts[0] ?? null
      : null;
  const pendingPayload = pendingHost ? getPendingResolutionOrNull(pendingHost)?.payload : null;
  const touchesPending =
    semantic.goal_change.confirms_existing_pending ||
    semantic.goal_change.rejects_existing_pending ||
    semantic.goal_change.modifies_existing_pending_candidate;
  const binding = args.decision.pending_binding ?? null;
  const solPending =
    pendingHost != null &&
    pendingPayload?.source === "sms_inbound" &&
    Boolean(pendingPayload.sol_goal_intent);
  if (semantic.goal_change.confirms_existing_pending && !semantic.goal_change.rejects_existing_pending) {
    if (
      solPending &&
      pendingHost &&
      pendingPayload?.source === "sms_inbound" &&
      binding &&
      !bindingMatches(binding, pendingHost, pendingPayload)
    ) {
      return pendingAuth(
        pendingHost.behavior_statement,
        pendingPayload.candidate_behavior_statement ?? null,
        false,
        asPendingOperation(pendingPayload.sol_goal_intent)
      );
    }
    if (binding) {
      const boundHost = await loadCommitmentById({
        clerkUserId: args.clerkUserId,
        commitmentId: binding.commitment_id,
      });
      if (!boundHost.ok) throw new Error("goal_read_failed");
      if (!boundHost.commitment) return unauthorized();
      const boundPayload = smsSolPayload(getPendingResolutionOrNull(boundHost.commitment)?.payload);
      const createsGoal =
        boundPayload?.sol_goal_intent === "add_coached" ||
        boundPayload?.sol_goal_intent === "saved_replace";
      if (createsGoal && !agreedCadence(boundPayload?.cadence_kind)) {
        return clarificationAuth(semantic);
      }
      return confirmPending({
        clerkUserId: args.clerkUserId,
        host: boundHost.commitment,
        binding,
        requestId: args.decision.goal_request_id,
        activeIds,
        activeCount: active.goals.length,
        cap: cap.cap,
        turn: args.turn,
      });
    }
    if (solPending && pendingHost) {
      const liveCandidate =
        pendingPayload && "candidate_behavior_statement" in pendingPayload
          ? pendingPayload.candidate_behavior_statement ?? null
          : null;
      return pendingAuth(
        pendingHost.behavior_statement,
        liveCandidate,
        false,
        asPendingOperation(pendingPayload.sol_goal_intent)
      );
    }
  }
  if (semantic.goal_change.rejects_existing_pending && !pendingHost) {
    return { ...unauthorized(), pending_cleared: true };
  }
  if (semantic.goal_change.modifies_existing_pending_candidate && !pendingHost) {
    return unauthorized();
  }
  if (
    pendingHost &&
    pendingPayload?.source === "sms_inbound" &&
    pendingPayload.sol_goal_intent &&
    touchesPending
  ) {
    const matches = bindingMatches(binding, pendingHost, pendingPayload);
    if (semantic.goal_change.rejects_existing_pending) {
      return rejectPending({
        clerkUserId: args.clerkUserId,
        host: pendingHost,
        binding: matches ? binding : null,
      });
    }
    if (semantic.goal_change.modifies_existing_pending_candidate) {
      return modifyPending({
        clerkUserId: args.clerkUserId,
        host: pendingHost,
        payload: pendingPayload,
        binding: matches ? binding : null,
        inboundText: args.inboundText,
        candidate: semantic.goal_change.candidate_behavior_statement?.trim() || "",
        cadence: agreedCadence(semantic.goal_change.cadence),
      });
    }
    return pendingAuth(
      pendingHost.behavior_statement,
      pendingPayload.candidate_behavior_statement ?? null,
      false,
      asPendingOperation(pendingPayload.sol_goal_intent)
    );
  }
  const awaitingCandidate =
    pendingHost != null &&
    (isSolOwnedReplaceAwaitingCandidatePending(pendingHost) ||
      isSolOwnedTemporaryAwaitingCandidatePending(pendingHost));
  if (
    pendingHost &&
    !smsSolPayload(pendingPayload)?.sol_goal_intent &&
    (touchesPending ||
      (awaitingCandidate &&
        (Boolean(semantic.goal_change.candidate_behavior_statement) ||
          semantic.goal_change.rejects_existing_pending)))
  ) {
    const legacy = await continueLegacyPending({
      clerkUserId: args.clerkUserId,
      host: pendingHost,
      inboundText: args.inboundText,
      messageSid: args.messageSid,
      timezone: args.timezone,
      semantic,
      memberTurnToken: args.turn?.token ?? null,
    });
    if (legacy) return legacy;
  }

  const candidate = semantic.goal_change.candidate_behavior_statement?.trim() || "";
  if (candidate && isUnsafeSmsGoalCandidateText(candidate)) return unauthorized();

  if (intent === "add_coached" && candidate && active.goals.length >= cap.cap) {
    if (!agreedCadence(semantic.goal_change.cadence)) return clarificationAuth(semantic);
    const namedPause = semantic.goal_change.pause_goal_id;
    const pauseId = namedPause && activeIds.has(namedPause) ? namedPause : null;
    const hostId = pauseId ?? active.goals[0]?.id;
    if (!hostId) return unauthorized();
    return openPending({
      clerkUserId: args.clerkUserId,
      hostId,
      inboundText: args.inboundText,
      messageSid: args.messageSid,
      intent,
      goalId: null,
      pauseGoalId: pauseId,
      candidate,
      cadence: agreedCadence(semantic.goal_change.cadence),
      outgoingGoalRequired: pauseId == null,
    });
  }

  const namedGoalId = semantic.goal_change.goal_id;
  if (intent === "reactivate" && namedGoalId && active.goals.length >= cap.cap) {
    const goal = await readGoalForMember(args.clerkUserId, namedGoalId);
    if (!goal.ok) throw new Error("goal_read_failed");
    if (goal.goal && goal.goal.status !== "active" && goal.goal.status !== "proposed") {
      const namedPause = semantic.goal_change.pause_goal_id;
      const pauseId =
        namedPause && activeIds.has(namedPause) && namedPause !== namedGoalId ? namedPause : null;
      return openPending({
        clerkUserId: args.clerkUserId,
        hostId: namedGoalId,
        inboundText: args.inboundText,
        messageSid: args.messageSid,
        intent,
        goalId: namedGoalId,
        pauseGoalId: pauseId,
        candidate: goal.goal.behaviorStatement,
        outgoingGoalRequired: pauseId == null,
      });
    }
  }

  if (semantic.goal_change.needs_clarification) return clarificationAuth(semantic);

  if (intent === "add_coached" || intent === "save_without_coaching") {
    if (!candidate) return unauthorized();
    if (!IMMEDIATE.has(intent)) return unauthorized();
    const kind = intent === "add_coached" ? "create_active" : "create_saved";
    const cadence = agreedCadence(semantic.goal_change.cadence);
    if (!cadence) return clarificationAuth(semantic);
    const result = await runGoalOperation({
      kind,
      clerkUserId: args.clerkUserId,
      behaviorStatement: candidate,
      title: titleFor(candidate),
      requestId: args.decision.goal_request_id,
      ...(cadence ? { cadenceKind: cadence } : {}),
    }, args.turn);
    if (!goalOperationRecordAccepted(result)) {
      if (result.status === "failed" || result.status === "invalid_response") return unknownExecution();
      return unauthorized();
    }
    const goalId = result.original.commitmentId;
    const expectedStatus = kind === "create_active" ? "active" : "paused";
    const observation = goalId
      ? await observeCurrent({
          clerkUserId: args.clerkUserId,
          goalId,
          status: expectedStatus,
          statement: candidate,
          cadence,
        })
      : "unavailable";
    return settleAcceptedOperation({
      clerkUserId: args.clerkUserId,
      status: result.status,
      observation,
      operation: kind,
      statement: candidate,
      previous: null,
      goalId,
      previousGoalId: null,
    });
  }

  const goalId = semantic.goal_change.goal_id;
  if (!goalId || !CONFIRMED_LIFECYCLE.has(intent)) return unauthorized();
  const goal = await readGoalForMember(args.clerkUserId, goalId);
  if (!goal.ok) throw new Error("goal_read_failed");
  if (!goal.goal) return unauthorized();
  return openPending({
    clerkUserId: args.clerkUserId,
    hostId: goalId,
    inboundText: args.inboundText,
    messageSid: args.messageSid,
    intent,
    goalId,
    pauseGoalId:
      semantic.goal_change.pause_goal_id && activeIds.has(semantic.goal_change.pause_goal_id)
        ? semantic.goal_change.pause_goal_id
        : null,
    candidate: candidate || goal.goal.behaviorStatement,
    cadence: agreedCadence(semantic.goal_change.cadence),
  });
}

async function eligibleGoalIds(clerkUserId: string): Promise<string[]> {
  const all = await readAllNonDeletedGoals(clerkUserId);
  if (!all.ok) throw new Error("goal_read_failed");
  return all.goals.map((goal) => goal.id);
}

async function findActionablePendingHosts(
  clerkUserId: string,
  goalIds: string[]
): Promise<ActiveV2CommitmentRow[]> {
  const hosts: ActiveV2CommitmentRow[] = [];
  for (const goalId of goalIds) {
    const loaded = await loadCommitmentById({ clerkUserId, commitmentId: goalId });
    if (!loaded.ok) throw new Error("goal_read_failed");
    if (!loaded.commitment) continue;
    const pending = getPendingResolutionOrNull(loaded.commitment);
    if (
      pending?.payload?.source === "sms_inbound" &&
      isSmsInboundPendingResolutionActionable(loaded.commitment)
    ) {
      hosts.push(loaded.commitment);
    }
  }
  return hosts;
}

async function continueLegacyPending(args: {
  clerkUserId: string;
  host: ActiveV2CommitmentRow;
  inboundText: string;
  messageSid: string;
  timezone?: string | null;
  semantic: NonNullable<AcceptedCoachingDecision["goal_change"]>;
  memberTurnToken?: string | null;
}): Promise<SolGoalChangeConfirmationAuthorization | null> {
  const shared = {
    clerkUserId: args.clerkUserId,
    commitment: args.host,
    inboundRaw: args.inboundText,
    messageSid: args.messageSid,
    timezone: args.timezone,
    semanticResult: args.semantic,
  };
  if (
    isSolOwnedReplaceAwaitingCandidatePending(args.host) ||
    isSolOwnedTemporaryAwaitingCandidatePending(args.host)
  ) {
    const hallway = await runSolGoalChangeAwaitingCandidateForInbound(shared);
    return hallway.handled ? hallway.authorization : null;
  }
  if (isSolOwnedTemporaryOverlayPending(args.host)) {
    const confirm = await runSolTemporaryOverlayConfirmForInbound({
      ...shared,
      memberTurnToken: args.memberTurnToken ?? null,
    });
    return confirm.handled ? confirm.authorization : null;
  }
  const confirmed = await runSolGoalChangePendingConfirmForInbound(shared);
  return confirmed.handled ? confirmed.authorization : null;
}

async function openPending(args: {
  clerkUserId: string;
  hostId: string;
  inboundText: string;
  messageSid: string;
  intent: string;
  goalId: string | null;
  pauseGoalId: string | null;
  candidate: string;
  cadence?: "daily" | "non_daily" | null;
  outgoingGoalRequired?: boolean;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const host = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: args.hostId,
  });
  if (!host.ok) throw new Error("goal_read_failed");
  if (!host.commitment) return unauthorized();
  const existing = getPendingResolutionOrNull(host.commitment);
  const existingSms = smsSolPayload(existing?.payload);
  const aboutThisGoal =
    args.goalId === host.commitment.id &&
    (args.intent === "pause" ||
      args.intent === "complete" ||
      args.intent === "refine" ||
      args.intent === "reactivate" ||
      args.intent === "delete");
  if (existing && isSmsInboundPendingResolutionActionable(host.commitment)) {
    const same =
      existingSms?.sol_goal_intent === args.intent &&
      (existingSms?.candidate_behavior_statement ?? "") === args.candidate &&
      (existingSms?.sol_goal_id ?? null) === args.goalId &&
      agreedCadence(existingSms?.cadence_kind) === (args.cadence ?? null);
    if (!same && !aboutThisGoal) {
      return pendingAuth(
        host.commitment.behavior_statement,
        args.candidate || null,
        true,
        args.intent === "add_coached" ||
          args.intent === "refine" ||
          args.intent === "pause" ||
          args.intent === "complete" ||
          args.intent === "reactivate" ||
          args.intent === "delete"
          ? args.intent
          : null
      );
    }
  }
  let pauseExpected: string | null = null;
  if (args.pauseGoalId && args.pauseGoalId !== args.hostId) {
    const outgoing = await readGoalForMember(args.clerkUserId, args.pauseGoalId);
    if (!outgoing.ok) throw new Error("goal_read_failed");
    pauseExpected = outgoing.goal?.updatedAt ?? null;
  }
  const nowMs = Date.now();
  const stagedAt = new Date(nowMs).toISOString();
  await setPendingResolution({
    commitmentId: host.commitment.id,
    kind: "commitment_replace",
    expectedUpdatedAt: host.commitment.updated_at,
    nowMs,
    payload: {
      source: "sms_inbound",
      sms_state: "awaiting_confirmation",
      detected_intent: "sms_change_unspecified",
      raw_user_text: args.inboundText.slice(0, 500),
      inbound_message_sid:
        existingSms?.sol_goal_intent === args.intent
          ? existingSms.inbound_message_sid ?? args.messageSid
          : args.messageSid,
      ai_confidence: null,
      candidate_behavior_statement: args.candidate,
      candidate_new_bar: args.candidate,
      sol_goal_intent: args.intent,
      sol_goal_id: args.goalId,
      sol_pause_goal_id: args.pauseGoalId,
      sol_expected_updated_at: stagedAt,
      sol_pause_expected_updated_at: pauseExpected,
      ...(args.cadence ? { cadence_kind: args.cadence } : {}),
    },
  });
  return pendingAuth(
    host.commitment.behavior_statement,
    args.candidate,
    args.outgoingGoalRequired === true,
    args.intent === "add_coached" ||
      args.intent === "refine" ||
      args.intent === "pause" ||
      args.intent === "complete" ||
      args.intent === "reactivate" ||
      args.intent === "delete"
      ? args.intent
      : null
  );
}

async function rejectPending(args: {
  clerkUserId: string;
  host: ActiveV2CommitmentRow;
  binding: AcceptedPendingBinding | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const liveCandidate =
    smsSolPayload(getPendingResolutionOrNull(args.host)?.payload)?.candidate_behavior_statement ?? null;
  if (!args.binding) return pendingAuth(args.host.behavior_statement, liveCandidate);
  const cleared = await clearPendingResolution(args.host.id, {
    expectedUpdatedAt: args.binding.expected_updated_at,
  });
  if (cleared) {
    return { ...unauthorized(args.host.behavior_statement), pending_cleared: true };
  }
  const again = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: args.host.id,
  });
  if (!again.ok) throw new Error("goal_read_failed");
  if (!again.commitment || !isSmsInboundPendingResolutionActionable(again.commitment)) {
    return { ...unauthorized(args.host.behavior_statement), pending_cleared: true };
  }
  return pendingAuth(args.host.behavior_statement, liveCandidate);
}

async function modifyPending(args: {
  clerkUserId: string;
  host: ActiveV2CommitmentRow;
  payload: V2SmsPendingResolutionPayload;
  binding: AcceptedPendingBinding | null;
  inboundText: string;
  candidate: string;
  cadence?: "daily" | "non_daily" | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const current = args.payload.candidate_behavior_statement ?? null;
  if (!args.binding || !args.candidate || isUnsafeSmsGoalCandidateText(args.candidate)) {
    return pendingAuth(args.host.behavior_statement, current);
  }
  const nowMs = Date.now();
  const stagedAt = new Date(nowMs).toISOString();
  try {
    await setPendingResolution({
      commitmentId: args.host.id,
      kind: "commitment_replace",
      expectedUpdatedAt: args.binding.expected_updated_at,
      nowMs,
      payload: {
        ...args.payload,
        raw_user_text: args.inboundText.slice(0, 500),
        candidate_behavior_statement: args.candidate,
        candidate_new_bar: args.candidate,
        ...(args.cadence ? { cadence_kind: args.cadence } : {}),
        sol_expected_updated_at: stagedAt,
      },
    });
  } catch {
    const again = await loadCommitmentById({
      clerkUserId: args.clerkUserId,
      commitmentId: args.host.id,
    });
    if (!again.ok) throw new Error("goal_read_failed");
    const live = again.commitment ? getPendingResolutionOrNull(again.commitment) : null;
    if (live && sameText(smsSolPayload(live.payload)?.candidate_behavior_statement, args.candidate)) {
      return pendingAuth(args.host.behavior_statement, args.candidate);
    }
    throw new Error("pending_update_failed");
  }
  return pendingAuth(args.host.behavior_statement, args.candidate);
}

async function confirmPending(args: {
  clerkUserId: string;
  host: ActiveV2CommitmentRow;
  binding: AcceptedPendingBinding;
  requestId: string;
  activeIds: Set<string>;
  activeCount: number;
  cap: number;
  turn?: { messageSid: string; token: string | null } | null;
}): Promise<SolGoalChangeConfirmationAuthorization> {
  const pending = getPendingResolutionOrNull(args.host);
  const payload = pending?.payload?.source === "sms_inbound" ? pending.payload : null;
  if (
    payload?.sol_goal_intent &&
    !bindingMatches(args.binding, args.host, payload)
  ) {
    return pendingAuth(
      args.host.behavior_statement,
      payload.candidate_behavior_statement ?? null
    );
  }
  const intent = payload?.sol_goal_intent || args.binding.intent;
  const candidate = payload?.candidate_behavior_statement?.trim() || args.binding.candidate;
  const goalId = payload?.sol_goal_id ?? args.host.id;
  const hostRead = await readGoalForMember(args.clerkUserId, goalId);
  if (!hostRead.ok) throw new Error("goal_read_failed");
  if (!hostRead.goal) return unauthorized(args.host.behavior_statement);
  const beforeStatus = hostRead.goal.status;
  const pauseId =
    args.binding.outgoing_commitment_id && args.activeIds.has(args.binding.outgoing_commitment_id)
      ? args.binding.outgoing_commitment_id
      : null;
  const outgoingVersion = args.binding.outgoing_expected_updated_at;
  const storedCadence = agreedCadence(payload?.cadence_kind);

  let input: GoalOperationInput | null = null;
  if (intent === "add_coached" || intent === "saved_replace") {
    if (!candidate || !pauseId || !outgoingVersion) {
      return pendingAuth(args.host.behavior_statement, candidate || null, true);
    }
    input = {
      kind: "replace_with_new",
      clerkUserId: args.clerkUserId,
      outgoingCommitmentId: pauseId,
      expectedUpdatedAt: outgoingVersion,
      behaviorStatement: candidate,
      title: titleFor(candidate),
      requestId: args.requestId,
      ...(storedCadence ? { cadenceKind: storedCadence } : {}),
    };
  } else if (intent === "refine" && candidate) {
    const refineVersion = await releaseObsoleteBlockerWindowForRefine({
      clerkUserId: args.clerkUserId,
      commitmentId: goalId,
      expectedUpdatedAt: args.binding.expected_updated_at,
    });
    input = {
      kind: "refine",
      clerkUserId: args.clerkUserId,
      commitmentId: goalId,
      expectedUpdatedAt: refineVersion,
      behaviorStatement: candidate,
      requestId: args.requestId,
      confirmationMessageSid: args.binding.inbound_message_sid,
      ...(storedCadence ? { cadenceKind: storedCadence } : {}),
    };
  } else if (intent === "reactivate" && args.activeCount >= args.cap) {
    if (!pauseId || !outgoingVersion) {
      return pendingAuth(args.host.behavior_statement, candidate || hostRead.goal.behaviorStatement, true);
    }
    input = {
      kind: "replace_with_existing",
      clerkUserId: args.clerkUserId,
      outgoingCommitmentId: pauseId,
      expectedUpdatedAt: outgoingVersion,
      incomingCommitmentId: goalId,
      incomingExpectedUpdatedAt: args.binding.expected_updated_at,
      requestId: args.requestId,
    };
  } else if (intent === "pause" || intent === "complete" || intent === "reactivate") {
    input = {
      kind: intent,
      clerkUserId: args.clerkUserId,
      commitmentId: goalId,
      expectedUpdatedAt: args.binding.expected_updated_at,
      requestId: args.requestId,
    };
  } else if (intent === "delete") {
    input = {
      kind: "soft_delete",
      clerkUserId: args.clerkUserId,
      commitmentId: goalId,
      expectedUpdatedAt: args.binding.expected_updated_at,
      requestId: args.requestId,
    };
  }
  if (!input) return pendingAuth(args.host.behavior_statement, candidate || null, false, asPendingOperation(intent));
  const result = await runGoalOperation(input, args.turn);
  if (!goalOperationRecordAccepted(result)) {
    if (result.status === "failed" || result.status === "invalid_response") {
      return unknownExecution();
    }
    return pendingAuth(args.host.behavior_statement, candidate || null, false, asPendingOperation(intent));
  }
  const operation =
    input.kind === "replace_with_new" || input.kind === "replace_with_existing"
      ? "replace"
      : input.kind === "soft_delete"
        ? "delete"
        : input.kind;
  const provedId =
    input.kind === "replace_with_new"
      ? result.original.incomingCommitmentId ?? ""
      : input.kind === "replace_with_existing"
        ? input.incomingCommitmentId
        : goalId;
  const provedStatus =
    operation === "refine"
      ? beforeStatus === "active" || beforeStatus === "paused"
        ? beforeStatus
        : ""
      : operation === "reactivate" || operation === "replace"
        ? "active"
        : operation === "complete"
          ? "completed"
          : "paused";
  const mutated = new Set<string>();
  if ("commitmentId" in input && input.commitmentId) mutated.add(input.commitmentId);
  if (input.kind === "replace_with_new" || input.kind === "replace_with_existing") {
    mutated.add(input.outgoingCommitmentId);
  }
  if (input.kind === "replace_with_existing") mutated.add(input.incomingCommitmentId);
  if (!mutated.has(args.host.id)) {
    const cleared = await clearPendingResolution(args.host.id, {
      expectedUpdatedAt: args.binding.expected_updated_at,
    });
    if (!cleared) throw new Error("pending_clear_failed");
  }
  const statement = candidate || hostRead.goal.behaviorStatement;
  const observation =
    operation === "delete"
      ? await observeCurrent({
          clerkUserId: args.clerkUserId,
          goalId,
          expectAbsent: true,
        })
      : !provedStatus || !provedId
        ? "unavailable"
        : await observeCurrent({
            clerkUserId: args.clerkUserId,
            goalId: provedId,
            status: provedStatus,
            statement:
              operation === "refine" || (operation === "replace" && input.kind === "replace_with_new")
                ? candidate
                : null,
            cadence:
              operation === "refine" || (operation === "replace" && input.kind === "replace_with_new")
                ? storedCadence
                : null,
          });
  return settleAcceptedOperation({
    clerkUserId: args.clerkUserId,
    status: result.status,
    observation,
    operation,
    statement,
    previous: hostRead.goal.behaviorStatement,
    goalId: provedId || null,
    previousGoalId: operation === "replace" ? pauseId : goalId,
  });
}

async function refreshDrafts(clerkUserId: string): Promise<void> {
  try {
    await refreshUnsentTtoDraftsAfterRelationshipChange({ clerkUserId });
  } catch (error) {
    console.warn("[sol-goal-change-tto-draft-refresh] after_goal_operation", error);
  }
}

export function goalChangeFromDecision(
  decision: AcceptedCoachingDecision | null
): SolGoalChangeSemanticResult | null {
  return decision?.goal_change ?? null;
}
