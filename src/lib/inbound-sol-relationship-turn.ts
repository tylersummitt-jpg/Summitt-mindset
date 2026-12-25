/**
 * Inbound Sol main coaching turn — packet → interpreter → persist → writer → block-only.
 * Cron owns job CAS + send. This module does not send SMS.
 */

import type { ActiveV2CommitmentRow, V2EventRowForAi } from "@/lib/v2-commitment";
import { supabaseServer } from "@/lib/supabase-server";
import type { V2InboundGatedDecision } from "@/lib/v2-ai-inbound";
import type { V2InboundEventType } from "@/lib/v2-sms-accountability";
import {
  type InboundOutcomePersistResult,
  type InboundOutcomePersistSkipReason,
} from "@/lib/v2-inbound-accountability-outcome-persist";
import type { PersistRecognizedWinsResult } from "@/lib/v2-win-persist";
import {
  hashInboundRelationshipThread,
  hashInboundText,
  loadInboundRelationshipPacket,
  previewInboundText,
  type InboundRelationshipPacket,
} from "@/lib/inbound-relationship-packet";
import {
  alignInboundBriefGoalToSuppliedContext,
  compactInboundSolBriefForTelemetry,
  type InboundCoachingBriefV1,
} from "@/lib/inbound-sol-coaching-brief";
import { loadActiveFutureContext, persistFutureContextChanges, presentFutureContext } from "@/lib/future-context";
import { readLifetimeSourceExclusions, withoutNamedExactSources } from "@/lib/lifetime-source-exclusions";
import {
  allowedLifetimeEvidenceIds,
  boundaryForgetsNewCapture,
  authoritativeOwnedTurnReceiptIso,
  boundLifetimeInterpreter,
  persistMemoryBoundary,
  readMemoryBoundaryEpoch,
  retrieveLifetimeMemory,
  selectLifetimeMemoryForWriter,
  writerLifetimeEvidenceUnavailable,
} from "@/lib/lifetime-memory";
import { withholdCoachingMoveWithoutLifetimeEvidence } from "@/lib/morning-tto-coaching-brief-v1";
import {
  INBOUND_SOL_INTERPRETER_MODEL,
  INBOUND_SOL_INTERPRETER_REASONING_EFFORT,
  runInboundSolBriefInterpreter,
} from "@/lib/inbound-sol-brief-interpreter";
import {
  INBOUND_SOL_WRITER_MODEL,
  INBOUND_SOL_WRITER_REASONING_EFFORT,
  writeInboundSolBody,
  validatePatPersonalAnswerGrounding,
  type InboundSolAccomplishmentFact,
  type InboundWriterRelationshipPacket,
} from "@/lib/inbound-sol-writer";
import {
  loadCoachingGoalDayReflections,
  readReliableInboundReceiptStamp,
  reliableMemberTimeZone,
} from "@/lib/v2-goal-day-reflection";
import {
  candidatePhotoTargetWinIdFromPersistResult,
  computePhotoRequestAllowed,
  hasCurrentTurnInboundMediaOccupancy,
  loadPhotoRequestEligibilityState,
} from "@/lib/inbound-photo-request-state";
import { applyGoalChangeMachineBodySafety } from "@/lib/sol-goal-change-confirmation-guard";
import type { SolGoalChangeConfirmationAuthorization } from "@/lib/sol-goal-change-confirmation-guard";
import { persistSolInboundUserEvidence } from "@/lib/inbound-sol-user-evidence";
import { persistSolCoachRelationshipMemory } from "@/lib/inbound-sol-coach-relationship-memory";
import { readAuthoritativeCoachRelationshipMemory } from "@/lib/coach-relationship-memory-load";
import {
  relationshipMemoryReceiptFromCounts,
  type CoachRelationshipMemoryReceipt,
} from "@/lib/coach-relationship-memory";
import { applySolInboundOutcomeSideEffects } from "@/lib/inbound-sol-outcome-side-effects";
import { evaluateInboundSolBlockOnlyReply } from "@/lib/inbound-sol-reply-validate";
import { applySolAnsweredOpenCoachQuestion } from "@/lib/v2-commitment-sms-thread-memory";
import {
  recordAccomplishments,
  type AccomplishmentInput,
  type RecordAccomplishmentsResult,
  type SavedAccomplishment,
} from "@/lib/v2-accomplishment-persist";
import { displayBodyFromGroundedAction } from "@/lib/v2-win-persist";
import { occurredAtIsoFromLocalDateKey } from "@/lib/v2-win-manual-persist";
import { getDateKeyInTimezone } from "@/lib/timezone";
import {
  loadAcceptedCoachingDecision,
  saveAcceptedCoachingDecision,
  stableRequestUuid,
  carryTextScheduleResult,
  keepStoredOverlayReceipt,
  ACCEPTED_COACHING_DECISION_VERSION,
  type AcceptedCoachingDecision,
} from "@/lib/inbound-sol-accepted-decision";
import {
  EMPTY_TEXT_SCHEDULE,
  buildTextSchedulePlan,
  executeTextSchedulePlan,
  writerFactFromPlan,
  type TextScheduleWriterFact,
} from "@/lib/inbound-text-schedule";
import { applyAcceptedGoalChange, capturePendingBinding } from "@/lib/inbound-sol-goal-apply";
import { acceptInterpretedGoalAuthority, goalPlanBodySha256, omitTemporaryGoalChangeBesidePlan, trustedDeletionQuestionBody, type GoalPlanHeld } from "@/lib/goal-plan-from-semantic";
import { runSolGoalChangePendingOpenForInbound } from "@/lib/sol-goal-change-pending-open";
import {
  applyClearSolTemporaryOverlayForInbound,
  runSolTemporaryOverlayConfirmForInbound,
  authorizedTemporaryChoice,
} from "@/lib/sol-goal-change-temporary-confirm";
import { isSolOwnedTemporaryAwaitingConfirmationPending } from "@/lib/sol-goal-change-temporary-pending";
import { loadCommitmentById } from "@/lib/v2-commitment";
import { getPendingResolutionOrNull } from "@/lib/v2-guided-resolution";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { runSolGoalChangeSemanticInterpreter } from "@/lib/sol-goal-change-semantic-interpreter";
import {
  accomplishmentSurvivesAllocation,
  independentScheduleSurvivesAllocation,
  buildSolGoalChangeSemanticInputFromPacket,
  emptySolGoalChangeSemanticResult,
} from "@/lib/sol-goal-change-semantic";
import { scheduleInboundMmsD1SemanticClaim } from "@/lib/victory-media/inbound-mms-d1-claim";
import { scheduleInboundMmsD2cSemanticClaim } from "@/lib/victory-media/inbound-mms-d2c-claim";
import { isInboundMmsPendingClarificationContext } from "@/lib/victory-media/inbound-mms-d2c-pending-context";
import {
  buildPatSmsRetrievalQuery,
  getPatEvidenceForSms,
  skippedPatSourceEvidenceForensics,
  type PatSourceEvidencePacketV1,
} from "@/lib/inbound-pat-source-evidence";
import {
  findOpenSmsOptOutReviewMessageSid,
  SMS_OPT_OUT_REVIEW_ACK_BODY,
} from "@/lib/sms-opt-out-review-hold";
import { buildRelationshipExitLaneGuardrails } from "@/lib/sms-relationship-exit-intent";

type InboundAccomplishmentItem = InboundCoachingBriefV1["inbound"]["accomplishments"][number];

export type PersistedInboundAccomplishment = {
  source: AccomplishmentInput;
  item: SavedAccomplishment;
  fresh: boolean;
  replayed: boolean;
};

export type ClassifiedInboundAccomplishments = {
  savedAccomplishments: InboundSolAccomplishmentFact[];
  unsavedAccomplishments: InboundSolAccomplishmentFact[];
  goalWinFreshlyInserted: boolean;
  lifeWinFreshlyInserted: boolean;
  freshGoalWinId: string | null;
  freshLifeWinId: string | null;
  persisted: PersistedInboundAccomplishment[];
};

/**
 * The inbound turn's accomplishment payload. A grounded action fills an empty
 * archival body only when the interpreter already supplied a display title.
 */
export function buildInboundSolAccomplishmentInputs(args: {
  accomplishments: readonly InboundAccomplishmentItem[];
  accomplishmentIds: readonly string[];
  answerTarget: Parameters<typeof accomplishmentSurvivesAllocation>[0];
  suppliedGoalCount: number;
  messageSid: string;
  receivedAt: Date;
  timezone: string;
}): AccomplishmentInput[] {
  const inputs: AccomplishmentInput[] = [];
  for (let index = 0; index < args.accomplishments.length; index += 1) {
    const item = args.accomplishments[index];
    if (!item) continue;
    if (!accomplishmentSurvivesAllocation(args.answerTarget, item)) continue;
    const accomplishmentId = args.accomplishmentIds[index];
    if (!accomplishmentId) continue;
    const goalOutcome = item.kind === "goal_win" || item.kind === "missed" || item.kind === "partial";
    const linkUnresolved =
      goalOutcome &&
      args.suppliedGoalCount > 1 &&
      item.attribution === "independent" &&
      item.goal_link !== "named";
    if (linkUnresolved) {
      item.goal_id = null;
      item.outcome = "unclear";
      item.kind = "not_saved";
    }
    const persistable =
      (item.confidence === "medium" || item.confidence === "high") &&
      ((item.kind === "goal_win" && item.outcome === "completed") ||
        (item.kind === "missed" && item.outcome === "missed") ||
        (item.kind === "partial" && item.outcome === "partial") ||
        (item.kind === "proud_moment" && item.outcome === "completed"));
    if (!persistable) continue;
    if (
      item.kind !== "goal_win" &&
      item.kind !== "missed" &&
      item.kind !== "partial" &&
      item.kind !== "proud_moment"
    ) {
      continue;
    }
    if (item.kind !== "proud_moment" && !item.goal_id) continue;
    const messageDay = getDateKeyInTimezone(args.receivedAt, args.timezone);
    const statedDay =
      item.occurrence_local_date && item.occurrence_local_date <= messageDay
        ? item.occurrence_local_date
        : null;
    const occurrenceUnknown = item.attribution === "explicit" && !statedDay;
    const occurredAt =
      statedDay != null
        ? occurredAtIsoFromLocalDateKey(statedDay, args.timezone) ?? args.receivedAt.toISOString()
        : args.receivedAt.toISOString();
    const modelBody = item.display_body?.trim() || "";
    const groundedBody =
      !item.existing_win_id &&
      (item.kind === "goal_win" || item.kind === "proud_moment") &&
      !modelBody &&
      item.display_title?.trim() &&
      item.grounded_action?.trim()
        ? displayBodyFromGroundedAction(item.grounded_action)
        : null;
    inputs.push({
      kind: item.kind,
      accomplishmentId,
      attribution: item.attribution,
      commitmentId: item.kind === "proud_moment" ? null : item.goal_id,
      occurredAt,
      occurrenceLocalDate: statedDay,
      occurredTimeKnown: statedDay == null && !occurrenceUnknown,
      actionFact: item.grounded_action,
      displayTitle: item.display_title,
      displayBody: modelBody || groundedBody,
      displayBodyIsArchivalDetail: Boolean(modelBody),
      whyMeaningful: item.why_meaningful,
      supportingQuote: item.supporting_quote,
      sourceType: "sms_inbound",
      sourceMessageSid: args.messageSid,
      recognitionMode: item.recognition_mode,
      questionSourceMessageSid:
        item.attribution === "accountability_reply" ? item.question_source_message_sid : null,
      questionAskedAt: item.attribution === "accountability_reply" ? item.question_asked_at : null,
      existingWinId: item.existing_win_id,
    });
  }
  return inputs;
}

