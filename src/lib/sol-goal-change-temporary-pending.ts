/**
 * Slice 7B — Sol-owned temporary overlay pending-open helpers.
 *
 * Sol owns English. This module switches only on structured duration enums and
 * authoritative pending/overlay state. It does not apply overlay or mutate
 * canonical Current Goal.
 *
 * Temporal binding: freeze structured duration + exact expiry (when supported)
 * at pending-open. Later candidate turns must not recompute "this week".
 */

import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { supabaseServer } from "@/lib/supabase-server";
import { isV2AdaptiveOverlayActive, isV2PendingProposalValid } from "@/lib/v2-adaptive-contract";
import { loadCommitmentById, type ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { readActiveGoals } from "@/lib/v2-goal-operations";
import { recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import {
  clearPendingResolutionIfExpired,
  getPendingResolutionOrNull,
  isSmsInboundPendingResolutionActionable,
  mergeSmsPendingResolutionPayload,
  type V2SmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import { isUnsafeSmsGoalCandidateText } from "@/lib/sms-inbound-safety";
import { isVagueOrInvalidCandidateBar } from "@/lib/v2-sms-pending-resolution-complete";
import {
  isSolGoalChangeClockOnlyFragment,
  trySubstituteClockFragmentIntoCanonical,
} from "@/lib/sol-goal-change-clock-substitute";
import {
  buildAuthorizedTemporaryConfirmationAsk,
  SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
  type SolGoalChangeConfirmationAuthorization,
} from "@/lib/sol-goal-change-confirmation-guard";
import type { SolGoalChangeSemanticResult } from "@/lib/sol-goal-change-semantic";
import type { SolGoalChangeAuthoritativeActiveOverlay } from "@/lib/sol-goal-change-semantic";
import {
  resolveTemporaryOverlayExpiry,
  type TemporaryOverlayExpiryResult,
} from "@/lib/sol-goal-change-temporary-duration";

export const SOL_TEMPORARY_OVERLAY_PENDING_MARKER = true as const;
export const SOL_TEMPORARY_OVERLAY_REPLACEMENT_MARKER = true as const;

function normalizeBarKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export type SolTemporaryPendingMode =
  | "awaiting_confirmation"
  | "awaiting_candidate"
  | "duration_clarification";

export type SolTemporaryFrozenDuration = {
  temporary_duration_kind: string | null;
  temporary_duration_days: number | null;
  temporary_weekday: string | null;
  temporary_end_local_date: string | null;
  temporary_expires_at: string | null;
  temporary_last_included_local_date: string | null;
  temporary_interpreted_local_date: string;
  temporary_interpreted_at: string;
  duration_supported: boolean;
  duration_clarification_required: boolean;
};

export function isSolOwnedTemporaryOverlayPending(
  commitment: ActiveV2CommitmentRow
): boolean {
  if (!isSmsInboundPendingResolutionActionable(commitment)) return false;
  const pending = getPendingResolutionOrNull(commitment);
  if (!pending?.payload || pending.payload.source !== "sms_inbound") return false;
  if (pending.kind !== "commitment_tighten") return false;
  return pending.payload.sol_temporary_overlay === true;
}

export function isSolOwnedTemporaryAwaitingCandidatePending(
  commitment: ActiveV2CommitmentRow
): boolean {
  if (!isSolOwnedTemporaryOverlayPending(commitment)) return false;
  const pending = getPendingResolutionOrNull(commitment);
  const st = pending?.payload && pending.payload.source === "sms_inbound"
    ? pending.payload.sms_state ?? "awaiting_candidate"
    : null;
  return st === "awaiting_candidate";
}

export function isSolOwnedTemporaryAwaitingConfirmationPending(
  commitment: ActiveV2CommitmentRow
): boolean {
  if (!isSolOwnedTemporaryOverlayPending(commitment)) return false;
  const pending = getPendingResolutionOrNull(commitment);
  const st = pending?.payload && pending.payload.source === "sms_inbound"
    ? pending.payload.sms_state ?? "awaiting_candidate"
    : null;
  return st === "awaiting_confirmation";
}

export function shouldAttemptSolTemporaryPendingOpen(
  result: SolGoalChangeSemanticResult
): boolean {
  const g = result.goal_change;
  if (g.intent !== "temporary_adjustment") return false;
  if (g.confirms_existing_pending) return false;
  if (g.rejects_existing_pending) return false;
  if (g.modifies_existing_pending_candidate) return false;
  return true;
}

export function normalizeSemanticTemporaryCandidate(args: {
  semanticCandidate: string | null;
  canonicalBehaviorStatement: string;
}): { ok: true; candidate: string } | { ok: false; reason: "missing" | "unsafe" | "vague" } {
  const semantic = (args.semanticCandidate ?? "").trim().replace(/\s+/g, " ");
  if (!semantic) return { ok: false, reason: "missing" };
  let candidate = semantic;
  if (isSolGoalChangeClockOnlyFragment(semantic) && !/\d{1,2}:\d{2}/.test(semantic)) {
    return { ok: false, reason: "vague" };
  }
  const substituted = trySubstituteClockFragmentIntoCanonical(
    args.canonicalBehaviorStatement.trim(),
    semantic
  );
  if (substituted?.trim()) {
    candidate = substituted.trim().replace(/\s+/g, " ");
  }
  if (isUnsafeSmsGoalCandidateText(candidate)) return { ok: false, reason: "unsafe" };
  if (isVagueOrInvalidCandidateBar(candidate) && !/\d/.test(candidate)) {
    return { ok: false, reason: "vague" };
  }
  return { ok: true, candidate };
}

export type FreezeTemporaryDurationResult = {
  frozen: SolTemporaryFrozenDuration;
  resolver_threw: boolean;
};

export function freezeTemporaryDurationFromSemantic(args: {
  semantic: SolGoalChangeSemanticResult;
  timezone: string | null;
  now: Date;
}): FreezeTemporaryDurationResult {
  const g = args.semantic.goal_change;
  const interpretedAt = args.now.toISOString();
  const interpretedLocalDate = getDateKeyInTimezone(
    args.now,
    resolveUserTimezone(args.timezone)
  );
  const base: SolTemporaryFrozenDuration = {
    temporary_duration_kind: g.temporary_duration_kind,
    temporary_duration_days: g.temporary_duration_days,
    temporary_weekday: g.temporary_weekday,
    temporary_end_local_date: g.temporary_end_local_date,
    temporary_expires_at: null,
    temporary_last_included_local_date: null,
    temporary_interpreted_local_date: interpretedLocalDate,
    temporary_interpreted_at: interpretedAt,
    duration_supported: false,
    duration_clarification_required: true,
  };

  let resolved: TemporaryOverlayExpiryResult;
  try {
    resolved = resolveTemporaryOverlayExpiry({
      temporary_duration_kind: g.temporary_duration_kind,
      temporary_duration_days: g.temporary_duration_days,
      temporary_weekday: g.temporary_weekday,
      temporary_end_local_date: g.temporary_end_local_date,
      timezone: args.timezone,
      now: args.now,
    });
  } catch {
    return { frozen: base, resolver_threw: true };
  }

  if (!resolved.supported || resolved.clarification_required || !resolved.expires_at_utc) {
    return {
      frozen: {
        ...base,
        duration_clarification_required: true,
        duration_supported: false,
      },
      resolver_threw: false,
    };
  }

  return {
    frozen: {
      ...base,
      temporary_expires_at: resolved.expires_at_utc,
      temporary_last_included_local_date: resolved.last_included_local_date,
      duration_supported: true,
      duration_clarification_required: false,
    },
    resolver_threw: false,
  };
}

export function isTemporaryExpiryStillConfirmable(
  expiresAt: string | null | undefined,
  nowMs: number
): boolean {
  const raw = expiresAt?.trim() ?? "";
  if (!raw) return false;
  const expMs = Date.parse(raw);
  return Number.isFinite(expMs) && expMs > nowMs;
}

export function canPromoteSolTemporaryConfirmation(args: {
  candidate: string | null | undefined;
  expiresAt: string | null | undefined;
  canonicalSnapshot: string | null | undefined;
  liveCanonical: string;
  nowMs: number;
}): boolean {
  if (!args.candidate?.trim()) return false;
  const live = args.liveCanonical.trim();
  if (!live) return false;
  const snap = (args.canonicalSnapshot ?? "").trim();
  if (!snap || snap !== live) return false;
  return isTemporaryExpiryStillConfirmable(args.expiresAt, args.nowMs);
}

export function semanticSuppliesTemporaryDuration(
  semantic: SolGoalChangeSemanticResult
): boolean {
  if (semantic.goal_change.rejects_existing_pending) return false;
  return semantic.goal_change.temporary_duration_kind !== "unspecified";
}

export type ActiveOverlayReplacementFill =
  | { ok: true; candidate: string; frozen: SolTemporaryFrozenDuration }
  | { ok: false; reason: string };

/**
 * Fill rules for replacing a live overlay. Sol supplies structured candidate
 * and/or duration; omitted fields keep the current overlay values.
 */
export function resolveActiveOverlayReplacementFill(args: {
  semantic: SolGoalChangeSemanticResult;
  overlay: SolGoalChangeAuthoritativeActiveOverlay;
  canonicalBehaviorStatement: string;
  timezone: string | null;
  now: Date;
}): ActiveOverlayReplacementFill {
  const nowMs = args.now.getTime();
  if (args.overlay.active !== true) {
    return { ok: false, reason: "overlay_not_active" };
  }
  const overlayText = args.overlay.overlay_behavior_statement?.trim() || "";
  const overlayExpires = args.overlay.overlay_expires_at?.trim() || "";
  if (!overlayText || !overlayExpires) {
    return { ok: false, reason: "overlay_snapshot_incomplete" };
  }
  if (!isTemporaryExpiryStillConfirmable(overlayExpires, nowMs)) {
    return { ok: false, reason: "overlay_expired_not_live" };
  }

  let candidate: string | null = null;
  if (args.semantic.goal_change.candidate_behavior_statement?.trim()) {
    const normalized = normalizeSemanticTemporaryCandidate({
      semanticCandidate: args.semantic.goal_change.candidate_behavior_statement,
      canonicalBehaviorStatement: args.canonicalBehaviorStatement,
    });
    if (!normalized.ok && normalized.reason === "unsafe") {
      return { ok: false, reason: "unsafe_goal_content" };
    }
    if (normalized.ok) candidate = normalized.candidate;
  }
  if (!candidate) {
    const fromOverlay = normalizeSemanticTemporaryCandidate({
      semanticCandidate: overlayText,
      canonicalBehaviorStatement: args.canonicalBehaviorStatement,
    });
    if (!fromOverlay.ok) {
      return { ok: false, reason: "overlay_candidate_unusable" };
    }
    candidate = fromOverlay.candidate;
  }

  let frozen: SolTemporaryFrozenDuration;
  if (semanticSuppliesTemporaryDuration(args.semantic)) {
    const freezeResult = freezeTemporaryDurationFromSemantic({
      semantic: args.semantic,
      timezone: args.timezone,
      now: args.now,
    });
    if (freezeResult.resolver_threw) {
      return { ok: false, reason: "temporary_duration_resolver_threw" };
    }
    if (
      !freezeResult.frozen.duration_supported ||
      !freezeResult.frozen.temporary_expires_at?.trim()
    ) {
      return { ok: false, reason: "temporary_duration_needs_clarification" };
    }
    frozen = freezeResult.frozen;
  } else {
    const interpretedAt = args.now.toISOString();
    const interpretedLocalDate = getDateKeyInTimezone(
      args.now,
      resolveUserTimezone(args.timezone)
    );
    frozen = {
      temporary_duration_kind: args.semantic.goal_change.temporary_duration_kind,
      temporary_duration_days: args.semantic.goal_change.temporary_duration_days,
      temporary_weekday: args.semantic.goal_change.temporary_weekday,
      temporary_end_local_date: args.semantic.goal_change.temporary_end_local_date,
      temporary_expires_at: overlayExpires,
      temporary_last_included_local_date:
        args.overlay.overlay_last_included_local_date ?? null,
      temporary_interpreted_local_date: interpretedLocalDate,
      temporary_interpreted_at: interpretedAt,
      duration_supported: true,
      duration_clarification_required: false,
    };
  }

  if (!isTemporaryExpiryStillConfirmable(frozen.temporary_expires_at, nowMs)) {
    return { ok: false, reason: "replacement_expiry_not_future" };
  }

  const sameText = normalizeBarKey(candidate) === normalizeBarKey(overlayText);
  const sameExpiry =
    Date.parse(frozen.temporary_expires_at ?? "") === Date.parse(overlayExpires);
  if (sameText && sameExpiry) {
    return { ok: false, reason: "replacement_matches_current_overlay" };
  }

  return { ok: true, candidate, frozen };
}

export type SolTemporaryReplacementSnapshot = {
  replaces_active_temporary_overlay: true;
  replaced_overlay_behavior_statement: string;
  replaced_overlay_expires_at: string;
};

export function classifySolTemporaryPendingMode(args: {
  candidate: string | null;
  frozen: SolTemporaryFrozenDuration;
  nowMs: number;
  liveCanonical: string;
}): SolTemporaryPendingMode {
  if (
    canPromoteSolTemporaryConfirmation({
      candidate: args.candidate,
      expiresAt: args.frozen.temporary_expires_at,
      canonicalSnapshot: args.liveCanonical,
      liveCanonical: args.liveCanonical,
      nowMs: args.nowMs,
    })
  ) {
    return "awaiting_confirmation";
  }
  if (!args.frozen.duration_supported || args.frozen.duration_clarification_required) {
    return "duration_clarification";
  }
  return "awaiting_candidate";
}

export function buildSolTemporaryPendingPayloadMerge(args: {
  prev: V2SmsPendingResolutionPayload;
  mode: SolTemporaryPendingMode;
  candidate: string | null;
  frozen: SolTemporaryFrozenDuration;
  canonicalBehaviorStatement: string;
  inboundRaw: string;
  messageSid: string;
  replacement?: SolTemporaryReplacementSnapshot | null;
}): V2SmsPendingResolutionPayload {
  const smsState =
    args.mode === "awaiting_confirmation" ? "awaiting_confirmation" : "awaiting_candidate";
  const candidate = args.candidate?.trim() || null;
  const replacement = args.replacement ?? null;
  return {
    ...args.prev,
    sol_temporary_overlay: SOL_TEMPORARY_OVERLAY_PENDING_MARKER,
    sms_state: smsState,
    detected_intent: "sms_tighten_request",
    candidate_tightened_bar: candidate,
    candidate_new_bar: args.prev.candidate_new_bar ?? null,
    candidate_behavior_statement: candidate,
    confirmation_prompt_sent_at:
      smsState === "awaiting_confirmation" ? new Date().toISOString() : args.prev.confirmation_prompt_sent_at,
    raw_user_text: args.inboundRaw,
    inbound_message_sid: args.messageSid,
    temporary_duration_kind: args.frozen.temporary_duration_kind,
    temporary_duration_days: args.frozen.temporary_duration_days,
    temporary_weekday: args.frozen.temporary_weekday,
    temporary_end_local_date: args.frozen.temporary_end_local_date,
    temporary_expires_at: args.frozen.temporary_expires_at,
    temporary_last_included_local_date: args.frozen.temporary_last_included_local_date,
    canonical_behavior_snapshot: args.canonicalBehaviorStatement.trim(),
    temporary_interpreted_local_date: args.frozen.temporary_interpreted_local_date,
    temporary_interpreted_at: args.frozen.temporary_interpreted_at,
    ...(replacement
      ? {
          replaces_active_temporary_overlay: SOL_TEMPORARY_OVERLAY_REPLACEMENT_MARKER,
          replaced_overlay_behavior_statement: replacement.replaced_overlay_behavior_statement,
          replaced_overlay_expires_at: replacement.replaced_overlay_expires_at,
        }
      : {}),
  };
}

export function resolveSolTemporaryHallwayFrozenDuration(args: {
  prev: V2SmsPendingResolutionPayload;
  semantic: SolGoalChangeSemanticResult | null;
  timezone: string | null;
  now: Date;
}): FreezeTemporaryDurationResult {
  const nowMs = args.now.getTime();
  const existing = frozenDurationFromExistingPayload(args.prev, nowMs);
  if (isTemporaryExpiryStillConfirmable(existing.temporary_expires_at, nowMs)) {
    return { frozen: existing, resolver_threw: false };
  }
  if (args.semantic && semanticSuppliesTemporaryDuration(args.semantic)) {
    return freezeTemporaryDurationFromSemantic({
      semantic: args.semantic,
      timezone: args.timezone,
      now: args.now,
    });
  }
  return { frozen: existing, resolver_threw: false };
}

export function applySolTemporaryHallwayMerge(args: {
  prev: V2SmsPendingResolutionPayload;
  nextCandidate: string | null;
  frozen: SolTemporaryFrozenDuration;
  inboundRaw: string;
  messageSid: string;
  liveCanonical: string;
  nowMs: number;
}): V2SmsPendingResolutionPayload {
  const candidate =
    args.nextCandidate?.trim() ||
    args.prev.candidate_behavior_statement?.trim() ||
    args.prev.candidate_tightened_bar?.trim() ||
    null;
  const storedSnapshot = (args.prev.canonical_behavior_snapshot ?? "").trim();
  const snapshot = storedSnapshot || args.liveCanonical.trim();
  const promote = canPromoteSolTemporaryConfirmation({
    candidate,
    expiresAt: args.frozen.temporary_expires_at,
    canonicalSnapshot: storedSnapshot || args.liveCanonical.trim(),
    liveCanonical: args.liveCanonical,
    nowMs: args.nowMs,
  });
  const expiryConfirmable = isTemporaryExpiryStillConfirmable(
    args.frozen.temporary_expires_at,
    args.nowMs
  );
  return {
    ...args.prev,
    sol_temporary_overlay: SOL_TEMPORARY_OVERLAY_PENDING_MARKER,
    sms_state: promote ? "awaiting_confirmation" : "awaiting_candidate",
    detected_intent: "sms_tighten_request",
    candidate_tightened_bar: candidate,
    candidate_behavior_statement: candidate,
    raw_user_text: args.inboundRaw.slice(0, 280),
    inbound_message_sid: args.messageSid,
    confirmation_prompt_sent_at: promote
      ? new Date().toISOString()
      : args.prev.confirmation_prompt_sent_at,
    temporary_duration_kind: args.frozen.temporary_duration_kind,
    temporary_duration_days: args.frozen.temporary_duration_days,
    temporary_weekday: args.frozen.temporary_weekday,
    temporary_end_local_date: args.frozen.temporary_end_local_date,
    temporary_expires_at: expiryConfirmable ? args.frozen.temporary_expires_at : null,
    temporary_last_included_local_date: expiryConfirmable
      ? args.frozen.temporary_last_included_local_date
      : null,
    canonical_behavior_snapshot: snapshot,
    temporary_interpreted_local_date: args.frozen.temporary_interpreted_local_date,
    temporary_interpreted_at: args.frozen.temporary_interpreted_at,
    ...(args.prev.replaces_active_temporary_overlay === true
      ? {
          replaces_active_temporary_overlay: SOL_TEMPORARY_OVERLAY_REPLACEMENT_MARKER,
          replaced_overlay_behavior_statement:
            args.prev.replaced_overlay_behavior_statement ?? null,
          replaced_overlay_expires_at: args.prev.replaced_overlay_expires_at ?? null,
        }
      : {}),
  };
}

export function frozenDurationFromExistingPayload(
  payload: V2SmsPendingResolutionPayload,
  nowMs: number
): SolTemporaryFrozenDuration {
  const expiryConfirmable = isTemporaryExpiryStillConfirmable(
    payload.temporary_expires_at,
    nowMs
  );
  return {
    temporary_duration_kind: payload.temporary_duration_kind ?? "unspecified",
    temporary_duration_days: payload.temporary_duration_days ?? null,
    temporary_weekday: payload.temporary_weekday ?? null,
    temporary_end_local_date: payload.temporary_end_local_date ?? null,
    temporary_expires_at: expiryConfirmable ? payload.temporary_expires_at ?? null : null,
    temporary_last_included_local_date: expiryConfirmable
      ? payload.temporary_last_included_local_date ?? null
      : null,
    temporary_interpreted_local_date: payload.temporary_interpreted_local_date ?? "",
    temporary_interpreted_at: payload.temporary_interpreted_at ?? "",
    duration_supported: expiryConfirmable,
    duration_clarification_required: !expiryConfirmable,
  };
}

async function reloadAuthorizedHoldingGoal(
  bound: ActiveV2CommitmentRow
): Promise<ActiveV2CommitmentRow> {
  const clerkUserId = bound.clerk_user_id;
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

export async function runSolTemporaryOverlayHoldingForInbound(args: {
  commitment: ActiveV2CommitmentRow;
  nowMs: number;
}): Promise<{
  commitment: ActiveV2CommitmentRow;
  authorization: SolGoalChangeConfirmationAuthorization;
  demoted: boolean;
}> {
  const live = await reloadAuthorizedHoldingGoal(args.commitment);
  const pending = getPendingResolutionOrNull(live);
  const payload =
    pending?.payload && pending.payload.source === "sms_inbound" ? pending.payload : null;
  if (!isSolOwnedTemporaryOverlayPending(live) || !payload) {
    return {
      commitment: live,
      authorization: temporaryConfirmationAuthorizationFromReloadedCommitment(
        live,
        null,
        args.nowMs
      ),
      demoted: false,
    };
  }

  const liveCanonical = (live.behavior_statement ?? "").trim();
  const candidate =
    payload.candidate_behavior_statement?.trim() ||
    payload.candidate_tightened_bar?.trim() ||
    null;
  const promote = canPromoteSolTemporaryConfirmation({
    candidate,
    expiresAt: payload.temporary_expires_at,
    canonicalSnapshot: payload.canonical_behavior_snapshot,
    liveCanonical,
    nowMs: args.nowMs,
  });
  const smsState = payload.sms_state ?? "awaiting_candidate";
  const needsDemote =
    smsState === "awaiting_confirmation" && !promote;

  if (!needsDemote) {
    return {
      commitment: live,
      authorization: temporaryConfirmationAuthorizationFromReloadedCommitment(
        live,
        null,
        args.nowMs
      ),
      demoted: false,
    };
  }

  const merged = await mergeSmsPendingResolutionPayload({
    commitmentId: live.id,
    merge: (prev) =>
      applySolTemporaryHallwayMerge({
        prev,
        nextCandidate: candidate,
        frozen: frozenDurationFromExistingPayload(prev, args.nowMs),
        inboundRaw: prev.raw_user_text,
        messageSid: prev.inbound_message_sid,
        liveCanonical,
        nowMs: args.nowMs,
      }),
  });
  if (merged.ok) {
    await recomputeV2CoachingMemory(live.id, {
      reasonCode: "sol_temporary_overlay_holding_demote",
    });
  }
  const reloaded = await reloadAuthorizedHoldingGoal(live);
  return {
    commitment: reloaded,
    authorization: temporaryConfirmationAuthorizationFromReloadedCommitment(
      reloaded,
      null,
      args.nowMs
    ),
    demoted: true,
  };
}

export function deterministicTemporaryDurationSummary(args: {
  lastIncludedLocalDate: string | null;
  durationKind: string | null;
  durationDays: number | null;
}): string | null {
  const last = args.lastIncludedLocalDate?.trim() || null;
  if (last) return `through ${last}`;
  if (args.durationKind === "days" && args.durationDays != null) {
    return `for ${args.durationDays} day${args.durationDays === 1 ? "" : "s"}`;
  }
  return null;
}

export function temporaryConfirmationAuthorizationFromReloadedCommitment(
  commitment: ActiveV2CommitmentRow,
  expectedCandidate?: string | null,
  nowMs: number = Date.now()
): SolGoalChangeConfirmationAuthorization {
  const canonical = (commitment.behavior_statement ?? "").trim();
  const none: SolGoalChangeConfirmationAuthorization = {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    canonical_behavior_statement: canonical,
    active_commitment_id: commitment.id,
    temporary_adjustment_confirmation_authorized: false,
  };
  if (!isSolOwnedTemporaryOverlayPending(commitment)) return none;
  const pending = getPendingResolutionOrNull(commitment);
  if (!pending || pending.payload?.source !== "sms_inbound") return none;
  const payload = pending.payload;
  const smsState = payload.sms_state ?? "awaiting_candidate";
  const candidate =
    payload.candidate_behavior_statement?.trim() ||
    payload.candidate_tightened_bar?.trim() ||
    "";
  const snapshot = (payload.canonical_behavior_snapshot ?? "").trim();
  if (snapshot && snapshot !== canonical) return none;

  if (smsState === "awaiting_candidate") {
    const expiryConfirmable = isTemporaryExpiryStillConfirmable(
      payload.temporary_expires_at,
      nowMs
    );
    return {
      ...none,
      pending_state: "awaiting_candidate",
      candidate_behavior_statement: candidate || null,
      duration_clarification_required:
        !expiryConfirmable || payload.temporary_duration_kind === "unspecified",
      temporary_duration_kind: payload.temporary_duration_kind ?? null,
      temporary_last_included_local_date: expiryConfirmable
        ? payload.temporary_last_included_local_date ?? null
        : null,
      temporary_expires_at: expiryConfirmable ? payload.temporary_expires_at ?? null : null,
      pending_cleared: false,
    };
  }

  if (smsState !== "awaiting_confirmation") return none;
  if (!candidate) return none;
  if (!payload.temporary_expires_at?.trim()) {
    if (!isAcceptanceDefaultTemporaryDuration(payload)) return none;
    return {
      ...none,
      goal_change_confirmation_authorized: false,
      goal_change_apply_authorized: false,
      temporary_adjustment_confirmation_authorized: true,
      candidate_behavior_statement: candidate,
      canonical_behavior_statement: canonical,
      pending_state: "awaiting_confirmation",
      temporary_duration_kind: "days",
      temporary_last_included_local_date: null,
      temporary_expires_at: null,
      duration_clarification_required: false,
      pending_cleared: false,
    };
  }
  if (expectedCandidate?.trim()) {
    const a = candidate.trim().replace(/\s+/g, " ").toLowerCase();
    const b = expectedCandidate.trim().replace(/\s+/g, " ").toLowerCase();
    if (a !== b) return none;
  }
  const expMs = Date.parse(payload.temporary_expires_at);
  if (!Number.isFinite(expMs) || expMs <= nowMs) return none;

  return {
    ...none,
    goal_change_confirmation_authorized: false,
    goal_change_apply_authorized: false,
    temporary_adjustment_confirmation_authorized: true,
    candidate_behavior_statement: candidate,
    canonical_behavior_statement: canonical,
    pending_state: "awaiting_confirmation",
    temporary_duration_kind: payload.temporary_duration_kind ?? null,
    temporary_last_included_local_date: payload.temporary_last_included_local_date ?? null,
    temporary_expires_at: payload.temporary_expires_at,
    duration_clarification_required: false,
    pending_cleared: false,
    ...(payload.replaces_active_temporary_overlay === true
      ? { replaces_active_temporary_overlay: true }
      : {}),
  };
}

export function activeOverlayBlocksTemporaryPending(
  commitment: ActiveV2CommitmentRow,
  nowMs: number = Date.now()
): boolean {
  return isV2AdaptiveOverlayActive(commitment, nowMs);
}

const LEGACY_PROPOSAL_OVERLAY_DAYS = 7;

export function isAcceptanceDefaultTemporaryDuration(payload: {
  sms_state?: string | null;
  temporary_duration_kind?: string | null;
  temporary_duration_days?: number | null;
  temporary_expires_at?: string | null;
}): boolean {
  return (
    (payload.sms_state ?? "awaiting_candidate") === "awaiting_confirmation" &&
    payload.temporary_duration_kind === "days" &&
    payload.temporary_duration_days === LEGACY_PROPOSAL_OVERLAY_DAYS &&
    !payload.temporary_expires_at?.trim()
  );
}

function sameTemporaryProposal(
  payload: V2SmsPendingResolutionPayload,
  commitmentId: string,
  candidate: string
): boolean {
  return (
    payload.sol_temporary_overlay === true &&
    payload.sol_goal_id === commitmentId &&
    (payload.sms_state ?? "awaiting_candidate") === "awaiting_confirmation" &&
    (payload.candidate_behavior_statement ?? "").trim() === candidate &&
    !payload.confirmation_prompt_sent_at?.trim()
  );
}

/**
 * Record that the provider accepted the existing temporary confirmation question
 * for this goal and this proposal. Authorization to ask is not that evidence.
 * A different outbound, a changed pending, or an existing timestamp is left alone.
 */
export async function recordCommunicatedTemporaryConfirmationPrompt(args: {
  clerkUserId: string;
  commitmentId: string;
  acceptedAtIso: string;
  acceptedBody: string;
}): Promise<void> {
  const acceptedAt = args.acceptedAtIso.trim();
  const acceptedBody = args.acceptedBody.trim();
  if (!acceptedAt || !Number.isFinite(Date.parse(acceptedAt)) || !acceptedBody) return;
  const loaded = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: args.commitmentId,
  });
  if (!loaded.ok || !loaded.commitment) return;
  const commitment = loaded.commitment;
  if (!isSolOwnedTemporaryAwaitingConfirmationPending(commitment)) return;
  const authorization = temporaryConfirmationAuthorizationFromReloadedCommitment(commitment);
  if (authorization.temporary_adjustment_confirmation_authorized !== true) return;
  if (authorization.active_commitment_id !== commitment.id) return;
  const candidate = (authorization.candidate_behavior_statement ?? "").trim();
  if (!candidate || buildAuthorizedTemporaryConfirmationAsk(authorization) !== acceptedBody) return;
  const pending = getPendingResolutionOrNull(commitment);
  const payload = pending?.payload?.source === "sms_inbound" ? pending.payload : null;
  if (!payload || !sameTemporaryProposal(payload, commitment.id, candidate)) return;
  const merged = await mergeSmsPendingResolutionPayload({
    commitmentId: commitment.id,
    merge: (prev) =>
      sameTemporaryProposal(prev, commitment.id, candidate)
        ? { ...prev, confirmation_prompt_sent_at: acceptedAt }
        : prev,
  });
  if (!merged.ok) {
    console.warn("[sol-temporary-confirmation] prompt_acceptance_not_recorded", {
      commitment_id: commitment.id,
      error: merged.error,
    });
  }
}

export type StandaloneProposalHandoffResult =
  | { ok: true; outcome: "established" | "already_established" | "not_needed" }
  | { ok: false; outcome: "pending_conflict" | "expired" | "cas_mismatch" | "not_applied" | "read_failed" };

function proposalTextOf(row: ActiveV2CommitmentRow): string {
  return row.adaptive_proposal_text?.trim() ?? "";
}

function pendingMatchesProposal(row: ActiveV2CommitmentRow, text: string): boolean {
  const pending = getPendingResolutionOrNull(row);
  if (!pending || pending.kind !== "commitment_tighten") return false;
  const payload = pending.payload;
  if (!payload || payload.source !== "sms_inbound") return false;
  if (payload.sol_temporary_overlay !== true) return false;
  if (payload.sol_goal_id !== row.id) return false;
  return (payload.candidate_behavior_statement ?? "").trim() === text;
}

/**
 * Hand a still-valid standalone adaptive proposal to the existing SOL
 * temporary pending. One row update establishes the pending and clears the
 * proposal together. Conversion is not member consent and does not activate
 * an overlay. Proposal expiry stays the confirmation window. The overlay
 * length stays the existing 7-day acceptance default, resolved later when
 * SOL actually authorizes the change.
 *
 * setPendingResolution cannot do this: it replaces the expiry with a 7-day
 * guided TTL and does not clear the proposal in the same write.
 */
export async function handStandaloneAdaptiveProposalToTemporaryPending(args: {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow;
  nowMs?: number;
}): Promise<StandaloneProposalHandoffResult> {
  const nowMs = args.nowMs ?? Date.now();
  if (args.commitment.clerk_user_id !== args.clerkUserId) {
    return { ok: false, outcome: "not_applied" };
  }
  if (args.commitment.status !== "active") return { ok: true, outcome: "not_needed" };

  let row = args.commitment;
  const text = proposalTextOf(row);
  if (!isV2PendingProposalValid(row, nowMs)) {
    const pending = getPendingResolutionOrNull(row);
    const staged =
      pending?.payload && pending.payload.source === "sms_inbound"
        ? (pending.payload.candidate_behavior_statement ?? "").trim()
        : "";
    if (!text && staged && pendingMatchesProposal(row, staged)) {
      return { ok: true, outcome: "already_established" };
    }
    if (text) return { ok: false, outcome: "expired" };
    return { ok: true, outcome: "not_needed" };
  }

  if (
    isSmsInboundPendingResolutionActionable(row, nowMs) &&
    !pendingMatchesProposal(row, text)
  ) {
    return { ok: false, outcome: "pending_conflict" };
  }

  if (!isSmsInboundPendingResolutionActionable(row, nowMs)) {
    const cleared = await clearPendingResolutionIfExpired(row.id, row, nowMs);
    if (cleared) {
      const reloaded = await loadCommitmentById({
        clerkUserId: args.clerkUserId,
        commitmentId: row.id,
      });
      if (!reloaded.ok) return { ok: false, outcome: "read_failed" };
      if (!reloaded.commitment) return { ok: false, outcome: "not_applied" };
      row = reloaded.commitment;
      if (!isV2PendingProposalValid(row, nowMs)) {
        return proposalTextOf(row) ? { ok: false, outcome: "expired" } : { ok: true, outcome: "not_needed" };
      }
    }
  }

  const liveText = proposalTextOf(row);
  const proposalExpires = row.adaptive_proposal_expires_at?.trim() ?? "";
  if (!liveText || !proposalExpires || !row.updated_at) {
    return { ok: false, outcome: "not_applied" };
  }
  if (
    isSmsInboundPendingResolutionActionable(row, nowMs) &&
    pendingMatchesProposal(row, liveText)
  ) {
    const clearedProposal = await supabaseServer
      .from("v2_commitment")
      .update({
        adaptive_proposal_text: null,
        adaptive_proposal_created_at: null,
        adaptive_proposal_expires_at: null,
        updated_at: new Date(nowMs).toISOString(),
      })
      .eq("id", row.id)
      .eq("clerk_user_id", args.clerkUserId)
      .eq("status", "active")
      .is("member_deleted_at", null)
      .eq("updated_at", row.updated_at)
      .eq("adaptive_proposal_text", row.adaptive_proposal_text)
      .eq("adaptive_proposal_expires_at", proposalExpires)
      .select("id")
      .maybeSingle();
    if (clearedProposal.error) return { ok: false, outcome: "not_applied" };
    if (!clearedProposal.data) {
      const again = await loadCommitmentById({
        clerkUserId: args.clerkUserId,
        commitmentId: row.id,
      });
      if (!again.ok) return { ok: false, outcome: "read_failed" };
      if (again.commitment && pendingMatchesProposal(again.commitment, liveText) && !proposalTextOf(again.commitment)) {
        return { ok: true, outcome: "already_established" };
      }
      return { ok: false, outcome: "cas_mismatch" };
    }
    return { ok: true, outcome: "already_established" };
  }

  const createdAt = row.adaptive_proposal_created_at?.trim() || new Date(nowMs).toISOString();
  const payload: V2SmsPendingResolutionPayload = {
    source: "sms_inbound",
    sms_state: "awaiting_confirmation",
    detected_intent: "sms_tighten_request",
    raw_user_text: "",
    inbound_message_sid: "",
    ai_confidence: null,
    candidate_behavior_statement: liveText,
    candidate_tightened_bar: liveText,
    candidate_new_bar: null,
    confirmation_prompt_sent_at: null,
    sol_goal_intent: "temporary_adjustment",
    sol_goal_id: row.id,
    sol_temporary_overlay: true,
    sol_expected_updated_at: row.updated_at,
    canonical_behavior_snapshot: row.behavior_statement.trim(),
    temporary_duration_kind: "days",
    temporary_duration_days: LEGACY_PROPOSAL_OVERLAY_DAYS,
    temporary_expires_at: null,
  };

  const written = await supabaseServer
    .from("v2_commitment")
    .update({
      pending_resolution_kind: "commitment_tighten",
      pending_resolution_created_at: createdAt,
      pending_resolution_expires_at: proposalExpires,
      pending_resolution_payload: payload as unknown as Record<string, unknown>,
      adaptive_proposal_text: null,
      adaptive_proposal_created_at: null,
      adaptive_proposal_expires_at: null,
      updated_at: new Date(nowMs).toISOString(),
    })
    .eq("id", row.id)
    .eq("clerk_user_id", args.clerkUserId)
    .eq("status", "active")
    .is("member_deleted_at", null)
    .eq("updated_at", row.updated_at)
    .eq("adaptive_proposal_text", row.adaptive_proposal_text)
    .eq("adaptive_proposal_expires_at", proposalExpires)
    .is("pending_resolution_kind", null)
    .gt("adaptive_proposal_expires_at", new Date(nowMs).toISOString())
    .select("id")
    .maybeSingle();

  if (written.error) return { ok: false, outcome: "not_applied" };
  if (written.data) return { ok: true, outcome: "established" };

  const after = await loadCommitmentById({
    clerkUserId: args.clerkUserId,
    commitmentId: row.id,
  });
  if (!after.ok) return { ok: false, outcome: "read_failed" };
  const next = after.commitment;
  if (!next) return { ok: false, outcome: "not_applied" };
  if (pendingMatchesProposal(next, liveText) && !proposalTextOf(next)) {
    return { ok: true, outcome: "already_established" };
  }
  if (isSmsInboundPendingResolutionActionable(next, nowMs) && !pendingMatchesProposal(next, liveText)) {
    return { ok: false, outcome: "pending_conflict" };
  }
  if (!isV2PendingProposalValid(next, nowMs)) return { ok: false, outcome: "expired" };
  return { ok: false, outcome: "cas_mismatch" };
}
