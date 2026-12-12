/**
 * Slice 7C — Sol-owned temporary overlay confirmation, overlay RPC apply,
 * and post-RPC reload proof.
 *
 * Sol owns English via the shared Goal Change semantic interpreter.
 * Code owns state, overlay mutation, and proof.
 * Canonical Current Goal never mutates here.
 *
 * Two clocks:
 * - semantic/turn time (`now`): inbound created_at. Interpretation only.
 * - mutation/proof wall-clock (`mutationClock`, default Date.now): pre-apply
 *   expiry, immediately-before-RPC expiry, overlay-active conflict, and
 *   post-RPC overlay-active proof. Never authorize overlay apply from
 *   stale job.created_at.
 *
 * Sol-down fallback is the same microscopic protocol as saved Goal Change:
 * exact Yes / Y confirm, exact No / N reject. Synonyms require Sol.
 */

import type OpenAI from "openai";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { loadCommitmentById } from "@/lib/v2-commitment";
import { supabaseServer } from "@/lib/supabase-server";
import { readActiveGoals } from "@/lib/v2-goal-operations";
import {
  activateSmsTemporaryOverlay,
  clearStaleAdaptiveContractColumns,
  replaceSmsTemporaryOverlay,
  getEffectiveCoachingAsk,
  isV2AdaptiveOverlayActive,
  persistContractOverlayProposed,
} from "@/lib/v2-adaptive-contract";
import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import { persistTemporaryAuthority } from "@/lib/inbound-sol-accepted-decision";
import {
  clearPendingResolution,
  getPendingResolutionOrNull,
  isSmsInboundPendingResolutionActionable,
  mergeSmsPendingResolutionPayload,
  setPendingResolution,
  type V2SmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import { getDateKeyInTimezone } from "@/lib/timezone";
import { resolveTemporaryOverlayExpiry } from "@/lib/sol-goal-change-temporary-duration";
import {
  buildSolGoalChangeSemanticInput,
  type SolGoalChangeAuthoritativePending,
  type SolGoalChangeSemanticResult,
  type SolGoalChangeSemanticThreadMessage,
} from "@/lib/sol-goal-change-semantic";
import {
  liveOverlayMatchesReplacementSnapshot,
} from "@/lib/sol-goal-change-temporary-replace";
import { runSolGoalChangeSemanticInterpreter } from "@/lib/sol-goal-change-semantic-interpreter";
import { confirmationAuthorizationFromReloadedCommitment } from "@/lib/sol-goal-change-pending-open";
import {
  isExactPendingProtocolNo,
  isExactPendingProtocolYes,
} from "@/lib/sol-goal-change-pending-confirm";
import {
  SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
  type SolGoalChangeConfirmationAuthorization,
} from "@/lib/sol-goal-change-confirmation-guard";
import { refreshUnsentTtoDraftsAfterRelationshipChange } from "@/lib/sol-goal-change-tto-draft-refresh";
import { buildAuthoritativeActiveOverlaySnapshot } from "@/lib/sol-goal-change-temporary-revert";
import {
  applySolTemporaryHallwayMerge,
  canPromoteSolTemporaryConfirmation,
  freezeTemporaryDurationFromSemantic,
  frozenDurationFromExistingPayload,
  isAcceptanceDefaultTemporaryDuration,
  isSolOwnedTemporaryAwaitingConfirmationPending,
  isSolOwnedTemporaryOverlayPending,
  isTemporaryExpiryStillConfirmable,
  normalizeSemanticTemporaryCandidate,
  resolveActiveOverlayReplacementFill,
  resolveSolTemporaryHallwayFrozenDuration,
  runSolTemporaryOverlayHoldingForInbound,
  semanticSuppliesTemporaryDuration,
  temporaryConfirmationAuthorizationFromReloadedCommitment,
} from "@/lib/sol-goal-change-temporary-pending";

export const SOL_TEMPORARY_OVERLAY_CONTRACT_KIND = "temporary_ask" as const;

const RAW_LOG_MAX = 280;

export type SolTemporaryConfirmConsequence =
  | "applied"
  | "rejected"
  | "modified"
  | "ambiguous"
  | "permanent_instead"
  | "permanent_instead_failed"
  | "overlay_conflict"
  | "rpc_failed"
  | "reload_mismatch"
  | "not_applicable";

export type SolTemporaryConfirmMeaning =
  | "confirm"
  | "reject"
  | "modify"
  | "ambiguous"
  | "permanent_instead";

export type SolTemporaryConfirmForensics = {
  interpreter_ok: boolean | null;
  interpreter_error: string | null;
  semantic_confirms: boolean | null;
  semantic_rejects: boolean | null;
  semantic_modifies: boolean | null;
  semantic_intent: string | null;
  qualification_veto: boolean;
  deterministic_yes_fallback: boolean;
  meaning: SolTemporaryConfirmMeaning | null;
  mutation_attempted: boolean;
  rpc_ok: boolean | null;
  rpc_code: string | null;
  reload_proved: boolean | null;
  reload_fail_reason: string | null;
  pending_cleared: boolean | null;
  overlay_expires_at_passed: string | null;
};

export type SolTemporaryConfirmResult = {
  handled: boolean;
  commitment: ActiveV2CommitmentRow;
  authorization: SolGoalChangeConfirmationAuthorization;
  consequence: SolTemporaryConfirmConsequence;
  forensics: SolTemporaryConfirmForensics;
};

function emptyForensics(
  extras: Partial<SolTemporaryConfirmForensics> = {}
): SolTemporaryConfirmForensics {
  return {
    interpreter_ok: null,
    interpreter_error: null,
    semantic_confirms: null,
    semantic_rejects: null,
    semantic_modifies: null,
    semantic_intent: null,
    qualification_veto: false,
    deterministic_yes_fallback: false,
    meaning: null,
    mutation_attempted: false,
    rpc_ok: null,
    rpc_code: null,
    reload_proved: null,
    reload_fail_reason: null,
    pending_cleared: null,
    overlay_expires_at_passed: null,
    ...extras,
  };
}

function normalizeBarKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function overlayExpiryMatches(live: string | null | undefined, expected: string): boolean {
  const a = Date.parse(live ?? "");
  const b = Date.parse(expected);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

function pendingSnapshotFromCommitment(
  commitment: ActiveV2CommitmentRow
): SolGoalChangeAuthoritativePending | null {
  if (!isSmsInboundPendingResolutionActionable(commitment)) return null;
  const pending = getPendingResolutionOrNull(commitment);
  if (!pending) return null;
  const payload = pending.payload;
  if (!payload || payload.source !== "sms_inbound") return null;
  if (pending.kind !== "commitment_tighten") return null;
  const smsState = payload.sms_state ?? "awaiting_candidate";
  return {
    actionable: true,
    kind: pending.kind,
    sms_state:
      smsState === "awaiting_confirmation" || smsState === "awaiting_candidate"
        ? smsState
        : null,
    candidate_behavior_statement:
      payload.candidate_behavior_statement?.trim() ||
      payload.candidate_tightened_bar?.trim() ||
      null,
    source: "sms_inbound",
  };
}

function smsTempPayload(commitment: ActiveV2CommitmentRow): V2SmsPendingResolutionPayload | null {
  const pending = getPendingResolutionOrNull(commitment);
  if (!pending?.payload || pending.payload.source !== "sms_inbound") return null;
  if (pending.kind !== "commitment_tighten") return null;
  if (pending.payload.sol_temporary_overlay !== true) return null;
  return pending.payload;
}

function isReplacementPending(payload: V2SmsPendingResolutionPayload): boolean {
  return payload.replaces_active_temporary_overlay === true;
}

function tempCandidate(payload: V2SmsPendingResolutionPayload): string | null {
  return (
    payload.candidate_behavior_statement?.trim() ||
    payload.candidate_tightened_bar?.trim() ||
    null
  );
}

function neitherAuth(
  commitment: ActiveV2CommitmentRow
): SolGoalChangeConfirmationAuthorization {
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    canonical_behavior_statement: (commitment.behavior_statement ?? "").trim(),
    active_commitment_id: commitment.id,
    pending_cleared: !isSmsInboundPendingResolutionActionable(commitment),
    temporary_adjustment_apply_authorized: false,
    temporary_adjustment_confirmation_authorized: false,
  };
}

function pendingAuthFromLive(
  commitment: ActiveV2CommitmentRow,
  nowMs: number,
  expectedCandidate?: string | null
): SolGoalChangeConfirmationAuthorization {
  return temporaryConfirmationAuthorizationFromReloadedCommitment(
    commitment,
    expectedCandidate,
    nowMs
  );
}

export function durationFieldsDifferFromPayload(
  semantic: SolGoalChangeSemanticResult,
  payload: V2SmsPendingResolutionPayload
): boolean {
  if (!semanticSuppliesTemporaryDuration(semantic)) return false;
  const g = semantic.goal_change;
  return (
    g.temporary_duration_kind !== (payload.temporary_duration_kind ?? "unspecified") ||
    (g.temporary_duration_days ?? null) !== (payload.temporary_duration_days ?? null) ||
    (g.temporary_weekday ?? null) !== (payload.temporary_weekday ?? null) ||
    (g.temporary_end_local_date ?? null) !== (payload.temporary_end_local_date ?? null)
  );
}

function communicatedConfirmationPrompt(payload: V2SmsPendingResolutionPayload): boolean {
  const sent = payload.confirmation_prompt_sent_at?.trim() ?? "";
  if (!sent) return false;
  return Number.isFinite(Date.parse(sent));
}

function existingTemporaryConfirmationContext(payload: V2SmsPendingResolutionPayload): boolean {
  if (communicatedConfirmationPrompt(payload)) return true;
  return Boolean(payload.raw_user_text?.trim() && payload.inbound_message_sid?.trim());
}

export function resolveSolTemporaryConfirmMeaning(args: {
  inboundRaw: string;
  semantic: SolGoalChangeSemanticResult | null;
  interpreterOk: boolean;
  payload: V2SmsPendingResolutionPayload;
  liveCanonical: string;
}): {
  meaning: SolTemporaryConfirmMeaning;
  qualificationVeto: boolean;
  deterministicYesFallback: boolean;
} {
  const inbound = args.inboundRaw.trim();
  const g = args.semantic?.goal_change;
  const semanticConfirm = g?.confirms_existing_pending === true;
  const semanticReject = g?.rejects_existing_pending === true;
  const semanticModifyFlag = g?.modifies_existing_pending_candidate === true;
  const qualificationVeto = false;

  if (!args.interpreterOk) {
    const asked = communicatedConfirmationPrompt(args.payload);
    if (asked && isExactPendingProtocolNo(inbound)) {
      return { meaning: "reject", qualificationVeto: false, deterministicYesFallback: false };
    }
    if (asked && isExactPendingProtocolYes(inbound)) {
      return { meaning: "confirm", qualificationVeto: false, deterministicYesFallback: true };
    }
    return { meaning: "ambiguous", qualificationVeto: false, deterministicYesFallback: false };
  }

  if (semanticReject && !semanticModifyFlag) {
    return { meaning: "reject", qualificationVeto, deterministicYesFallback: false };
  }

  if (g?.intent === "saved_replace") {
    return { meaning: "permanent_instead", qualificationVeto, deterministicYesFallback: false };
  }

  const current = tempCandidate(args.payload);
  let nextCandidate: string | null = null;
  if (g?.candidate_behavior_statement?.trim()) {
    const normalized = normalizeSemanticTemporaryCandidate({
      semanticCandidate: g.candidate_behavior_statement,
      canonicalBehaviorStatement: args.liveCanonical,
    });
    if (normalized.ok) nextCandidate = normalized.candidate;
  }
  const candidateChanged =
    Boolean(nextCandidate) &&
    Boolean(current) &&
    normalizeBarKey(nextCandidate!) !== normalizeBarKey(current!);
  const durationChanged =
    args.semantic != null && durationFieldsDifferFromPayload(args.semantic, args.payload);

  if (semanticModifyFlag || candidateChanged || durationChanged) {
    return { meaning: "modify", qualificationVeto, deterministicYesFallback: false };
  }

  if (semanticConfirm && !semanticReject && !semanticModifyFlag) {
    return { meaning: "confirm", qualificationVeto, deterministicYesFallback: false };
  }

  return { meaning: "ambiguous", qualificationVeto, deterministicYesFallback: false };
}

export function proveTemporaryOverlayApply(args: {
  before: ActiveV2CommitmentRow;
  after: ActiveV2CommitmentRow | null;
  expectedCandidate: string;
  expectedExpiresAt: string;
  canonicalSnapshot: string;
  nowMs: number;
}): { ok: true } | { ok: false; reason: string } {
  if (!args.after) return { ok: false, reason: "reload_missing_active" };
  if (args.after.id !== args.before.id) return { ok: false, reason: "reload_commitment_id_changed" };
  if (args.after.status !== "active") return { ok: false, reason: "reload_not_active" };
  const beforeCanon = (args.before.behavior_statement ?? "").trim();
  const afterCanon = (args.after.behavior_statement ?? "").trim();
  const snap = args.canonicalSnapshot.trim();
  if (afterCanon !== beforeCanon) return { ok: false, reason: "reload_canonical_changed" };
  if (afterCanon !== snap) return { ok: false, reason: "reload_canonical_snapshot_mismatch" };
  if (normalizeBarKey(args.after.adaptive_ask_text ?? "") !== normalizeBarKey(args.expectedCandidate)) {
    return { ok: false, reason: "reload_overlay_text_mismatch" };
  }
  if (!args.after.adaptive_ask_active_from?.trim()) {
    return { ok: false, reason: "reload_overlay_active_from_missing" };
  }
  if (!overlayExpiryMatches(args.after.adaptive_ask_expires_at, args.expectedExpiresAt)) {
    return { ok: false, reason: "reload_overlay_expiry_mismatch" };
  }
  if (isSmsInboundPendingResolutionActionable(args.after)) {
    return { ok: false, reason: "reload_pending_still_active" };
  }
  if (!isV2AdaptiveOverlayActive(args.after, args.nowMs)) {
    return { ok: false, reason: "reload_overlay_not_active" };
  }
  const effective = getEffectiveCoachingAsk(args.after, args.nowMs);
  if (normalizeBarKey(effective) !== normalizeBarKey(args.expectedCandidate)) {
    return { ok: false, reason: "reload_effective_ask_mismatch" };
  }
  return { ok: true };
}

const TEMPORARY_APPLY_BLOCKED_DISPOSITIONS = new Set([
  "conversation",
  "exploration",
  "missing_information",
  "proposal",
  "confirmation",
  "incomplete",
  "withdrawal",
]);

/**
 * A complete temporary adjustment survives a plan posture that does not
 * withhold it. authorized is a clear choice. correction is that choice while
 * the plan posture records a correction. confirmation, proposal, withdrawal,
 * clarification, and rejection do not execute a new temporary change.
 */
function temporaryPostureKeepsAdjustment(
  semantic: { disposition?: string | null; goal_change?: { requires_confirmation?: boolean; rejects_existing_pending?: boolean } }
): boolean {
  const change = semantic.goal_change;
  if (!change || change.requires_confirmation || change.rejects_existing_pending) return false;
  return semantic.disposition === "authorized" || semantic.disposition === "correction";
}

/**
 * A clear temporary choice is ordinary and reversible.
 * OpenAI's structured interpretation supplies the choice.
 * Proposal, exploration, and missing duration stay on the existing pending path.
 */
/** Authorized temporary choice. A live overlay may supply an omitted target or duration. */
export function authorizedTemporaryChoice(
  semantic: SolGoalChangeSemanticResult | null | undefined
): boolean {
  const change = semantic?.goal_change;
  if (!semantic || !change) return false;
  if (change.intent !== "temporary_adjustment") return false;
  if (change.confirms_existing_pending || change.rejects_existing_pending || change.modifies_existing_pending_candidate) {
    return false;
  }
  if (change.reverts_active_temporary_overlay) return false;
  return temporaryPostureKeepsAdjustment(semantic);
}

export function temporaryAdjustmentReadyToApply(
  semantic: SolGoalChangeSemanticResult | null | undefined
): boolean {
  const change = semantic?.goal_change;
  if (!semantic || !change) return false;
  if (change.intent !== "temporary_adjustment") return false;
  if (change.needs_clarification) return false;
  if (change.confirms_existing_pending || change.rejects_existing_pending || change.modifies_existing_pending_candidate) {
    return false;
  }
  if (change.reverts_active_temporary_overlay) return false;
  if (!change.goal_id?.trim() || !change.candidate_behavior_statement?.trim()) return false;
  if (change.temporary_duration_kind === "unspecified") return false;
  if (semantic.disposition && TEMPORARY_APPLY_BLOCKED_DISPOSITIONS.has(semantic.disposition)) return false;
  return temporaryPostureKeepsAdjustment(semantic);
}

export async function applyClearSolTemporaryOverlayForInbound(args: {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow;
  inboundRaw: string;
  messageSid: string;
  memberTurnToken?: string | null;
  timezone?: string | null;
  now?: Date;
  semantic: SolGoalChangeSemanticResult;
}): Promise<{
  applied: boolean;
  replayed: boolean;
  authorization: SolGoalChangeConfirmationAuthorization;
  commitment: ActiveV2CommitmentRow;
  reason: string | null;
}> {
  const now = args.now ?? new Date();
  const nowMs = now.getTime();
  const canonical = (args.commitment.behavior_statement ?? "").trim();
  const notApplied = (commitment: ActiveV2CommitmentRow, reason: string) => ({
    applied: false,
    replayed: false,
    authorization: {
      ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
      canonical_behavior_statement: canonical,
      active_commitment_id: commitment.id,
      mutation_result: "unknown" as const,
    },
    commitment,
    reason,
  });
  if (!authorizedTemporaryChoice(args.semantic)) {
    return notApplied(args.commitment, "not_ready");
  }
  let current = await reloadRequired(args.clerkUserId, args.commitment.id);
  if (!current) return notApplied(args.commitment, "goal_read_failed");
  if (current.status !== "active") return notApplied(current, "goal_not_active");
  const remembered = await rememberedTemporaryReplacement({
    commitmentId: current.id,
    messageSid: args.messageSid,
  });
  const priorInstruction = remembered?.candidate ?? await priorTemporaryCandidate({
    commitmentId: current.id,
    messageSid: args.messageSid,
  });
  const overlay = buildAuthoritativeActiveOverlaySnapshot(current, nowMs, args.timezone);
  if (
    priorInstruction &&
    overlay?.active &&
    normalizeBarKey(overlay.overlay_behavior_statement ?? "") !== normalizeBarKey(priorInstruction) &&
    normalizeBarKey(overlay.overlay_behavior_statement ?? "") !== normalizeBarKey(remembered?.replaced ?? "")
  ) {
    return notApplied(current, "active_overlay");
  }
  if (remembered && overlay?.active && normalizeBarKey(overlay.overlay_behavior_statement ?? "") === normalizeBarKey(remembered.candidate)) {
    const same = matchingActiveOverlay(
      current,
      remembered.candidate,
      remembered.expiresAt,
      nowMs,
      remembered.lastIncluded
    );
    if (same) return same;
  }
  if (
    remembered &&
    overlay?.active &&
    normalizeBarKey(overlay.overlay_behavior_statement ?? "") !== normalizeBarKey(remembered.replaced) &&
    normalizeBarKey(overlay.overlay_behavior_statement ?? "") !== normalizeBarKey(remembered.candidate)
  ) {
    return notApplied(current, "active_overlay");
  }
  let candidate = "";
  let expiresAt = "";
  let lastIncluded: string | null = null;
  let replacedLiveOverlay = false;
  let atomicReplacement = false;
  let replacementRestore: { text: string; activeFrom: string | null; expiresAt: string } | null = null;
  const failAfterReplacement = async (commitment: ActiveV2CommitmentRow, reason: string) => {
    const replacementLanded = normalizeBarKey(commitment.adaptive_ask_text ?? "") === normalizeBarKey(candidate);
    if (replacementRestore && !replacementLanded && commitment.status === "active") {
      await restorePreviousTemporaryOverlay({
        commitmentId: commitment.id,
        clerkUserId: args.clerkUserId,
        previous: replacementRestore,
        expectedUpdatedAt: commitment.updated_at,
        now,
      });
      const restored = await reloadRequired(args.clerkUserId, commitment.id);
      if (restored) return notApplied(restored, reason);
    }
    return notApplied(commitment, reason);
  };
  if (overlay?.active && (!remembered || normalizeBarKey(overlay.overlay_behavior_statement ?? "") === normalizeBarKey(remembered.replaced))) {
    const fill = remembered && normalizeBarKey(overlay.overlay_behavior_statement ?? "") === normalizeBarKey(remembered.replaced)
      ? {
          ok: true as const,
          candidate: remembered.candidate,
          frozen: {
            temporary_expires_at: remembered.expiresAt,
            temporary_last_included_local_date: remembered.lastIncluded,
          },
        }
      : resolveActiveOverlayReplacementFill({
          semantic: args.semantic,
          overlay,
          canonicalBehaviorStatement: canonical,
          timezone: args.timezone ?? null,
          now,
        });
    if (!fill.ok && fill.reason === "replacement_matches_current_overlay") {
      const same = matchingActiveOverlay(
        current,
        overlay.overlay_behavior_statement?.trim() || "",
        overlay.overlay_expires_at?.trim() || "",
        nowMs,
        overlay.overlay_last_included_local_date
      );
      if (same) return same;
    }
    if (!fill.ok) return notApplied(current, fill.reason);
    candidate = fill.candidate;
    expiresAt = fill.frozen.temporary_expires_at ?? "";
    lastIncluded = fill.frozen.temporary_last_included_local_date;
    const alreadyReplaced = matchingActiveOverlay(current, candidate, expiresAt, nowMs, lastIncluded);
    if (alreadyReplaced) return alreadyReplaced;
    const previousOverlay = {
      text: overlay.overlay_behavior_statement?.trim() || "",
      activeFrom: current.adaptive_ask_active_from,
      expiresAt: overlay.overlay_expires_at?.trim() || "",
    };
    const noted = await persistContractOverlayProposed({
      commitmentId: current.id,
      clerkUserId: args.clerkUserId,
      proposalText: candidate,
      dayKey: getDateKeyInTimezone(now, "UTC"),
      messageSid: args.messageSid,
      contractKind: SOL_TEMPORARY_OVERLAY_CONTRACT_KIND,
      idempotencySuffix: `sol_temp_direct:${args.messageSid}`,
      eventOnly: true,
      now,
      eventPayloadExtras: {
        overlay_expires_at: expiresAt,
        overlay_last_included_local_date: lastIncluded,
        replaced_overlay_behavior_statement: overlay.overlay_behavior_statement,
      },
    });
    if (!noted.ok) return notApplied(current, noted.error);
    if (!args.memberTurnToken || !current.updated_at) return notApplied(current, "turn_lost");
    const replacementAuthority = await persistTemporaryAuthority({
      messageSid: args.messageSid,
      turnToken: args.memberTurnToken,
      authority: {
        operation: "replace",
        goal_id: current.id,
        candidate,
        expires_at: expiresAt,
        goal_updated_at: current.updated_at,
      },
    });
    if (!replacementAuthority.ok) return notApplied(current, "turn_lost");
    const replaced = await replaceSmsTemporaryOverlay({
      clerkUserId: args.clerkUserId,
      commitmentId: current.id,
      messageSid: args.messageSid,
      turnToken: args.memberTurnToken,
      expectedUpdatedAt: current.updated_at,
      candidateText: candidate,
      overlayExpiresAt: expiresAt,
      now,
    });
    if (!replaced.ok) return notApplied(current, replaced.result);
    const afterReplace = await reloadRequired(args.clerkUserId, current.id);
    if (!afterReplace) return notApplied(current, "goal_read_failed");
    if (afterReplace.status !== "active") return notApplied(afterReplace, "goal_not_active");
    current = afterReplace;
    replacedLiveOverlay = true;
    atomicReplacement = true;
    replacementRestore = previousOverlay;
  } else if (remembered && !overlay?.active) {
    candidate = remembered.candidate;
    expiresAt = remembered.expiresAt;
    lastIncluded = remembered.lastIncluded;
  } else {
    if (!temporaryAdjustmentReadyToApply(args.semantic)) {
      return notApplied(current, "not_ready");
    }
    const normalized = normalizeSemanticTemporaryCandidate({
      semanticCandidate: args.semantic.goal_change.candidate_behavior_statement,
      canonicalBehaviorStatement: canonical,
    });
    if (!normalized.ok) return notApplied(current, normalized.reason);
    const frozen = freezeTemporaryDurationFromSemantic({
      semantic: args.semantic,
      timezone: args.timezone ?? null,
      now,
    });
    if (
      frozen.resolver_threw ||
      !frozen.frozen.duration_supported ||
      frozen.frozen.duration_clarification_required ||
      !frozen.frozen.temporary_expires_at
    ) {
      return notApplied(current, "duration_not_established");
    }
    candidate = normalized.candidate;
    expiresAt = frozen.frozen.temporary_expires_at;
    lastIncluded = frozen.frozen.temporary_last_included_local_date;
  }
  if (atomicReplacement) {
    const proved = matchingActiveOverlay(current, candidate, expiresAt, nowMs, lastIncluded);
    if (!proved) return notApplied(current, "reload_did_not_prove_overlay");
    return { ...proved, replayed: false };
  }
  if (!args.memberTurnToken || !current.updated_at) return notApplied(current, "turn_lost");
  const activationAuthority = await persistTemporaryAuthority({
    messageSid: args.messageSid,
    turnToken: args.memberTurnToken,
    authority: {
      operation: "activate",
      goal_id: current.id,
      candidate,
      expires_at: expiresAt,
      goal_updated_at: current.updated_at,
    },
  });
  if (!activationAuthority.ok) return notApplied(current, "turn_lost");
  const activatedSms = await activateSmsTemporaryOverlay({
    clerkUserId: args.clerkUserId,
    commitmentId: current.id,
    messageSid: args.messageSid,
    turnToken: args.memberTurnToken,
    expectedUpdatedAt: current.updated_at,
    candidateText: candidate,
    overlayExpiresAt: expiresAt,
    now,
  });
  if (!activatedSms.ok) return notApplied(current, activatedSms.result);
  const provedSms = await reloadRequired(args.clerkUserId, current.id);
  if (!provedSms) return notApplied(current, "goal_read_failed");
  if (!overlayAlreadyMatchesConfirmedTemp({ commitment: provedSms, candidate, expiresAt, nowMs })) {
    return notApplied(provedSms, "reload_did_not_prove_overlay");
  }
  return {
    applied: true,
    replayed: activatedSms.result === "already_applied",
    authorization: buildTemporaryAppliedAuthorization({
      commitment: provedSms,
      candidate,
      expiresAt,
      lastIncludedLocalDate: lastIncluded,
    }),
    commitment: provedSms,
    reason: null,
  };
}

function matchingActiveOverlay(
  commitment: ActiveV2CommitmentRow,
  candidate: string,
  expiresAt: string,
  nowMs: number,
  lastIncludedLocalDate: string | null
) {
  if (!overlayAlreadyMatchesConfirmedTemp({ commitment, candidate, expiresAt, nowMs })) return null;
  return {
    applied: true,
    replayed: true,
    authorization: buildTemporaryAppliedAuthorization({
      commitment,
      candidate,
      expiresAt,
      lastIncludedLocalDate,
    }),
    commitment,
    reason: null,
  };
}

async function reloadRequired(
  clerkUserId: string,
  commitmentId: string
): Promise<ActiveV2CommitmentRow | null> {
  const loaded = await loadCommitmentById({ clerkUserId, commitmentId });
  if (!loaded.ok || !loaded.commitment) return null;
  if (loaded.commitment.clerk_user_id !== clerkUserId) return null;
  return loaded.commitment;
}

async function restorePreviousTemporaryOverlay(args: {
  commitmentId: string;
  clerkUserId: string;
  previous: { text: string; activeFrom: string | null; expiresAt: string };
  expectedUpdatedAt: string | null;
  now: Date;
}): Promise<void> {
  let query = supabaseServer
    .from("v2_commitment")
    .update({
      adaptive_ask_text: args.previous.text,
      adaptive_ask_active_from: args.previous.activeFrom,
      adaptive_ask_expires_at: args.previous.expiresAt,
      adaptive_proposal_text: null,
      adaptive_proposal_created_at: null,
      adaptive_proposal_expires_at: null,
      updated_at: args.now.toISOString(),
    })
    .eq("id", args.commitmentId)
    .eq("clerk_user_id", args.clerkUserId)
    .eq("status", "active")
    .is("adaptive_ask_text", null);
  if (typeof args.expectedUpdatedAt === "string" && args.expectedUpdatedAt.trim()) {
    query = query.eq("updated_at", args.expectedUpdatedAt.trim());
  }
  await query;
}

async function priorTemporaryCandidate(args: {
  commitmentId: string;
  messageSid: string;
}): Promise<string | null> {
  const { data, error } = await supabaseServer
    .from("v2_commitment_event")
    .select("payload_json, idempotency_key")
    .eq("commitment_id", args.commitmentId)
    .eq("event_type", "contract_overlay_proposed")
    .order("occurred_at", { ascending: false })
    .limit(12);
  if (error || !Array.isArray(data)) return null;
  for (const row of data) {
    const payload = row.payload_json;
    const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    const text = typeof record?.proposal_text === "string" ? record.proposal_text.trim() : "";
    const sid = typeof record?.message_sid === "string" ? record.message_sid : "";
    const key = typeof row.idempotency_key === "string" ? row.idempotency_key : "";
    if (text && (sid === args.messageSid || key.endsWith(`sol_temp_direct:${args.messageSid}`))) return text;
  }
  return null;
}

async function rememberedTemporaryReplacement(args: {
  commitmentId: string;
  messageSid: string;
}): Promise<{ candidate: string; expiresAt: string; lastIncluded: string | null; replaced: string } | null> {
  const { data, error } = await supabaseServer
    .from("v2_commitment_event")
    .select("payload_json, idempotency_key")
    .eq("commitment_id", args.commitmentId)
    .eq("event_type", "contract_overlay_proposed")
    .order("occurred_at", { ascending: false })
    .limit(12);
  if (error || !Array.isArray(data)) return null;
  for (const row of data) {
    const payload = row.payload_json;
    const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    const text = typeof record?.proposal_text === "string" ? record.proposal_text.trim() : "";
    const expiresAt = typeof record?.overlay_expires_at === "string" ? record.overlay_expires_at.trim() : "";
    const replaced = typeof record?.replaced_overlay_behavior_statement === "string"
      ? record.replaced_overlay_behavior_statement.trim()
      : "";
    const sid = typeof record?.message_sid === "string" ? record.message_sid : "";
    const key = typeof row.idempotency_key === "string" ? row.idempotency_key : "";
    const lastIncluded = typeof record?.overlay_last_included_local_date === "string"
      ? record.overlay_last_included_local_date
      : null;
    if (!text || !expiresAt || !replaced) continue;
    if (sid === args.messageSid || key.endsWith(`sol_temp_direct:${args.messageSid}`)) {
      return { candidate: text, expiresAt, lastIncluded, replaced };
    }
  }
  return null;
}

async function reservedByThisTemporaryInstruction(args: {
  commitmentId: string;
  messageSid: string;
  candidate: string;
}): Promise<boolean> {
  const { data, error } = await supabaseServer
    .from("v2_commitment_event")
    .select("payload_json, idempotency_key")
    .eq("commitment_id", args.commitmentId)
    .eq("event_type", "contract_overlay_proposed")
    .order("occurred_at", { ascending: false })
    .limit(12);
  if (error || !Array.isArray(data)) return false;
  return data.some((row) => {
    const payload = row.payload_json;
    const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    const text = typeof record?.proposal_text === "string" ? record.proposal_text.trim() : "";
    const sid = typeof record?.message_sid === "string" ? record.message_sid : "";
    const key = typeof row.idempotency_key === "string" ? row.idempotency_key : "";
    return text === args.candidate && (sid === args.messageSid || key.endsWith(`sol_temp_direct:${args.messageSid}`));
  });
}

async function reloadById(
  clerkUserId: string,
  commitment: ActiveV2CommitmentRow
): Promise<ActiveV2CommitmentRow> {
  const loaded = await loadCommitmentById({ clerkUserId, commitmentId: commitment.id });
  return loaded.ok && loaded.commitment ? loaded.commitment : commitment;
}

export function buildTemporaryAppliedAuthorization(args: {
  commitment: ActiveV2CommitmentRow;
  candidate: string;
  expiresAt: string;
  lastIncludedLocalDate: string | null;
  replacesActiveTemporaryOverlay?: boolean;
}): SolGoalChangeConfirmationAuthorization {
  const canonical = (args.commitment.behavior_statement ?? "").trim();
  return {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    goal_change_confirmation_authorized: false,
    goal_change_apply_authorized: false,
    temporary_adjustment_confirmation_authorized: false,
    temporary_adjustment_apply_authorized: true,
    candidate_behavior_statement: args.candidate,
    temporary_candidate_behavior_statement: args.candidate,
    canonical_behavior_statement: canonical,
    pending_state: null,
    previous_behavior_statement: null,
    previous_commitment_id: null,
    active_commitment_id: args.commitment.id,
    pending_cleared: true,
    temporary_expires_at: args.expiresAt,
    temporary_last_included_local_date: args.lastIncludedLocalDate,
    ...(args.replacesActiveTemporaryOverlay === true
      ? { replaces_active_temporary_overlay: true }
      : {}),
  };
}

function overlayAlreadyMatchesConfirmedTemp(args: {
  commitment: ActiveV2CommitmentRow;
  candidate: string;
  expiresAt: string;
  nowMs: number;
}): boolean {
  if (!isV2AdaptiveOverlayActive(args.commitment, args.nowMs)) return false;
  if (normalizeBarKey(args.commitment.adaptive_ask_text ?? "") !== normalizeBarKey(args.candidate)) {
    return false;
  }
  return overlayExpiryMatches(args.commitment.adaptive_ask_expires_at, args.expiresAt);
}

function replacementAlreadyMatchesConfirmed(args: {
  expectedCommitmentId: string;
  commitment: ActiveV2CommitmentRow;
  candidate: string;
  expiresAt: string;
  canonicalSnapshot: string;
  nowMs: number;
}): boolean {
  if (args.commitment.id !== args.expectedCommitmentId) return false;
  if (args.commitment.status !== "active") return false;
  if ((args.commitment.behavior_statement ?? "").trim() !== args.canonicalSnapshot.trim()) {
    return false;
  }
  if (
    !overlayAlreadyMatchesConfirmedTemp({
      commitment: args.commitment,
      candidate: args.candidate,
      expiresAt: args.expiresAt,
      nowMs: args.nowMs,
    })
  ) {
    return false;
  }
  return (
    normalizeBarKey(getEffectiveCoachingAsk(args.commitment, args.nowMs)) ===
    normalizeBarKey(args.candidate)
  );
}

function conflictingActiveOverlay(args: {
  commitment: ActiveV2CommitmentRow;
  candidate: string;
  expiresAt: string;
  nowMs: number;
}): boolean {
  if (!isV2AdaptiveOverlayActive(args.commitment, args.nowMs)) return false;
  return !overlayAlreadyMatchesConfirmedTemp(args);
}

function acceptanceDefaultOverlayExpiry(
  nowMs: number,
  timezone: string | null | undefined
): string | null {
  const resolved = resolveTemporaryOverlayExpiry({
    temporary_duration_kind: "days",
    temporary_duration_days: 7,
    temporary_weekday: null,
    temporary_end_local_date: null,
    timezone: timezone ?? null,
    now: new Date(nowMs),
  });
  return resolved.supported ? resolved.expires_at_utc : null;
}

function preApplyTempOverlayReady(args: {
  commitment: ActiveV2CommitmentRow;
  payload: V2SmsPendingResolutionPayload;
  nowMs: number;
  inboundSid: string;
  timezone?: string | null;
}): { ok: true; candidate: string; expiresAt: string } | { ok: false; reason: string } {
  if (args.commitment.status !== "active") return { ok: false, reason: "commitment_not_active" };
  if (!isSolOwnedTemporaryAwaitingConfirmationPending(args.commitment)) {
    return { ok: false, reason: "pending_not_temp_awaiting_confirmation" };
  }
  const candidate = tempCandidate(args.payload);
  if (!candidate) return { ok: false, reason: "candidate_missing" };
  let expiresAt = args.payload.temporary_expires_at?.trim() || "";
  if (
    !expiresAt &&
    args.payload.temporary_duration_kind === "days" &&
    args.payload.temporary_duration_days === 7 &&
    args.payload.sms_state === "awaiting_confirmation"
  ) {
    expiresAt = acceptanceDefaultOverlayExpiry(args.nowMs, args.timezone) ?? "";
  }
  if (!expiresAt) return { ok: false, reason: "expiry_missing" };
  if (!isTemporaryExpiryStillConfirmable(expiresAt, args.nowMs)) {
    return { ok: false, reason: "expiry_not_future" };
  }
  const liveCanonical = (args.commitment.behavior_statement ?? "").trim();
  const snapshot = (args.payload.canonical_behavior_snapshot ?? "").trim();
  if (!snapshot || snapshot !== liveCanonical) {
    return { ok: false, reason: "canonical_snapshot_mismatch" };
  }
  if (!canPromoteSolTemporaryConfirmation({
    candidate,
    expiresAt,
    canonicalSnapshot: snapshot,
    liveCanonical,
    nowMs: args.nowMs,
  })) {
    return { ok: false, reason: "not_promotable" };
  }
  if (isReplacementPending(args.payload)) {
    return { ok: true, candidate, expiresAt };
  }
  if (conflictingActiveOverlay({
    commitment: args.commitment,
    candidate,
    expiresAt,
    nowMs: args.nowMs,
  })) {
    return { ok: false, reason: "active_overlay_conflict" };
  }
  if (!args.inboundSid.trim()) return { ok: false, reason: "inbound_sid_missing" };
  return { ok: true, candidate, expiresAt };
}

/**
 * Reload the goal this confirmation was bound to.
 * A failed read throws so the inbound job retries.
 * A successful read that no longer lists this goal throws rather than
 * substituting whichever other goal is active.
 */
async function reloadBoundTemporaryGoal(
  clerkUserId: string,
  bound: ActiveV2CommitmentRow
): Promise<ActiveV2CommitmentRow> {
  const active = await readActiveGoals(clerkUserId);
  if (!active.ok) throw new Error(`active_goals_${active.error}`);
  const loaded = await loadCommitmentById({
    clerkUserId,
    commitmentId: bound.id,
  });
  if (!loaded.ok) throw new Error("goal_read_failed");
  const row = loaded.commitment;
  const listed = active.goals.some((goal) => goal.id === bound.id);
  if (
    !row ||
    row.id !== bound.id ||
    row.clerk_user_id !== clerkUserId ||
    row.status !== "active" ||
    !listed
  ) {
    throw new Error("authorized_goal_not_active");
  }
  return row;
}

async function clearPendingKeepCurrent(args: {
  commitment: ActiveV2CommitmentRow;
  reasonCode: string;
}): Promise<ActiveV2CommitmentRow> {
  await clearPendingResolution(args.commitment.id, {
    expectedUpdatedAt: args.commitment.updated_at,
  });
  await recomputeV2CoachingMemory(args.commitment.id, { reasonCode: args.reasonCode });
  return reloadBoundTemporaryGoal(args.commitment.clerk_user_id, args.commitment);
}

async function restageTemporaryPending(args: {
  commitment: ActiveV2CommitmentRow;
  nextCandidate: string | null;
  frozen: ReturnType<typeof frozenDurationFromExistingPayload>;
  inboundRaw: string;
  messageSid: string;
  nowMs: number;
}): Promise<ActiveV2CommitmentRow> {
  const liveCanonical = (args.commitment.behavior_statement ?? "").trim();
  const merged = await mergeSmsPendingResolutionPayload({
    commitmentId: args.commitment.id,
    merge: (prev) =>
      applySolTemporaryHallwayMerge({
        prev,
        nextCandidate: args.nextCandidate,
        frozen: args.frozen,
        inboundRaw: args.inboundRaw.slice(0, RAW_LOG_MAX),
        messageSid: args.messageSid,
        liveCanonical,
        nowMs: args.nowMs,
      }),
  });
  if (merged.ok) {
    await recomputeV2CoachingMemory(args.commitment.id, {
      reasonCode: "sol_temporary_overlay_confirm_restage",
    });
  }
  return reloadBoundTemporaryGoal(args.commitment.clerk_user_id, args.commitment);
}

async function convertTempPendingToSavedReplace(args: {
  commitment: ActiveV2CommitmentRow;
  candidate: string;
  inboundRaw: string;
  messageSid: string;
}): Promise<ActiveV2CommitmentRow> {
  const payload: V2SmsPendingResolutionPayload = {
    source: "sms_inbound",
    sms_state: "awaiting_confirmation",
    detected_intent: "sms_replace_request",
    raw_user_text: args.inboundRaw.slice(0, RAW_LOG_MAX),
    inbound_message_sid: args.messageSid,
    ai_confidence: null,
    candidate_behavior_statement: args.candidate,
    candidate_new_bar: args.candidate,
    candidate_tightened_bar: null,
    confirmation_prompt_sent_at: new Date().toISOString(),
  };
  await setPendingResolution({
    commitmentId: args.commitment.id,
    kind: "commitment_replace",
    payload,
    expectedUpdatedAt: args.commitment.updated_at,
  });
  await recomputeV2CoachingMemory(args.commitment.id, {
    reasonCode: "sol_temporary_overlay_convert_saved_replace",
  });
  return reloadBoundTemporaryGoal(args.commitment.clerk_user_id, args.commitment);
}

export async function runSolTemporaryOverlayConfirmForInbound(args: {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow;
  inboundRaw: string;
  messageSid: string;
  timezone?: string | null;
  /** Semantic/turn time (inbound created_at). Not mutation authorization. */
  now?: Date;
  /** Wall-clock for apply/proof. Defaults to Date.now. Tests inject a sequence. */
  mutationClock?: () => number;
  recentExactThread?: SolGoalChangeSemanticThreadMessage[] | null;
  client?: OpenAI | null;
  /** Already accepted interpretation. Skips another interpreter call. */
  semanticResult?: SolGoalChangeSemanticResult | null;
  /** Owned SMS turn. Required before an overlay write. */
  memberTurnToken?: string | null;
}): Promise<SolTemporaryConfirmResult> {
  const inbound = args.inboundRaw.trim();
  const now = args.now ?? new Date();
  const nowMs = now.getTime();
  const mutationClock = args.mutationClock ?? Date.now;
  const liveStart = await reloadBoundTemporaryGoal(args.clerkUserId, args.commitment);

  if (!isSolOwnedTemporaryOverlayPending(liveStart)) {
    return {
      handled: false,
      commitment: liveStart,
      authorization: neitherAuth(liveStart),
      consequence: "not_applicable",
      forensics: emptyForensics(),
    };
  }

  const handledBase = { handled: true as const };

  if (!isSolOwnedTemporaryAwaitingConfirmationPending(liveStart)) {
    return {
      ...handledBase,
      commitment: liveStart,
      authorization: pendingAuthFromLive(liveStart, nowMs),
      consequence: "ambiguous",
      forensics: emptyForensics({ reload_fail_reason: "not_awaiting_confirmation" }),
    };
  }

  const startPayload = smsTempPayload(liveStart);
  if (!startPayload) {
    return {
      ...handledBase,
      commitment: liveStart,
      authorization: neitherAuth(liveStart),
      consequence: "ambiguous",
      forensics: emptyForensics({ reload_fail_reason: "payload_missing" }),
    };
  }

  const liveCanonical = (liveStart.behavior_statement ?? "").trim();
  const acceptanceDefault =
    isAcceptanceDefaultTemporaryDuration(startPayload) &&
    Boolean(tempCandidate(startPayload)) &&
    (startPayload.canonical_behavior_snapshot ?? "").trim() === liveCanonical;
  const startPromote =
    acceptanceDefault ||
    canPromoteSolTemporaryConfirmation({
      candidate: tempCandidate(startPayload),
      expiresAt: startPayload.temporary_expires_at,
      canonicalSnapshot: startPayload.canonical_behavior_snapshot,
      liveCanonical,
      nowMs,
    });
  if (!startPromote) {
    const held = await runSolTemporaryOverlayHoldingForInbound({
      commitment: liveStart,
      nowMs,
    });
    return {
      ...handledBase,
      commitment: held.commitment,
      authorization: held.authorization,
      consequence: "ambiguous",
      forensics: emptyForensics({
        reload_proved: false,
        reload_fail_reason: "not_promotable_demoted_or_stayed",
      }),
    };
  }

  const semanticInput = buildSolGoalChangeSemanticInput({
    canonicalSavedBehaviorStatement: liveStart.behavior_statement ?? "",
    effectiveCoachingAsk: getEffectiveCoachingAsk(liveStart, nowMs),
    authoritativePending: pendingSnapshotFromCommitment(liveStart),
    latestInboundText: inbound,
    recentExactThread: args.recentExactThread,
    plannedInterruptionKnown: false,
    timezone: args.timezone,
  });

  let semantic: SolGoalChangeSemanticResult | null = args.semanticResult ?? null;
  let interpreterOk = args.semanticResult != null;
  let interpreterError: string | null = null;
  try {
    const interpreted = args.semanticResult
      ? { ok: true as const, result: args.semanticResult, error: null }
      : await runSolGoalChangeSemanticInterpreter({
          input: semanticInput,
          client: args.client,
        });
    interpreterOk = interpreted.ok;
    if (interpreted.ok) {
      semantic = interpreted.result;
    } else {
      interpreterError = interpreted.error;
    }
  } catch (e) {
    interpreterOk = false;
    interpreterError = e instanceof Error ? e.message : "interpreter_threw";
  }

  const resolved = resolveSolTemporaryConfirmMeaning({
    inboundRaw: inbound,
    semantic,
    interpreterOk,
    payload: startPayload,
    liveCanonical: (liveStart.behavior_statement ?? "").trim(),
  });

  const baseForensics = emptyForensics({
    interpreter_ok: interpreterOk,
    interpreter_error: interpreterError,
    semantic_confirms: semantic?.goal_change.confirms_existing_pending ?? null,
    semantic_rejects: semantic?.goal_change.rejects_existing_pending ?? null,
    semantic_modifies: semantic?.goal_change.modifies_existing_pending_candidate ?? null,
    semantic_intent: semantic?.goal_change.intent ?? null,
    qualification_veto: resolved.qualificationVeto,
    deterministic_yes_fallback: resolved.deterministicYesFallback,
    meaning: resolved.meaning,
  });

  if (
    !existingTemporaryConfirmationContext(startPayload) &&
    (resolved.meaning === "confirm" ||
      resolved.meaning === "reject" ||
      resolved.meaning === "modify" ||
      resolved.meaning === "permanent_instead")
  ) {
    return {
      ...handledBase,
      commitment: liveStart,
      authorization: pendingAuthFromLive(liveStart, nowMs),
      consequence: "ambiguous",
      forensics: {
        ...baseForensics,
        reload_fail_reason: "confirmation_not_communicated",
      },
    };
  }

  if (resolved.meaning === "reject") {
    try {
      const cleared = await clearPendingKeepCurrent({
        commitment: liveStart,
        reasonCode: "sol_temporary_overlay_rejected",
      });
      const provedCleared = !isSmsInboundPendingResolutionActionable(cleared);
      return {
        ...handledBase,
        commitment: cleared,
        authorization: {
          ...neitherAuth(cleared),
          pending_cleared: provedCleared,
          temporary_candidate_behavior_statement: tempCandidate(startPayload),
        },
        consequence: provedCleared ? "rejected" : "reload_mismatch",
        forensics: {
          ...baseForensics,
          pending_cleared: provedCleared,
          reload_proved: provedCleared,
          reload_fail_reason: provedCleared ? null : "reject_pending_still_active",
        },
      };
    } catch {
      return {
        ...handledBase,
        commitment: liveStart,
        authorization: pendingAuthFromLive(liveStart, nowMs),
        consequence: "ambiguous",
        forensics: baseForensics,
      };
    }
  }

  if (resolved.meaning === "permanent_instead") {
    let candidate = tempCandidate(startPayload);
    if (semantic?.goal_change.candidate_behavior_statement?.trim()) {
      const normalized = normalizeSemanticTemporaryCandidate({
        semanticCandidate: semantic.goal_change.candidate_behavior_statement,
        canonicalBehaviorStatement: liveStart.behavior_statement ?? "",
      });
      if (normalized.ok) candidate = normalized.candidate;
    }
    if (!candidate) {
      return {
        ...handledBase,
        commitment: liveStart,
        authorization: pendingAuthFromLive(liveStart, nowMs),
        consequence: "permanent_instead_failed",
        forensics: {
          ...baseForensics,
          reload_fail_reason: "permanent_instead_candidate_missing",
        },
      };
    }
    try {
      const converted = await convertTempPendingToSavedReplace({
        commitment: liveStart,
        candidate,
        inboundRaw: inbound,
        messageSid: args.messageSid,
      });
      const auth = confirmationAuthorizationFromReloadedCommitment(converted, candidate);
      if (auth.goal_change_confirmation_authorized !== true) {
        return {
          ...handledBase,
          commitment: converted,
          authorization: pendingAuthFromLive(liveStart, nowMs),
          consequence: "permanent_instead_failed",
          forensics: {
            ...baseForensics,
            reload_proved: false,
            reload_fail_reason: "permanent_instead_reload_not_saved_confirmable",
          },
        };
      }
      return {
        ...handledBase,
        commitment: converted,
        authorization: auth,
        consequence: "permanent_instead",
        forensics: { ...baseForensics, reload_proved: true },
      };
    } catch {
      return {
        ...handledBase,
        commitment: liveStart,
        authorization: pendingAuthFromLive(liveStart, nowMs),
        consequence: "permanent_instead_failed",
        forensics: {
          ...baseForensics,
          reload_fail_reason: "permanent_instead_write_failed",
        },
      };
    }
  }

  if (resolved.meaning === "modify") {
    if (!interpreterOk || !semantic) {
      return {
        ...handledBase,
        commitment: liveStart,
        authorization: pendingAuthFromLive(liveStart, nowMs),
        consequence: "ambiguous",
        forensics: baseForensics,
      };
    }
    const current = tempCandidate(startPayload);
    let nextCandidate = current;
    if (semantic.goal_change.candidate_behavior_statement?.trim()) {
      const normalized = normalizeSemanticTemporaryCandidate({
        semanticCandidate: semantic.goal_change.candidate_behavior_statement,
        canonicalBehaviorStatement: liveStart.behavior_statement ?? "",
      });
      if (normalized.ok) nextCandidate = normalized.candidate;
    }
    const durationChanged = durationFieldsDifferFromPayload(semantic, startPayload);
    let frozen = frozenDurationFromExistingPayload(startPayload, nowMs);
    if (durationChanged) {
      const freezeResult = freezeTemporaryDurationFromSemantic({
        semantic,
        timezone: args.timezone ?? null,
        now,
      });
      if (freezeResult.resolver_threw) {
        return {
          ...handledBase,
          commitment: liveStart,
          authorization: pendingAuthFromLive(liveStart, nowMs),
          consequence: "ambiguous",
          forensics: {
            ...baseForensics,
            reload_fail_reason: "temporary_duration_resolver_threw",
          },
        };
      }
      frozen = freezeResult.frozen;
    } else {
      frozen = resolveSolTemporaryHallwayFrozenDuration({
        prev: startPayload,
        semantic,
        timezone: args.timezone ?? null,
        now,
      }).frozen;
    }
    const restaged = await restageTemporaryPending({
      commitment: liveStart,
      nextCandidate,
      frozen,
      inboundRaw: inbound,
      messageSid: args.messageSid,
      nowMs,
    });
    return {
      ...handledBase,
      commitment: restaged,
      authorization: pendingAuthFromLive(restaged, nowMs, nextCandidate),
      consequence: "modified",
      forensics: baseForensics,
    };
  }

  if (resolved.meaning !== "confirm") {
    return {
      ...handledBase,
      commitment: liveStart,
      authorization: pendingAuthFromLive(liveStart, nowMs),
      consequence: "ambiguous",
      forensics: baseForensics,
    };
  }

  return applyConfirmedTemporaryOverlay({
    clerkUserId: args.clerkUserId,
    liveStart,
    startPayload,
    inboundSid: args.messageSid,
    memberTurnToken: args.memberTurnToken ?? null,
    mutationClock,
    baseForensics,
    timezone: args.timezone,
  });
}

async function applyConfirmedTemporaryOverlayReplacement(args: {
  clerkUserId: string;
  liveStart: ActiveV2CommitmentRow;
  startPayload: V2SmsPendingResolutionPayload;
  inboundSid: string;
  memberTurnToken?: string | null;
  mutationClock: () => number;
  baseForensics: SolTemporaryConfirmForensics;
  timezone?: string | null;
}): Promise<SolTemporaryConfirmResult> {
  const handledBase = { handled: true as const };
  const mutationClock = args.mutationClock;
  const liveBefore = await reloadBoundTemporaryGoal(args.clerkUserId, args.liveStart);
  const payload = smsTempPayload(liveBefore) ?? args.startPayload;
  const lastIncluded = payload.temporary_last_included_local_date ?? null;
  const mutationNowMs = mutationClock();

  const ready = preApplyTempOverlayReady({
    commitment: liveBefore,
    payload,
    nowMs: mutationNowMs,
    inboundSid: args.inboundSid,
    timezone: args.timezone,
  });
  if (!ready.ok) {
    if (ready.reason === "expiry_not_future" || ready.reason === "canonical_snapshot_mismatch") {
      try {
        const cleared = await clearPendingKeepCurrent({
          commitment: liveBefore,
          reasonCode: "sol_temporary_overlay_replace_fail_closed",
        });
        return {
          ...handledBase,
          commitment: cleared,
          authorization: neitherAuth(cleared),
          consequence: "ambiguous",
          forensics: {
            ...args.baseForensics,
            reload_proved: false,
            reload_fail_reason: ready.reason,
            pending_cleared: !isSmsInboundPendingResolutionActionable(cleared),
          },
        };
      } catch {
        return {
          ...handledBase,
          commitment: liveBefore,
          authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
          consequence: "ambiguous",
          forensics: {
            ...args.baseForensics,
            reload_fail_reason: ready.reason,
          },
        };
      }
    }
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
      consequence: "ambiguous",
      forensics: {
        ...args.baseForensics,
        reload_proved: false,
        reload_fail_reason: ready.reason,
      },
    };
  }

  const { candidate, expiresAt } = ready;
  const snapshot = (payload.canonical_behavior_snapshot ?? liveBefore.behavior_statement ?? "").trim();
  const expectedOverlayText = (payload.replaced_overlay_behavior_statement ?? "").trim();
  const expectedOverlayExpiresAt = (payload.replaced_overlay_expires_at ?? "").trim();
  if (
    replacementAlreadyMatchesConfirmed({
      expectedCommitmentId: args.liveStart.id,
      commitment: liveBefore,
      candidate,
      expiresAt,
      canonicalSnapshot: snapshot,
      nowMs: mutationNowMs,
    })
  ) {
    return finishProvenOverlay({
      clerkUserId: args.clerkUserId,
      before: liveBefore,
      candidate,
      expiresAt,
      lastIncluded,
      snapshot,
      mutationClock,
      baseForensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: true,
        rpc_code: "already_applied_state",
        overlay_expires_at_passed: expiresAt,
      },
      skipRpc: true,
      replacesActiveTemporaryOverlay: true,
    });
  }

  const snapshotMatch = liveOverlayMatchesReplacementSnapshot({
    commitment: liveBefore,
    expectedCanonical: snapshot,
    expectedOverlayText,
    expectedOverlayExpiresAt,
    nowMs: mutationNowMs,
  });
  if (!snapshotMatch.ok) {
    try {
      const cleared = await clearPendingKeepCurrent({
        commitment: liveBefore,
        reasonCode: "sol_temporary_overlay_replace_fail_closed",
      });
      return {
        ...handledBase,
        commitment: cleared,
        authorization: neitherAuth(cleared),
        consequence: "ambiguous",
        forensics: {
          ...args.baseForensics,
          reload_proved: false,
          reload_fail_reason: snapshotMatch.reason,
          pending_cleared: !isSmsInboundPendingResolutionActionable(cleared),
        },
      };
    } catch {
      return {
        ...handledBase,
        commitment: liveBefore,
        authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
        consequence: "ambiguous",
        forensics: {
          ...args.baseForensics,
          reload_fail_reason: snapshotMatch.reason,
        },
      };
    }
  }

  if (!args.memberTurnToken?.trim() || !liveBefore.updated_at) {
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: false,
        rpc_code: "turn_lost",
        overlay_expires_at_passed: expiresAt,
      },
    };
  }
  const replacementAuthority = await persistTemporaryAuthority({
    messageSid: args.inboundSid,
    turnToken: args.memberTurnToken,
    authority: {
      operation: "replace",
      goal_id: liveBefore.id,
      candidate,
      expires_at: expiresAt,
      goal_updated_at: liveBefore.updated_at,
    },
  });
  if (!replacementAuthority.ok) {
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: false,
        rpc_code: "turn_lost",
        overlay_expires_at_passed: expiresAt,
      },
    };
  }
  const replaced = await replaceSmsTemporaryOverlay({
    clerkUserId: args.clerkUserId,
    commitmentId: liveBefore.id,
    messageSid: args.inboundSid,
    turnToken: args.memberTurnToken,
    expectedUpdatedAt: liveBefore.updated_at,
    candidateText: candidate,
    overlayExpiresAt: expiresAt,
    now: new Date(mutationNowMs),
  });
  if (!replaced.ok) {
    const afterFail = await reloadBoundTemporaryGoal(args.clerkUserId, liveBefore);
    if (
      replacementAlreadyMatchesConfirmed({
        expectedCommitmentId: args.liveStart.id,
        commitment: afterFail,
        candidate,
        expiresAt,
        canonicalSnapshot: snapshot,
        nowMs: mutationNowMs,
      })
    ) {
      return finishProvenOverlay({
        clerkUserId: args.clerkUserId,
        before: liveBefore,
        candidate,
        expiresAt,
        lastIncluded,
        snapshot,
        mutationClock,
        baseForensics: {
          ...args.baseForensics,
          mutation_attempted: true,
          rpc_ok: true,
          rpc_code: "already_applied_state",
          overlay_expires_at_passed: expiresAt,
        },
        skipRpc: true,
        replacesActiveTemporaryOverlay: true,
      });
    }
    return {
      ...handledBase,
      commitment: afterFail,
      authorization: pendingAuthFromLive(afterFail, mutationNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: true,
        rpc_ok: false,
        rpc_code: replaced.result,
        overlay_expires_at_passed: expiresAt,
      },
    };
  }

  return finishProvenOverlay({
    clerkUserId: args.clerkUserId,
    before: liveBefore,
    candidate,
    expiresAt,
    lastIncluded,
    snapshot,
    mutationClock,
    baseForensics: {
      ...args.baseForensics,
      mutation_attempted: true,
      rpc_ok: true,
      rpc_code: "replaced",
      overlay_expires_at_passed: expiresAt,
    },
    skipRpc: true,
    replacesActiveTemporaryOverlay: true,
  });
}