export function classifyPersistedInboundAccomplishments(args: {
  inputs: readonly AccomplishmentInput[];
  saved: RecordAccomplishmentsResult | null;
  accomplishments: readonly InboundAccomplishmentItem[];
  accomplishmentIds: readonly string[];
}): ClassifiedInboundAccomplishments {
  const savedAccomplishments: InboundSolAccomplishmentFact[] = [];
  const unsavedAccomplishments: InboundSolAccomplishmentFact[] = [];
  const persisted: PersistedInboundAccomplishment[] = [];
  let goalWinFreshlyInserted = false;
  let lifeWinFreshlyInserted = false;
  let freshGoalWinId: string | null = null;
  let freshLifeWinId: string | null = null;
  let sawFreshGoalWin = false;
  let sawFreshLifeWin = false;
  const savedResult = args.saved;
  if (savedResult?.status === "rejected") {
    for (const source of args.inputs) {
      unsavedAccomplishments.push({ kind: source.kind, goal_id: source.commitmentId });
    }
  }
  if (savedResult?.status === "completed") {
    for (const item of savedResult.items) {
      const source = args.inputs[item.index];
      if (!source) continue;
      const fact = { kind: source.kind, goal_id: source.commitmentId };
      const fresh = item.status === "recorded" || item.status === "outcome_recorded";
      const replayed = item.status === "replayed";
      if (item.status === "rejected" || item.status === "failed") {
        unsavedAccomplishments.push(fact);
        continue;
      }
      if (!fresh && !replayed) continue;
      savedAccomplishments.push(fact);
      if (fresh && source.kind === "goal_win" && item.status === "recorded") {
        goalWinFreshlyInserted = true;
        if (item.winId) {
          if (sawFreshGoalWin) freshGoalWinId = null;
          else {
            sawFreshGoalWin = true;
            freshGoalWinId = item.winId;
          }
        }
      }
      if (fresh && source.kind === "proud_moment" && item.status === "recorded" && item.winId) {
        lifeWinFreshlyInserted = true;
        if (sawFreshLifeWin) freshLifeWinId = null;
        else {
          sawFreshLifeWin = true;
          freshLifeWinId = item.winId;
        }
      }
      persisted.push({ source, item, fresh, replayed });
    }
  }
  const attemptedIds = new Set(args.inputs.map((source) => source.accomplishmentId));
  for (let index = 0; index < args.accomplishments.length; index += 1) {
    const item = args.accomplishments[index];
    const accomplishmentId = args.accomplishmentIds[index];
    if (!item || !accomplishmentId || attemptedIds.has(accomplishmentId)) continue;
    unsavedAccomplishments.push({
      kind: item.kind,
      goal_id: item.kind === "proud_moment" ? null : item.goal_id,
    });
  }
  return {
    savedAccomplishments,
    unsavedAccomplishments,
    goalWinFreshlyInserted,
    lifeWinFreshlyInserted,
    freshGoalWinId,
    freshLifeWinId,
    persisted,
  };
}

export function isInboundSolMainCoachingBranch(args: {
  normalInboundV3OwnershipEligible: boolean;
  relationshipExitLaneActive: boolean;
  identityEditLaneActive: boolean;
  /** Slice 5: phrase-list Goal Change cues must not suppress Sol. Kept for call-site compatibility. */
  commitmentChangeHeuristicContext: boolean;
  conversationBrainControlTurnActive: boolean;
}): boolean {
  // Exit and identity phrase matches stay available to callers as signals.
  // They do not decide whether this is ordinary coaching. The brief judges
  // a real text-stop. Exact carrier commands never reach this branch.
  void args.relationshipExitLaneActive;
  void args.identityEditLaneActive;
  void args.commitmentChangeHeuristicContext;
  return args.normalInboundV3OwnershipEligible && !args.conversationBrainControlTurnActive;
}

export function isLikelyInboundSolMainBeforeHandoff(args: {
  relationshipExitLaneActive: boolean;
  identityEditLaneActive: boolean;
  /** Slice 5: phrase-list Goal Change cues must not suppress Sol-likely routing. */
  commitmentChangeIntentLikely: boolean;
  conversationBrainControlTurnActive: boolean;
}): boolean {
  void args.relationshipExitLaneActive;
  void args.identityEditLaneActive;
  void args.commitmentChangeIntentLikely;
  return !args.conversationBrainControlTurnActive;
}

export type InboundSolRelationshipTurnResult = {
  shouldSend: boolean;
  noSendReason: string | null;
  body: string | null;
  packet: InboundRelationshipPacket | null;
  brief: InboundCoachingBriefV1 | null;
  persistResult: InboundOutcomePersistResult;
  winResult: PersistRecognizedWinsResult | null;
  photoRequested: boolean;
  candidatePhotoTargetWinId: string | null;
  /** Validated coached goal the final SMS actually asks about. Null when it does not. */
  questionGoalId?: string | null;
  /**
   * Set when this turn asks about a temporary pending that has not yet been
   * communicated. The send path records it only after provider acceptance.
   */
  temporaryConfirmationCommitmentId?: string | null;
  forensics: Record<string, unknown>;
};

export type InboundSolFreshWinInsertProof = {
  goalWinFreshlyInserted: boolean;
  lifeWinFreshlyInserted: boolean;
};

function isFreshInsertedWin(
  entry: PersistRecognizedWinsResult["wins"][number] | undefined
): boolean {
  return (
    entry != null &&
    entry.status === "inserted" &&
    typeof entry.id === "string" &&
    entry.id.length > 0
  );
}

/** Database insert proof only. Not English. Not semantic intent. */
export function inboundSolFreshWinInsertProof(args: {
  winResult: PersistRecognizedWinsResult | null;
  persistedUserYes: boolean;
}): InboundSolFreshWinInsertProof {
  const winResult = args.winResult;
  if (!winResult) {
    return { goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false };
  }
  const at = (ordinal: 0 | 1) => winResult.wins.find((w) => w.ordinal === ordinal);
  if (args.persistedUserYes) {
    return {
      goalWinFreshlyInserted: isFreshInsertedWin(at(0)),
      lifeWinFreshlyInserted: isFreshInsertedWin(at(1)),
    };
  }
  return {
    goalWinFreshlyInserted: false,
    lifeWinFreshlyInserted: isFreshInsertedWin(at(0)),
  };
}

function photoCandidateWinId(winId: string | null): string | null {
  if (!winId) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(winId)
    ? winId
    : null;
}

function skippedPersist(skipReason: InboundOutcomePersistSkipReason): InboundOutcomePersistResult {
  return { status: "skipped", skipReason };
}

async function continueExistingTemporaryConfirmation(args: {
  clerkUserId: string;
  commitment: ActiveV2CommitmentRow | null;
  packet: InboundRelationshipPacket;
  inboundRaw: string;
  messageSid: string;
  timezone?: string | null;
  semantic: NonNullable<AcceptedCoachingDecision["goal_change"]>;
  namedGoalId: string | null;
  memberTurnToken?: string | null;
}): Promise<{
  authorization: SolGoalChangeConfirmationAuthorization;
  recordPromptForCommitmentId: string | null;
} | null> {
  const named = args.namedGoalId?.trim() || null;
  let host: ActiveV2CommitmentRow | null = null;
  if (
    args.commitment &&
    isSolOwnedTemporaryAwaitingConfirmationPending(args.commitment) &&
    (!named || named === args.commitment.id)
  ) {
    host = args.commitment;
  } else {
    const matches = args.packet.coached_goals.filter(
      (goal) => goal.pending_goal_change?.operation === "temporary_adjustment"
    );
    const chosen = named
      ? matches.find((goal) => goal.goal_id === named) ?? null
      : matches.length === 1
        ? matches[0] ?? null
        : null;
    if (!chosen) return null;
    if (args.commitment?.id === chosen.goal_id) {
      host = isSolOwnedTemporaryAwaitingConfirmationPending(args.commitment)
        ? args.commitment
        : null;
    } else {
      const loaded = await loadCommitmentById({
        clerkUserId: args.clerkUserId,
        commitmentId: chosen.goal_id,
      });
      if (!loaded.ok) throw new Error("goal_read_failed");
      host =
        loaded.commitment && isSolOwnedTemporaryAwaitingConfirmationPending(loaded.commitment)
          ? loaded.commitment
          : null;
    }
  }
  if (!host) return null;
  const confirm = await runSolTemporaryOverlayConfirmForInbound({
    clerkUserId: args.clerkUserId,
    commitment: host,
    inboundRaw: args.inboundRaw,
    messageSid: args.messageSid,
    timezone: args.timezone,
    semanticResult: args.semantic,
    memberTurnToken: args.memberTurnToken ?? null,
  });
  if (!confirm.handled) return null;
  const payload = getPendingResolutionOrNull(confirm.commitment)?.payload;
  const alreadyCommunicated =
    payload?.source === "sms_inbound" && Boolean(payload.confirmation_prompt_sent_at?.trim());
  const asking =
    confirm.authorization.temporary_adjustment_confirmation_authorized === true &&
    confirm.authorization.temporary_adjustment_apply_authorized !== true;
  return {
    authorization: confirm.authorization,
    recordPromptForCommitmentId: asking && !alreadyCommunicated ? confirm.commitment.id : null,
  };
}

/**
 * A temporary confirmation is additional evidence. It does not replace a
 * permanent goal execution the database already established on this turn.
 */