async function applyConfirmedTemporaryOverlay(args: {
  clerkUserId: string;
  liveStart: ActiveV2CommitmentRow;
  startPayload: V2SmsPendingResolutionPayload;
  inboundSid: string;
  memberTurnToken?: string | null;
  mutationClock: () => number;
  baseForensics: SolTemporaryConfirmForensics;
  timezone?: string | null;
}): Promise<SolTemporaryConfirmResult> {
  if (isReplacementPending(args.startPayload)) {
    return applyConfirmedTemporaryOverlayReplacement(args);
  }

  const handledBase = { handled: true as const };
  const mutationClock = args.mutationClock;
  await clearStaleAdaptiveContractColumns(args.liveStart.id, mutationClock());
  const liveBefore = await reloadBoundTemporaryGoal(args.clerkUserId, args.liveStart);
  const payload = smsTempPayload(liveBefore) ?? args.startPayload;
  const lastIncluded = payload.temporary_last_included_local_date ?? null;
  const mutationNowMs = mutationClock();

  const ready = preApplyTempOverlayReady({
    commitment: liveBefore,
    payload,
    nowMs: mutationNowMs,
    inboundSid: args.inboundSid,
    timezone: args.timezone,
  });
  if (!ready.ok) {
    if (ready.reason === "active_overlay_conflict") {
      try {
        const cleared = await clearPendingKeepCurrent({
          commitment: liveBefore,
          reasonCode: "sol_temporary_overlay_conflict_cleared",
        });
        return {
          ...handledBase,
          commitment: cleared,
          authorization: neitherAuth(cleared),
          consequence: "overlay_conflict",
          forensics: {
            ...args.baseForensics,
            reload_proved: false,
            reload_fail_reason: "active_overlay_conflict",
            pending_cleared: !isSmsInboundPendingResolutionActionable(cleared),
          },
        };
      } catch {
        return {
          ...handledBase,
          commitment: liveBefore,
          authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
          consequence: "overlay_conflict",
          forensics: {
            ...args.baseForensics,
            reload_fail_reason: "active_overlay_conflict",
          },
        };
      }
    }
    if (ready.reason === "expiry_not_future" || ready.reason === "canonical_snapshot_mismatch") {
      const held = await runSolTemporaryOverlayHoldingForInbound({
        commitment: liveBefore,
        nowMs: mutationNowMs,
      });
      return {
        ...handledBase,
        commitment: held.commitment,
        authorization: held.authorization,
        consequence: "ambiguous",
        forensics: {
          ...args.baseForensics,
          reload_proved: false,
          reload_fail_reason: ready.reason,
        },
      };
    }
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, mutationNowMs),
      consequence: "ambiguous",
      forensics: {
        ...args.baseForensics,
        reload_proved: false,
        reload_fail_reason: ready.reason,
      },
    };
  }

  const { candidate, expiresAt } = ready;
  const snapshot = (payload.canonical_behavior_snapshot ?? liveBefore.behavior_statement ?? "").trim();

  if (overlayAlreadyMatchesConfirmedTemp({
    commitment: liveBefore,
    candidate,
    expiresAt,
    nowMs: mutationNowMs,
  })) {
    return finishProvenOverlay({
      clerkUserId: args.clerkUserId,
      before: liveBefore,
      candidate,
      expiresAt,
      lastIncluded,
      snapshot,
      mutationClock,
      baseForensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: true,
        rpc_code: "already_applied_state",
        overlay_expires_at_passed: expiresAt,
      },
      skipRpc: true,
    });
  }

  const preRpcNowMs = mutationClock();
  if (!isTemporaryExpiryStillConfirmable(expiresAt, preRpcNowMs)) {
    const held = await runSolTemporaryOverlayHoldingForInbound({
      commitment: liveBefore,
      nowMs: preRpcNowMs,
    });
    return {
      ...handledBase,
      commitment: held.commitment,
      authorization: held.authorization,
      consequence: "ambiguous",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: true,
        reload_fail_reason: "expiry_race_before_rpc",
      },
    };
  }
  if (!args.memberTurnToken?.trim() || !liveBefore.updated_at) {
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, preRpcNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: false,
        rpc_code: "turn_lost",
        overlay_expires_at_passed: expiresAt,
      },
    };
  }

  const activationAuthority = await persistTemporaryAuthority({
    messageSid: args.inboundSid,
    turnToken: args.memberTurnToken,
    authority: {
      operation: "activate",
      goal_id: liveBefore.id,
      candidate,
      expires_at: expiresAt,
      goal_updated_at: liveBefore.updated_at,
    },
  });
  if (!activationAuthority.ok) {
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, preRpcNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: false,
        rpc_ok: false,
        rpc_code: "turn_lost",
        overlay_expires_at_passed: expiresAt,
      },
    };
  }
  const act = await activateSmsTemporaryOverlay({
    commitmentId: liveBefore.id,
    clerkUserId: args.clerkUserId,
    messageSid: args.inboundSid,
    turnToken: args.memberTurnToken,
    expectedUpdatedAt: liveBefore.updated_at,
    candidateText: candidate,
    overlayExpiresAt: expiresAt,
    now: new Date(preRpcNowMs),
  });

  if (!act.ok) {
    return {
      ...handledBase,
      commitment: liveBefore,
      authorization: pendingAuthFromLive(liveBefore, preRpcNowMs),
      consequence: "rpc_failed",
      forensics: {
        ...args.baseForensics,
        mutation_attempted: true,
        rpc_ok: false,
        rpc_code: act.result,
        overlay_expires_at_passed: expiresAt,
      },
    };
  }

  return finishProvenOverlay({
    clerkUserId: args.clerkUserId,
    before: liveBefore,
    candidate,
    expiresAt,
    lastIncluded,
    snapshot,
    mutationClock,
    baseForensics: {
      ...args.baseForensics,
      mutation_attempted: true,
      rpc_ok: true,
      rpc_code: act.result ?? "applied",
      overlay_expires_at_passed: expiresAt,
    },
    skipRpc: false,
  });
}

async function finishProvenOverlay(args: {
  clerkUserId: string;
  before: ActiveV2CommitmentRow;
  candidate: string;
  expiresAt: string;
  lastIncluded: string | null;
  snapshot: string;
  mutationClock: () => number;
  baseForensics: SolTemporaryConfirmForensics;
  skipRpc: boolean;
  replacesActiveTemporaryOverlay?: boolean;
}): Promise<SolTemporaryConfirmResult> {
  const handledBase = { handled: true as const };
  let live = await reloadBoundTemporaryGoal(args.clerkUserId, args.before);
  if (isSmsInboundPendingResolutionActionable(live)) {
    try {
      live = await clearPendingKeepCurrent({
        commitment: live,
        reasonCode: "sol_temporary_overlay_applied_clear",
      });
    } catch {
      return {
        ...handledBase,
        commitment: live,
        authorization: neitherAuth(live),
        consequence: "reload_mismatch",
        forensics: {
          ...args.baseForensics,
          reload_proved: false,
          reload_fail_reason: "pending_clear_threw",
          pending_cleared: false,
        },
      };
    }
  }

  const proofNowMs = args.mutationClock();
  const proved = proveTemporaryOverlayApply({
    before: args.before,
    after: live,
    expectedCandidate: args.candidate,
    expectedExpiresAt: args.expiresAt,
    canonicalSnapshot: args.snapshot,
    nowMs: proofNowMs,
  });
  const pendingCleared = !isSmsInboundPendingResolutionActionable(live);
  if (!proved.ok || !pendingCleared) {
    return {
      ...handledBase,
      commitment: live,
      authorization: neitherAuth(live),
      consequence: "reload_mismatch",
      forensics: {
        ...args.baseForensics,
        reload_proved: false,
        reload_fail_reason: proved.ok ? "pending_not_cleared" : proved.reason,
        pending_cleared: pendingCleared,
      },
    };
  }

  try {
    await refreshUnsentTtoDraftsAfterRelationshipChange({
      clerkUserId: args.clerkUserId,
    });
  } catch (error) {
    console.warn("[sol-goal-change-tto-draft-refresh] after_overlay_apply", error);
  }

  return {
    ...handledBase,
    commitment: live,
    authorization: buildTemporaryAppliedAuthorization({
      commitment: live,
      candidate: args.candidate,
      expiresAt: args.expiresAt,
      lastIncludedLocalDate: args.lastIncluded,
      replacesActiveTemporaryOverlay: args.replacesActiveTemporaryOverlay === true,
    }),
    consequence: "applied",
    forensics: {
      ...args.baseForensics,
      reload_proved: true,
      pending_cleared: true,
    },
  };
}