export function preservePermanentGoalExecution(
  prior: SolGoalChangeConfirmationAuthorization | null,
  next: SolGoalChangeConfirmationAuthorization
): SolGoalChangeConfirmationAuthorization {
  if (!prior) return next;
  const mutationEstablished =
    prior.mutation_result === "applied" ||
    prior.mutation_result === "replayed" ||
    prior.mutation_result === "recorded" ||
    prior.mutation_result === "unknown" ||
    prior.mutation_result === "unchanged";
  const purposeEstablished =
    prior.objective_outcome === "applied" || prior.objective_outcome === "replayed";
  if (prior.goal_plan == null && !mutationEstablished && !purposeEstablished) return next;
  return {
    ...next,
    ...(prior.goal_plan != null ? { goal_plan: prior.goal_plan } : {}),
    ...(mutationEstablished ? { mutation_result: prior.mutation_result } : {}),
    ...(prior.execution_observation != null
      ? { execution_observation: prior.execution_observation }
      : {}),
    ...(typeof prior.persisted_revision === "number"
      ? { persisted_revision: prior.persisted_revision }
      : {}),
    ...(prior.applied_operation != null ? { applied_operation: prior.applied_operation } : {}),
    ...(purposeEstablished
      ? {
          objective_outcome: prior.objective_outcome,
          objective_goal_id: prior.objective_goal_id ?? null,
          objective_posture: prior.objective_posture ?? null,
          objective_text: prior.objective_text ?? null,
        }
      : {}),
  };
}

const PENDING_PLAN_PAGE = 200;
const RESOLVED_PLAN_STATUSES = new Set(["consumed", "withdrawn", "superseded"]);

type CausalPendingRow = {
  message_sid: string;
  received_at: string;
  accepted_coaching_decision: unknown;
};

export type CausalPendingPlan = {
  plan_id: string;
  originating_message_sid: string;
  summary: string;
};

type HeldPlanRecord = {
  plan_id?: string;
  confirmation_text?: string;
  expires_at?: string;
};

function decisionObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function planTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function receiptBefore(
  row: { received_at: string; message_sid: string },
  currentReceivedAt: string,
  currentSid: string
): boolean {
  const rowTime = Date.parse(row.received_at);
  const currentTime = Date.parse(currentReceivedAt);
  if (!Number.isFinite(rowTime) || !Number.isFinite(currentTime)) return false;
  if (rowTime < currentTime) return true;
  if (rowTime > currentTime) return false;
  return row.message_sid < currentSid;
}

/** Plans still open at this receipt. A receipt on the same job does not close a sibling held operation. */
export function projectCausalPendingPlans(args: {
  rows: CausalPendingRow[];
  currentSid: string;
  currentReceivedAt: string;
  nowMs: number;
}): { plans: CausalPendingPlan[]; heldByPlanId: Map<string, HeldPlanRecord> } {
  const available = args.rows.filter((row) =>
    row.message_sid !== args.currentSid && receiptBefore(row, args.currentReceivedAt, args.currentSid)
  );
  const closed = new Set<string>();
  for (const row of available) {
    const decision = decisionObject(row.accepted_coaching_decision);
    const predecessors = decisionObject(decision?.goal_plan_predecessors);
    if (predecessors) {
      for (const [planId, value] of Object.entries(predecessors)) {
        const status = decisionObject(value)?.status;
        if (typeof status === "string" && RESOLVED_PLAN_STATUSES.has(status)) closed.add(planId);
      }
    }
    const resolution = decisionObject(decision?.goal_plan_resolution);
    const resolutionStatus = typeof resolution?.status === "string" ? resolution.status : "";
    const resolutionPlan = typeof resolution?.plan_id === "string" ? resolution.plan_id : "";
    const consumedOrigin = typeof resolution?.consumed_origin_plan_id === "string"
      ? resolution.consumed_origin_plan_id
      : "";
    if (RESOLVED_PLAN_STATUSES.has(resolutionStatus)) {
      if (resolutionPlan) closed.add(resolutionPlan);
      if (consumedOrigin) closed.add(consumedOrigin);
    }
  }
  const plans: CausalPendingPlan[] = [];
  const heldByPlanId = new Map<string, HeldPlanRecord>();
  const seen = new Set<string>();
  const ordered = [...available].sort((left, right) => {
    const time = Date.parse(left.received_at) - Date.parse(right.received_at);
    if (time !== 0) return time;
    return left.message_sid < right.message_sid ? -1 : left.message_sid > right.message_sid ? 1 : 0;
  });
  for (const row of ordered) {
    const decision = decisionObject(row.accepted_coaching_decision);
    if (!decision) continue;
    const held = decisionObject(decision.goal_plan_held);
    const heldId = typeof held?.plan_id === "string" ? held.plan_id : "";
    if (heldId && !seen.has(heldId) && !closed.has(heldId)) {
      const expires = planTime(held?.expires_at);
      if (expires != null && expires > args.nowMs) {
        seen.add(heldId);
        const record = held as HeldPlanRecord;
        heldByPlanId.set(heldId, record);
        const summary = typeof held?.confirmation_text === "string" ? held.confirmation_text.trim() : "";
        plans.push({
          plan_id: heldId,
          originating_message_sid: row.message_sid,
          summary: summary || "held goal change",
        });
      }
    }
    const authorization = decisionObject(decision.goal_plan_authorization);
    const pendingId = typeof authorization?.plan_id === "string" ? authorization.plan_id : "";
    if (
      authorization?.state === "pending" &&
      pendingId &&
      !seen.has(pendingId) &&
      !closed.has(pendingId)
    ) {
      const pending = decisionObject(decision.goal_plan_pending);
      const expires = planTime(pending?.expires_at);
      if (expires == null || expires <= args.nowMs) continue;
      seen.add(pendingId);
      plans.push({
        plan_id: pendingId,
        originating_message_sid: row.message_sid,
        summary: "pending goal change",
      });
    }
  }
  return { plans, heldByPlanId };
}

async function loadCausalPendingGoalPlans(args: {
  clerkUserId: string;
  messageSid: string;
  nowMs: number;
}): Promise<{ plans: CausalPendingPlan[]; heldByPlanId: Map<string, HeldPlanRecord> }> {
  const empty = { plans: [], heldByPlanId: new Map<string, HeldPlanRecord>() };
  const current = await supabaseServer
    .from("sms_inbound_messages")
    .select("message_sid, received_at")
    .eq("message_sid", args.messageSid)
    .eq("clerk_user_id", args.clerkUserId)
    .maybeSingle();
  const currentReceivedAt = typeof current.data?.received_at === "string" ? current.data.received_at : "";
  if (current.error || !currentReceivedAt) return empty;
  const messages: Array<{ message_sid: string; received_at: string }> = [];
  const pushPage = (rows: Array<{ message_sid?: unknown; received_at?: unknown }> | null) => {
    messages.push(...(rows ?? []).flatMap((row) => {
      const sid = typeof row.message_sid === "string" ? row.message_sid : "";
      const receivedAt = typeof row.received_at === "string" ? row.received_at : "";
      return sid && receivedAt ? [{ message_sid: sid, received_at: receivedAt }] : [];
    }));
  };
  for (let offset = 0; ; offset += PENDING_PLAN_PAGE) {
    const page = await supabaseServer
      .from("sms_inbound_messages")
      .select("message_sid, received_at")
      .eq("clerk_user_id", args.clerkUserId)
      .lt("received_at", currentReceivedAt)
      .order("received_at", { ascending: true })
      .order("message_sid", { ascending: true })
      .range(offset, offset + PENDING_PLAN_PAGE - 1);
    if (page.error) return empty;
    pushPage(page.data);
    if ((page.data ?? []).length < PENDING_PLAN_PAGE) break;
  }
  for (let offset = 0; ; offset += PENDING_PLAN_PAGE) {
    const page = await supabaseServer
      .from("sms_inbound_messages")
      .select("message_sid, received_at")
      .eq("clerk_user_id", args.clerkUserId)
      .eq("received_at", currentReceivedAt)
      .lt("message_sid", args.messageSid)
      .order("message_sid", { ascending: true })
      .range(offset, offset + PENDING_PLAN_PAGE - 1);
    if (page.error) return empty;
    pushPage(page.data);
    if ((page.data ?? []).length < PENDING_PLAN_PAGE) break;
  }
  const decisions = new Map<string, unknown>();
  for (let index = 0; index < messages.length; index += PENDING_PLAN_PAGE) {
    const sids = messages.slice(index, index + PENDING_PLAN_PAGE).map((row) => row.message_sid);
    if (sids.length === 0) continue;
    const jobs = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("message_sid, accepted_coaching_decision")
      .in("message_sid", sids);
    if (jobs.error) return empty;
    for (const row of jobs.data ?? []) {
      if (typeof row.message_sid === "string") decisions.set(row.message_sid, row.accepted_coaching_decision);
    }
  }
  return projectCausalPendingPlans({
    rows: messages.map((row) => ({
      ...row,
      accepted_coaching_decision: decisions.get(row.message_sid) ?? null,
    })),
    currentSid: args.messageSid,
    currentReceivedAt,
    nowMs: args.nowMs,
  });
}

export async function runInboundSolRelationshipTurn(args: {
  clerkUserId: string;
  timezone: string;
  /** Raw Clerk timezone for Daily Texts. Missing is unknown, not a default zone. */
  clerkTimezone?: unknown;
  commitment: ActiveV2CommitmentRow | null;
  /** When true, goal changes run after accomplishments and use the stored decision. */
  applyGoalChanges?: boolean;
  onboardingCompleted?: boolean;
  latestInboundText: string;
  messageSid: string;
  recentEventsNewestFirst: V2EventRowForAi[];
  gatedDecision: V2InboundGatedDecision;
  classifierEventType: V2InboundEventType;
  classifierNormalizedHint: string | null;
  exclusiveLaneOwnsTurn: boolean;
  /** Ownership token from v2_claim_inbound_member_turn. Absent only outside the cron. */
  memberTurnToken?: string | null;
  /**
   * Texting relationship-exit phrases. Sol still judges the opt-out hold.
   * Accountability, wins, evidence, and standing memory do not commit,
   * and the writer receives the existing relationship-exit guardrails.
   */
  relationshipBoundaryTurn?: boolean;
  pendingConfirmationConflict: boolean;
  /** Webhook enqueue time (job.created_at). Authoritative product day. */
  receivedAt?: Date | string | null;
  /** Current coalesced turn SIDs: split-suppressed + newest claimed job. */
  currentTurnMessageSids?: string[];
  goalChangeConfirmationAuthorization?: SolGoalChangeConfirmationAuthorization | null;
  /** Server already knows a planned interruption for this turn. */
  plannedInterruptionKnown?: boolean;
}): Promise<InboundSolRelationshipTurnResult> {
  const baseForensics: Record<string, unknown> = {
    inbound_sol_interpreter_model: INBOUND_SOL_INTERPRETER_MODEL,
    inbound_sol_writer_model: INBOUND_SOL_WRITER_MODEL,
    inbound_sol_reasoning_effort: INBOUND_SOL_INTERPRETER_REASONING_EFFORT,
    inbound_sol_inbound_preview: previewInboundText(args.latestInboundText),
    inbound_sol_inbound_hash: hashInboundText(args.latestInboundText),
    reply_source: "inbound_sol_relationship_turn",
    v3_lane_reply_source: "inbound_sol_relationship_turn",
    branch_name: "inbound_sol_main",
    route_purpose: "normal_inbound_reply",
  };

  const noSend = (
    noSendReason: string,
    extras?: Partial<InboundSolRelationshipTurnResult>
  ): InboundSolRelationshipTurnResult => ({
    shouldSend: false,
    noSendReason,
    packet: extras?.packet ?? null,
    brief: extras?.brief ?? null,
    persistResult: extras?.persistResult ?? skippedPersist("sol_not_applicable"),
    winResult: extras?.winResult ?? null,
    body: typeof extras?.body === "string" ? extras.body : null,
    photoRequested: extras?.photoRequested === true,
    candidatePhotoTargetWinId: extras?.candidatePhotoTargetWinId ?? null,
    forensics: {
      ...baseForensics,
      ...(extras?.forensics ?? {}),
      inbound_sol_no_send_reason: noSendReason,
      no_send_reason: noSendReason,
    },
  });

  const loaded = await loadInboundRelationshipPacket({
    clerkUserId: args.clerkUserId,
    timezone: args.timezone,
    commitment: args.commitment,
    latestInboundText: args.latestInboundText,
    latestInboundMessageSid: args.messageSid,
    receivedAt: args.receivedAt,
    currentTurnMessageSids: args.currentTurnMessageSids,
    clerkTimezone: args.clerkTimezone,
  });

  if (!loaded.ok) {
    return noSend(`packet_${loaded.error}`);
  }

  let packet = loaded.packet;
  const threadHash = hashInboundRelationshipThread(packet.exact_thread.messages);
  baseForensics.inbound_sol_thread_hash = threadHash;
  baseForensics.inbound_sol_historical_evidence_count = packet.historical_evidence.length;

  const stored = await loadAcceptedCoachingDecision(args.messageSid);
  if (!stored.ok) throw new Error("accepted_decision_read_failed");
  let decision: AcceptedCoachingDecision = stored.decision ?? {
    version: ACCEPTED_COACHING_DECISION_VERSION,
    goal_change: null,
    goal_request_id: stableRequestUuid(`${args.messageSid}:goal`),
    brief: null,
    accomplishment_ids: [],
  };
  let persistedRevision: number | null = stored.decision ? (stored.decision.revision ?? 0) : null;
  const commitDecision = async (
    next: AcceptedCoachingDecision
  ): Promise<AcceptedCoachingDecision> => {
    const current = await loadAcceptedCoachingDecision(args.messageSid);
    if (!current.ok) throw new Error("accepted_decision_read_failed");
    const storedAuthority = current.decision?.temporary_authority;
    const withReceipt = keepStoredOverlayReceipt(next, current.decision);
    const withAuthority = storedAuthority
      ? { ...withReceipt, temporary_authority: storedAuthority }
      : withReceipt;
    const stored = omitTemporaryGoalChangeBesidePlan(withAuthority);
    const expectedRevision = current.decision
      ? (current.decision.revision ?? 0)
      : persistedRevision;
    const saved = await saveAcceptedCoachingDecision({
      messageSid: args.messageSid,
      decision: stored.decision,
      expectedRevision,
      turnToken: args.memberTurnToken,
    });
    if (!saved.ok) {
      throw new Error(
        saved.error === "conflict" ? "accepted_decision_conflict" : "accepted_decision_write_failed"
      );
    }
    persistedRevision = saved.revision;
    const authoritative =
      next.goal_plan_authorization ||
      next.goal_plan_held ||
      next.goal_plan_predecessors ||
      next.goal_plan_question ||
      next.goal_plan_pending;
    if (!authoritative) return { ...withAuthority, revision: saved.revision };
    const reread = await loadAcceptedCoachingDecision(args.messageSid);
    if (!reread.ok || !reread.decision || reread.decision.revision !== saved.revision) {
      throw new Error("accepted_decision_read_failed");
    }
    return stored.omitted
      ? { ...reread.decision, goal_change: next.goal_change }
      : reread.decision;
  };
  if (decision.exceptional_stop_lane && !args.exclusiveLaneOwnsTurn) {
    return noSend("exceptional_lane_retained", {
      packet,
      persistResult: skippedPersist("sol_not_applicable"),
    });
  }
  if (
    args.applyGoalChanges === true &&
    decision.goal_change == null &&
    decision.goal_interpretation == null &&
    !decision.goal_plan_authorization &&
    decision.exceptional_stop_lane == null
  ) {
    const goalInput = buildSolGoalChangeSemanticInputFromPacket({
      packet,
      canonicalBehaviorStatement:
        packet.coached_goals.length === 1 ? packet.coached_goals[0]?.statement ?? "" : "",
      plannedInterruptionKnown: args.plannedInterruptionKnown === true,
    });
    const pendingPlans = await loadCausalPendingGoalPlans({
      clerkUserId: args.clerkUserId,
      messageSid: args.messageSid,
      nowMs: loaded.receivedAt.getTime(),
    });
    goalInput.pending_goal_plans = pendingPlans.plans;
    const goalInterpreted = await runSolGoalChangeSemanticInterpreter({ input: goalInput });
    if (!goalInterpreted.ok || !goalInterpreted.result) {
      baseForensics.inbound_sol_goal_interpreter_failed = goalInterpreted.ok
        ? "missing_result"
        : goalInterpreted.error;
    } else {
      const interpreted = goalInterpreted.result;
      const supplied = goalInput.pending_goal_plans ?? [];
      const originHeldRaw = (interpreted.confirms_plan_id
        ? pendingPlans.heldByPlanId.get(interpreted.confirms_plan_id) ?? null
        : null) as GoalPlanHeld | null;
      const goals = [
        ...packet.coached_goals.flatMap((goal) => {
          if (!goal.goal_id || !goal.updated_at) return [];
          return [{
            id: goal.goal_id,
            updated_at: goal.updated_at,
            status: "active",
            statement: goal.statement,
            title: null,
            cadence: goal.cadence_kind === "non_daily" ? "non_daily" as const : "daily" as const,
          }];
        }),
        ...packet.saved_goals.goals.flatMap((goal) => {
          if (!goal.goal_id || !goal.updated_at) return [];
          return [{
            id: goal.goal_id,
            updated_at: goal.updated_at,
            status: goal.status,
            statement: goal.statement,
            title: null,
            cadence: goal.cadence_kind === "non_daily" ? "non_daily" as const : "daily" as const,
          }];
        }),
      ];
      const visibleIds = new Set(goals.map((goal) => goal.id));
      const needsVersion = (interpreted.operations ?? []).some(
        (operation) =>
          (operation.goal_id && !visibleIds.has(operation.goal_id)) ||
          (operation.incoming_goal_id && !visibleIds.has(operation.incoming_goal_id))
      );
      if (
        (packet.coached_goals.some((goal) => !goal.updated_at) ||
          packet.saved_goals.goals.some((goal) => goal.goal_id && !goal.updated_at)) &&
        needsVersion
      ) {
        throw new Error("goal_snapshot_incomplete");
      }
      const authority = acceptInterpretedGoalAuthority({
        planId: decision.goal_request_id,
        messageSid: args.messageSid,
        interpreted,
        goals,
        activeGoalIds: packet.coached_goals.map((goal) => goal.goal_id),
        nowMs: loaded.receivedAt.getTime(),
        suppliedPlanIds: supplied.map((plan) => plan.plan_id),
        originHeld: originHeldRaw,
      });
      decision = {
        ...decision,
        goal_interpretation: authority.goal_interpretation,
        goal_change: authority.goal_change,
        goal_plan_authorization: authority.goal_plan_authorization as unknown as Record<string, unknown> | null,
        goal_plan_held: authority.goal_plan_held as unknown as Record<string, unknown> | null,
        goal_plan_predecessors: authority.goal_plan_predecessors,
        goal_plan_pending: authority.goal_plan_pending,
        goal_plan_confirmed_origin: authority.goal_plan_confirmed_origin,
      };
    }
    const objective = decision.goal_change?.goal_change;
    const objectiveGoalId = objective?.objective_goal_id?.trim() || "";
    if (objective?.objective_posture && objectiveGoalId && decision.objective_binding === undefined) {
      const coached = packet.coached_goals.find((goal) => goal.goal_id === objectiveGoalId);
      const saved = packet.saved_goals.goals.find((goal) => goal.goal_id === objectiveGoalId);
      const seen = coached ?? saved ?? null;
      decision = {
        ...decision,
        objective_binding: seen
          ? {
              goal_id: objectiveGoalId,
              seen_posture: seen.objective_posture ?? null,
              seen_text: seen.overarching_objective ?? null,
            }
          : null,
      };
    }
    const change = decision.goal_change?.goal_change;
    if (
      change &&
      (change.confirms_existing_pending ||
        change.rejects_existing_pending ||
        change.modifies_existing_pending_candidate) &&
      !Object.prototype.hasOwnProperty.call(decision, "pending_binding")
    ) {
      decision = {
        ...decision,
        pending_binding: await capturePendingBinding({
          clerkUserId: args.clerkUserId,
          semantic: decision.goal_change!,
        }),
      };
    }
    decision = await commitDecision(decision);
  }
  let brief = decision.brief;
  let lifetimeSnapshotOutOfBound = false;
  const ownedTurnSids = [
    ...new Set(
      [args.messageSid, ...(args.currentTurnMessageSids ?? [])]
        .map((sid) => sid.trim())
        .filter(Boolean)
    ),
  ];
  const causalCutoff = await authoritativeOwnedTurnReceiptIso({
    clerkUserId: args.clerkUserId,
    messageSids: ownedTurnSids,
  });
  if (brief && decision.lifetime_evidence_snapshot && !packet.lifetime_memory) {
    const boundaryNow = await readMemoryBoundaryEpoch(args.clerkUserId);
    const blocked = await supabaseServer.rpc("sms_account_deletion_member_blocked", {
      p_clerk_user_id: args.clerkUserId,
    });
    const deletionBlocked = !blocked.error && blocked.data === true;
    if (brief.inbound.memory_boundary || boundaryNow.withhold || deletionBlocked) {
      packet = {
        ...packet,
        lifetime_memory: null,
        lifetime_boundary: { persistence: boundaryNow.withhold ? "applied" : "failed" },
      };
    } else if (!deletionBlocked && boundaryNow.ok && !boundaryNow.withhold) {
      const bounded = boundLifetimeInterpreter({
        interpreter: decision.lifetime_evidence_snapshot,
        cutoffIso: causalCutoff,
      });
      if (causalCutoff && bounded.removedOutOfBound) {
        lifetimeSnapshotOutOfBound = true;
        packet = { ...packet, lifetime_memory: null };
      } else {
        packet = { ...packet, lifetime_memory: causalCutoff ? bounded.interpreter : null };
      }
    }
  }
  if (lifetimeSnapshotOutOfBound && args.exclusiveLaneOwnsTurn !== true) {
    return noSend("lifetime_snapshot_out_of_bound", {
      packet,
      brief,
      forensics: { lifetime_snapshot_out_of_bound: true },
    });
  }
  if (
    brief &&
    (decision.lifetime_evidence_snapshot?.episodes?.length ?? 0) > 0 &&
    !causalCutoff &&
    args.exclusiveLaneOwnsTurn !== true
  ) {
    throw new Error("stored_snapshot_receipt_unreadable");
  }
  if (!brief) {
    const excludeEvidenceIds = [
      ...packet.exact_thread.messages.flatMap((message) => {
        const id = typeof message.source_id === "string" ? message.source_id.trim() : "";
        if (!id) return [];
        return id.includes(":") ? [id] : [`inbound:${id}`, `outbound:${id}`];
      }),
      ...ownedTurnSids.flatMap((sid) => [`inbound:${sid}`, `outbound:${sid}`]),
    ];
    const lifetime = await retrieveLifetimeMemory({
      clerkUserId: args.clerkUserId,
      mode: "reactive",
      queryText: args.latestInboundText.trim().slice(0, 1500),
      excludeEvidenceIds,
      threadBodies: packet.exact_thread.messages.map((message) => message.body),
      beforeIso: causalCutoff,
      localDate: packet.message_for.local_date,
    });
    baseForensics.lifetime_memory_retrieval = lifetime.diagnostics;
    if (lifetime.interpreter && lifetime.interpreter.episodes.length > 0) {
      packet = { ...packet, lifetime_memory: lifetime.interpreter };
    }
    packet = {
      ...packet,
      semantic_allocation: decision.goal_interpretation?.answer_target ?? null,
    };
    const interpreted = await runInboundSolBriefInterpreter({ packet });
    baseForensics.inbound_sol_retry_interpreter = interpreted.capture.retry_occurred;
    if (!interpreted.ok) {
      return noSend(`interpreter_${interpreted.error}`, {
        packet,
        persistResult: skippedPersist("sol_not_applicable"),
        forensics: { inbound_sol_retry_interpreter: interpreted.capture.retry_occurred },
      });
    }
    brief = alignInboundBriefGoalToSuppliedContext(interpreted.brief, packet.coached_goals);
    decision = {
      ...decision,
      brief,
      lifetime_evidence_snapshot: packet.lifetime_memory ?? null,
      accomplishment_ids: brief.inbound.accomplishments.map((_, index) =>
        stableRequestUuid(`${args.messageSid}:accomplishment:${index}`)
      ),
    };
    decision = await commitDecision(decision);
  }
  Object.assign(baseForensics, compactInboundSolBriefForTelemetry(brief));

  if (brief.inbound.likely_all_proactive_sms_stop === "yes") {
    const openSid = await findOpenSmsOptOutReviewMessageSid(args.clerkUserId);
    if (openSid && openSid !== args.messageSid) {
      return noSend("sms_opt_out_review_already_open", {
        packet,
        brief,
        body: SMS_OPT_OUT_REVIEW_ACK_BODY,
        forensics: { inbound_sol_sms_opt_out_review_already_open: openSid },
      });
    }
    return noSend("sms_opt_out_review", {
      packet,
      brief,
      forensics: { inbound_sol_sms_opt_out_review: true },
    });
  }

  let textScheduleFact: TextScheduleWriterFact = writerFactFromPlan({
    plan: null,
    current: packet.text_schedule_now ?? null,
    receipt: decision.text_schedule_result ?? null,
    at: loaded.receivedAt,
  });
  if (!decision.text_schedule_result && args.memberTurnToken) {
    const scheduleDecision = brief.inbound.text_schedule ?? EMPTY_TEXT_SCHEDULE;
    const storedPlan = decision.text_schedule_plan?.version === "text_schedule_plan_v1"
      ? decision.text_schedule_plan
      : null;
    const plan = storedPlan ?? buildTextSchedulePlan({
      decision: scheduleDecision,
      now: packet.text_schedule_now ?? {
        readable: false,
        explicit: false,
        timezone: null,
        timezone_known: false,
        timezone_source: "unreadable",
        days: [],
        paused: "no",
        pause_until: null,
        legacy_cadence: null,
        weekend_restriction: null,
        seen: null,
        local_date: null,
        zone_local_dates: {},
      },
      messageSid: args.messageSid,
      turnToken: args.memberTurnToken,
      expectedRevision: persistedRevision ?? 0,
      anchoredAt: loaded.receivedAt.toISOString(),
    });
    if (!storedPlan && (plan.commit || plan.withheld)) {
      decision = await commitDecision({ ...decision, text_schedule_plan: plan });
    }
    const unresolvedQuestion =
      packet.hard_state.open_coach_question?.pending === true
      || packet.hard_state.pending_goal_change != null
      || packet.coached_goals.some(
        (goal) => goal.open_question?.pending === true || goal.pending_goal_change != null
      );
    if (
      plan.commit
      && independentScheduleSurvivesAllocation(
        decision.goal_interpretation?.answer_target,
        scheduleDecision,
        unresolvedQuestion,
      )
    ) {
      const commit = {
        ...plan.commit,
        expected_revision: persistedRevision ?? 0,
      };
      const executed = await executeTextSchedulePlan({
        clerkUserId: args.clerkUserId,
        plan: { ...plan, commit },
      });
      if (!executed.ok && executed.error.includes("inbound_turn_not_owned")) {
        throw new Error("inbound_turn_lost");
      }
      if (executed.ok) {
        persistedRevision = executed.revision;
        decision = carryTextScheduleResult(
          { ...decision, text_schedule_plan: plan },
          { revision: executed.revision, text_schedule_result: executed.receipt }
        );
        textScheduleFact = writerFactFromPlan({
          plan,
          current: packet.text_schedule_now ?? null,
          receipt: executed.receipt,
          at: loaded.receivedAt,
        });
      } else {
        textScheduleFact = writerFactFromPlan({
          plan,
          current: packet.text_schedule_now ?? null,
          receipt: null,
          transport: executed.transport,
          confirmedError: executed.error,
          at: loaded.receivedAt,
        });
      }
    } else {
      textScheduleFact = writerFactFromPlan({
        plan,
        current: packet.text_schedule_now ?? null,
        receipt: null,
        at: loaded.receivedAt,
      });
    }
  }

  const commitment = args.commitment;
  let goalChangeAuthorization = args.goalChangeConfirmationAuthorization ?? null;
  let temporaryConfirmationCommitmentId: string | null = null;
  let stagedTemporaryPendingThisTurn = false;
  const phraseWithoutConfirmedStop = args.relationshipBoundaryTurn === true;
  const relationshipBoundaryTurn = args.relationshipBoundaryTurn === true && !phraseWithoutConfirmedStop;
  const exclusiveLaneOwnsTurn = args.exclusiveLaneOwnsTurn === true && !phraseWithoutConfirmedStop;
  if (relationshipBoundaryTurn) {
    baseForensics.inbound_sol_relationship_boundary = true;
  }

  const persistResult: InboundOutcomePersistResult = skippedPersist("sol_not_applicable");
  let goalWinFreshlyInserted = false;
  let freshGoalWinId: string | null = null;
  let lifeWinFreshlyInserted = false;
  let photoWinId: string | null = null;
  let freshLifeWinId: string | null = null;
  const savedAccomplishments: InboundSolAccomplishmentFact[] = [];
  const unsavedAccomplishments: InboundSolAccomplishmentFact[] = [];
  const accountabilityQuestionIds = new Set<string>();

  if (args.memberTurnToken) {
    const held = await supabaseServer.rpc("v2_hold_inbound_member_turn", {
      p_message_sid: args.messageSid,
      p_turn_token: args.memberTurnToken,
      p_renew_seconds: 240,
      p_expected_clerk_user_id: args.clerkUserId,
    });
    if (held.error || held.data !== true) throw new Error("inbound_turn_lost");
  }

  if (!relationshipBoundaryTurn && !exclusiveLaneOwnsTurn) {
    const inputs = buildInboundSolAccomplishmentInputs({
      accomplishments: brief.inbound.accomplishments,
      accomplishmentIds: decision.accomplishment_ids,
      answerTarget: decision.goal_interpretation?.answer_target,
      suppliedGoalCount: packet.coached_goals.length + packet.saved_goals.goals.length,
      messageSid: args.messageSid,
      receivedAt: loaded.receivedAt,
      timezone: args.timezone,
    });
    let persistedResult: RecordAccomplishmentsResult | null = null;
    if (inputs.length > 0) {
      persistedResult = await recordAccomplishments({
        clerkUserId: args.clerkUserId,
        items: inputs,
        turn: { messageSid: args.messageSid, token: args.memberTurnToken ?? null },
      });
      if (persistedResult.status === "failed" || persistedResult.status === "invalid_response") {
        throw new Error("accomplishment_persistence_failed");
      }
    }
    const classified = classifyPersistedInboundAccomplishments({
      inputs,
      saved: persistedResult,
      accomplishments: brief.inbound.accomplishments,
      accomplishmentIds: decision.accomplishment_ids,
    });
    savedAccomplishments.push(...classified.savedAccomplishments);
    unsavedAccomplishments.push(...classified.unsavedAccomplishments);
    goalWinFreshlyInserted = classified.goalWinFreshlyInserted;
    lifeWinFreshlyInserted = classified.lifeWinFreshlyInserted;
    freshGoalWinId = classified.freshGoalWinId;
    freshLifeWinId = classified.freshLifeWinId;
    for (const row of classified.persisted) {
      const source = row.source;
      const item = row.item;
      const fresh = row.fresh;
      const replayed = row.replayed;
      const outcomeDay = getDateKeyInTimezone(new Date(source.occurredAt), args.timezone);
          const reportDay = getDateKeyInTimezone(loaded.receivedAt, args.timezone);
          if (
            item.eventId &&
            source.commitmentId &&
            source.attribution !== "explicit" &&
            outcomeDay === reportDay &&
            (source.kind === "goal_win" || source.kind === "missed" || source.kind === "partial")
          ) {
            const applied = decision.consequences_applied ?? [];
            if (!applied.includes(source.accomplishmentId)) {
              const eventType =
                source.kind === "goal_win" ? "user_yes" : source.kind === "missed" ? "user_no" : "user_partial";
              const effects = await applySolInboundOutcomeSideEffects({
                commitmentId: source.commitmentId,
                persistResult: {
                  status: replayed ? "duplicate" : "inserted",
                  eventType,
                  eventId: item.eventId,
                  idempotencyKey: source.accomplishmentId,
                  overrideGatedNoWrite: false,
                },
              });
              if (effects.recomputed !== true) {
                throw new Error("outcome_side_effects_incomplete");
              }
              decision = await commitDecision({
                ...decision,
                consequences_applied: [...applied, source.accomplishmentId],
              });
            }
          }
          if (
            brief.inbound.pending_photo_relation.relation === "current_turn_win" &&
            source.kind !== "missed" &&
            item.winId &&
            source.actionFact &&
            source.actionFact === brief.inbound.pending_photo_relation.target_grounded_action
          ) {
            if (fresh) photoWinId = photoWinId ? null : item.winId;
          }
          if (
            fresh &&
            source.attribution === "accountability_reply" &&
            source.questionSourceMessageSid &&
            source.commitmentId
          ) {
            const goal = packet.coached_goals.find((row) => row.goal_id === source.commitmentId);
            const question = goal?.open_question;
            if (
              question?.pending &&
              question.source_message_sid === source.questionSourceMessageSid &&
              question.asked_at === source.questionAskedAt
            ) {
              accountabilityQuestionIds.add(question.source_message_sid);
              await applySolAnsweredOpenCoachQuestion({
                commitmentId: source.commitmentId,
                clerkUserId: args.clerkUserId,
                messageSid: args.messageSid,
                expectedOpenQuestion: question,
                answeredQuestion: {
                  question: question.text,
                  answer: packet.latest_inbound_text,
                },
                canonicalHumanTurnText: packet.latest_inbound_text,
              });
            }
          }
    }
    const answered = brief.conversation_continuity.answered_question;
    if (answered && answered !== "unknown" && commitment) {
      const named = packet.coached_goals.find(
        (goal) =>
          goal.open_question?.text === answered.question &&
          goal.open_question.source_message_sid &&
          !accountabilityQuestionIds.has(goal.open_question.source_message_sid)
      );
      if (named?.open_question) {
        await applySolAnsweredOpenCoachQuestion({
          commitmentId: named.goal_id,
          clerkUserId: args.clerkUserId,
          messageSid: args.messageSid,
          expectedOpenQuestion: named.open_question,
          answeredQuestion: answered,
          canonicalHumanTurnText: packet.latest_inbound_text,
        });
      }
    }
  }

  baseForensics.inbound_sol_persist_status = persistResult.status;
  if (persistResult.status === "skipped") {
    baseForensics.inbound_sol_persist_skip_reason = persistResult.skipReason;
  } else if (persistResult.status === "inserted" || persistResult.status === "duplicate") {
    baseForensics.inbound_sol_persist_event_type = persistResult.eventType;
    baseForensics.inbound_truth_persist_event_type = persistResult.eventType;
    baseForensics.inbound_truth_persist_succeeded_before_writer = true;
    if (persistResult.eventType === "user_yes") {
      baseForensics.proof_persisted_before_writer = true;
      baseForensics.proof_persisted_event_type = "user_yes";
    }
  } else {
    baseForensics.inbound_truth_persist_succeeded_before_writer = false;
  }

  baseForensics.inbound_sol_memory_recomputed = goalWinFreshlyInserted || lifeWinFreshlyInserted;
  baseForensics.inbound_sol_blocker_capture_pending = null;

  const winResult: PersistRecognizedWinsResult | null = photoWinId
    ? {
        attempted: 1,
        persisted: 1,
        conflicts: 0,
        failed: 0,
        allDurable: true,
        wins: [
          {
            ordinal: 0,
            id: photoWinId,
            status: "inserted",
            idempotency_key: null,
          },
        ],
      }
    : null;
  const persistedUserYes = goalWinFreshlyInserted;

  if (args.applyGoalChanges === true && !relationshipBoundaryTurn) {
    const onboarded =
      args.onboardingCompleted ??
      (await getClerkPublicMetadata(args.clerkUserId)).onboardingCompleted === true;
    goalChangeAuthorization = await applyAcceptedGoalChange({
      clerkUserId: args.clerkUserId,
      messageSid: args.messageSid,
      inboundText: args.latestInboundText,
      decision,
      onboardingCompleted: onboarded,
      timezone: args.timezone,
      plannedInterruptionKnown: args.plannedInterruptionKnown === true,
      turn: { messageSid: args.messageSid, token: args.memberTurnToken ?? null },
    });
    if (typeof goalChangeAuthorization.persisted_revision === "number") {
      persistedRevision = goalChangeAuthorization.persisted_revision;
    }
    const storedIntent = decision.goal_change?.goal_change.intent;
    if (
      decision.goal_change &&
      (storedIntent === "temporary_adjustment" ||
        storedIntent === "possible_saved_replace" ||
        decision.goal_change.goal_change.reverts_active_temporary_overlay ||
        decision.goal_change.goal_change.rejects_existing_pending)
    ) {
      const namedId = decision.goal_change.goal_change.goal_id;
      const named = namedId
        ? await loadCommitmentById({ clerkUserId: args.clerkUserId, commitmentId: namedId })
        : { ok: true as const, commitment: args.commitment };
      if (!named.ok) throw new Error("goal_read_failed");
      if (named.commitment && authorizedTemporaryChoice(decision.goal_change)) {
        let semantic = decision.goal_change;
        if (!semantic.goal_change.goal_id?.trim()) {
          semantic = {
            ...semantic,
            goal_change: { ...semantic.goal_change, goal_id: named.commitment.id },
          };
          const interpreted = decision.goal_interpretation;
          decision = await commitDecision({
            ...decision,
            goal_change: semantic,
            goal_interpretation:
              interpreted && !interpreted.goal_change.goal_id?.trim()
                ? {
                    ...interpreted,
                    goal_change: { ...interpreted.goal_change, goal_id: named.commitment.id },
                  }
                : interpreted,
          });
          semantic = decision.goal_change ?? semantic;
        }
        const applied = await applyClearSolTemporaryOverlayForInbound({
          clerkUserId: args.clerkUserId,
          commitment: named.commitment,
          inboundRaw: args.latestInboundText,
          messageSid: args.messageSid,
          memberTurnToken: args.memberTurnToken ?? null,
          timezone: args.timezone,
          semantic,
        });
        if (applied.applied) {
          goalChangeAuthorization = preservePermanentGoalExecution(
            goalChangeAuthorization,
            applied.authorization
          );
          stagedTemporaryPendingThisTurn = true;
        }
      }
      if (named.commitment && !stagedTemporaryPendingThisTurn) {
        const opened = await runSolGoalChangePendingOpenForInbound({
          clerkUserId: args.clerkUserId,
          commitment: named.commitment,
          inboundRaw: args.latestInboundText,
          messageSid: args.messageSid,
          plannedInterruptionKnown: args.plannedInterruptionKnown === true,
          timezone: args.timezone,
          semanticResult: decision.goal_change,
          memberTurnToken: args.memberTurnToken ?? null,
        });
        goalChangeAuthorization = preservePermanentGoalExecution(
          goalChangeAuthorization,
          opened.authorization
        );
        stagedTemporaryPendingThisTurn = opened.forensics.pending_write_applied === true;
      }
    }
    const clarifiedGoalChange = decision.goal_change?.goal_change.needs_clarification === true;
    if (!exclusiveLaneOwnsTurn && !stagedTemporaryPendingThisTurn && !clarifiedGoalChange) {
      const continued = await continueExistingTemporaryConfirmation({
        clerkUserId: args.clerkUserId,
        commitment,
        packet,
        inboundRaw: args.latestInboundText,
        messageSid: args.messageSid,
        timezone: args.timezone,
        semantic: decision.goal_change ?? emptySolGoalChangeSemanticResult(),
        namedGoalId: decision.goal_change?.goal_change.goal_id ?? null,
        memberTurnToken: args.memberTurnToken ?? null,
      });
      if (continued) {
        goalChangeAuthorization = preservePermanentGoalExecution(
          goalChangeAuthorization,
          continued.authorization
        );
        temporaryConfirmationCommitmentId = continued.recordPromptForCommitmentId;
      }
    }
  }

  const forgetRestrictedCapture = boundaryForgetsNewCapture(brief.inbound.memory_boundary);
  if (!relationshipBoundaryTurn && !forgetRestrictedCapture) try {
    const evidencePersist = await persistSolInboundUserEvidence({
      clerkUserId: args.clerkUserId,
      messageSid: args.messageSid,
      latestInboundText: packet.latest_inbound_text,
      occurredAtIso: loaded.receivedAt.toISOString(),
      durableUserEvidence: brief.inbound.durable_user_evidence,
      turn: args.memberTurnToken
        ? { messageSid: args.messageSid, token: args.memberTurnToken }
        : null,
    });
    baseForensics.inbound_sol_durable_user_evidence_persist_status = evidencePersist.status;
  } catch (err) {
    console.warn("[inbound-sol-user-evidence-persist-failed]", {
      message_sid: args.messageSid,
      error: err instanceof Error ? err.message.slice(0, 120) : "unknown",
    });
    baseForensics.inbound_sol_durable_user_evidence_persist_status = "failed";
  }

  const oldMemoryItems = packet.coach_relationship_memory_items ?? [];
  baseForensics.inbound_sol_coach_relationship_memory_old_item_count =
    oldMemoryItems.length;
  let relationshipReceipt: CoachRelationshipMemoryReceipt = brief.inbound.memory_clarification
    ? "ambiguous"
    : "none";
  if (!relationshipBoundaryTurn && !brief.inbound.memory_clarification) try {
    const proposed = brief.inbound.coach_relationship_memory_changes;
    const standingChanges = forgetRestrictedCapture
      ? {
          add: [],
          update: [],
          delete: proposed?.delete ?? [],
        }
      : proposed;
    const memoryPersist = await persistSolCoachRelationshipMemory({
      clerkUserId: args.clerkUserId,
      changes: standingChanges,
      oldItems: oldMemoryItems,
      turn: args.memberTurnToken
        ? { messageSid: args.messageSid, token: args.memberTurnToken }
        : null,
    });
    baseForensics.inbound_sol_coach_relationship_memory_persist_status =
      memoryPersist.status;
    baseForensics.inbound_sol_coach_relationship_memory_add_count =
      memoryPersist.add_count;
    baseForensics.inbound_sol_coach_relationship_memory_update_count =
      memoryPersist.update_count;
    baseForensics.inbound_sol_coach_relationship_memory_delete_count =
      memoryPersist.delete_count;
    baseForensics.inbound_sol_coach_relationship_memory_old_total_chars =
      memoryPersist.old_total_chars;
    if (memoryPersist.new_item_count != null) {
      baseForensics.inbound_sol_coach_relationship_memory_new_item_count =
        memoryPersist.new_item_count;
    }
    if (memoryPersist.new_total_chars != null) {
      baseForensics.inbound_sol_coach_relationship_memory_new_total_chars =
        memoryPersist.new_total_chars;
    }
    if (memoryPersist.status === "validation_rejected") {
      relationshipReceipt = "validation_rejected";
    } else if (memoryPersist.status !== "applied") {
      relationshipReceipt = "failed";
    } else {
      const kind = relationshipMemoryReceiptFromCounts({
        addCount: memoryPersist.add_count,
        updateCount: memoryPersist.update_count,
        deleteCount: memoryPersist.delete_count,
      });
      if (kind === "none") {
        relationshipReceipt = "none";
      } else {
        const reloaded = await readAuthoritativeCoachRelationshipMemory(args.clerkUserId);
        if (!reloaded.ok || reloaded.snapshot.items.length !== memoryPersist.new_item_count) {
          relationshipReceipt = "applied_unverified";
          packet = {
            ...packet,
            coach_relationship_memory: null,
            coach_relationship_memory_items: [],
            coach_relationship_memory_facts: [],
          };
        } else {
          relationshipReceipt = kind;
          packet = {
            ...packet,
            coach_relationship_memory: reloaded.snapshot.rendered,
            coach_relationship_memory_items: reloaded.snapshot.items,
            coach_relationship_memory_facts: reloaded.snapshot.items.map((item) => ({
              text: item.text,
              updated_at: item.updated_at ?? null,
            })),
          };
        }
      }
    }
  } catch (err) {
    console.warn("[inbound-sol-coach-relationship-memory-persist-failed]", {
      message_sid: args.messageSid,
      error: err instanceof Error ? err.message.slice(0, 120) : "unknown",
    });
    baseForensics.inbound_sol_coach_relationship_memory_persist_status = "failed";
    relationshipReceipt = "failed";
  }
  packet = { ...packet, coach_relationship_memory_receipt: relationshipReceipt };

  if (!relationshipBoundaryTurn) {
    const allowedGoalIds = new Set<string>();
    for (const goal of packet.coached_goals) allowedGoalIds.add(goal.goal_id);
    for (const goal of packet.saved_goals.goals) allowedGoalIds.add(goal.goal_id);
    try {
      const futurePersist = await persistFutureContextChanges({
        clerkUserId: args.clerkUserId,
        messageSid: args.messageSid,
        learnedAtIso: loaded.receivedAt.toISOString(),
        changes: forgetRestrictedCapture && brief.inbound.future_context_changes
          ? { remember: [], update: [], close: brief.inbound.future_context_changes.close }
          : brief.inbound.future_context_changes,
        allowedGoalIds,
        turn: args.memberTurnToken
          ? { messageSid: args.messageSid, token: args.memberTurnToken }
          : null,
      });
      baseForensics.inbound_sol_future_context_persist_status = futurePersist.status;
    } catch (err) {
      console.warn("[inbound-sol-future-context-persist-failed]", {
        message_sid: args.messageSid,
        error: err instanceof Error ? err.message.slice(0, 120) : "unknown",
      });
      baseForensics.inbound_sol_future_context_persist_status = "failed";
    }
  }

  try {
    if (isInboundMmsPendingClarificationContext(packet.pending_media_context)) {
      const d2cTarget = scheduleInboundMmsD2cSemanticClaim({
        clerkUserId: args.clerkUserId,
        currentMessageSid: args.messageSid,
        context: packet.pending_media_context,
        relation: brief.inbound.pending_photo_relation,
        winResult,
      });
      baseForensics.inbound_sol_d2c_claim_scheduled = d2cTarget != null;
      baseForensics.inbound_sol_d1_claim_scheduled = false;
    } else {
      const d1Target = scheduleInboundMmsD1SemanticClaim({
        clerkUserId: args.clerkUserId,
        currentMessageSid: args.messageSid,
        context: packet.pending_media_context,
        relation: brief.inbound.pending_photo_relation,
        winResult,
      });
      baseForensics.inbound_sol_d1_claim_scheduled = d1Target != null;
      baseForensics.inbound_sol_d2c_claim_scheduled = false;
    }
  } catch {
    baseForensics.inbound_sol_d1_claim_scheduled = false;
    baseForensics.inbound_sol_d2c_claim_scheduled = false;
  }

  const storedReply = decision.outbound_reply;
  if (storedReply?.body.trim() && !lifetimeSnapshotOutOfBound) {
    const replayIds = storedReply.lifetime_evidence_ids ?? [];
    const replayEvidence = selectLifetimeMemoryForWriter({
      interpreter: decision.lifetime_evidence_snapshot ?? packet.lifetime_memory ?? null,
      selectedIds: replayIds,
    });
    const storedEvidenceMissing = writerLifetimeEvidenceUnavailable({
      requestedIds: replayIds,
      supplied: replayEvidence,
    });
    const boundaryOnThisTurn = brief.inbound.memory_boundary != null;
    const safeBoundaryAcknowledgement =
      storedReply.boundary_acknowledgement === true &&
      boundaryOnThisTurn &&
      replayIds.length === 0;
    if (boundaryOnThisTurn && !safeBoundaryAcknowledgement) {
      await persistMemoryBoundary({
        clerkUserId: args.clerkUserId,
        request: brief.inbound.memory_boundary,
        requestId: args.messageSid,
        allowedEvidenceIds: allowedLifetimeEvidenceIds({
          episodes: decision.lifetime_evidence_snapshot?.episodes,
          threadSourceIds: packet.exact_thread.messages.flatMap((message) => {
            const id = typeof message.source_id === "string" ? message.source_id.trim() : "";
            if (!id) return [];
            return id.includes(":") ? [id] : [`inbound:${id}`, `outbound:${id}`];
          }),
        }),
        turn: args.memberTurnToken
          ? { messageSid: args.messageSid, token: args.memberTurnToken }
          : null,
      });
    } else if (
      safeBoundaryAcknowledgement ||
      (!boundaryOnThisTurn && !storedEvidenceMissing)
    ) {
      return {
        shouldSend: true,
        noSendReason: null,
        body: storedReply.body,
        packet,
        brief,
        persistResult,
        winResult,
        photoRequested: storedReply.photo_requested === true,
        candidatePhotoTargetWinId: storedReply.candidate_photo_win_id,
        questionGoalId: storedReply.question_goal_id,
        forensics: {
          ...baseForensics,
          inbound_sol_outbound_reused: true,
          photo_requested: storedReply.photo_requested === true,
          inbound_sol_body_preview: previewInboundText(storedReply.body),
          inbound_sol_body_hash: hashInboundText(storedReply.body),
        },
      };
    }
  }

  let patSourceEvidence: PatSourceEvidencePacketV1 | null = null;

  const singleFreshWinId =
    freshGoalWinId && freshLifeWinId ? null : freshGoalWinId ?? freshLifeWinId;
  const candidatePhotoTargetWinId = photoCandidateWinId(
    photoWinId ??
      singleFreshWinId ??
      candidatePhotoTargetWinIdFromPersistResult(winResult?.wins)
  );
  let photoRequestAllowed = false;
  if (candidatePhotoTargetWinId) {
    try {
      const now = new Date();
      const parsedReceivedAt =
        typeof args.receivedAt === "string" && args.receivedAt.trim()
          ? new Date(args.receivedAt.trim())
          : null;
      const turnReceivedAt =
        args.receivedAt instanceof Date && Number.isFinite(args.receivedAt.getTime())
          ? args.receivedAt
          : parsedReceivedAt && Number.isFinite(parsedReceivedAt.getTime())
            ? parsedReceivedAt
            : now;
      const currentTurnMessageSids: string[] = [];
      const seenSids = new Set<string>();
      for (const raw of [...(args.currentTurnMessageSids ?? []), args.messageSid]) {
        const sid = raw.trim();
        if (!sid || seenSids.has(sid)) continue;
        seenSids.add(sid);
        currentTurnMessageSids.push(sid);
      }
      const bindingConfirmationRequired =
        goalChangeAuthorization?.goal_change_confirmation_authorized === true ||
        goalChangeAuthorization?.temporary_adjustment_confirmation_authorized === true;
      const [eligibilityState, hasCurrentTurnMedia] = await Promise.all([
        loadPhotoRequestEligibilityState(args.clerkUserId, now),
        hasCurrentTurnInboundMediaOccupancy({
          clerkUserId: args.clerkUserId,
          currentTurnMessageSids,
          turnReceivedAt,
        }),
      ]);
      photoRequestAllowed = computePhotoRequestAllowed({
        candidateWinId: candidatePhotoTargetWinId,
        questionPolicy: brief.coaching_direction.question_policy,
        hasCurrentTurnMedia,
        eligibilityState,
        now,
        bindingConfirmationRequired,
      });
    } catch {
      photoRequestAllowed = false;
    }
  }
  baseForensics.photo_request_allowed = photoRequestAllowed;

  const selectedLifetime = selectLifetimeMemoryForWriter({
    interpreter: packet.lifetime_memory ?? null,
    selectedIds: brief.lifetime_evidence_ids ?? [],
  });
  try {
    const boundary = await persistMemoryBoundary({
      clerkUserId: args.clerkUserId,
      request: brief.inbound.memory_boundary,
      requestId: args.messageSid,
      allowedEvidenceIds: allowedLifetimeEvidenceIds({
        episodes: packet.lifetime_memory?.episodes,
        threadSourceIds: packet.exact_thread.messages.flatMap((message) => {
          const id = typeof message.source_id === "string" ? message.source_id.trim() : "";
          if (!id) return [];
          return id.includes(":") ? [id] : [`inbound:${id}`, `outbound:${id}`];
        }),
      }),
      turn: args.memberTurnToken
        ? { messageSid: args.messageSid, token: args.memberTurnToken }
        : null,
    });
    baseForensics.lifetime_memory_boundary_status = boundary;
    if (boundary === "applied") {
      packet = { ...packet, lifetime_memory: null, lifetime_boundary: { persistence: "applied" } };
      try {
        const again = await readLifetimeSourceExclusions(args.clerkUserId);
        packet =
          again.status === "ready"
            ? { ...packet, subject_restrictions: again.subjects }
            : {
                ...packet,
                subject_restrictions: null,
                personal_context: [],
                coach_relationship_memory: null,
                coach_relationship_memory_items: [],
                coach_relationship_memory_facts: [],
              };
      } catch {
        packet = { ...packet, subject_restrictions: null };
      }
    } else if (brief.inbound.memory_boundary || boundary === "account_deletion_blocked") {
      packet = { ...packet, lifetime_memory: null, lifetime_boundary: { persistence: "failed" } };
    } else {
      packet = { ...packet, lifetime_memory: selectedLifetime };
    }
  } catch {
    baseForensics.lifetime_memory_boundary_status = "failed";
    packet = brief.inbound.memory_boundary
      ? { ...packet, lifetime_memory: null, lifetime_boundary: { persistence: "failed" } }
      : { ...packet, lifetime_memory: selectedLifetime };
  }

  if (brief.inbound.memory_boundary) {
    const stripped = withoutNamedExactSources({
      messages: packet.exact_thread.messages,
      historicalEvidence: packet.historical_evidence,
      episodes: decision.lifetime_evidence_snapshot?.episodes,
      sourceIds: brief.inbound.memory_boundary.source_ids,
      keepSourceIds: [packet.latest_inbound_message_sid, args.messageSid],
    });
    packet = {
      ...packet,
      exact_thread: { ...packet.exact_thread, messages: stripped.messages },
      historical_evidence: stripped.historicalEvidence,
    };
    if (packet.lifetime_boundary?.persistence === "applied") {
      const emptyFuture = presentFutureContext([], packet.message_for.local_date, "reactive");
      let futureView = emptyFuture;
      try {
        const future = await loadActiveFutureContext({
          clerkUserId: args.clerkUserId,
          asOfLocalDate: packet.message_for.local_date,
          timezone: packet.message_for.timezone,
          presentation: "reactive",
        });
        futureView = future.ok ? future.view : emptyFuture;
      } catch {
        futureView = emptyFuture;
      }
      packet = { ...packet, future_context: futureView };
    }
  }

  if (brief.inbound.requires_pat_personal_knowledge === "yes") {
    const evidence = await getPatEvidenceForSms({
      query: buildPatSmsRetrievalQuery({
        latestInboundText: packet.latest_inbound_text,
        directQuestionOrNeed: brief.human_situation.direct_question_or_need,
        exactThreadMessages: packet.exact_thread.messages,
      }),
    });
    patSourceEvidence = evidence.packet;
    Object.assign(baseForensics, evidence.forensics);
    if (
      patSourceEvidence.retrieval_status === "empty" ||
      patSourceEvidence.retrieval_status === "error"
    ) {
      return noSend("manual_pat_answer_needed", {
        packet,
        brief,
        persistResult,
        winResult,
        forensics: {
          ...baseForensics,
          inbound_sol_needs_manual_pat_answer: true,
        },
      });
    }
  } else {
    Object.assign(baseForensics, skippedPatSourceEvidenceForensics());
  }

  const requestedLifetimeIds = brief.lifetime_evidence_ids ?? [];
  const retainedIds =
    packet.lifetime_boundary || !packet.lifetime_memory
      ? []
      : packet.lifetime_memory.episodes.map((episode) => episode.evidence_id);
  const omittedLifetimeIds = requestedLifetimeIds.filter((id) => !retainedIds.includes(id));
  const noneOfRequestedLifetime =
    packet.lifetime_boundary != null ||
    (requestedLifetimeIds.length > 0 && retainedIds.length === 0);
  const groundedBrief =
    noneOfRequestedLifetime || omittedLifetimeIds.length > 0 || lifetimeSnapshotOutOfBound
      ? withholdCoachingMoveWithoutLifetimeEvidence(brief)
      : brief;
  const writerBrief = {
    ...groundedBrief,
    lifetime_evidence_ids: noneOfRequestedLifetime ? [] : retainedIds,
  };
  if (noneOfRequestedLifetime) {
    packet = { ...packet, lifetime_memory: null };
  }
  if (args.memberTurnToken) {
    const held = await supabaseServer.rpc("v2_hold_inbound_member_turn", {
      p_message_sid: args.messageSid,
      p_turn_token: args.memberTurnToken,
      p_renew_seconds: 240,
      p_expected_clerk_user_id: args.clerkUserId,
    });
    if (held.error || held.data !== true) throw new Error("inbound_turn_lost");
  }

  const receiptStamp = await readReliableInboundReceiptStamp({
    clerkUserId: args.clerkUserId,
    messageSid: args.messageSid,
  });
  const reflectionTimeZone = reliableMemberTimeZone(args.clerkTimezone);
  let writerPacket: InboundWriterRelationshipPacket = packet;
  if (receiptStamp && reflectionTimeZone) {
    const receiptClock = new Date(receiptStamp);
    if (Number.isFinite(receiptClock.getTime())) {
      const reflections = await loadCoachingGoalDayReflections({
        clerkUserId: args.clerkUserId,
        rawTimeZone: reflectionTimeZone,
        coachingClock: receiptClock,
        causalNotAfter: receiptStamp,
        includeDayOutcome: false,
      });
      if (reflections.status === "supplied") {
        writerPacket = { ...packet, goal_day_reflections: reflections.reflections };
      }
    }
  }

  const written = await writeInboundSolBody({
    packet: writerPacket,
    brief: writerBrief,
    patSourceEvidence,
    goalChangeConfirmationAuthorization: goalChangeAuthorization,
    goalWinFreshlyInserted,
    lifeWinFreshlyInserted,
    photoRequestAllowed,
    savedAccomplishments,
    unsavedAccomplishments,
    relationshipExitGuardrails: relationshipBoundaryTurn
      ? buildRelationshipExitLaneGuardrails()
      : null,
    textSchedule: textScheduleFact,
  });
  baseForensics.inbound_sol_retry_writer = written.capture.retry_occurred;
  baseForensics.writer_model = INBOUND_SOL_WRITER_MODEL;
  if (!written.ok) {
    return noSend(`writer_${written.error}`, {
      packet,
      brief,
      persistResult,
      winResult,
      forensics: baseForensics,
    });
  }

  if (written.needs_manual_pat_answer) {
    if (brief.inbound.requires_pat_personal_knowledge !== "yes") {
      return noSend("writer_manual_pat_flag_without_yes", {
        packet,
        brief,
        persistResult,
        winResult,
        forensics: {
          ...baseForensics,
          inbound_sol_needs_manual_pat_answer: false,
        },
      });
    }
    return noSend("manual_pat_answer_needed", {
      packet,
      brief,
      persistResult,
      winResult,
      forensics: {
        ...baseForensics,
        inbound_sol_needs_manual_pat_answer: true,
      },
    });
  }

  if (brief.inbound.requires_pat_personal_knowledge === "yes") {
    const grounding = validatePatPersonalAnswerGrounding({
      packet: patSourceEvidence,
      body: written.body,
      needsManualPatAnswer: written.needs_manual_pat_answer,
      needsManualPatAnswerExplicit: written.needs_manual_pat_answer_explicit === true,
      usedPatSources: written.used_pat_sources,
    });
    if (!grounding.ok) {
      return noSend("manual_pat_answer_needed", {
        packet,
        brief,
        persistResult,
        winResult,
        forensics: {
          ...baseForensics,
          inbound_sol_needs_manual_pat_answer: true,
        },
      });
    }
  }

  const photoRequested =
    photoRequestAllowed && written.ok && written.photo_requested === true;

  const blocked = evaluateInboundSolBlockOnlyReply({
    body: written.body,
    goalWinFreshlyInserted,
    lifeWinFreshlyInserted,
    pendingPhotoNotCanonicallyAttached:
      packet.pending_media_context.candidate_count > 0,
  });
  if (!blocked.ok) {
    return noSend(`blocked_${blocked.reason}`, {
      packet,
      brief,
      persistResult,
      winResult,
      forensics: {
        ...baseForensics,
        inbound_sol_body_preview: previewInboundText(written.body),
        inbound_sol_body_hash: hashInboundText(written.body),
      },
    });
  }

  const guarded = applyGoalChangeMachineBodySafety({
    body: written.body,
    authorization: goalChangeAuthorization,
  });
  if (guarded.blocked) {
    baseForensics.goal_change_binding_confirmation_blocked = true;
    baseForensics.goal_change_binding_confirmation_block_reason = guarded.reason;
  }
  if (guarded.blocked && !guarded.body.trim()) {
    return noSend(`blocked_${guarded.reason}`, {
      packet,
      brief,
      persistResult,
      winResult,
      forensics: {
        ...baseForensics,
        inbound_sol_body_preview: previewInboundText(written.body),
        inbound_sol_body_hash: hashInboundText(written.body),
      },
    });
  }

  const bodyUnchanged = guarded.body.trim() === written.body.trim();
  const usedLifetimeEvidenceIds = written.used_lifetime_evidence_ids ?? [];
  const namedQuestionGoal = bodyUnchanged ? written.question_goal_id : null;
  const questionGoalId =
    namedQuestionGoal != null &&
    packet.coached_goals.some((goal) => goal.goal_id === namedQuestionGoal)
      ? namedQuestionGoal
      : null;
  const finalPhotoRequested = bodyUnchanged && photoRequested;
  const heldRecord = decision.goal_plan_held;
  const heldText = heldRecord && typeof heldRecord.confirmation_text === "string" ? heldRecord.confirmation_text : "";
  const heldPlanId = heldRecord && typeof heldRecord.plan_id === "string" ? heldRecord.plan_id : "";
  const trustedBody =
    bodyUnchanged && !guarded.blocked && heldText && heldPlanId
      ? trustedDeletionQuestionBody(heldText, guarded.body)
      : null;
  const finalBody = trustedBody ?? guarded.body;
  decision = await commitDecision({
    ...decision,
    ...(trustedBody
      ? {
          goal_plan_question: {
            plan_id: heldPlanId,
            body: trustedBody,
            confirmation_text: heldText,
            body_sha256: goalPlanBodySha256(trustedBody),
          },
        }
      : {}),
    outbound_reply: {
      body: finalBody,
      question_goal_id: questionGoalId,
      photo_requested: finalPhotoRequested,
      candidate_photo_win_id: candidatePhotoTargetWinId,
      ...(bodyUnchanged && !packet.lifetime_boundary && usedLifetimeEvidenceIds.length > 0
        ? { lifetime_evidence_ids: usedLifetimeEvidenceIds }
        : {}),
      ...(packet.lifetime_boundary?.persistence === "applied" && usedLifetimeEvidenceIds.length === 0
        ? { boundary_acknowledgement: true as const }
        : {}),
    },
  });

  return {
    shouldSend: true,
    noSendReason: null,
    body: finalBody,
    packet,
    brief,
    persistResult,
    winResult,
    photoRequested: finalPhotoRequested,
    candidatePhotoTargetWinId,
    questionGoalId,
    temporaryConfirmationCommitmentId,
    forensics: {
      ...baseForensics,
      photo_requested: finalPhotoRequested,
      inbound_sol_body_preview: previewInboundText(guarded.body),
      inbound_sol_body_hash: hashInboundText(guarded.body),
      inbound_sol_reasoning_effort: INBOUND_SOL_WRITER_REASONING_EFFORT,
    },
  };
}
