import crypto from "crypto";
import { NextResponse } from "next/server";
import { reconcileConfirmedOutboundAcceptance } from "@/lib/operator-sms-qa-view";
import { supabaseServer } from "@/lib/supabase-server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { checkInboundCoachSmsEligibility } from "@/lib/account-deletion/inbound-coach-send-eligibility";
import {
  dispositionInboundCoachDeletionSendError,
  isAccountDeletionOutboundSmsError,
  isIntentionalDeletionSmsBlock,
} from "@/lib/account-deletion/deletion-guards";
import {
  isLikelyCommitmentChangeIntentTurn,
  isLikelySmsComplianceOrOptOutTurn,
  shouldUseSmsConversationBrainControl,
  countRecentClarifyStyleHeuristic,
} from "@/lib/v2-sms-conversation-brain-eligibility";
import { tryBuildForcedInboundCoachSms } from "@/lib/v2-sms-future-stretch-intent";
import {
  applySmsConversationBrainGuardrails,
  type GuardrailResult,
} from "@/lib/v2-sms-turn-guardrails";
import type { SmsConversationBrainProposalV1 } from "@/lib/v2-sms-turn-contract";
import {
  shouldConsumeInboundAsContractProposalConsentAsync,
  outboundSupportsPendingAdaptiveProposalContextAsync,
  diagnoseContractConsentOutboundGateAsync,
} from "@/lib/v2-contract-consent-routing";
import {
  buildContractConsentAckIntent,
  validateContractConsentAckHumanBody,
} from "@/lib/v2-contract-consent-ack-send";
import {
  CONTRACT_CONSENT_SOL_ACK_WRITER_MODEL,
  writeContractConsentSolAckBody,
} from "@/lib/contract-consent-sol-ack-writer";
import {
  CONTRACT_CONSENT_SOL_CLARIFY_WRITER_MODEL,
  writeContractConsentSolClarifyBody,
} from "@/lib/contract-consent-sol-clarify-writer";
import { evaluateAdaptiveProposalAmbiguousConsentGate } from "@/lib/v2-adaptive-proposal-ambiguous-consent-gate";
import {
  isV2SmsConversationBrainAllowedForUser,
  isV2SmsConversationBrainControlEnabled,
  isV2SmsConversationBrainLegacyFallbackEnabled,
  proposeNormalAccountabilityTurnControl,
  getConversationBrainConfidenceFloor,
  V2_SMS_CONVERSATION_BRAIN_PROMPT_VERSION,
} from "@/lib/v2-sms-conversation-brain";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { sendSMSChunked, isTwilioReady, classifyTwilioSendFailure, lookupTwilioMessageAcceptance } from "@/lib/twilio";
import {
  buildInboundSmsSafetyReplyBody,
  classifyInboundSmsSafetyTier,
  inboundSmsSafetyLastErrorPayload,
} from "@/lib/sms-inbound-safety";
import {
  activateAdaptiveOverlayFromProposal,
  clearStaleAdaptiveContractColumns,
  declineAdaptiveProposal,
  getEffectiveCoachingAsk,
  isV2AdaptiveOverlayActive,
  isV2PendingProposalValid,
  resolvePendingProposalContractKind,
} from "@/lib/v2-adaptive-contract";
import { formatCoachingMemoryPromptBlock } from "@/lib/v2-coaching-memory-prompt";
import { loadV2CoachingMemoryForPrompt, recomputeV2CoachingMemory } from "@/lib/v2-coaching-memory";
import { recordV2SendTimeProfileInboundEngagement } from "@/lib/v2-send-time-profile";
import {
  buildMeaningShadowScheduleArgs,
  finalizeMeaningInterpreterShadowForInboundJob,
  registerMeaningInterpreterShadowPending,
  enrichMeaningInterpreterShadowPending,
  takeMeaningInterpreterShadowPending,
  scheduleFinalizeMeaningInterpreterShadowForInboundJob,
  type MeaningInterpreterDeterministicFacts,
  type MeaningInterpreterShadowScheduleArgs,
  type MeaningInterpreterShadowSkipReason,
} from "@/lib/sms-meaning-interpreter-shadow";
import {
  buildMeaningInterpreterShadowFinalizeFromSchedule,
  mergeMeaningInterpreterDeterministicFacts,
  parseMeaningInterpreterLastErrorTag,
  type MeaningInterpreterShadowFinalizeInput,
} from "@/lib/sms-meaning-interpreter-context";
import {
  buildBlockerCaptureMeaningShadow,
  buildCommsPreferenceMeaningShadow,
  buildContractAmbiguousConsentMeaningShadow,
  buildContractConsentMeaningShadow,
  buildCoachingRefreshMeaningShadow,
  buildEnrichedMeaningShadowFacts,
  buildMemoryConfirmationMeaningShadow,
  buildNormalLaneMeaningShadow,
  buildOpenQuestionMeaningShadow,
  buildPendingResolutionMeaningShadow,
  buildSkippedMeaningShadowFacts,
  MEANING_INTERPRETER_ROUTES,
  resolveNormalInboundMeaningShadowRoute,
} from "@/lib/sms-meaning-interpreter-routes";
import {
  buildBlockerAckSms,
  buildV2ContractOverlayNoAckSms,
  buildV2ContractOverlayYesAckSms,
  buildV2InboundReplySms,
  classifyV2InboundReply,
  isStrongV2YesNoOutcome,
  v2UserReplyIdempotencyKey,
  type V2ContractOverlayKind,
  type V2InboundEventType,
} from "@/lib/v2-sms-accountability";
import {
  buildBlockerAckAiPayload,
  buildBlockerCapturedAckObservability,
  tryGenerateV2BlockerAckMessage,
  V2_BLOCKER_ACK_AI_MODEL,
  V2_BLOCKER_ACK_PROMPT_VERSION,
} from "@/lib/v2-ai-blocker-ack";
import {
  deriveNormalInboundBrainCase,
  finalizeNormalInboundHumanSms,
  shouldSkipPhase2BrainForUnknownOutcomeEvent,
} from "@/lib/v2-human-sms-brain/finalize-normal-inbound-human-sms";
import {
  isV2HumanSmsPhase2NormalInboundEnabled,
  shouldRunPhase5aArcClarifyBrain,
  shouldRunPhase5aCentralTetherBrain,
  shouldRunPhase5aInboundStitchedFinalBrain,
  warnIfPhase2BrainWithoutValidatorEnforce,
} from "@/lib/v2-human-sms-brain/flags";
import {
  finalizePhase5aArcClarifyHumanSms,
  finalizePhase5aCentralTetherHumanSms,
  finalizePhase5aInboundStitchedFinalHumanSms,
} from "@/lib/v2-human-sms-brain/finalize-phase5a-human-sms";
import {
  appendCommitmentChangeNoteIfNeeded,
  COMMITMENT_APPEND_FOR_SCORED,
  buildAiGatedDecisionPayload,
  buildStoredShadowInterpretationPayload,
  buildUserReplyAiPayload,
  type V2InboundGatedMode,
  defaultGatedDecision,
  deterministicEventTypeToProposedKey,
  interpretV2InboundAccountabilityReply,
  isV2AiInboundGatedOutcomesEnabled,
  isV2InboundInterpretationRequested,
  resolveV2InboundCoachReplyBody,
  resolveV2InboundGatedDecision,
  strategyForInboundEventType,
  tryGenerateV2InboundMessage,
  type V2InboundGatedDecision,
  V2_INBOUND_AI_MODEL,
  V2_INBOUND_AI_PROMPT_VERSION,
} from "@/lib/v2-ai-inbound";
import {
  buildStoredMemorySignalPayload,
  insertV2SmsMemorySignalEvent,
  interpretV2InboundMemorySignals,
  isV2InboundMemorySignalsEnabled,
  pickBoundedMemorySnapshotForPending,
  shouldAttemptInboundMemorySignalInterpretation,
  type V2InboundMemorySignalsInput,
} from "@/lib/v2-inbound-memory-signals";
import { deriveV2SilenceContext, parseLatestCheckSentNextMoveType } from "@/lib/v2-ai-outbound";
import {
  buildV2SmsConversationContextPack,
  type V2SmsConversationContextPack,
} from "@/lib/v2-sms-conversation-context";
import {
  bumpIdentityRefreshCycleAfterRefreshStillReply,
  computeIdentityReferenceAllowedInbound,
  isIdentityRefreshDue,
  isQuotableIdentitySource,
  validateOnboardingIdentityAnchorInput,
} from "@/lib/v2-identity-anchor";
import {
  applyWave11ConfirmedProfileUpdates,
  buildWave11MemoryConfirmationQuestion,
  conservativeRelationshipCandidate,
  fetchLatestAwaitingMemoryConfirmation,
  insertWave11MemoryResolutionEvent,
  parseMemoryConfirmationReply,
  persistMemoryConfirmationTruthOnNoSend,
  wave11AppendConfirmationIfFits,
  wave11ShouldOfferConfirmationOffer,
  WAVE11_MEMORY_CONFIRMATION_TTL_MS,
  type MemoryConfirmationNoSendTruthPolicyContext,
  type Wave11PendingMemoryKind,
} from "@/lib/v2-memory-confirmation-sms";
import {
  buildInboundProofCalloutHint,
  buildProofMomentForAccountabilityOutcome,
  buildProofMomentForBlockerCaptured,
  buildProofMomentForMemoryUpdated,
  patchVictoryCalloutOnSpineEventBestEffort,
  proofMomentPayloadFields,
  proofMomentToPromptHint,
} from "@/lib/v2-proof-moment";
import {
  buildGuidedResolutionChangeHandoffSms,
  buildGuidedResolutionNewHandoffSms,
  buildGuidedTightenHandoffSms,
  clearPendingResolutionIfExpired,
  getPendingResolutionOrNull,
  isSmsInboundPendingResolutionActionable,
  mergeSmsPendingResolutionPayload,
} from "@/lib/v2-guided-resolution";
import {
  mapPendingConfirmationParseToUserAnswerType,
  parseSmsConfirmation,
  pendingConfirmationParseReason,
  tryHandleSmsInboundPendingResolution,
} from "@/lib/v2-sms-pending-resolution-complete";
import {
  applyRefreshCommitmentStepResolutionMutation,
  applyRefreshIdentityStepResolutionMutation,
  applyRefreshPromptedPostSendBookkeepingMutation,
  reconcileRefreshPostSendBookkeepingForCommitment,
  advanceSessionToCommitment,
  buildRefreshClarifyCommitmentSms,
  buildRefreshClarifyIdentitySms,
  buildRefreshKeepAckSms,
  buildRefreshStepCommitmentSms,
  isRefreshSessionActive,
  parseRefreshInboundWithNaturalLanguage,
  parseRefreshInboundToken,
  parseRefreshSession,
  persistRefreshSession,
  touchCommitmentRefreshPromptedTimestamp,
  type V2RefreshSessionState,
} from "@/lib/v2-refresh-session";
import {
  buildCentralBrainHumanTetherReply,
  interpretV2CentralSmsTurn,
  isV2CentralSmsBrainControlEnabled,
  maybeLogCentralBrainDisagreement,
  shouldCentralBrainBlockBlockerCapture,
  shouldCentralBrainBlockOutcomeScoring,
} from "@/lib/v2-central-sms-brain";
import {
  buildActiveReplyContextClarificationSms,
  buildV2ActiveReplyContext,
  isV2ActiveReplyContextEnabled,
} from "@/lib/v2-active-reply-context";
import { resolveInboundCheckSentPrompt } from "@/lib/v2-inbound-check-sent-context";
import {
  buildInboundMeaningFacts,
  buildInboundMeaningRoutePriorityFromV3BuildArgs,
  type InboundMeaningFacts,
} from "@/lib/inbound-relationship-meaning";
import type { ReconciledTurnUnderstanding } from "@/lib/openai-relationship-turn-understanding-v1";
import {
  maybePersistInboundWinRecognitionBundle,
  persistInboundRecognizedWinsBeforeSend,
  runInboundWinRecognitionForCoachTurn,
  resolveWinRecognitionCurrentGoal,
  confirmedUserYesWinContextFromPersistResult,
  type InboundWinRecognitionBundle,
} from "@/lib/inbound-win-recognition-wire";
import {
  type OutcomeClaimEvidenceBundle,
  UNSUPPORTED_ACCOUNTABILITY_CLAIM_NO_SEND,
  buildInboundAllowedClaimsForFinalGuard,
} from "@/lib/inbound-final-body-truth-guard";
import {
  applyUnifiedSmsFinalProductLawGuard,
  compactUnifiedFinalGuardForTelemetry,
  type UnifiedFinalGuardResult,
} from "@/lib/sms-final-product-law-guard";
import type { MissAdjustmentPolicyResult } from "@/lib/inbound-miss-adjustment-policy";
import {
  RAPID_NEAR_DUPLICATE_REPLY_NO_SEND,
  resolvePriorCoachContextFromMemoryPacket,
} from "@/lib/inbound-near-duplicate-reply-policy";
import {
  extractLatestCoachQuestionFromOutboundBody,
  shouldBypassBlockerCaptureForProposalAck,
} from "@/lib/blocker-capture-proposal-ack-bypass";
import {
  evaluateBlockerPendingRouteDecision,
  type BlockerPendingRouteDecision,
  type BlockerPendingRouteDecisionSource,
} from "@/lib/blocker-pending-route-decision";
import {
  resolveShortAnswerContextAuthority,
} from "@/lib/inbound-short-answer-context";
import {
  buildExplicitOutcomeBeforeNoSendTelemetry,
  buildInboundTruthPersistOutcomeTelemetry,
} from "@/lib/inbound-reply-no-send-outcome-persist";
import {
  capInboundStageBodyPreview,
  insertInboundTurnTelemetryBestEffort,
} from "@/lib/inbound-turn-telemetry";
import {
  isInboundTurnUnderstandingContextAuthoritative,
  emptyInboundTurnUnderstandingContext,
  inboundTurnUnderstandingContextMetadata,
  runInboundTurnUnderstandingContext,
  type InboundTurnUnderstandingContext,
} from "@/lib/inbound-turn-understanding-context";
import { buildTemporalContractForInbound } from "@/lib/sms-temporal-contract-v1";
import {
  inboundMeaningPayloadForOutcomePersist,
  inboundTruthPersistPayloadFromShouldResult,
  isClearAccountabilityCompletionReply,
  laneExclusionFromGatedMode,
  logInboundOutcomePersistAttempt,
  persistInboundAccountabilityOutcomeEvent,
  shouldPersistInboundAccountabilityOutcome,
  type InboundOutcomePersistBranch,
  type InboundOutcomePersistLaneExclusion,
  type InboundOutcomePersistResult,
  type ShouldPersistInboundAccountabilityOutcomeResult,
} from "@/lib/v2-inbound-accountability-outcome-persist";
import {
  enqueueMemberMemoryIndex,
  processMemberMemoryIndexQueue,
  readLifetimeBoundaryGate,
  reconcileMissingMemberMemoryIndex,
} from "@/lib/lifetime-memory";
import {
  isInboundSolMainCoachingBranch,
  isLikelyInboundSolMainBeforeHandoff,
  runInboundSolRelationshipTurn,
} from "@/lib/inbound-sol-relationship-turn";
import { applyOrdinaryInboundRepeatedCoachEmojiHygiene } from "@/lib/inbound-repeated-coach-emoji-hygiene";
import { tryWritePhotoRequestStateAfterTwilioSuccess } from "@/lib/inbound-photo-request-state";
import {
  confirmationAuthorizationFromReloadedCommitment,
  runSolGoalChangePendingOpenForInbound,
} from "@/lib/sol-goal-change-pending-open";
import {
  buildSolGoalChangePendingConfirmFallbackBody,
  runSolGoalChangePendingConfirmForInbound,
  type SolGoalChangePendingConfirmResult,
} from "@/lib/sol-goal-change-pending-confirm";
import {
  awaitingCandidateAuthorizationFromReloadedCommitment,
  runSolGoalChangeAwaitingCandidateForInbound,
  type SolGoalChangeAwaitingCandidateResult,
} from "@/lib/sol-goal-change-awaiting-candidate";
import {
  isSolOwnedTemporaryOverlayPending,
} from "@/lib/sol-goal-change-temporary-pending";
import {
  runSolTemporaryOverlayConfirmForInbound,
  type SolTemporaryConfirmResult,
} from "@/lib/sol-goal-change-temporary-confirm";
import {
  applyGoalChangeMachineBodySafety,
  SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
  tryBuildAuthorizedGoalChangeWriterFailureFallback,
  type SolGoalChangeConfirmationAuthorization,
} from "@/lib/sol-goal-change-confirmation-guard";
import {
  loadPriorInboundMemoryRepeatNoSendContext,
  normalizeInboundTextForEscalation,
} from "@/lib/inbound-completion-memory-repeat-escalation";
import {
  clearBlockerCapturePending,
  exitLowPressureReactivationOnInbound,
  getActiveCommitment,
  loadCommitmentById,
  reloadOwnedCommitment,
  getRecentV2EventsForAi,
  isBlockerCapturePendingActive,
  isBlockerCapturePendingExpired,
  setBlockerCapturePending,
  type ActiveV2CommitmentRow,
  type V2AccountabilityOutcome,
} from "@/lib/v2-commitment";
import { readActiveGoals } from "@/lib/v2-goal-operations";
import { isSummittSubscribedFromClerkMetadata } from "@/lib/v2-cutover-gates";
import { evaluateOutboundSmsForAccountDeletion } from "@/lib/account-deletion/deletion-guards";
import {
  inboundSignalsCompletion,
  pickNorthStarWriterAttributionFields,
  type NorthStarCoachChannel,
  type NorthStarCoachSmsMeta,
  type NorthStarSmsContextPacket,
} from "@/lib/north-star-coach-sms";
import {
  finalizeNorthStarCoachSmsAsync,
  finalizeNorthStarInboundCoachReplyAsync,
} from "@/lib/north-star-coach-sms-openai";
import {
  buildInboundNorthStarContextPacket,
  mergeInboundOpenQuestionAuthority,
  recentEventsIncludeUserYesOnLocalDay,
  type ExpectedReplySemanticsV3,
} from "@/lib/north-star-sms-context-packet";
import { tryResolveAnswerToOpenQuestionTurn } from "@/lib/v3-sms-turn";
import {
  buildAnswerToOpenQuestionV3BrainPackage,
  buildMinimalInboundTranscriptLines,
  buildV3BrainMetadata,
  guaranteeV3InboundCoachDraft,
  inferV3InboundReplySource,
  isV3OwnedInboundReplySource,
  mapOutcomeToPurpose,
  produceV3InboundCoachDraft,
  recoverV3InboundCoachDraftFromArgs,
  tryGenerateV3OpenQuestionCoachReply,
  type V3SmsBrainResult,
} from "@/lib/v3-sms-brain";
import {
  buildCoachingBriefV1FromInboundFacts,
  compactCoachingBriefV1ForV3Brain,
} from "@/lib/coaching-brief-v1";
import {
  attachInboundReplyBriefTelemetryToLaneMetadata,
  buildInboundReplyBriefV1,
  compactInboundReplyBriefV1ForTelemetry,
  type InboundReplyBriefV1Log,
} from "@/lib/inbound-reply-brief-v1";
import {
  assertRequiredVerbatimSubstringsPresent,
  buildConversationBrainFallbackFacts,
  buildInboundV3RelationshipFacts,
  contractConsentYesBindingVerbatimSubstring,
  formatInboundV3LaneNoSendLastError,
  produceInboundV3RelationshipSms,
  slimAdaptiveConsentClarificationFactsForTelemetry,
  slimArcClarificationFactsForTelemetry,
  slimBlockerFactsForTelemetry,
  slimCentralBrainBlockerPivotFactsForTelemetry,
  slimCentralBrainPivotFactsForTelemetry,
  slimContractConsentFactsForTelemetry,
  slimConversationBrainFallbackFactsForTelemetry,
  slimMemoryConfirmationFactsForTelemetry,
  slimOpenQuestionFactsForTelemetry,
  slimPendingResolutionFactsForTelemetry,
  slimRefreshFactsForTelemetry,
  type InboundV3AdaptiveConsentClarificationFacts,
  type InboundV3ArcFacts,
  type InboundV3CentralBrainFacts,
  type InboundV3ContractConsentFacts,
  type InboundV3ConversationBrainFacts,
  type InboundV3MemoryConfirmationFacts,
  type InboundV3OpenQuestionFacts,
  type InboundV3PendingResolutionFacts,
  type InboundV3RefreshFacts,
  type InboundV3CommsPreferencesFacts,
  type InboundV3RelationshipFacts,
  type InboundV3RelationshipLaneResult,
  type InboundV3RoutePurpose,
} from "@/lib/v3-inbound-relationship-lane";
import {
  buildInboundCommsPreferenceV3Facts,
  type InboundSmsCommsPreferenceTurnSnapshot,
} from "@/lib/v2-sms-comms-preferences";
import {
  computePendingCommitmentReplaceApplied,
  detectPendingReplacementStateTruthViolations,
  detectSeasonTransitionTruthViolations,
} from "@/lib/v3-inbound-pending-replacement-truth";
import {
  persistPendingResolutionTruthOnNoSend,
  type PendingResolutionNoSendTruthPolicyContext,
} from "@/lib/v2-pending-resolution-no-send-truth";
import {
  buildContractConsentNoSendTruthPolicyContext,
  persistContractConsentTruthOnNoSend,
  type ContractConsentNoSendStage,
  type ContractConsentNoSendTruthPolicyContext,
} from "@/lib/v2-contract-consent-no-send-truth";
import { evaluatePostUnifiedGuardContractTruthRecheck } from "@/lib/v2-contract-consent-post-unified-truth";
import { evaluatePostUnifiedGuardAdaptiveClarifyTruthRecheck } from "@/lib/v2-adaptive-consent-clarify-post-unified-truth";
import {
  buildRefreshCommitmentNoSendTruthPolicyContext,
  buildRefreshCommitmentRequiredMeaningSummary,
  buildRefreshIdentityNoSendTruthPolicyContext,
  buildRefreshIdentityRequiredMeaningSummary,
  isRefreshCommitmentLaneIntent,
  isRefreshIdentityLaneIntent,
  persistRefreshTruthOnNoSend,
  type RefreshNoSendStage,
  type RefreshNoSendTruthPolicyContext,
} from "@/lib/v2-refresh-no-send-truth";
import {
  evaluatePostUnifiedGuardRefreshTruthRecheck,
  type RefreshPostUnifiedMutationFlags,
} from "@/lib/v2-refresh-post-unified-truth";
import { buildInboundSeasonTransitionFacts } from "@/lib/v2-sms-goal-season-mutation";
import { deriveDoNotRepeatHintsFromCoachingMemory } from "@/lib/v3-daily-relationship-lane";
import {
  buildSmsRelationshipMemoryPacket,
  slimMemoryPacketForFacts,
} from "@/lib/sms-relationship-memory-packet";
import { relationshipObservabilityFromLaneMetadata } from "@/lib/sms-relationship-packet-v1";
import {
  attachInboundNotebookTelemetryToLaneMetadata,
} from "@/lib/sms-inbound-notebook-telemetry";
import type { BriefThreadBuildTelemetry } from "@/lib/sms-recent-exact-thread-72h";
import {
  loadSmsVictoryBackgroundContext,
  mapSmsVictoryBackgroundToFacts,
  type V3VictoryBackgroundFacts,
} from "@/lib/sms-victory-background-context";
import { deriveSmsGoalAdjustmentSignal } from "@/lib/sms-goal-adjustment-signal";
import { deriveSmsPatternSignal } from "@/lib/sms-pattern-signal";
import {
  applyPlannedInterruptionGatedOverride,
  buildPlannedInterruptionMemorySignalPayload,
  detectSmsPlannedInterruption,
  insertSmsPlannedInterruptionMemorySignal,
  isPlannedInterruptionActionable,
} from "@/lib/sms-planned-interruption";
import {
  applyRelationshipExitGatedOverride,
  buildInboundV3RelationshipExitFacts,
  detectSmsRelationshipExitIntent,
  goalChangeCommitsBeforeInboundSolBrief,
  isRelationshipExitLaneActive,
  shouldDeferRelationshipExitToGoalHandoff,
} from "@/lib/sms-relationship-exit-intent";
import {
  applyIdentityEditGatedOverride,
  buildInboundV3IdentityEditFacts,
  detectSmsIdentityEditIntent,
  isIdentityEditLaneActive,
} from "@/lib/sms-identity-edit-intent";
import { evaluateCommitmentEvolutionForSms } from "@/lib/v2-sms-evolution-signal";
import {
  upsertCommitmentSmsThreadMemoryFromInbound,
  upsertCommitmentSmsThreadMemoryFromOutbound,
} from "@/lib/v2-commitment-sms-thread-memory";
import {
  resolveAdaptiveClarificationExpectedAnswerType,
  resolveContractConsentAckExpectedAnswerType,
  shouldClearBindingOpenQuestionOnContractAck,
} from "@/lib/inbound-deferred-thread-memory-projection";
import {
  buildV1ExtraNotebookAppend,
  buildV3LearningNotebookLine,
  deriveV3LearningSignalsFromContext,
} from "@/lib/v3-sms-learning";
import { V3_REFINE_ONLY_GATED } from "@/lib/v3-sms-machine-refine";
import { coalesceOlderPendingSplitJobsForClaimedJob } from "@/lib/sms-inbound-split-coalesce";
import {
  deferCoachJobBurstQuiet,
  deferCoachJobForNewerPendingBurst,
  deferCoachJobForUserInFlight,
  findNewerReadyPendingCoachJobMessageSid,
  findUserInFlightCoachJobMessageSid,
} from "@/lib/sms-inbound-burst-pace";
import { applyFinalVoiceOwnershipGate, type VoiceOwnershipResult } from "@/lib/v3-sms-voice-ownership";
import { isAppleMessengerTapbackLine } from "@/lib/sms-imessage-reaction";
import { notifyManualPatAnswerNeeded } from "@/lib/notify-manual-pat-answer";
import { notifySmsOptOutReviewNeeded } from "@/lib/notify-sms-opt-out-review";
import { hasAwaitingManualPatAnswer } from "@/lib/has-awaiting-manual-pat-answer";
import {
  AWAITING_SMS_OPT_OUT_REVIEW_STATUS,
  sendSmsOptOutReviewAcknowledgment,
  SMS_OPT_OUT_REVIEW_ACK_BODY,
} from "@/lib/sms-opt-out-review-hold";
import { loadAcceptedCoachingDecision } from "@/lib/inbound-sol-accepted-decision";
import {
  exceptionalPauseConfirmationForJob,
  protectExceptionalLaneStop,
  selectExceptionalStopLane,
} from "@/lib/exceptional-lane-stop-protection";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * Job status (text column):
 * pending → claimed → processing → generating_reply → reply_ready → sending → sent
 * failed: retriable; needs_manual_review: operator must reset (e.g. to pending) or verify Twilio
 * cancelled: user ineligible / generic intentional no-send
 * awaiting_manual_pat_answer: Sol YES + manual Pat handoff; not claimable; no SMS
 */
const CRON_SECRET = process.env.CRON_SECRET;

const BATCH_SIZE = 8;
const MAX_ATTEMPTS = 25;
const INBOUND_TICK_BUDGET_MS = 240_000;
const INBOUND_JOB_RESERVE_MS = 45_000;
const INBOUND_TURN_LEASE_SECONDS = 240;
const STALE_PROCESSING_MINUTES = 15;

const farFutureIso = () =>
  new Date(Date.now() + 86400 * 365 * 10 * 1000).toISOString();

function timingSafeEqualUtf8(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function validateCronSecret(req: Request): boolean {
  if (!CRON_SECRET) return false;

  const xCron = req.headers.get("x-cron-secret");
  if (xCron && timingSafeEqualUtf8(xCron, CRON_SECRET)) return true;

  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token && timingSafeEqualUtf8(token, CRON_SECRET)) return true;
  }

  const hasXCronHeader = req.headers.get("x-cron-secret") != null;
  const hasAuthorizationHeader = req.headers.get("authorization") != null;

  if (!hasXCronHeader && !hasAuthorizationHeader && req.method === "GET") {
    try {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/cron/")) {
        const qSecret = url.searchParams.get("cron_secret");
        if (qSecret && timingSafeEqualUtf8(qSecret, CRON_SECRET)) {
          console.log("[sms-inbound-coach] allowed via query cron_secret fallback");
          return true;
        }
      }
    } catch {
      // ignore
    }
  }

  return false;
}

function computeNextRetryIso(attempt: number): string {
  const sec = Math.min(600, 30 * Math.max(1, attempt));
  return new Date(Date.now() + sec * 1000).toISOString();
}

type JobRow = {
  message_sid: string;
  clerk_user_id: string;
  from_phone: string;
  raw_body: string;
  status: string;
  attempt_count: number;
  next_retry_at: string;
  reply_body: string | null;
  sent_at: string | null;
  last_error: string | null;
  outbound_message_sid: string | null;
  created_at?: string;
  member_turn_token?: string | null;
};

async function northStarGatePersistBodyAsync(
  replyBody: string,
  args: {
    job: JobRow;
    channel: NorthStarCoachChannel;
    lastOutboundBody?: string | null;
    effectiveAsk?: string | null;
    behaviorStatement?: string | null;
    finalEventType?: string | null;
    replySource?: string | null;
    contextPacket?: NorthStarSmsContextPacket;
    activeCommitmentId?: string | null;
    normalCoaching?: boolean;
    v3BrainMetadata?: Record<string, unknown> | null;
  }
): Promise<{ northStarVisibleBody: string; northStarMeta: NorthStarCoachSmsMeta; voice: VoiceOwnershipResult }> {
  const r = await finalizeNorthStarCoachSmsAsync({
    proposedBody: replyBody,
    channel: args.channel,
    latestInboundRaw: args.job.raw_body ?? "",
    latestOutboundBody: args.lastOutboundBody ?? null,
    effectiveAskText: args.effectiveAsk ?? undefined,
    behaviorStatement: args.behaviorStatement ?? undefined,
    finalEventType: args.finalEventType ?? undefined,
    replySource: args.replySource ?? undefined,
    alreadyCompletedToday:
      args.finalEventType === "user_yes" || inboundSignalsCompletion(args.job.raw_body),
    contextPacket: args.contextPacket,
  });
  const voice = await applyFinalVoiceOwnershipGate({
    proposedBody: r.visibleBody,
    replySource: args.replySource ?? undefined,
    channel: args.channel,
    activeCommitmentId: args.activeCommitmentId ?? args.contextPacket?.activeCommitmentId ?? null,
    effectiveAsk: args.effectiveAsk ?? args.contextPacket?.effectiveAskText ?? null,
    behaviorStatement: args.behaviorStatement ?? args.contextPacket?.behaviorStatement ?? null,
    latestInboundRaw: args.job.raw_body ?? "",
    latestOutboundBody: args.lastOutboundBody ?? args.contextPacket?.latestOutboundBody ?? null,
    latestOpenQuestion: args.contextPacket?.latestOpenQuestion ?? null,
    contextPacket: args.contextPacket,
    todayCompleted: args.contextPacket?.todayCompleted ?? null,
    finalEventType: args.finalEventType ?? args.contextPacket?.finalEventType ?? null,
    v3BrainMetadata: args.v3BrainMetadata ?? null,
    northStarMeta: r.meta,
    normalCoaching:
      args.normalCoaching ?? Boolean(args.activeCommitmentId ?? args.contextPacket?.activeCommitmentId),
  });
  return { northStarVisibleBody: r.visibleBody, northStarMeta: r.meta, voice };
}

/**
 * Phase 3F-2 — adaptive contract YES/NO/noop visible ACK.
 * Isolated Sol writer for copy; unified final guard + contract no-send truth remain server-owned.
 */
async function runContractConsentNoSendTruthPolicy(args: {
  policy: ContractConsentNoSendTruthPolicyContext;
  noSendStage: ContractConsentNoSendStage;
  noSendReason: string;
  requiredVerbatimMissing?: string[] | null;
  contractTruthViolation?: string | null;
  stageMetadata?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const telemetry = await persistContractConsentTruthOnNoSend({
    ...args.policy,
    noSendStage: args.noSendStage,
    noSendReason: args.noSendReason,
    requiredVerbatimMissing: args.requiredVerbatimMissing,
    contractTruthViolation: args.contractTruthViolation,
    stageMetadata: args.stageMetadata,
  });
  console.info("[sms-inbound-coach] contract_consent_no_send_truth", {
    message_sid: args.policy.inboundMessageSid,
    commitment_id: args.policy.commitmentId,
    ...telemetry,
  });
  return telemetry;
}

async function cancelContractConsentAckNoSend(args: {
  job: JobRow;
  userId: string;
  commitmentId: string;
  inboundRaw: string;
  policy: ContractConsentNoSendTruthPolicyContext;
  noSendStage: ContractConsentNoSendStage;
  noSendReason: string;
  lastErrorTag: string;
  baseTelemetry: Record<string, unknown>;
  v3FailureTag?: string | null;
  v3FailureDetail?: Record<string, unknown> | null;
  humanVoiceFailureReason?: string | null;
  humanVoiceFailureDetail?: unknown;
  contractTruthTelemetry?: Record<string, unknown>;
  extraLastError?: Record<string, unknown>;
}): Promise<{ ok: false }> {
  recordInboundMeaningShadowSuppressedNoSend({
    job: args.job,
    userId: args.userId,
    commitmentId: args.commitmentId,
    skipReason: args.v3FailureTag ?? args.noSendReason,
    rawBody: args.inboundRaw,
    lastErrorTag: args.lastErrorTag,
    routeOverride: MEANING_INTERPRETER_ROUTES.suppressed_no_send,
  });

  await markJobFinal({
    messageSid: args.job.message_sid,
    status: "cancelled",
    lastError: JSON.stringify({
      tag: args.lastErrorTag,
      no_send_reason: args.noSendReason,
      v3_failure_tag: args.v3FailureTag ?? null,
      v3_failure_detail: args.v3FailureDetail ?? null,
      human_voice_failure_reason: args.humanVoiceFailureReason ?? null,
      human_voice_failure_detail: args.humanVoiceFailureDetail ?? null,
      contract_consent_no_send_truth: args.contractTruthTelemetry ?? null,
      ...args.baseTelemetry,
      ...args.extraLastError,
    }).slice(0, 1900),
    nextRetry: farFutureIso(),
  });

  console.warn(`[sms-inbound-coach] ${args.lastErrorTag}`, {
    message_sid: args.job.message_sid,
    commitment_id: args.commitmentId,
    no_send_reason: args.noSendReason,
    v3_failure_tag: args.v3FailureTag,
  });
  return { ok: false };
}

type ContractConsentUnifiedGuardPipelineResult =
  | {
      ok: true;
      body: string;
      guardTelemetry: Record<string, unknown>;
    }
  | {
      ok: false;
      noSendStage: "unified_final_guard" | "post_unified_truth_recheck";
      noSendReason: string;
      guardTelemetry: Record<string, unknown>;
      requiredVerbatimMissing?: string[] | null;
      contractTruthViolation?: string | null;
    };

async function runContractConsentUnifiedFinalGuardPipeline(args: {
  candidateBody: string;
  inboundRaw: string;
  routePurpose: InboundV3RoutePurpose;
  contextPacket: NorthStarSmsContextPacket;
  commitment: ActiveV2CommitmentRow;
  contractConsentFacts: InboundV3ContractConsentFacts;
  consentParse: "user_yes" | "user_no";
  proposalText: string;
  contractKind: V2ContractOverlayKind;
  optionalBindingSubstring: string | null;
  proposalStillActive: boolean;
  outcomeClaimEvidence: OutcomeClaimEvidenceBundle;
  bodySource: "sol_writer";
}): Promise<ContractConsentUnifiedGuardPipelineResult> {
  const memoryPacketForPrior = args.contextPacket.latestOutboundBody
    ? { last_outbound_full_body: args.contextPacket.latestOutboundBody }
    : {};
  const priorCoach = resolvePriorCoachContextFromMemoryPacket({
    memoryPacket: memoryPacketForPrior,
    fallbackPriorBody: args.contextPacket.latestOutboundBody ?? null,
  });

  const unifiedGuard = await applyUnifiedSmsFinalProductLawGuard({
    mode: "transactional_coaching_limited",
    surface: "inbound",
    routePurpose: args.routePurpose,
    branchName: "contract_consent_ack",
    preGuardBodyPreview: args.candidateBody,
    transactionalCoachingLimited: {
      body: args.candidateBody,
      evidence: args.outcomeClaimEvidence,
      priorCoachBody: priorCoach.priorCoachBody,
      priorCoachSentAt: priorCoach.priorCoachSentAt,
      inboundRaw: args.inboundRaw,
      routePurpose: args.routePurpose,
      nearDuplicateStage: `contract_consent_ack_${args.bodySource}_near_duplicate`,
      ocegStage: `contract_consent_ack_${args.bodySource}_oceg`,
    },
  });

  const postRecheck = evaluatePostUnifiedGuardContractTruthRecheck({
    body: unifiedGuard.body,
    contractConsentFacts: args.contractConsentFacts,
    consentParse: args.consentParse,
    proposalText: args.proposalText,
    contractKind: args.contractKind,
    behaviorStatement: args.commitment.behavior_statement ?? "",
    effectiveAsk: getEffectiveCoachingAsk(args.commitment, Date.now()) ?? "",
    optionalBindingSubstring: args.optionalBindingSubstring,
    proposalStillActive: args.proposalStillActive,
  });

  const guardTelemetry = {
    ...compactUnifiedFinalGuardForTelemetry(unifiedGuard),
    contract_consent_body_source: args.bodySource,
    visible_sent: false,
    ...(postRecheck.verbatimMissing?.length
      ? { required_verbatim_missing: postRecheck.verbatimMissing }
      : {}),
    ...(postRecheck.contractTruthViolations.length
      ? { contract_truth_violations: postRecheck.contractTruthViolations }
      : {}),
  };

  const unifiedBlocked = !unifiedGuard.shouldSend;
  if (unifiedBlocked) {
    return {
      ok: false,
      noSendStage: "unified_final_guard",
      noSendReason: unifiedGuard.noSendReason ?? "unified_final_product_law_guard_no_send",
      guardTelemetry,
    };
  }

  if (postRecheck.blocked) {
    return {
      ok: false,
      noSendStage: "post_unified_truth_recheck",
      noSendReason: postRecheck.noSendReason ?? "contract_post_unified_truth_recheck_failed",
      guardTelemetry,
      requiredVerbatimMissing: postRecheck.verbatimMissing,
      contractTruthViolation: postRecheck.contractTruthViolations[0] ?? null,
    };
  }

  return {
    ok: true,
    body: unifiedGuard.body,
    guardTelemetry: {
      ...guardTelemetry,
      visible_sent: true,
      sent_body_equals_guard_body: true,
    },
  };
}

async function trySendContractConsentBodyAfterUnifiedGuard(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  gatedBody: string;
  routePurpose: InboundV3RoutePurpose;
  contractConsentFacts: InboundV3ContractConsentFacts;
  stateMutationCompletedBeforeSms: boolean;
  sendTelemetry: Record<string, unknown>;
  inboundRaw: string;
  proposalText: string;
  contractKind: V2ContractOverlayKind;
  optionalBindingSubstring: string | null;
  proposalStillActive: boolean;
  outcomeClaimEvidence: OutcomeClaimEvidenceBundle;
  contextPacket: NorthStarSmsContextPacket;
  bodySource: "sol_writer";
  winRecognition?: InboundWinRecognitionBundle | null;
}): Promise<
  | { ok: true; sentBody: string }
  | { ok: false; guardFailed: true; pipeline: Extract<ContractConsentUnifiedGuardPipelineResult, { ok: false }> }
> {
  const consentParse =
    args.contractConsentFacts.consent_parse === "user_yes" ? ("user_yes" as const) : ("user_no" as const);
  const pipeline = await runContractConsentUnifiedFinalGuardPipeline({
    candidateBody: args.gatedBody,
    inboundRaw: args.inboundRaw,
    routePurpose: args.routePurpose,
    contextPacket: args.contextPacket,
    commitment: args.commitment,
    contractConsentFacts: args.contractConsentFacts,
    consentParse,
    proposalText: args.proposalText,
    contractKind: args.contractKind,
    optionalBindingSubstring: args.optionalBindingSubstring,
    proposalStillActive: args.proposalStillActive,
    outcomeClaimEvidence: args.outcomeClaimEvidence,
    bodySource: args.bodySource,
  });

  if (!pipeline.ok) {
    return { ok: false, guardFailed: true, pipeline };
  }

  const sent = await persistContractConsentAckReplyReadyAndSend({
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    gatedBody: pipeline.body,
    routePurpose: args.routePurpose,
    contractConsentFacts: args.contractConsentFacts,
    stateMutationCompletedBeforeSms: args.stateMutationCompletedBeforeSms,
    sendTelemetry: {
      ...args.sendTelemetry,
      ...pipeline.guardTelemetry,
      unified_final_product_law_guard_applied: true,
    },
    winRecognition: args.winRecognition ?? null,
  });
  if (!sent.ok) {
    throw new Error("contract_consent_ack_send_failed_after_unified_guard");
  }
  return sent;
}

async function persistContractConsentAckReplyReadyAndSend(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  gatedBody: string;
  routePurpose: InboundV3RoutePurpose;
  contractConsentFacts: InboundV3ContractConsentFacts;
  stateMutationCompletedBeforeSms: boolean;
  sendTelemetry: Record<string, unknown>;
  winRecognition?: InboundWinRecognitionBundle | null;
}): Promise<{ ok: true; sentBody: string } | { ok: false }> {
  const proposalStillValid = isV2PendingProposalValid(args.commitment);
  const contractConsentMeaningShadow = buildContractConsentMeaningShadow({
    commitmentId: args.commitment.id,
    classifierEventType:
      args.contractConsentFacts.consent_parse === "user_yes" ? "user_yes" : "user_no",
    overlayAction: args.contractConsentFacts.overlay_action,
    rpcResult: args.contractConsentFacts.rpc_result,
    proposalKindDigest: args.contractConsentFacts.proposal_text_digest,
  });
  const contractAckThreadMemoryCtx = {
    commitmentId: args.commitment.id,
    expectedAnswerType: resolveContractConsentAckExpectedAnswerType({
      overlayAction: args.contractConsentFacts.overlay_action,
      rpcResult: args.contractConsentFacts.rpc_result,
      proposalStillValid,
    }),
    clearBindingOpenQuestion: shouldClearBindingOpenQuestionOnContractAck({
      overlayAction: args.contractConsentFacts.overlay_action,
      rpcResult: args.contractConsentFacts.rpc_result,
      proposalStillValid,
    }),
    meaningShadow: contractConsentMeaningShadow,
  };
  const now = new Date().toISOString();
  const { data: persistedLane } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: args.gatedBody,
      status: "reply_ready",
      next_retry_at: now,
      updated_at: now,
      last_error: null,
    })
    .eq("message_sid", args.job.message_sid)
    .eq("status", "processing")
    .select()
    .maybeSingle();

  if (!persistedLane) {
    const j2 = await loadJob(args.job.message_sid);
    if (j2?.reply_body?.trim()) {
      await maybePersistInboundWinRecognitionBundle({
        bundle: args.winRecognition,
        clerkUserId: args.userId,
        messageSid: args.job.message_sid,
        activeCommitmentId: args.commitment.id,
        fallbackOccurredAtIso: args.job.created_at ?? null,
        branch: "contract_consent_ack",
      });
      await commitAndSendInboundRelationshipCoachReply(j2, args.userId, contractAckThreadMemoryCtx);
      return { ok: true, sentBody: j2.reply_body.trim() };
    }
    throw new Error("contract_consent_ack_reply_ready_persist_failed");
  }

  const fresh = (await loadJob(args.job.message_sid)) ?? args.job;
  await maybePersistInboundWinRecognitionBundle({
    bundle: args.winRecognition,
    clerkUserId: args.userId,
    messageSid: args.job.message_sid,
    activeCommitmentId: args.commitment.id,
    fallbackOccurredAtIso: args.job.created_at ?? null,
    branch: "contract_consent_ack",
  });
  await commitAndSendInboundRelationshipCoachReply(fresh, args.userId, contractAckThreadMemoryCtx);
  console.info("[sms-inbound-coach] contract_consent_ack_lane_sent", {
    message_sid: args.job.message_sid,
    commitment_id: args.commitment.id,
    ...args.sendTelemetry,
    should_send: true,
    contract_consent_facts_summary: slimContractConsentFactsForTelemetry(args.contractConsentFacts),
    state_mutation_completed_before_sms: args.stateMutationCompletedBeforeSms,
  });
  return { ok: true, sentBody: args.gatedBody };
}

async function persistContractConsentInboundLaneAckAndSend(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  inboundRaw: string;
  routePurpose: InboundV3RoutePurpose;
  contractConsentFacts: InboundV3ContractConsentFacts;
  stateMutationCompletedBeforeSms: boolean;
  proposalText: string;
  contractKind: V2ContractOverlayKind;
}): Promise<{ ok: true; sentBody: string } | { ok: false }> {
  const proposalStillValid = isV2PendingProposalValid(args.commitment);
  const noSendPolicy = buildContractConsentNoSendTruthPolicyContext({
    contractConsentFacts: args.contractConsentFacts,
    stateMutationCompletedBeforeSms: args.stateMutationCompletedBeforeSms,
    commitmentId: args.commitment.id,
    clerkUserId: args.userId,
    inboundMessageSid: args.job.message_sid,
    proposalStillActive: proposalStillValid,
  });

  const wave11MemoryPending = (await fetchLatestAwaitingMemoryConfirmation(args.commitment.id)) != null;
  const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    timezone: args.timezone,
    inboundRaw: args.inboundRaw,
    splitSuppressedMessageSids: [],
    routePurpose: args.routePurpose,
    branchName: "contract_consent_ack",
    wave11MemoryConfirmationPending: wave11MemoryPending,
    contractConsentFacts: args.contractConsentFacts,
  });

  const recentEvents = await getRecentV2EventsForAi(args.commitment.id);
  const memoryPacket = facts.thread.memory_packet ?? {};
  const outcomeClaimEvidence = buildInboundOutcomeClaimEvidence({
    userMessage: args.inboundRaw,
    commitment: args.commitment,
    effectiveBehavior: getEffectiveCoachingAsk(args.commitment, Date.now()),
    recentEvents,
    memoryPacket,
    lastOutboundSmsPreview: contextPacket.latestOutboundBody ?? null,
    latestOpenQuestion: contextPacket.latestOpenQuestion ?? null,
    finalEventType: contextPacket.finalEventType ?? null,
  });

  const optionalBinding =
    args.contractConsentFacts.required_verbatim_substrings?.find((s) => s.trim().length > 0)?.trim() ??
    null;

  const telemetry_fact_sources = [
    "shouldConsumeInboundAsContractProposalConsentAsync",
    "classifyV2InboundReply",
    "v2_overlay_consent_rpc",
    "legacy_contract_ack_template_preview_only",
    "buildTransactionalInboundLaneFactsPackage",
    "writeContractConsentSolAckBody",
  ];

  const baseTelemetry = () => ({
    route_purpose: args.routePurpose,
    branch_name: "contract_consent_ack",
    branch_migrated_to_lane: true,
    contract_consent_facts_summary: slimContractConsentFactsForTelemetry(args.contractConsentFacts),
    state_mutation_completed_before_sms: args.stateMutationCompletedBeforeSms,
    overlay_action: args.contractConsentFacts.overlay_action,
    rpc_result: args.contractConsentFacts.rpc_result,
    contract_no_send_policy_branch: noSendPolicy.policyBranch,
    contract_action: noSendPolicy.contractAction,
    binding_critical: noSendPolicy.bindingCritical,
    telemetry_fact_sources,
  });

  let writerFailureTag: string | null = null;
  let writerFailureDetail: Record<string, unknown> | null = null;
  let lastNoSendStage: ContractConsentNoSendStage = "sol_writer";

  const consentParse =
    args.contractConsentFacts.consent_parse === "user_yes" ? ("user_yes" as const) : ("user_no" as const);
  const intent = buildContractConsentAckIntent({
    consentParse,
    messageSid: args.job.message_sid,
    proposalText: args.proposalText,
    contractKind: args.contractKind,
    behaviorStatement: args.commitment.behavior_statement ?? "",
    effectiveAsk: getEffectiveCoachingAsk(args.commitment, Date.now()) ?? "",
    contractConsentFacts: {
      overlay_action: args.contractConsentFacts.overlay_action,
      rpc_result: args.contractConsentFacts.rpc_result,
      proposal_text_digest: args.contractConsentFacts.proposal_text_digest,
      required_meaning_summary: args.contractConsentFacts.required_meaning_summary ?? null,
    },
    optionalBindingHint: optionalBinding,
  });

  const solAck = await writeContractConsentSolAckBody({
    intent,
    inboundRaw: args.inboundRaw,
    latestOutboundBody: contextPacket.latestOutboundBody ?? null,
  });

  const failClosed = async (tag: string, detail: Record<string, unknown> | null) => {
    const contractTruthTelemetry = await runContractConsentNoSendTruthPolicy({
      policy: noSendPolicy,
      noSendStage: lastNoSendStage,
      noSendReason: tag,
      requiredVerbatimMissing:
        detail && Array.isArray(detail.required_verbatim_missing)
          ? (detail.required_verbatim_missing as string[])
          : null,
      contractTruthViolation:
        detail && Array.isArray(detail.contract_truth_violations)
          ? String(detail.contract_truth_violations[0] ?? "")
          : null,
      stageMetadata: detail ?? undefined,
    });
    return cancelContractConsentAckNoSend({
      job: args.job,
      userId: args.userId,
      commitmentId: args.commitment.id,
      inboundRaw: args.inboundRaw,
      policy: noSendPolicy,
      noSendStage: lastNoSendStage,
      noSendReason: tag,
      lastErrorTag: "contract_consent_ack_sol_failed",
      baseTelemetry: baseTelemetry(),
      v3FailureTag: tag,
      v3FailureDetail: detail,
      contractTruthTelemetry,
    });
  };

  if (!solAck.ok || !solAck.body?.trim()) {
    writerFailureTag = solAck.ok
      ? "contract_consent_sol_ack_empty"
      : `contract_consent_sol_ack_${solAck.error}`;
    writerFailureDetail = { sol_writer_capture: solAck.capture };
    return failClosed(writerFailureTag, writerFailureDetail);
  }

  const meaningOk = validateContractConsentAckHumanBody({
    body: solAck.body,
    intent,
    optionalBindingSubstring: optionalBinding,
    stage: "post_final_voice_gate",
  });
  if (!meaningOk.ok) {
    writerFailureTag = meaningOk.reason;
    writerFailureDetail = { validation_detail: meaningOk.detail ?? null, body_preview: solAck.body.slice(0, 280) };
    return failClosed(writerFailureTag, writerFailureDetail);
  }

  if (noSendPolicy.bindingCritical) {
    const verbatim = assertRequiredVerbatimSubstringsPresent(
      "post_final_voice_gate",
      solAck.body,
      args.contractConsentFacts.required_verbatim_substrings
    );
    if (!verbatim.ok) {
      writerFailureTag = "contract_required_verbatim_missing_post_sol_writer";
      writerFailureDetail = {
        required_verbatim_missing: verbatim.missing,
        body_preview: solAck.body.slice(0, 280),
      };
      return failClosed(writerFailureTag, writerFailureDetail);
    }
  }

  const sharedSendArgs = {
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    routePurpose: args.routePurpose,
    contractConsentFacts: args.contractConsentFacts,
    stateMutationCompletedBeforeSms: args.stateMutationCompletedBeforeSms,
    inboundRaw: args.inboundRaw,
    proposalText: args.proposalText,
    contractKind: args.contractKind,
    optionalBindingSubstring: optionalBinding,
    proposalStillActive: proposalStillValid,
    outcomeClaimEvidence,
    contextPacket,
    winRecognition,
  };

  const laneSend = await trySendContractConsentBodyAfterUnifiedGuard({
    ...sharedSendArgs,
    gatedBody: solAck.body.trim(),
    sendTelemetry: {
      inbound_v3_lane_used: false,
      contract_consent_sol_ack: true,
      sol_writer_model: CONTRACT_CONSENT_SOL_ACK_WRITER_MODEL,
      sol_writer_capture: solAck.capture,
      route_purpose: facts.route_purpose,
      required_verbatim_substrings: args.contractConsentFacts.required_verbatim_substrings ?? null,
      required_meaning_summary: args.contractConsentFacts.required_meaning_summary ?? null,
      server_state_transition_summary: args.contractConsentFacts.server_state_transition_summary,
    },
    bodySource: "sol_writer",
  });
  if (laneSend.ok) {
    console.info("[sms-inbound-coach] contract_consent_sol_ack_sent", {
      message_sid: args.job.message_sid,
      commitment_id: args.commitment.id,
      overlay_action: args.contractConsentFacts.overlay_action,
      rpc_result: args.contractConsentFacts.rpc_result,
      sol_writer_model: CONTRACT_CONSENT_SOL_ACK_WRITER_MODEL,
    });
    return laneSend;
  }

  lastNoSendStage = laneSend.pipeline.noSendStage;
  writerFailureTag = laneSend.pipeline.noSendReason;
  writerFailureDetail = laneSend.pipeline.guardTelemetry;
  return failClosed(writerFailureTag, writerFailureDetail);
}

/**
 * Phase 3F-3 — pending adaptive proposal + consent-adjacent ambiguous inbound: V3 clarification only.
 * No overlay RPC, no accountability outcome event, no blocker capture pending.
 */
function adaptiveClarifyNoSendTelemetryBase(args: {
  noSendReason: string;
  noSendStage: "lane" | "final_voice_gate" | "unified_final_guard" | "post_unified_truth_recheck";
  guardTelemetry?: Record<string, unknown>;
  adaptiveTruthRecheckFailed?: boolean;
}): Record<string, unknown> {
  return {
    adaptive_clarify_no_send: true,
    adaptive_clarify_state_mutated_before_sms: false,
    adaptive_clarify_proposal_remains_pending: true,
    adaptive_clarify_pending_remains_active: true,
    visible_sent: false,
    no_send_stage: args.noSendStage,
    no_send_reason: args.noSendReason,
    ...(args.adaptiveTruthRecheckFailed ? { adaptive_truth_recheck_failed: true } : {}),
    ...(args.guardTelemetry ?? {}),
  };
}

async function persistAdaptiveProposalConsentClarificationAndSend(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  inboundRaw: string;
  proposalText: string;
  adaptiveConsentClarificationFacts: InboundV3AdaptiveConsentClarificationFacts;
}): Promise<{ ok: true; sentBody: string } | { ok: false }> {
  const wave11MemoryPending = (await fetchLatestAwaitingMemoryConfirmation(args.commitment.id)) != null;
  const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    timezone: args.timezone,
    inboundRaw: args.inboundRaw,
    splitSuppressedMessageSids: [],
    routePurpose: "adaptive_proposal_consent_clarification",
    branchName: "adaptive_proposal_consent_clarification",
    wave11MemoryConfirmationPending: wave11MemoryPending,
    adaptiveConsentClarificationFacts: args.adaptiveConsentClarificationFacts,
  });

  const telemetry_fact_sources = [
    "latestOutboundBodyContainsAdaptiveProposalBindingNeedle",
    "evaluateAdaptiveProposalAmbiguousConsentGate",
    "buildTransactionalInboundLaneFactsPackage",
    "writeContractConsentSolClarifyBody",
  ];

  const baseTelemetry = () => ({
    route_purpose: "adaptive_proposal_consent_clarification" as const,
    branch_name: "adaptive_proposal_consent_clarification",
    branch_migrated_to_lane: true,
    adaptive_consent_clarification_facts_summary: slimAdaptiveConsentClarificationFactsForTelemetry(
      args.adaptiveConsentClarificationFacts
    ),
    server_action_taken: "none" as const,
    state_remains_pending: true as const,
    telemetry_fact_sources,
  });

  const cancelClarifyNoSend = async (cancelArgs: {
    noSendReason: string;
    noSendStage: "lane" | "final_voice_gate" | "unified_final_guard" | "post_unified_truth_recheck";
    lastError: string;
    logTag: string;
    extraLog?: Record<string, unknown>;
  }) => {
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      lastError: cancelArgs.lastError,
      nextRetry: farFutureIso(),
    });
    console.warn(`[sms-inbound-coach] ${cancelArgs.logTag}`, {
      message_sid: args.job.message_sid,
      commitment_id: args.commitment.id,
      no_send_reason: cancelArgs.noSendReason,
      adaptive_clarify_no_send: true,
      adaptive_clarify_proposal_remains_pending: true,
      ...(cancelArgs.extraLog ?? {}),
    });
    return { ok: false as const };
  };

  const solClarify = await writeContractConsentSolClarifyBody({
    input: {
      inboundRaw: args.inboundRaw,
      proposalText: args.proposalText,
      currentBar: args.commitment.behavior_statement ?? "",
      inboundParse: args.adaptiveConsentClarificationFacts.inbound_parse,
      preferredName: facts.user.preferred_name ?? null,
      requiredMeaning: args.adaptiveConsentClarificationFacts.required_meaning_summary,
      latestOutboundBody: contextPacket.latestOutboundBody ?? null,
    },
  });

  if (!solClarify.ok || !solClarify.body?.trim()) {
    const noSendReason = solClarify.ok
      ? "adaptive_clarify_sol_empty"
      : `adaptive_clarify_sol_${solClarify.error}`;
    return cancelClarifyNoSend({
      noSendReason,
      noSendStage: "lane",
      lastError: JSON.stringify({
        ...baseTelemetry(),
        ...adaptiveClarifyNoSendTelemetryBase({
          noSendReason,
          noSendStage: "lane",
        }),
        sol_writer_model: CONTRACT_CONSENT_SOL_CLARIFY_WRITER_MODEL,
        sol_writer_capture: solClarify.capture,
      }).slice(0, 1900),
      logTag: "adaptive_proposal_consent_clarification_sol_no_send",
    });
  }

  const preValidate = evaluatePostUnifiedGuardAdaptiveClarifyTruthRecheck({
    body: solClarify.body,
    adaptiveConsentClarificationFacts: args.adaptiveConsentClarificationFacts,
    requiredVerbatimSubstrings: facts.constraints.required_verbatim_substrings ?? null,
  });
  if (preValidate.blocked) {
    const noSendReason = preValidate.noSendReason ?? "adaptive_clarify_sol_validator_rejected";
    return cancelClarifyNoSend({
      noSendReason,
      noSendStage: "lane",
      lastError: JSON.stringify({
        ...baseTelemetry(),
        ...adaptiveClarifyNoSendTelemetryBase({
          noSendReason,
          noSendStage: "lane",
        }),
        adaptive_truth_violations: preValidate.adaptiveTruthViolations,
        required_verbatim_missing: preValidate.verbatimMissing,
        sol_writer_model: CONTRACT_CONSENT_SOL_CLARIFY_WRITER_MODEL,
      }).slice(0, 1900),
      logTag: "adaptive_proposal_consent_clarification_sol_validator_no_send",
      extraLog: { adaptive_truth_violations: preValidate.adaptiveTruthViolations },
    });
  }

  const recentEvents = await getRecentV2EventsForAi(args.commitment.id);
  const memoryPacket = facts.thread.memory_packet ?? {};
  const outcomeClaimEvidence = buildInboundOutcomeClaimEvidence({
    userMessage: args.inboundRaw,
    commitment: args.commitment,
    effectiveBehavior: getEffectiveCoachingAsk(args.commitment, Date.now()),
    recentEvents,
    memoryPacket,
    lastOutboundSmsPreview: contextPacket.latestOutboundBody ?? null,
    latestOpenQuestion: contextPacket.latestOpenQuestion ?? null,
    finalEventType: contextPacket.finalEventType ?? null,
  });
  const priorCoach = resolvePriorCoachContextFromMemoryPacket({
    memoryPacket,
    fallbackPriorBody: contextPacket.latestOutboundBody ?? null,
  });

  const unifiedGuard = await applyUnifiedSmsFinalProductLawGuard({
    mode: "transactional_coaching_limited",
    surface: "inbound",
    routePurpose: "adaptive_proposal_consent_clarification",
    branchName: "adaptive_proposal_consent_clarification",
    preGuardBodyPreview: solClarify.body,
    transactionalCoachingLimited: {
      body: solClarify.body,
      evidence: outcomeClaimEvidence,
      priorCoachBody: priorCoach.priorCoachBody,
      priorCoachSentAt: priorCoach.priorCoachSentAt,
      inboundRaw: args.inboundRaw,
      routePurpose: "adaptive_proposal_consent_clarification",
      nearDuplicateStage: "adaptive_proposal_consent_clarification_near_duplicate",
      ocegStage: "adaptive_proposal_consent_clarification_oceg",
    },
  });

  const postRecheck = evaluatePostUnifiedGuardAdaptiveClarifyTruthRecheck({
    body: unifiedGuard.body,
    adaptiveConsentClarificationFacts: args.adaptiveConsentClarificationFacts,
    requiredVerbatimSubstrings: facts.constraints.required_verbatim_substrings ?? null,
  });

  const guardTelemetry = {
    ...compactUnifiedFinalGuardForTelemetry(unifiedGuard),
    unified_final_product_law_guard_applied: true,
    ...(postRecheck.verbatimMissing?.length
      ? { required_verbatim_missing: postRecheck.verbatimMissing }
      : {}),
    ...(postRecheck.adaptiveTruthViolations.length
      ? { adaptive_truth_violations: postRecheck.adaptiveTruthViolations }
      : {}),
  };

  if (!unifiedGuard.shouldSend) {
    const noSendReason = unifiedGuard.noSendReason ?? "unified_final_product_law_guard_no_send";
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      lastError: JSON.stringify({
        ...baseTelemetry(),
        ...adaptiveClarifyNoSendTelemetryBase({
          noSendReason,
          noSendStage: "unified_final_guard",
          guardTelemetry,
        }),
      }).slice(0, 1900),
      nextRetry: farFutureIso(),
    });
    console.warn("[sms-inbound-coach] adaptive_proposal_consent_clarification_unified_guard_no_send", {
      message_sid: args.job.message_sid,
      commitment_id: args.commitment.id,
      no_send_reason: noSendReason,
      ...guardTelemetry,
    });
    return { ok: false };
  }

  if (postRecheck.blocked) {
    const noSendReason =
      postRecheck.noSendReason ?? "adaptive_clarify_post_unified_truth_recheck_failed";
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      lastError: JSON.stringify({
        ...baseTelemetry(),
        ...adaptiveClarifyNoSendTelemetryBase({
          noSendReason,
          noSendStage: "post_unified_truth_recheck",
          guardTelemetry,
          adaptiveTruthRecheckFailed: true,
        }),
      }).slice(0, 1900),
      nextRetry: farFutureIso(),
    });
    console.warn("[sms-inbound-coach] adaptive_proposal_consent_clarification_post_unified_truth_no_send", {
      message_sid: args.job.message_sid,
      commitment_id: args.commitment.id,
      no_send_reason: noSendReason,
      adaptive_truth_violations: postRecheck.adaptiveTruthViolations,
    });
    return { ok: false };
  }

  const gatedBody = unifiedGuard.body;
  const adaptiveConsentClassification = classifyV2InboundReply(args.inboundRaw.trim());
  const adaptiveClarificationThreadMemoryCtx = {
    commitmentId: args.commitment.id,
    expectedAnswerType: resolveAdaptiveClarificationExpectedAnswerType({
      stateRemainsPending: args.adaptiveConsentClarificationFacts.state_remains_pending,
      gatedBody,
    }),
    meaningShadow: buildContractAmbiguousConsentMeaningShadow({
      commitmentId: args.commitment.id,
      classifierEventType: adaptiveConsentClassification.eventType,
      inboundParse: args.adaptiveConsentClarificationFacts.inbound_parse,
      proposalKindDigest: args.adaptiveConsentClarificationFacts.proposal_text_digest,
    }),
  };
  const now = new Date().toISOString();
  const { data: persistedLane } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: gatedBody,
      status: "reply_ready",
      next_retry_at: now,
      updated_at: now,
      last_error: null,
    })
    .eq("message_sid", args.job.message_sid)
    .eq("status", "processing")
    .select()
    .maybeSingle();

  if (!persistedLane) {
    const j2 = await loadJob(args.job.message_sid);
    if (j2?.reply_body?.trim()) {
      await maybePersistInboundWinRecognitionBundle({
        bundle: winRecognition,
        clerkUserId: args.userId,
        messageSid: args.job.message_sid,
        activeCommitmentId: args.commitment.id,
        fallbackOccurredAtIso: args.job.created_at ?? null,
        branch: "adaptive_proposal_consent_clarification",
      });
      await commitAndSendInboundRelationshipCoachReply(
        j2,
        args.userId,
        adaptiveClarificationThreadMemoryCtx
      );
      return { ok: true, sentBody: j2.reply_body.trim() };
    }
    throw new Error("adaptive_proposal_consent_clarification_reply_ready_persist_failed");
  }

  const fresh = (await loadJob(args.job.message_sid)) ?? args.job;
  await maybePersistInboundWinRecognitionBundle({
    bundle: winRecognition,
    clerkUserId: args.userId,
    messageSid: args.job.message_sid,
    activeCommitmentId: args.commitment.id,
    fallbackOccurredAtIso: args.job.created_at ?? null,
    branch: "adaptive_proposal_consent_clarification",
  });
  await commitAndSendInboundRelationshipCoachReply(
    fresh,
    args.userId,
    adaptiveClarificationThreadMemoryCtx
  );
  console.info("[sms-inbound-coach] adaptive_proposal_consent_clarification_lane_sent", {
    message_sid: args.job.message_sid,
    commitment_id: args.commitment.id,
    inbound_v3_lane_used: false,
    contract_consent_sol_clarify: true,
    sol_writer_model: CONTRACT_CONSENT_SOL_CLARIFY_WRITER_MODEL,
    sol_writer_capture: solClarify.capture,
    route_purpose: facts.route_purpose,
    branch_migrated_to_lane: true,
    branch_name: "adaptive_proposal_consent_clarification",
    should_send: true,
    visible_sent: true,
    sent_body_equals_guard_body: true,
    server_action_taken: "none",
    state_remains_pending: true,
    adaptive_clarify_proposal_remains_pending: true,
    adaptive_consent_clarification_facts_summary: slimAdaptiveConsentClarificationFactsForTelemetry(
      args.adaptiveConsentClarificationFacts
    ),
    ...guardTelemetry,
  });
  return { ok: true, sentBody: gatedBody };
}

async function handleAdaptiveProposalConsentAmbiguousInbound(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string
): Promise<boolean> {
  if (!isV2PendingProposalValid(commitment)) return false;
  const proposalText = commitment.adaptive_proposal_text?.trim();
  if (!proposalText) return false;

  const { data: lastCtx } = await supabaseServer
    .from("sms_last_outbound_context")
    .select("full_body,twilio_message_sid")
    .eq("clerk_user_id", userId)
    .maybeSingle();
  const lastBody = typeof lastCtx?.full_body === "string" ? lastCtx.full_body : "";
  const lastSid =
    typeof lastCtx?.twilio_message_sid === "string" ? lastCtx.twilio_message_sid.trim() : null;

  const outboundStillProposalPrompt = await outboundSupportsPendingAdaptiveProposalContextAsync({
    commitmentId: commitment.id,
    clerkUserId: userId,
    canonicalProposalText: proposalText,
    latestOutboundBody: lastBody,
    lastTwilioMessageSid: lastSid,
  });
  if (!outboundStillProposalPrompt) return false;

  const raw = (job.raw_body || "").trim();
  const classification = classifyV2InboundReply(raw);
  if (classification.eventType === "user_yes" || classification.eventType === "user_no") return false;

  if (isLikelySmsComplianceOrOptOutTurn(raw)) return false;
  if (isLikelyCommitmentChangeIntentTurn(raw)) return false;

  const gate = evaluateAdaptiveProposalAmbiguousConsentGate({ inboundBody: raw, classification });
  if (!gate.shouldRoute) return false;

  const contractKind = await resolvePendingProposalContractKind({
    commitmentId: commitment.id,
    proposalText,
  });
  const digest = proposalText.length > 180 ? `${proposalText.slice(0, 177)}...` : proposalText;
  const legacyPreview =
    "Do you want me to hold you to the adjusted ask, or keep the current bar?".slice(0, 500);
  const requiredMeaning =
    "Ask whether they want the adjusted ask or to keep their current bar. Make clear the current bar has not changed yet. Ask for a clear decision in natural language — do not use all-caps YES/NO menu phrasing or phone-tree wording. Do not imply they already accepted or declined. Do not treat this as answering today's accountability check.";

  const adaptiveConsentClarificationFacts: InboundV3AdaptiveConsentClarificationFacts = {
    latest_outbound_was_proposal: true,
    pending_proposal_valid: true,
    proposal_kind: String(contractKind),
    proposal_text_digest: digest,
    inbound_parse: gate.inboundParse,
    server_action_taken: "none",
    state_remains_pending: true,
    required_meaning_summary: requiredMeaning,
    legacy_clarification_preview: legacyPreview,
    inbound_message_sid: job.message_sid,
  };

  const r = await persistAdaptiveProposalConsentClarificationAndSend({
    job,
    userId,
    commitment,
    timezone,
    inboundRaw: raw,
    proposalText,
    adaptiveConsentClarificationFacts,
  });
  if (r.ok) {
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
  }
  return true;
}

function recordInboundMeaningShadowSuppressedNoSend(args: {
  job: JobRow;
  userId: string;
  commitmentId: string;
  skipReason: string;
  rawBody?: string;
  lastErrorTag?: string | null;
  routeOverride?: string;
  schedule?: MeaningInterpreterShadowScheduleArgs | null;
  extraFacts?: Partial<MeaningInterpreterDeterministicFacts>;
}): void {
  const suppressedSkipReason = args.skipReason as MeaningInterpreterShadowSkipReason;

  const schedule =
    args.schedule ??
    buildMeaningShadowScheduleArgs({
      deterministicRoute: args.routeOverride ?? MEANING_INTERPRETER_ROUTES.suppressed_no_send,
      commitmentId: args.commitmentId,
      skipReason: suppressedSkipReason,
      deterministicFacts: buildSkippedMeaningShadowFacts({
        skipReason: args.skipReason,
        jobFinalStatus: "cancelled",
        lastErrorTag: args.lastErrorTag ?? null,
      }),
    });

  registerMeaningInterpreterShadowPending(
    buildMeaningInterpreterShadowFinalizeFromSchedule({
      clerkUserId: args.userId,
      inboundMessageSid: args.job.message_sid,
      coachJobMessageSid: args.job.message_sid,
      commitmentId: args.commitmentId,
      rawBody: args.rawBody ?? args.job.raw_body ?? "",
      outcomeSent: false,
      jobStatus: "cancelled",
      deterministicRoute: schedule.deterministicRoute,
      deterministicFacts: mergeMeaningInterpreterDeterministicFacts(
        schedule.deterministicFacts,
        mergeMeaningInterpreterDeterministicFacts(
          buildSkippedMeaningShadowFacts({
            skipReason: args.skipReason,
            jobFinalStatus: "cancelled",
            lastErrorTag: args.lastErrorTag ?? null,
          }),
          args.extraFacts ?? {}
        )
      ),
      skipReason: schedule.skipReason ?? suppressedSkipReason,
    })
  );
}

function registerInboundMeaningShadowPending(args: {
  job: JobRow;
  userId: string;
  schedule: MeaningInterpreterShadowScheduleArgs;
  rawBody?: string;
  outcomeSent?: boolean;
  extraFacts?: Partial<MeaningInterpreterDeterministicFacts>;
}): void {
  registerMeaningInterpreterShadowPending(
    buildMeaningInterpreterShadowFinalizeFromSchedule({
      clerkUserId: args.userId,
      inboundMessageSid: args.job.message_sid,
      coachJobMessageSid: args.job.message_sid,
      commitmentId: args.schedule.commitmentId ?? null,
      rawBody: args.rawBody ?? args.job.raw_body ?? "",
      outcomeSent: args.outcomeSent ?? false,
      deterministicRoute: args.schedule.deterministicRoute,
      deterministicFacts: mergeMeaningInterpreterDeterministicFacts(
        args.schedule.deterministicFacts,
        args.extraFacts ?? {}
      ),
      skipReason: args.schedule.skipReason,
    })
  );
}

async function finalizeMeaningShadowAfterJobTerminal(args: {
  messageSid: string;
  jobStatus: string;
  lastError?: string | null;
}): Promise<void> {
  const taken = takeMeaningInterpreterShadowPending(args.messageSid);
  const job = await loadJob(args.messageSid);
  if (!job?.clerk_user_id) return;

  const lastError = args.lastError ?? job.last_error ?? null;
  const lastErrorTag = parseMeaningInterpreterLastErrorTag(lastError);
  const base: MeaningInterpreterShadowFinalizeInput =
    taken ??
    buildMeaningInterpreterShadowFinalizeFromSchedule({
      clerkUserId: job.clerk_user_id,
      inboundMessageSid: args.messageSid,
      coachJobMessageSid: args.messageSid,
      rawBody: job.raw_body ?? "",
      outcomeSent: args.jobStatus === "sent" && Boolean(job.sent_at ?? job.outbound_message_sid),
      jobStatus: args.jobStatus,
      lastError,
      deterministicRoute: MEANING_INTERPRETER_ROUTES.suppressed_no_send,
      deterministicFacts: buildSkippedMeaningShadowFacts({
        skipReason: lastErrorTag ?? "terminal_no_pending",
        jobFinalStatus: args.jobStatus,
        lastErrorTag,
      }),
    });

  await finalizeMeaningInterpreterShadowForInboundJob({
    ...base,
    jobStatus: args.jobStatus,
    lastError,
    outcomeSent: args.jobStatus === "sent" && Boolean(job.sent_at ?? job.outbound_message_sid),
  });
}

function buildInboundOutcomeClaimEvidence(args: {
  userMessage: string;
  commitment: ActiveV2CommitmentRow;
  effectiveBehavior: string;
  recentEvents: Awaited<ReturnType<typeof getRecentV2EventsForAi>>;
  memoryPacket: {
    last_outbound_full_body?: string | null;
    latest_open_question?: string | null;
    open_question_expected_answer_type?: string | null;
    open_question_pending?: boolean;
    recent_exact_thread_72h?: import("@/lib/sms-recent-exact-thread-72h").RecentExactThread72hResult | null;
  };
  lastOutboundSmsPreview: string | null;
  latestOpenQuestion?: string | null;
  expectedReplySemantics?: string | null;
  inboundTurnUnderstandingCtx?: InboundTurnUnderstandingContext | null;
  willPersistOutcomeThisTurn?: boolean;
  persistedOutcomeThisTurn?: "user_yes" | "user_no" | "user_partial" | null;
  missAdjustmentPolicy?: MissAdjustmentPolicyResult | null;
  finalEventType?: string | null;
}): OutcomeClaimEvidenceBundle {
  const shortAnswerContext = resolveShortAnswerContextAuthority({
    rawInbound: args.userMessage,
    latestOutboundBody:
      args.memoryPacket.last_outbound_full_body ?? args.lastOutboundSmsPreview,
    latestOpenQuestion:
      args.latestOpenQuestion ?? args.memoryPacket.latest_open_question ?? null,
    expectedAnswerType: args.memoryPacket.open_question_expected_answer_type,
    expectedReplySemantics: args.expectedReplySemantics,
    openQuestionPending: args.memoryPacket.open_question_pending === true,
    effectiveAsk: args.effectiveBehavior,
    behaviorStatement: args.commitment.behavior_statement ?? "",
    commitmentTitle: args.commitment.title,
    recentEventsNewestFirst: args.recentEvents,
  });
  const priorCoachContext = resolvePriorCoachContextFromMemoryPacket({
    memoryPacket: args.memoryPacket,
    fallbackPriorBody: args.memoryPacket.last_outbound_full_body ?? args.lastOutboundSmsPreview,
  });
  return {
    rawInbound: args.userMessage,
    latestOpenQuestion:
      args.latestOpenQuestion ?? args.memoryPacket.latest_open_question ?? null,
    expectedReplySemantics: args.expectedReplySemantics ?? null,
    openQuestionPending: args.memoryPacket.open_question_pending === true,
    shortAnswerContext,
    inboundMeaning: args.inboundTurnUnderstandingCtx?.inboundMeaningForPersist ?? null,
    turnUnderstandingReconciled: args.inboundTurnUnderstandingCtx?.reconciled ?? null,
    persistedOutcomeThisTurn: args.persistedOutcomeThisTurn ?? null,
    willPersistOutcomeThisTurn: args.willPersistOutcomeThisTurn ?? false,
    missAdjustmentPolicy: args.missAdjustmentPolicy ?? null,
    finalEventType: args.finalEventType ?? null,
    priorCoachBody: priorCoachContext.priorCoachBody,
    priorCoachSentAt: priorCoachContext.priorCoachSentAt,
    inboundAllowedClaims: buildInboundAllowedClaimsForFinalGuard({
      routeContract: args.inboundTurnUnderstandingCtx?.reconciled?.inbound_route_contract ?? null,
      persistedOutcomeThisTurn: args.persistedOutcomeThisTurn ?? null,
      proofPersistedBeforeWriter: args.willPersistOutcomeThisTurn === true,
    }),
  };
}

async function markJobFinal(args: {
  messageSid: string;
  status: string;
  lastError?: string | null;
  attemptCount?: number;
  nextRetry?: string;
  replyBody?: string | null;
}) {
  const patch: Record<string, unknown> = {
    status: args.status,
    updated_at: new Date().toISOString(),
  };
  if (args.lastError !== undefined) {
    patch.last_error = args.lastError;
  }
  if (args.nextRetry !== undefined) {
    patch.next_retry_at = args.nextRetry;
  }
  if (typeof args.attemptCount === "number") {
    patch.attempt_count = args.attemptCount;
  }
  if (args.replyBody !== undefined) {
    patch.reply_body = args.replyBody;
  }

  await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update(patch)
    .eq("message_sid", args.messageSid);

  await finalizeMeaningShadowAfterJobTerminal({
    messageSid: args.messageSid,
    jobStatus: args.status,
    lastError: args.lastError ?? null,
  });
}

function finalVoiceSkipLastError(
  voice: VoiceOwnershipResult,
  extras?: Record<string, unknown> | null
): string {
  try {
    return JSON.stringify({
      tag: "final_voice_gate_no_send",
      final_voice_gate: voice.metadata,
      skip_reason: voice.skipReason ?? null,
      blocked_reasons: voice.blockedReasons,
      ...(extras ?? {}),
    }).slice(0, 1900);
  } catch {
    return "final_voice_gate_no_send";
  }
}

async function repairOutboundSidWithoutSentAt(): Promise<number> {
  const { data: rows, error } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("message_sid, clerk_user_id, outbound_message_sid, status")
    .not("outbound_message_sid", "is", null)
    .is("sent_at", null)
    .in("status", ["provider_uncertain", "sending"])
    .limit(25);

  if (error || !rows?.length) return 0;

  let n = 0;
  for (const r of rows) {
    const messageSid = typeof r.message_sid === "string" ? r.message_sid : "";
    const clerkUserId = typeof r.clerk_user_id === "string" ? r.clerk_user_id : "";
    const outboundSid = typeof r.outbound_message_sid === "string" ? r.outbound_message_sid.trim() : "";
    if (!messageSid || !clerkUserId || !outboundSid) continue;
    const lookup = await lookupTwilioMessageAcceptance(outboundSid);
    if (lookup.result !== "accepted" || !lookup.acceptedAt) continue;
    const reconciled = await reconcileConfirmedOutboundAcceptance({
      messageSid,
      clerkUserId,
      outboundMessageSid: outboundSid,
      acceptedAt: lookup.acceptedAt,
    });
    if (reconciled === "reconciled") n += 1;
  }
  if (n > 0) {
    console.log("[sms-inbound-coach] reconciled confirmed provider acceptance", { count: n });
  }
  return n;
}

async function reclaimStaleJobs(nowIso: string): Promise<void> {
  const staleCutoff = new Date(
    Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000
  ).toISOString();

  const { error: e2 } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      status: "needs_manual_review",
      last_error:
        "stale_generating_reply: coach step did not persist reply_body; operator verify coach_conversations / may reset to pending after fix",
      next_retry_at: farFutureIso(),
      updated_at: nowIso,
    })
    .eq("status", "generating_reply")
    .is("reply_body", null)
    .lt("updated_at", staleCutoff);

  if (e2) {
    console.error("[sms-inbound-coach] stale generating_reply reclaim error", e2);
  }

  const { error: e3 } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      status: "provider_uncertain",
      last_error: "provider_outcome_uncertain",
      next_retry_at: farFutureIso(),
      updated_at: nowIso,
    })
    .eq("status", "sending")
    .is("outbound_message_sid", null)
    .is("sent_at", null)
    .lt("updated_at", staleCutoff);

  if (e3) {
    console.error("[sms-inbound-coach] stale sending reclaim error", e3);
  }
}

async function loadJob(messageSid: string): Promise<JobRow | null> {
  const { data } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("*")
    .eq("message_sid", messageSid)
    .maybeSingle();
  return data as JobRow | null;
}

/** M2B-3: durable inbound projection — best-effort; never fails the coach reply path. */
async function persistInboundSmsThreadMemoryProjectionBestEffort(args: {
  commitmentId: string;
  clerkUserId: string;
  inboundBody: string;
  messageSid: string;
  classification?: string | null;
  routePurpose?: string | null;
}): Promise<void> {
  const body = args.inboundBody.trim();
  if (!body || isLikelySmsComplianceOrOptOutTurn(body)) return;

  const result = await upsertCommitmentSmsThreadMemoryFromInbound({
    commitmentId: args.commitmentId,
    clerkUserId: args.clerkUserId,
    inboundBody: body,
    inboundAt: new Date(),
    messageSid: args.messageSid,
    classification: args.classification ?? null,
    routePurpose: args.routePurpose ?? null,
  });

  if (!result.ok) {
    console.warn("[sms-inbound-coach] v2_sms_thread_memory_inbound_upsert_failed", {
      commitment_id: args.commitmentId,
      message_sid: args.messageSid,
      route_purpose: args.routePurpose ?? null,
      classification: args.classification ?? null,
      error: result.error,
    });
  }
}

type InboundOutcomePersistOrchestrationArgs = {
  branch: InboundOutcomePersistBranch;
  laneExclusion?: InboundOutcomePersistLaneExclusion;
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  userMessage: string;
  eventType: V2InboundEventType;
  normalizedHint: string | null;
  gatedDecision: V2InboundGatedDecision;
  recentEvents: Awaited<ReturnType<typeof getRecentV2EventsForAi>>;
  effectiveBehavior: string;
  proofMeta?: ReturnType<typeof buildProofMomentForAccountabilityOutcome> | null;
  payloadJson?: Record<string, unknown>;
  throwOnPersistError?: boolean;
  turnUnderstandingContext?: InboundTurnUnderstandingContext | null;
  turnUnderstandingReconciled?: ReconciledTurnUnderstanding | null;
  inboundMeaningForPersist?: InboundMeaningFacts | null;
  timezone?: string;
};

async function tryPersistInboundAccountabilityOutcomeBeforeSend(
  args: InboundOutcomePersistOrchestrationArgs
): Promise<InboundOutcomePersistResult> {
  const activeForOutcome = await readActiveGoals(args.userId);
  if (
    !activeForOutcome.ok ||
    activeForOutcome.goals.length !== 1 ||
    activeForOutcome.goals[0]?.id !== args.commitment.id
  ) {
    return { status: "skipped", skipReason: "sol_not_applicable" };
  }
  const laneExclusion =
    args.laneExclusion ?? laneExclusionFromGatedMode(args.gatedDecision.mode);

  const activeReplyContext = buildV2ActiveReplyContext({
    inboundText: args.userMessage,
    eventsNewestFirst: args.recentEvents,
    commitmentTitle: args.commitment.title,
    behaviorStatement: args.commitment.behavior_statement,
    effectiveAsk: args.effectiveBehavior,
  });

  const tuCtx = args.turnUnderstandingContext ?? null;
  const inboundMeaning =
    args.inboundMeaningForPersist ??
    tuCtx?.inboundMeaningForPersist ??
    buildInboundMeaningFacts({
      rawInbound: args.userMessage,
      classifierEventType: args.eventType,
      classifierNormalizedHint: args.normalizedHint,
    });

  const turnUnderstandingReconciled =
    args.turnUnderstandingReconciled ?? tuCtx?.reconciled ?? null;

  const should = shouldPersistInboundAccountabilityOutcome({
    messageSid: args.job.message_sid,
    commitmentId: args.commitment.id,
    rawBody: args.userMessage,
    classifierEventType: args.eventType,
    classifierNormalizedHint: args.normalizedHint,
    gatedDecision: args.gatedDecision,
    laneExclusion,
    activeReplyContext,
    inboundMeaning,
    turnUnderstandingReconciled,
    commitmentBehaviorStatement: args.commitment.behavior_statement,
    effectiveAsk: args.effectiveBehavior,
    commitmentTitle: args.commitment.title,
    recentEventsNewestFirst: args.recentEvents,
    timezone: args.timezone ?? null,
  });

  logInboundOutcomePersistAttempt({
    messageSid: args.job.message_sid,
    commitmentId: args.commitment.id,
    branch: args.branch,
    classifierEventType: args.eventType,
    classifierNormalizedHint: args.normalizedHint,
    gatedDecision: args.gatedDecision,
    liveAccountabilityPromptDetected: activeReplyContext.has_live_accountability_prompt,
    result: should,
  });

  if (!should.persist) {
    return { status: "skipped", skipReason: should.skipReason };
  }

  const finalOutcomeType = should.resolvedEventType;
  const proofMeta =
    args.proofMeta ??
    buildProofMomentForAccountabilityOutcome({
      finalEventType: finalOutcomeType,
      eventsNewestFirst: args.recentEvents,
      isRepairOutcome: false,
      userMessageCharCount: args.userMessage.length,
      rawBody: args.userMessage,
    });

  const idempotencyKey = v2UserReplyIdempotencyKey(finalOutcomeType, args.job.message_sid);

  const result = await persistInboundAccountabilityOutcomeEvent({
    commitmentId: args.commitment.id,
    clerkUserId: args.userId,
    messageSid: args.job.message_sid,
    rawBody: args.userMessage,
    eventType: finalOutcomeType,
    branch: args.branch,
    classifierEventType: args.eventType,
    classifierNormalizedHint: args.normalizedHint,
    gatedDecision: args.gatedDecision,
    liveAccountabilityPromptDetected: should.liveAccountabilityPromptDetected,
    overrideGatedNoWrite: should.overrideGatedNoWrite,
    proofMeta,
    payloadJson: {
      ...(args.payloadJson ?? {}),
      ...inboundMeaningPayloadForOutcomePersist(inboundMeaning),
      ...inboundTruthPersistPayloadFromShouldResult(should),
      ...inboundTurnUnderstandingContextMetadata(tuCtx),
      ...(should.turnUnderstandingPersistGuard ?? {}),
      turn_understanding_applied_to_persist: Boolean(
        turnUnderstandingReconciled && !tuCtx?.skippedReason
      ),
      turn_understanding_persist_skip_reason: turnUnderstandingPersistSkipReasonForTelemetry(
        should,
        tuCtx,
        turnUnderstandingReconciled
      ),
      ...(turnUnderstandingReconciled
        ? {
            server_reconciled_persistence_decision:
              turnUnderstandingReconciled.reconciled_persistence_decision,
          }
        : {}),
    },
    idempotencyKey,
  });

  logInboundOutcomePersistAttempt({
    messageSid: args.job.message_sid,
    commitmentId: args.commitment.id,
    branch: args.branch,
    classifierEventType: args.eventType,
    classifierNormalizedHint: args.normalizedHint,
    gatedDecision: args.gatedDecision,
    resolvedEventType: finalOutcomeType,
    liveAccountabilityPromptDetected: should.liveAccountabilityPromptDetected,
    result,
    idempotencyKey,
  });

  if (result.status === "error" && args.throwOnPersistError) {
    throw new Error(`v2_commitment_event_insert_failed: ${result.message}`);
  }

  return result;
}

function turnUnderstandingPersistSkipReasonForTelemetry(
  should: ShouldPersistInboundAccountabilityOutcomeResult,
  tuCtx: InboundTurnUnderstandingContext | null | undefined,
  turnUnderstandingReconciled: ReconciledTurnUnderstanding | null
): string | null {
  if (should.persist) return null;
  if (tuCtx?.skippedReason) return tuCtx.skippedReason;
  if (!should.persist) return should.skipReason;
  if (!turnUnderstandingReconciled) return "turn_understanding_not_available";
  return null;
}

async function persistExplicitOutcomeBeforeReplyNoSend(
  args: InboundOutcomePersistOrchestrationArgs & {
    winRecognitionBundle?: InboundWinRecognitionBundle | null;
  }
): Promise<{
  persistResult: InboundOutcomePersistResult;
  telemetry: Record<string, unknown>;
}> {
  const persistResult = await tryPersistInboundAccountabilityOutcomeBeforeSend(args);

  // No-send paths still must materialize Overall/Season Wins for confirmed user_yes.
  await maybePersistInboundWinRecognitionBundle({
    bundle: args.winRecognitionBundle ?? null,
    clerkUserId: args.userId,
    messageSid: args.job.message_sid,
    activeCommitmentId: args.commitment.id,
    fallbackOccurredAtIso: args.job.created_at ?? null,
    branch: `${args.branch}_no_send`,
    confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
      persistStatus: persistResult.status,
      eventType:
        persistResult.status === "inserted" || persistResult.status === "duplicate"
          ? persistResult.eventType
          : null,
      eventId: persistResult.status === "inserted" ? persistResult.eventId : null,
      commitmentId: args.commitment.id,
      effectiveAsk: args.effectiveBehavior,
      behaviorStatement: args.commitment.behavior_statement,
      inboundMessage: args.userMessage,
    }),
  });

  const meaning =
    args.inboundMeaningForPersist ??
    args.turnUnderstandingContext?.inboundMeaningForPersist ??
    null;
  const payload = args.payloadJson ?? {};
  const noSendReason =
    typeof payload.inbound_reply_no_send_reason === "string"
      ? payload.inbound_reply_no_send_reason
      : typeof payload.lane_no_send_reason === "string"
        ? payload.lane_no_send_reason
        : null;
  return {
    persistResult,
    telemetry: buildExplicitOutcomeBeforeNoSendTelemetry(args.userMessage, persistResult, {
      inboundMeaning: meaning,
      noSendReason,
    }),
  };
}

async function attemptPreWriterExplicitOutcomePersist(
  args: InboundOutcomePersistOrchestrationArgs
): Promise<Record<string, unknown>> {
  const persistResult = await tryPersistInboundAccountabilityOutcomeBeforeSend({
    ...args,
    payloadJson: {
      ...(args.payloadJson ?? {}),
      inbound_truth_persist_attempted_before_writer: true,
      inbound_truth_persist_stage: "before_writer",
      inbound_truth_persist_reason: "server_safe_explicit_outcome_before_writer",
    },
  });
  return buildInboundTruthPersistOutcomeTelemetry(persistResult, {
    stage: "before_writer",
    persistenceDecision:
      args.inboundMeaningForPersist?.persistence_decision ??
      args.turnUnderstandingContext?.inboundMeaningForPersist?.persistence_decision ??
      null,
  });
}

async function cancelInboundV3LaneNoSendWithExplicitOutcomePersist(args: {
  lane: InboundV3RelationshipLaneResult;
  messageSid: string;
  persist: InboundOutcomePersistOrchestrationArgs;
  laneExtras?: Record<string, unknown>;
  preWriterTelemetry?: Record<string, unknown> | null;
  logKey: string;
  logContext: Record<string, unknown>;
}): Promise<InboundOutcomePersistResult> {
  const { persistResult, telemetry } = await persistExplicitOutcomeBeforeReplyNoSend({
    ...args.persist,
    payloadJson: {
      lane_no_send_before_final_guard: true,
      lane_no_send_reason: args.lane.noSendReason,
      ...(args.persist.payloadJson ?? {}),
    },
  });
  await markJobFinal({
    messageSid: args.messageSid,
    status: "cancelled",
    lastError: formatInboundV3LaneNoSendLastError(args.lane, {
      ...args.laneExtras,
      ...(args.preWriterTelemetry ?? {}),
      ...telemetry,
    }),
    nextRetry: farFutureIso(),
  });
  console.warn(`[sms-inbound-coach] ${args.logKey}`, args.logContext);
  return persistResult;
}

type BlockerPendingNormalInboundOptions = {
  precomputedTurnUnderstandingCtx?: InboundTurnUnderstandingContext | null;
  blockerRouteTelemetry?: Record<string, unknown> | null;
};

type DeferredBlockerGateAfterTransactionalDispatch = {
  commitment: ActiveV2CommitmentRow;
  classification: ReturnType<typeof classifyV2InboundReply>;
  precomputedTurnUnderstandingCtx: InboundTurnUnderstandingContext | null;
  telemetry: Record<string, unknown>;
  decision: BlockerPendingRouteDecision;
  source: BlockerPendingRouteDecisionSource;
};

type BlockerGateTransactionalHandler =
  | "refresh"
  | "pending_resolution"
  | "contract"
  | "adaptive"
  | "memory";

function logBlockerGateTransactionalHandlerConsumed(args: {
  job: JobRow;
  commitmentId: string;
  handler: BlockerGateTransactionalHandler;
  deferredBlockerGate: DeferredBlockerGateAfterTransactionalDispatch;
}): void {
  console.info("[sms-inbound-coach] blocker_gate_transactional_handler_consumed", {
    message_sid: args.job.message_sid,
    commitment_id: args.commitmentId,
    transactional_handler_consumed_after_blocker_gate: args.handler,
    blocker_gate_deferred_to_transactional_dispatch: true,
    did_transactional_dispatch_continue_after_blocker_gate: true,
    did_normal_inbound_run_after_blocker_deferral: false,
    blocker_route_decision: args.deferredBlockerGate.decision,
    blocker_route_decision_source: args.deferredBlockerGate.source,
    ...args.deferredBlockerGate.telemetry,
  });
}

async function finishExceptionalProtectiveStop(args: {
  job: JobRow;
  userId: string;
  userMessage: string;
}): Promise<void> {
  const ack = await sendSmsOptOutReviewAcknowledgment({
    messageSid: args.job.message_sid,
    clerkUserId: args.userId,
    toPhone: args.job.from_phone,
  });
  if (ack.ok && ack.outcome === "acknowledged") {
    try {
      await notifySmsOptOutReviewNeeded({
        preferredName: await fetchPreferredNameForInboundLane(args.userId),
        triggeringText: args.userMessage,
        messageSid: args.job.message_sid,
      });
    } catch (notifyErr) {
      console.warn("[sms-inbound-coach] exceptional_stop_notification_failed", {
        message_sid: args.job.message_sid,
        error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
      });
    }
    return;
  }
  if (!ack.ok && ack.outcome === "already_open_other") {
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      nextRetry: farFutureIso(),
      replyBody: null,
      lastError: JSON.stringify({
        tag: "exceptional_lane_sms_opt_out_review_already_open",
      }).slice(0, 1900),
    });
  }
}

async function processV2NormalInboundOutcome(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  classification: ReturnType<typeof classifyV2InboundReply>,
  timezone: string,
  splitSuppressedMessageSids: string[] = [],
  commsPrefsTurn: InboundSmsCommsPreferenceTurnSnapshot | null = null,
  normalInboundOptions: BlockerPendingNormalInboundOptions | null = null,
  clerkTimezone?: unknown
): Promise<void> {
  // 1) Classification is rule-based at call sites; event_type is server-controlled here.
  const { eventType, normalizedHint } = classification;
  const blockerRouteTelemetryFromGate = normalInboundOptions?.blockerRouteTelemetry ?? null;
  if (blockerRouteTelemetryFromGate) {
    console.info("[sms-inbound-coach] blocker_pending_route_decision", {
      message_sid: job.message_sid,
      commitment_id: commitment.id,
      blocker_tu_reused_in_normal_path: Boolean(
        normalInboundOptions?.precomputedTurnUnderstandingCtx?.didRun
      ),
      ...blockerRouteTelemetryFromGate,
    });
  }
  const effectiveBehavior = getEffectiveCoachingAsk(commitment);
  const userMessage = (job.raw_body || "").trim();
  let inboundWinRecognitionBundle: InboundWinRecognitionBundle | null = null;
  const plannedInterruptionDetection = detectSmsPlannedInterruption(userMessage);
  const plannedInterruptionActionable = isPlannedInterruptionActionable(plannedInterruptionDetection);

  const relationshipExitDetection = detectSmsRelationshipExitIntent(userMessage);
  const deferRelationshipExitToGoalHandoff = shouldDeferRelationshipExitToGoalHandoff({
    detection: relationshipExitDetection,
    plannedInterruptionActionable,
  });
  const relationshipExitLaneActiveEarly = isRelationshipExitLaneActive({
    detection: relationshipExitDetection,
    deferToGoalHandoff: deferRelationshipExitToGoalHandoff,
  });
  const identityEditDetection = detectSmsIdentityEditIntent(userMessage);
  const identityEditLaneActiveEarly = isIdentityEditLaneActive({
    detection: identityEditDetection,
    relationshipExitLaneActive: relationshipExitLaneActiveEarly,
  });
  const inboundThreadRoutePurpose: InboundV3RoutePurpose = relationshipExitLaneActiveEarly
    ? "relationship_exit_integrity"
    : identityEditLaneActiveEarly
      ? "identity_edit_integrity"
      : "normal_inbound_reply";

  await persistInboundSmsThreadMemoryProjectionBestEffort({
    commitmentId: commitment.id,
    clerkUserId: userId,
    inboundBody: userMessage,
    messageSid: job.message_sid,
    classification: eventType,
    routePurpose: inboundThreadRoutePurpose,
  });

  const recentEvents = await getRecentV2EventsForAi(commitment.id);
  let inboundContextPacketThreadTelemetry: BriefThreadBuildTelemetry | null = null;
  let inboundContextPacketBuildFailed = false;
  let inboundRelationshipMemoryPacket: ReturnType<typeof slimMemoryPacketForFacts> = {
    latest_open_question: null,
    open_question_expected_answer_type: null,
    open_question_pending: false,
    last_outbound_full_body: null,
    latest_answer_after_open_question: null,
  } as ReturnType<typeof slimMemoryPacketForFacts>;
  let legacyRelationshipPacketReady = false;
  const solLikelyBeforeLegacyPacket = isLikelyInboundSolMainBeforeHandoff({
    relationshipExitLaneActive: relationshipExitLaneActiveEarly,
    identityEditLaneActive: identityEditLaneActiveEarly,
    commitmentChangeIntentLikely: false,
    conversationBrainControlTurnActive: false,
  });
  async function ensureLegacyRelationshipMemoryPacket(): Promise<boolean> {
    if (legacyRelationshipPacketReady) return true;
    try {
      const fullInboundMemoryPacket = await buildSmsRelationshipMemoryPacket({
        exactThreadPath: "inbound",
        clerkUserId: userId,
        commitmentId: commitment.id,
        timezone,
      });
      inboundContextPacketThreadTelemetry =
        fullInboundMemoryPacket.meta.thread_build_telemetry ??
        fullInboundMemoryPacket.recent_exact_thread_72h.build_telemetry ??
        null;
      inboundRelationshipMemoryPacket = slimMemoryPacketForFacts(fullInboundMemoryPacket);
      legacyRelationshipPacketReady = true;
      return true;
    } catch (memoryPacketErr) {
      inboundContextPacketBuildFailed = true;
      console.warn("[sms-inbound-coach] relationship_memory_packet_failed", {
        clerk_user_id: userId,
        commitment_id: commitment.id,
        message: memoryPacketErr instanceof Error ? memoryPacketErr.message : String(memoryPacketErr),
      });
      return false;
    }
  }
  if (!solLikelyBeforeLegacyPacket) {
    const legacyReady = await ensureLegacyRelationshipMemoryPacket();
    if (!legacyReady) throw new Error("relationship_memory_packet_failed");
  }

  let victoryBackgroundFacts: V3VictoryBackgroundFacts | null = null;
  try {
    victoryBackgroundFacts = mapSmsVictoryBackgroundToFacts(
      await loadSmsVictoryBackgroundContext({
        clerkUserId: userId,
        commitmentId: commitment.id,
        timezone,
      })
    );
  } catch (e) {
    console.warn("[sms-inbound-coach] victory_background_load_failed", {
      clerk_user_id: userId,
      commitment_id: commitment.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  const brokePause = commitment.accountability_phase === "low_pressure_reactivation";
  if (brokePause && !plannedInterruptionActionable) {
    await exitLowPressureReactivationOnInbound(commitment.id);
    await recomputeV2CoachingMemory(commitment.id, {
      reasonCode: "inbound_exit_reactivation_before_outcome",
    });
  }

  const { data: inboundProfileRow } = await supabaseServer
    .from("user_profiles")
    .select(
      "preferred_name, people_summary, responsibility, identity_anchor_text, identity_source, identity_refresh_due_at, identity_last_referenced_at"
    )
    .eq("clerk_user_id", userId)
    .maybeSingle();

  const preferredName =
    typeof inboundProfileRow?.preferred_name === "string"
      ? inboundProfileRow.preferred_name
      : null;
  const peopleSummary =
    typeof inboundProfileRow?.people_summary === "string" && inboundProfileRow.people_summary.trim()
      ? inboundProfileRow.people_summary.trim()
      : null;
  const responsibility =
    typeof inboundProfileRow?.responsibility === "string" && inboundProfileRow.responsibility.trim()
      ? inboundProfileRow.responsibility.trim()
      : null;
  const identityAnchorText =
    typeof inboundProfileRow?.identity_anchor_text === "string"
      ? inboundProfileRow.identity_anchor_text.trim()
      : null;
  const identityRefreshDue = isIdentityRefreshDue(
    typeof inboundProfileRow?.identity_refresh_due_at === "string"
      ? inboundProfileRow.identity_refresh_due_at
      : null,
    Date.now()
  );
  const identityReferenceAllowed = computeIdentityReferenceAllowedInbound({
    nowMs: Date.now(),
    identityAnchorText: inboundProfileRow?.identity_anchor_text,
    identitySource:
      typeof inboundProfileRow?.identity_source === "string"
        ? inboundProfileRow.identity_source
        : null,
    identityRefreshDueAt:
      typeof inboundProfileRow?.identity_refresh_due_at === "string"
        ? inboundProfileRow.identity_refresh_due_at
        : null,
    identityLastReferencedAt:
      typeof inboundProfileRow?.identity_last_referenced_at === "string"
        ? inboundProfileRow.identity_last_referenced_at
        : null,
    accountabilityPhase: commitment.accountability_phase,
    refreshSessionActive: isRefreshSessionActive(commitment),
    brokePause,
  });

  const silenceCtx = deriveV2SilenceContext(recentEvents, new Date());
  const afterSilence = silenceCtx.tier !== "none";
  const lastOutboundNextMove = parseLatestCheckSentNextMoveType(recentEvents);

  const coachingMemoryRow = await loadV2CoachingMemoryForPrompt(commitment.id);
  const pendingAwaitingMemoryConfirmation = await fetchLatestAwaitingMemoryConfirmation(commitment.id);

  let inboundTurnUnderstandingCtx: InboundTurnUnderstandingContext =
    normalInboundOptions?.precomputedTurnUnderstandingCtx ??
    emptyInboundTurnUnderstandingContext();

  let smsConvPackBlock: string | null = null;
  let smsConvPackMeta: V2SmsConversationContextPack["meta"] | null = null;
  let convPackFull: V2SmsConversationContextPack | null = null;
  try {
    const convPack = await buildV2SmsConversationContextPack({
      clerkUserId: userId,
      commitmentId: commitment.id,
      commitment,
      timezone,
      currentInboundText: userMessage,
      preloadedCoachingMemory: coachingMemoryRow,
      preloadedEventsNewestFirst: recentEvents,
    });
    convPackFull = convPack;
    smsConvPackBlock = convPack.promptBlock;
    smsConvPackMeta = convPack.meta;
  } catch (e) {
    console.warn("[sms-inbound-coach] sms_conversation_context_pack_failed", {
      commitment_id: commitment.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  const adaptiveProposalPending = isV2PendingProposalValid(commitment);
  const inboundCheckSent = resolveInboundCheckSentPrompt(recentEvents);
  const latestCheckEv = inboundCheckSent.checkEvent;
  const checkPayload = inboundCheckSent.checkPayload;
  const lastOutboundSmsPreview = inboundCheckSent.lastOutboundSmsPreview;

  const blockerEv = recentEvents.find((e) => e.event_type === "blocker_captured");
  const blockerPayload = blockerEv?.payload_json;
  const latestBlockerPreview =
    blockerPayload &&
    typeof blockerPayload.message === "string" &&
    blockerPayload.message.trim().length > 0
      ? blockerPayload.message.trim().slice(0, 140)
      : null;

  if (
    !isLikelySmsComplianceOrOptOutTurn(userMessage) &&
    !isLikelyCommitmentChangeIntentTurn(userMessage) &&
    !isLikelyInboundSolMainBeforeHandoff({
      relationshipExitLaneActive: relationshipExitLaneActiveEarly,
      identityEditLaneActive: identityEditLaneActiveEarly,
      commitmentChangeIntentLikely: false,
      conversationBrainControlTurnActive: false,
    })
  ) {
    const priorYesToday = recentEventsIncludeUserYesOnLocalDay(
      recentEvents,
      timezone,
      getDateKeyInTimezone(new Date(), timezone)
    );

    const minimalLinesEarly = buildMinimalInboundTranscriptLines(
      convPackFull,
      userMessage,
      lastOutboundSmsPreview
    );

    const northStarPktEarly = buildInboundNorthStarContextPacket({
      commitmentId: commitment.id,
      behaviorStatement: commitment.behavior_statement ?? "",
      effectiveAskText: effectiveBehavior,
      timezone,
      userMessage,
      lastOutboundSmsPreview,
      checkPayload: (checkPayload ?? {}) as Record<string, unknown>,
      recentEvents,
      convPack: convPackFull,
      coachingMemory: coachingMemoryRow,
      finalEventType: null,
      lifeDesires: null,
      peopleSummary,
      identityAnchorText,
      latestBlockerPreview,
    });

    const openQuestionAuthority = mergeInboundOpenQuestionAuthority({
      northStarLatestOpenQuestion: northStarPktEarly.latestOpenQuestion ?? null,
      northStarExpectedSemantics: northStarPktEarly.expectedReplySemantics as ExpectedReplySemanticsV3,
      threadLatestOpenQuestion: inboundRelationshipMemoryPacket.latest_open_question,
      threadOpenQuestionPending: inboundRelationshipMemoryPacket.open_question_pending,
      threadOpenQuestionExpectedAnswerType:
        inboundRelationshipMemoryPacket.open_question_expected_answer_type,
    });
    const northStarPktOpenQuestion = {
      ...northStarPktEarly,
      latestOpenQuestion: openQuestionAuthority.latestOpenQuestion,
      expectedReplySemantics: openQuestionAuthority.expectedReplySemantics,
    };

    const openQForTurnUnderstanding =
      inboundRelationshipMemoryPacket.latest_open_question?.trim() ||
      northStarPktOpenQuestion.latestOpenQuestion?.trim() ||
      null;

    if (
      !relationshipExitLaneActiveEarly &&
      !identityEditLaneActiveEarly &&
      !inboundTurnUnderstandingCtx.didRun &&
      Boolean(openQForTurnUnderstanding)
    ) {
      const turnRoutePriorityEarly = buildInboundMeaningRoutePriorityFromV3BuildArgs({
        rawInbound: userMessage,
        openQuestionFacts:
          inboundRelationshipMemoryPacket.open_question_pending === true &&
          Boolean(openQForTurnUnderstanding)
            ? { pending: true }
            : null,
      });
      const inboundMeaningEarly = buildInboundMeaningFacts({
        rawInbound: userMessage,
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint,
        routePriority: turnRoutePriorityEarly,
        openQuestionPending:
          inboundRelationshipMemoryPacket.open_question_pending === true ||
          Boolean(openQForTurnUnderstanding),
        latestOpenQuestion: openQForTurnUnderstanding,
      });
      inboundTurnUnderstandingCtx = await runInboundTurnUnderstandingContext({
        inboundBody: userMessage,
        timezone,
        receivedAtIso: new Date().toISOString(),
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint,
        interpreterRoutePurpose: "normal_inbound_reply",
        routePriority: turnRoutePriorityEarly,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement ?? "",
        lastCoachOutbound:
          inboundRelationshipMemoryPacket.last_outbound_full_body ??
          northStarPktOpenQuestion.latestOutboundBody ??
          lastOutboundSmsPreview,
        latestOpenQuestion: openQForTurnUnderstanding,
        latestAnswerAfterOpenQuestion:
          inboundRelationshipMemoryPacket.latest_answer_after_open_question ?? null,
        openQuestionPending:
          inboundRelationshipMemoryPacket.open_question_pending === true ||
          Boolean(openQForTurnUnderstanding),
        expectedReplySemantics:
          typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
            ? northStarPktOpenQuestion.expectedReplySemantics
            : null,
        recentThreadExcerpt: minimalLinesEarly.slice(-6).join(" | ").slice(0, 500),
        temporalContract: buildTemporalContractForInbound({
          timezone,
          receivedAt: new Date(),
          inboundMeaning: inboundMeaningEarly,
        }),
        proofCalloutClaimSavedAllowed: false,
        expectedAnswerType: inboundRelationshipMemoryPacket.open_question_expected_answer_type,
        recentEventsNewestFirst: recentEvents,
        commitmentTitle: commitment.title,
      });
    }

    const v3Resolution = tryResolveAnswerToOpenQuestionTurn({
      inboundRaw: userMessage,
      latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
      expectedReplySemantics: northStarPktOpenQuestion.expectedReplySemantics as ExpectedReplySemanticsV3,
      recentTranscriptLines: minimalLinesEarly,
      todayCompleted: priorYesToday,
      effectiveAsk: effectiveBehavior,
      behaviorStatement: commitment.behavior_statement ?? "",
    });

    if (!v3Resolution && northStarPktOpenQuestion.latestOpenQuestion?.trim()) {
      registerInboundMeaningShadowPending({
        job,
        userId,
        rawBody: userMessage,
        schedule: buildNormalLaneMeaningShadow({
          commitmentId: commitment.id,
          route: MEANING_INTERPRETER_ROUTES.normal_accountability,
          classifierEventType: eventType,
          classifierNormalizedHint: normalizedHint,
          openQuestionText: northStarPktOpenQuestion.latestOpenQuestion.trim(),
          pendingResolutionKind: commitment.pending_resolution_kind,
          lastOutboundPreview: lastOutboundSmsPreview,
          behaviorStatement: commitment.behavior_statement ?? null,
        }),
        extraFacts: buildEnrichedMeaningShadowFacts({
          openQuestionText: northStarPktOpenQuestion.latestOpenQuestion.trim(),
          expectedReplySemantics:
            typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
              ? northStarPktOpenQuestion.expectedReplySemantics
              : null,
          openQuestionPending: inboundRelationshipMemoryPacket.open_question_pending,
          openQuestionRoutingMiss: true,
          recentTranscriptPreview: minimalLinesEarly.slice(-4).join(" | ").slice(0, 280),
          lastOutboundPreview: lastOutboundSmsPreview,
          lastOutboundFullBodyPreview: northStarPktOpenQuestion.latestOutboundBody?.slice(0, 280) ?? null,
          effectiveAskPreview: effectiveBehavior,
          behaviorStatement: commitment.behavior_statement ?? null,
          gatedOutcome: eventType,
        }),
      });
    }

    if (v3Resolution) {
      await persistInboundSmsThreadMemoryProjectionBestEffort({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundBody: userMessage,
        messageSid: job.message_sid,
        classification: eventType,
        routePurpose: "open_question_answer",
      });

      const learningOpen = deriveV3LearningSignalsFromContext({
        recentEventsNewestFirst: recentEvents,
        coachingMemory: coachingMemoryRow,
        latestInbound: userMessage,
      });
      const openBrain = buildAnswerToOpenQuestionV3BrainPackage({
        resolution: v3Resolution,
        learning: learningOpen,
        latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
        expectedSemantics:
          typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
            ? northStarPktOpenQuestion.expectedReplySemantics
            : String(northStarPktOpenQuestion.expectedReplySemantics ?? ""),
      });

      /** Legacy writer — facts / preview only; never used as final visible SMS body. */
      const openDraftLegacy = await tryGenerateV3OpenQuestionCoachReply({
        resolution: v3Resolution,
        inboundRaw: userMessage,
        messageSid: job.message_sid,
        todayCompleted: priorYesToday,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement ?? "",
        northStarPacket: northStarPktOpenQuestion,
        coachingMemory: coachingMemoryRow,
        latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
        expectedReplySemantics: northStarPktOpenQuestion.expectedReplySemantics as ExpectedReplySemanticsV3,
        learningSignal: learningOpen,
      });

      const openBrainWithSource: V3SmsBrainResult = {
        ...openBrain,
        metadata: {
          ...openBrain.metadata,
          open_question_reply_source: openDraftLegacy.openQuestionReplySource,
          deterministic_fallback_reason: openDraftLegacy.deterministicFallbackReason ?? null,
          deterministic_fallback_used: openDraftLegacy.openQuestionReplySource === "deterministic_fallback",
        },
      };

      const expectedSemanticsStr =
        typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
          ? northStarPktOpenQuestion.expectedReplySemantics
          : String(northStarPktOpenQuestion.expectedReplySemantics ?? "unknown");

      const openQuestionFactsPayload: InboundV3OpenQuestionFacts = {
        latest_open_question: northStarPktOpenQuestion.latestOpenQuestion ?? null,
        expected_reply_semantics: expectedSemanticsStr,
        resolution_subkind: v3Resolution.subkind,
        extracted_answer: v3Resolution.extractedAnswer ?? null,
        answer_kind: v3Resolution.subkind,
        old_open_question_reply_preview: openDraftLegacy.text.trim().slice(0, 500),
        deterministic_fallback_used: openDraftLegacy.openQuestionReplySource === "deterministic_fallback",
        deterministic_fallback_reason: openDraftLegacy.deterministicFallbackReason ?? null,
        legacy_open_question_reply_source: openDraftLegacy.openQuestionReplySource,
        latest_outbound_preview: lastOutboundSmsPreview,
      };

      const forcedCoachSmsOq =
        convPackFull &&
        !isLikelySmsComplianceOrOptOutTurn(userMessage) &&
        !isLikelyCommitmentChangeIntentTurn(userMessage) &&
        !adaptiveProposalPending
          ? tryBuildForcedInboundCoachSms({
              userMessage,
              gatedDecision: V3_REFINE_ONLY_GATED,
              lastOutboundSmsPreview,
              eventsNewestFirst: recentEvents,
              effectiveAskFloor: effectiveBehavior,
              messageSid: job.message_sid,
            })
          : null;

      const relationshipToneOq =
        coachingMemoryRow?.sms_relationship_profile != null
          ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
          : null;

      const conversationBrainFactsOq: InboundV3ConversationBrainFacts = { enabled: false };
      const centralBrainFactsOq: InboundV3CentralBrainFacts = { shadow_stored: false };
      const arcFactsOq: InboundV3ArcFacts = {
        ambiguous_short_reply: false,
        clarification_required: false,
      };

      const openQuestionMemoryPacket = slimMemoryPacketForFacts(
        await buildSmsRelationshipMemoryPacket({
      exactThreadPath: "inbound",
          clerkUserId: userId,
          commitmentId: commitment.id,
          timezone,
        })
      );

      inboundWinRecognitionBundle = await runInboundWinRecognitionForCoachTurn({
        inboundBody: userMessage,
        isComplianceOrStop: isLikelySmsComplianceOrOptOutTurn(userMessage),
        isSafetyOrCrisisOwned: false,
        context: {
          priorOutboundOrOpenQuestion:
            northStarPktOpenQuestion.latestOpenQuestion?.trim() ||
            northStarPktOpenQuestion.latestOutboundBody ||
            lastOutboundSmsPreview ||
            null,
          recentExactThreadExcerpt: minimalLinesEarly.slice(-8).join(" | ").slice(0, 800),
          currentGoal: resolveWinRecognitionCurrentGoal({
            effectiveAsk: effectiveBehavior,
            behaviorStatement: commitment.behavior_statement,
          }),
          identityStatement: identityAnchorText,
          userFirstName: preferredName,
          pendingRouteSummary: null,
          resolvedAccountabilityResult: `open_question_answer;deterministic=${eventType}`,
          routeOwner: "open_question_answer",
          recentWinSummary: null,
        },
      });

      const oqInboundFacts = buildInboundV3RelationshipFacts({
        clerkUserId: userId,
        preferredName,
        timezone,
        localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
        commitment,
        effectiveAsk: effectiveBehavior,
        userMessageRaw: userMessage,
        coalescedInboundText: userMessage,
        suppressedMessageSids: splitSuppressedMessageSids,
        transcriptLines: minimalLinesEarly,
        northStarPacket: northStarPktOpenQuestion,
        gatedDecision: V3_REFINE_ONLY_GATED,
        deterministicEventType: eventType,
        doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
        relationshipProfileSummary: relationshipToneOq,
        conversationBrain: conversationBrainFactsOq,
        centralBrain: centralBrainFactsOq,
        arc: arcFactsOq,
        phase5a: {
          central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
          arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
          inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
        },
        forcedFutureStretchIntentActive: Boolean(forcedCoachSmsOq),
        wave11MemoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
        accountabilityProofHint: null,
        rejectedTimeCandidates: [],
        unavailableWindows: [],
        routePurpose: "open_question_answer",
        branchName: "open_question_answer",
        branchMigratedToLane: true,
        openQuestionFacts: openQuestionFactsPayload,
        victoryBackground: victoryBackgroundFacts,
        relationshipMemoryPacket: openQuestionMemoryPacket,
        ...(inboundTurnUnderstandingCtx.reconciled != null
          ? { turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled }
          : {}),
        ...(inboundWinRecognitionBundle?.facts
          ? { winRecognition: inboundWinRecognitionBundle.facts }
          : {}),
      });

      const preWriterTelemetryOq = await attemptPreWriterExplicitOutcomePersist({
        branch: "open_question",
        job,
        userId,
        commitment,
        userMessage,
        eventType,
        normalizedHint,
        gatedDecision: V3_REFINE_ONLY_GATED,
        recentEvents,
        effectiveBehavior,
        turnUnderstandingContext: inboundTurnUnderstandingCtx,
      });

      const openLaneRes = await produceInboundV3RelationshipSms({
        facts: oqInboundFacts,
        commitmentRow: commitment,
        telemetry_fact_sources: [
          "classifyV2InboundReply",
          "buildInboundNorthStarContextPacket",
          "buildMinimalInboundTranscriptLines",
          "tryResolveAnswerToOpenQuestionTurn",
          "deriveV3LearningSignalsFromContext",
          "buildAnswerToOpenQuestionV3BrainPackage",
          "tryGenerateV3OpenQuestionCoachReply_legacy_preview_only",
        ],
      });

      const guardedOpen = applyGoalChangeMachineBodySafety({
        body: openLaneRes.body,
        authorization: SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
      });
      openLaneRes.body = guardedOpen.body;
      if (guardedOpen.blocked) {
        openLaneRes.metadata.goal_change_binding_confirmation_blocked = true;
        openLaneRes.metadata.goal_change_binding_confirmation_block_reason = guardedOpen.reason;
      }

      if (!openLaneRes.shouldSend || !openLaneRes.body.trim()) {
        registerInboundMeaningShadowPending({
          job,
          userId,
          rawBody: userMessage,
          schedule: buildOpenQuestionMeaningShadow({
            commitmentId: commitment.id,
            classifierEventType: eventType,
            classifierNormalizedHint: normalizedHint,
            openQuestionText: northStarPktOpenQuestion.latestOpenQuestion?.trim() || null,
            expectedReplySemantics:
              typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
                ? northStarPktOpenQuestion.expectedReplySemantics
                : null,
            pendingResolutionKind: commitment.pending_resolution_kind,
            lastOutboundPreview: lastOutboundSmsPreview,
            behaviorStatement: commitment.behavior_statement ?? null,
          }),
          extraFacts: buildEnrichedMeaningShadowFacts({
            openQuestionText: northStarPktOpenQuestion.latestOpenQuestion?.trim() || null,
            expectedReplySemantics:
              typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
                ? northStarPktOpenQuestion.expectedReplySemantics
                : null,
            openQuestionPending: inboundRelationshipMemoryPacket.open_question_pending,
            openQuestionRoutingMiss: true,
            lastOutboundPreview: lastOutboundSmsPreview,
            lastOutboundFullBodyPreview: northStarPktOpenQuestion.latestOutboundBody?.slice(0, 280) ?? null,
            v3NoSendReason: openLaneRes.noSendReason ?? null,
            routePurpose: "open_question_answer",
            branchName: "open_question_answer",
            recentTranscriptPreview: minimalLinesEarly.slice(-4).join(" | ").slice(0, 280),
          }),
        });
        await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
          lane: openLaneRes,
          messageSid: job.message_sid,
          preWriterTelemetry: preWriterTelemetryOq,
          persist: {
            branch: "open_question",
            job,
            userId,
            commitment,
            userMessage,
            eventType,
            normalizedHint,
            gatedDecision: V3_REFINE_ONLY_GATED,
            recentEvents,
            timezone,
            effectiveBehavior,
            turnUnderstandingContext: inboundTurnUnderstandingCtx,
          },
          laneExtras: {
            route_purpose: "open_question_answer",
            branch_name: "open_question_answer",
            branch_migrated_to_lane: true,
          },
          logKey: "open_question_inbound_relationship_lane_no_send",
          logContext: {
            message_sid: job.message_sid,
            commitment_id: commitment.id,
            reason: openLaneRes.noSendReason,
          },
        });
        return;
      }

      const contextPacketV3: NorthStarSmsContextPacket = {
        ...northStarPktOpenQuestion,
        v3AnswerToOpenQuestion: true,
        v3TurnSubkind: v3Resolution.subkind,
        debug: {
          ...(northStarPktOpenQuestion.debug ?? {}),
          v3_turn_purpose: "answer_to_open_question",
          v3_turn_subkind: v3Resolution.subkind,
          answered_open_question: true,
          extracted_open_question_answer: v3Resolution.extractedAnswer,
          v3_brain: {
            ...buildV3BrainMetadata({
              brain: openBrainWithSource,
              latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
              expectedSemantics:
                typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
                  ? northStarPktOpenQuestion.expectedReplySemantics
                  : null,
              coachReplySource: "v3_inbound_relationship_lane",
            }),
            coaching_brief_v1: compactCoachingBriefV1ForV3Brain(
              buildCoachingBriefV1FromInboundFacts(oqInboundFacts)
            ),
          },
        },
      };

      const oqV3BrainMetadata: Record<string, unknown> = {
        ...openLaneRes.metadata,
        inbound_v3_relationship_lane: true,
        v3_lane_turn_purpose: openLaneRes.turnPurpose,
        route_purpose: "open_question_answer",
        branch_migrated_to_lane: true,
        branch_name: "open_question_answer",
        v3_candidate_body: openLaneRes.body,
        open_question_facts_summary: slimOpenQuestionFactsForTelemetry(openQuestionFactsPayload),
        v3_open_question_resolution_subkind: v3Resolution.subkind,
        legacy_try_generate_open_question_meta: {
          open_question_reply_source: openDraftLegacy.openQuestionReplySource,
          deterministic_fallback_reason: openDraftLegacy.deterministicFallbackReason ?? null,
        },
      };

      const openVoicePack = await northStarGatePersistBodyAsync(openLaneRes.body, {
        job,
        channel: "inbound_coach_reply",
        lastOutboundBody: contextPacketV3.latestOutboundBody ?? lastOutboundSmsPreview,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        finalEventType: null,
        replySource: "v3_inbound_relationship_lane",
        contextPacket: contextPacketV3,
        activeCommitmentId: commitment.id,
        normalCoaching: true,
        v3BrainMetadata: oqV3BrainMetadata,
      });

      if (!openVoicePack.voice.shouldSend) {
        const fvgNoSendReason = openVoicePack.voice.skipReason ?? "final_voice_gate_no_send";
        const { telemetry: persistTelemetryOqFvg } = await persistExplicitOutcomeBeforeReplyNoSend({
          branch: "open_question",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision: V3_REFINE_ONLY_GATED,
          recentEvents,
          effectiveBehavior,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          payloadJson: {
            final_voice_gate_no_send: true,
            inbound_reply_no_send_reason: fvgNoSendReason,
          },
        });
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: finalVoiceSkipLastError(openVoicePack.voice, {
            route_purpose: "open_question_answer",
            branch_name: "open_question_answer",
            branch_migrated_to_lane: true,
            v3_lane_reply_source: "v3_inbound_relationship_lane",
            v3_candidate_body: openLaneRes.body.slice(0, 500),
            lane_metadata: openLaneRes.metadata,
            north_star_gate: {
              original_body: openVoicePack.northStarMeta.originalBody,
              final_body: openVoicePack.northStarVisibleBody,
              north_star_gate_source: openVoicePack.northStarMeta.source,
              north_star_gate_reasons: openVoicePack.northStarMeta.blockedReasons,
              ...pickNorthStarWriterAttributionFields(openVoicePack.northStarMeta),
            },
            final_voice_gate: openVoicePack.voice.metadata,
            should_send: false,
            ...persistTelemetryOqFvg,
          }),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] v3_open_question_final_voice_suppressed", {
          message_sid: job.message_sid,
        });
        return;
      }

      let gatedOqBody = openVoicePack.voice.body;
      const outcomeClaimEvidenceOq = buildInboundOutcomeClaimEvidence({
        userMessage,
        commitment,
        effectiveBehavior,
        recentEvents,
        memoryPacket: inboundRelationshipMemoryPacket,
        lastOutboundSmsPreview,
        latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
        expectedReplySemantics:
          typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
            ? northStarPktOpenQuestion.expectedReplySemantics
            : null,
        inboundTurnUnderstandingCtx,
      });
      const finalGuardsOq = await applyUnifiedSmsFinalProductLawGuard({
        mode: "normal_coaching_full",
        surface: "inbound",
        preGuardBodyPreview: gatedOqBody,
        normalCoachingFull: {
          body: gatedOqBody,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          latestOpenQuestion: northStarPktOpenQuestion.latestOpenQuestion ?? null,
          lastCoachOutbound:
            northStarPktOpenQuestion.latestOutboundBody ?? lastOutboundSmsPreview,
          evidence: outcomeClaimEvidenceOq,
          stage: "open_question_post_final_voice_gate",
        },
      });
      if (!finalGuardsOq.shouldSend) {
        const guardMetaOq = {
          ...finalGuardsOq.tuGuard.metadata,
          ...(finalGuardsOq.truthGuard?.metadata ?? {}),
          ...compactUnifiedFinalGuardForTelemetry(finalGuardsOq),
        };
        const { telemetry: persistTelemetryOq } = await persistExplicitOutcomeBeforeReplyNoSend({
          branch: "open_question",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision: V3_REFINE_ONLY_GATED,
          recentEvents,
          effectiveBehavior,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          payloadJson: {
            final_body_guard_no_send: true,
            ...guardMetaOq,
          },
        });
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: formatInboundV3LaneNoSendLastError(
            {
              shouldSend: false,
              body: "",
              noSendReason: finalGuardsOq.noSendReason,
              replySource: "v3_inbound_relationship_lane",
              turnPurpose: "no_send",
              voiceConfidence: 0,
              usedFacts: [],
              safetyNotes: ["turn_understanding_final_body_guard"],
              metadata: {
                ...guardMetaOq,
                ...persistTelemetryOq,
              },
              openAiOk: true,
            },
            {
              route_purpose: "open_question_answer",
              branch_name: "open_question_answer",
              branch_migrated_to_lane: true,
            }
          ),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] open_question_final_body_guard_blocked", {
          message_sid: job.message_sid,
          metadata: finalGuardsOq.tuGuard.metadata,
        });
        return;
      }
      gatedOqBody = finalGuardsOq.body;
      const nowV3 = new Date().toISOString();
      const { data: persistedV3 } = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: gatedOqBody,
          status: "reply_ready",
          next_retry_at: nowV3,
          updated_at: nowV3,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .select()
        .maybeSingle();

      const openQuestionThreadMemoryCtx = {
        commitmentId: commitment.id,
        expectedAnswerType:
          typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
            ? northStarPktOpenQuestion.expectedReplySemantics
            : null,
        meaningShadow: buildOpenQuestionMeaningShadow({
          commitmentId: commitment.id,
          classifierEventType: eventType,
          classifierNormalizedHint: normalizedHint,
          openQuestionText: northStarPktOpenQuestion.latestOpenQuestion?.trim() || null,
          expectedReplySemantics:
            typeof northStarPktOpenQuestion.expectedReplySemantics === "string"
              ? northStarPktOpenQuestion.expectedReplySemantics
              : null,
          pendingResolutionKind: commitment.pending_resolution_kind,
          lastOutboundPreview: lastOutboundSmsPreview,
          behaviorStatement: commitment.behavior_statement ?? null,
        }),
      };

      if (!persistedV3) {
        const j3 = await loadJob(job.message_sid);
        if (j3?.reply_body?.trim()) {
          const oqPersistEarly = await tryPersistInboundAccountabilityOutcomeBeforeSend({
            branch: "open_question",
            job,
            userId,
            commitment,
            userMessage,
            eventType,
            normalizedHint,
            gatedDecision: V3_REFINE_ONLY_GATED,
            recentEvents,
            timezone,
            effectiveBehavior,
            turnUnderstandingContext: inboundTurnUnderstandingCtx,
            payloadJson: {
              ...finalGuardsOq.tuGuard.metadata,
              ...(finalGuardsOq.truthGuard?.metadata ?? {}),
            },
          });
          const oqConfirmedUserYesEarly = confirmedUserYesWinContextFromPersistResult({
            persistStatus: oqPersistEarly.status,
            eventType:
              oqPersistEarly.status === "inserted" || oqPersistEarly.status === "duplicate"
                ? oqPersistEarly.eventType
                : null,
            eventId: oqPersistEarly.status === "inserted" ? oqPersistEarly.eventId : null,
            commitmentId: commitment.id,
            effectiveAsk: effectiveBehavior,
            behaviorStatement: commitment.behavior_statement,
            inboundMessage: userMessage,
          });
          if (inboundWinRecognitionBundle?.result.has_win || oqConfirmedUserYesEarly) {
            try {
              await persistInboundRecognizedWinsBeforeSend({
                clerkUserId: userId,
                messageSid: job.message_sid,
                activeCommitmentId: commitment.id,
                activeCommitmentClerkUserId: userId,
                recognition: inboundWinRecognitionBundle?.result ?? {
                  version: "win_v1",
                  has_win: false,
                  wins: [],
                },
                fallbackOccurredAtIso: job.created_at ?? null,
                confirmedUserYes: oqConfirmedUserYesEarly,
              });
            } catch (winPersistErr) {
              console.warn("[win_persist_failed]", {
                message_sid: job.message_sid,
                schema_version: "win_v1",
                branch: "open_question",
                error:
                  winPersistErr instanceof Error
                    ? winPersistErr.message.slice(0, 120)
                    : "unknown",
              });
            }
          }
          await commitAndSendInboundRelationshipCoachReply(j3, userId, openQuestionThreadMemoryCtx);
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          return;
        }
        throw new Error("v3_open_question_reply_ready_persist_failed");
      }

      const oqPersist = await tryPersistInboundAccountabilityOutcomeBeforeSend({
        branch: "open_question",
        job,
        userId,
        commitment,
        userMessage,
        eventType,
        normalizedHint,
        gatedDecision: V3_REFINE_ONLY_GATED,
        recentEvents,
        timezone,
        effectiveBehavior,
        turnUnderstandingContext: inboundTurnUnderstandingCtx,
        payloadJson: {
          ...finalGuardsOq.tuGuard.metadata,
          ...(finalGuardsOq.truthGuard?.metadata ?? {}),
        },
      });
      const oqConfirmedUserYes = confirmedUserYesWinContextFromPersistResult({
        persistStatus: oqPersist.status,
        eventType:
          oqPersist.status === "inserted" || oqPersist.status === "duplicate"
            ? oqPersist.eventType
            : null,
        eventId: oqPersist.status === "inserted" ? oqPersist.eventId : null,
        commitmentId: commitment.id,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        inboundMessage: userMessage,
      });
      if (inboundWinRecognitionBundle?.result.has_win || oqConfirmedUserYes) {
        try {
          await persistInboundRecognizedWinsBeforeSend({
            clerkUserId: userId,
            messageSid: job.message_sid,
            activeCommitmentId: commitment.id,
            activeCommitmentClerkUserId: userId,
            recognition: inboundWinRecognitionBundle?.result ?? {
              version: "win_v1",
              has_win: false,
              wins: [],
            },
            fallbackOccurredAtIso: job.created_at ?? null,
            confirmedUserYes: oqConfirmedUserYes,
          });
        } catch (winPersistErr) {
          console.warn("[win_persist_failed]", {
            message_sid: job.message_sid,
            schema_version: "win_v1",
            branch: "open_question",
            error:
              winPersistErr instanceof Error
                ? winPersistErr.message.slice(0, 120)
                : "unknown",
          });
        }
      }
      const freshV3 = (await loadJob(job.message_sid)) ?? job;
      await commitAndSendInboundRelationshipCoachReply(freshV3, userId, openQuestionThreadMemoryCtx);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      console.info("[sms-inbound-coach] open_question_answer_lane_sent", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        inbound_v3_lane_used: true,
        route_purpose: "open_question_answer",
        branch_migrated_to_lane: true,
        branch_name: "open_question_answer",
        v3_lane_reply_source: "v3_inbound_relationship_lane",
        v3_candidate_body: gatedOqBody.slice(0, 500),
        open_question_facts_summary: slimOpenQuestionFactsForTelemetry(openQuestionFactsPayload),
        coalesced_inbound_body: userMessage,
        suppressed_message_sids: splitSuppressedMessageSids,
        rejected_time_candidates: oqInboundFacts.thread.rejected_time_candidates,
        north_star_gate: {
          original_body: openVoicePack.northStarMeta.originalBody,
          final_body: openVoicePack.northStarVisibleBody,
          north_star_gate_source: openVoicePack.northStarMeta.source,
          north_star_gate_reasons: openVoicePack.northStarMeta.blockedReasons,
          ...pickNorthStarWriterAttributionFields(openVoicePack.northStarMeta),
        },
        final_voice_gate: openVoicePack.voice.metadata,
        should_send: true,
        twilio_send_attempted: true,
      });
      const nbLine =
        learningOpen.confidence != null && learningOpen.confidence >= 0.4
          ? buildV3LearningNotebookLine(learningOpen, userMessage)
          : null;
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "v3_answer_to_open_question",
        ...(nbLine ? { v3LearningNotebookAppend: nbLine } : {}),
      });
      return;
    }
  }

  const shadowRelParts = [peopleSummary, responsibility].filter(
    (x): x is string => typeof x === "string" && Boolean(x.trim())
  );
  const relationshipContextTruncated =
    shadowRelParts.length > 0
      ? shadowRelParts
          .map((x) => x.trim().replace(/\s+/g, " ").slice(0, 80))
          .join(" · ")
          .slice(0, 200)
      : null;

  let conversationBrainControlTurn: {
    proposal: SmsConversationBrainProposalV1;
    guard: GuardrailResult;
    model: string;
  } | null = null;

  const interpretationRequested = isV2InboundInterpretationRequested();
  const commitmentChangeIntentLikely = isLikelyCommitmentChangeIntentTurn(userMessage);
  const brainGateComplianceOrOptOut = isLikelySmsComplianceOrOptOutTurn(userMessage);
  const brainControlGate =
    shouldUseSmsConversationBrainControl({
      controlEnabled: isV2SmsConversationBrainControlEnabled(),
      allowlisted: isV2SmsConversationBrainAllowedForUser(userId),
      pendingResolutionActive: isSmsInboundPendingResolutionActionable(commitment),
      contractOverlayActive: adaptiveProposalPending,
      optOutOrComplianceTurn: brainGateComplianceOrOptOut,
      commitmentChangeIntentLikely,
    }) && !isInboundTurnUnderstandingContextAuthoritative(inboundTurnUnderstandingCtx);

  if (
    isV2SmsConversationBrainControlEnabled() &&
    isV2SmsConversationBrainAllowedForUser(userId)
  ) {
    if (isInboundTurnUnderstandingContextAuthoritative(inboundTurnUnderstandingCtx)) {
      console.info("[v2-sms-conversation-brain]", {
        reason_code: "brain_gate_skipped_turn_understanding_authoritative",
        commitment_id: commitment.id,
        message_sid: job.message_sid,
        failed_safe: Boolean(
          inboundTurnUnderstandingCtx.reconciled?.turn_understanding_failed_safe_fallback
        ),
      });
    } else if (commitmentChangeIntentLikely) {
      console.info("[v2-sms-conversation-brain]", {
        reason_code: "brain_gate_skipped_commitment_change_intent",
        commitment_id: commitment.id,
        message_sid: job.message_sid,
      });
    } else if (brainGateComplianceOrOptOut) {
      console.info("[v2-sms-conversation-brain]", {
        reason_code: "brain_gate_skipped_compliance_or_opt_out",
        commitment_id: commitment.id,
        message_sid: job.message_sid,
      });
    }
  }

  if (
    brainControlGate &&
    !isLikelyInboundSolMainBeforeHandoff({
      relationshipExitLaneActive: relationshipExitLaneActiveEarly,
      identityEditLaneActive: identityEditLaneActiveEarly,
      commitmentChangeIntentLikely,
      conversationBrainControlTurnActive: false,
    })
  ) {
    let subscriptionOk = true;
    let smsEligible = true;
    try {
      const md = await getClerkPublicMetadata(userId);
      subscriptionOk = md.summittSubscribed === true;
      smsEligible = md.smsEnabled === true;
    } catch {
      subscriptionOk = false;
      smsEligible = false;
    }

    const brainTry = await proposeNormalAccountabilityTurnControl({
      commitmentTitle: commitment.title,
      behaviorStatement: commitment.behavior_statement,
      effectiveCoachingAsk: effectiveBehavior,
      latestUserSms: userMessage,
      lastCoachSmsExact: convPackFull?.lastOutboundPreview ?? lastOutboundSmsPreview,
      recentSmsTranscriptBlock: smsConvPackBlock,
      eventsNewestFirst: recentEvents,
      coachingMemory: coachingMemoryRow,
      identityAnchorPreview: identityAnchorText,
      liveAccountabilityPromptStatus: lastOutboundSmsPreview
        ? "last_outbound_check_preview_available"
        : null,
      blockerPendingSummary: isBlockerCapturePendingActive(commitment)
        ? `blocker_capture_active:after=${String(commitment.blocker_capture_after_event ?? "unknown")}`
        : null,
      deterministicClassifierEventType: eventType,
      deterministicClassifierNormalizedHint: normalizedHint ?? null,
    });

    if (brainTry.ok) {
      const gr = applySmsConversationBrainGuardrails(brainTry.proposal, {
        clerk_user_id: userId,
        commitment_id: commitment.id,
        message_sid: job.message_sid,
        subscription_ok: subscriptionOk,
        sms_eligible: smsEligible,
        has_active_commitment: true,
        pending_resolution_active: isSmsInboundPendingResolutionActionable(commitment),
        contract_overlay_active: adaptiveProposalPending,
        branch_owner: "normal_accountability",
        recent_clarification_count_heuristic: countRecentClarifyStyleHeuristic(recentEvents),
        opt_out_or_compliance_turn: brainGateComplianceOrOptOut,
        allowed_event_types: ["user_yes", "user_no", "user_partial"],
        confidence_floor: getConversationBrainConfidenceFloor(),
        max_clarify_per_window: 2,
      });

      const approvedOutcome =
        gr.status === "approved" &&
        gr.should_write_event &&
        gr.final_event_type != null &&
        typeof gr.final_sms_draft === "string" &&
        gr.final_sms_draft.trim().length > 0;

      if (approvedOutcome) {
        conversationBrainControlTurn = {
          proposal: brainTry.proposal,
          guard: gr,
          model: brainTry.model,
        };
        if (process.env.NODE_ENV === "production") {
          console.log("[v2-sms-conversation-brain] control_turn", {
            commitment_id: commitment.id,
            message_sid: job.message_sid,
            model: brainTry.model,
            guardrail_status: gr.status,
            guardrail_reason: gr.guardrail_reason,
            turn_kind: brainTry.proposal.turn_kind,
            short_log: brainTry.proposal.short_reason_for_logs,
          });
        } else {
          console.log("[v2-sms-conversation-brain] control_turn", {
            commitment_id: commitment.id,
            message_sid: job.message_sid,
            model: brainTry.model,
            guardrail_status: gr.status,
            reply_strategy: brainTry.proposal.reply_strategy,
          });
        }
      }
    }

    if (conversationBrainControlTurn == null && !isV2SmsConversationBrainLegacyFallbackEnabled()) {
      const gdFallback = defaultGatedDecision(eventType, "conversation_brain_legacy_fallback_disabled");
      const tmpl = buildV2InboundReplySms({
        behaviorStatement: effectiveBehavior,
        messageSid: job.message_sid,
        eventType: gdFallback.final_event_type ?? eventType,
        preferredName,
      });

      const finalFb = gdFallback.final_event_type ?? eventType;
      const accountabilityProofMomentFb =
        gdFallback.should_write_outcome_event &&
        (finalFb === "user_yes" || finalFb === "user_no" || finalFb === "user_partial")
          ? buildProofMomentForAccountabilityOutcome({
              finalEventType: finalFb,
              eventsNewestFirst: recentEvents,
              isRepairOutcome: false,
              userMessageCharCount: userMessage.length,
              rawBody: userMessage,
            })
          : null;

      const northStarPktCb = buildInboundNorthStarContextPacket({
        commitmentId: commitment.id,
        behaviorStatement: commitment.behavior_statement ?? "",
        effectiveAskText: effectiveBehavior,
        timezone,
        userMessage,
        lastOutboundSmsPreview,
        checkPayload: (checkPayload ?? {}) as Record<string, unknown>,
        recentEvents,
        convPack: convPackFull,
        coachingMemory: coachingMemoryRow,
        finalEventType: gdFallback.final_event_type ?? eventType,
        lifeDesires: null,
        peopleSummary,
        identityAnchorText,
        latestBlockerPreview,
        proofDisplayedOrMoment: Boolean(accountabilityProofMomentFb),
      });

      const minimalLinesCb = buildMinimalInboundTranscriptLines(
        convPackFull,
        userMessage,
        lastOutboundSmsPreview
      );

      const forcedCoachSmsCb =
        convPackFull &&
        !isLikelySmsComplianceOrOptOutTurn(userMessage) &&
        !isLikelyCommitmentChangeIntentTurn(userMessage) &&
        !adaptiveProposalPending
          ? tryBuildForcedInboundCoachSms({
              userMessage,
              gatedDecision: gdFallback,
              lastOutboundSmsPreview,
              eventsNewestFirst: recentEvents,
              effectiveAskFloor: effectiveBehavior,
              messageSid: job.message_sid,
            })
          : null;

      const relationshipToneCb =
        coachingMemoryRow?.sms_relationship_profile != null
          ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
          : null;

      const proofPromptHintFb = proofMomentToPromptHint(accountabilityProofMomentFb);

      const cbFallbackFacts = buildConversationBrainFallbackFacts({
        legacyFallbackReason: gdFallback.decision_reason,
        deterministicTemplateBody: tmpl.body,
        classifierResult: eventType,
        gatedEventType: gdFallback.final_event_type,
        shouldWriteOutcomeEvent: gdFallback.should_write_outcome_event,
        gatedMode: gdFallback.mode,
        commitment,
        effectiveAsk: effectiveBehavior,
        inboundMessageSid: job.message_sid,
      });

      if (!inboundWinRecognitionBundle) {
        inboundWinRecognitionBundle = await runInboundWinRecognitionForCoachTurn({
          inboundBody: userMessage,
          isComplianceOrStop: isLikelySmsComplianceOrOptOutTurn(userMessage),
          isSafetyOrCrisisOwned: false,
          context: {
            priorOutboundOrOpenQuestion:
              northStarPktCb.latestOpenQuestion?.trim() ||
              northStarPktCb.latestOutboundBody ||
              lastOutboundSmsPreview ||
              null,
            recentExactThreadExcerpt: minimalLinesCb.slice(-8).join(" | ").slice(0, 800),
            currentGoal: resolveWinRecognitionCurrentGoal({
            effectiveAsk: effectiveBehavior,
            behaviorStatement: commitment.behavior_statement,
          }),
            identityStatement: identityAnchorText,
            userFirstName: preferredName,
            pendingRouteSummary: null,
            resolvedAccountabilityResult: `conversation_brain_fallback;deterministic=${eventType}`,
            routeOwner: "conversation_brain_unavailable",
            recentWinSummary: null,
          },
        });
      }

      const cbInboundFacts = buildInboundV3RelationshipFacts({
        clerkUserId: userId,
        preferredName,
        timezone,
        localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
        commitment,
        effectiveAsk: effectiveBehavior,
        userMessageRaw: userMessage,
        coalescedInboundText: userMessage,
        suppressedMessageSids: splitSuppressedMessageSids,
        transcriptLines: minimalLinesCb,
        northStarPacket: northStarPktCb,
        gatedDecision: gdFallback,
        deterministicEventType: eventType,
        doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
        relationshipProfileSummary: relationshipToneCb,
        conversationBrain: { enabled: false },
        centralBrain: { shadow_stored: false },
        arc: { ambiguous_short_reply: false, clarification_required: false },
        phase5a: {
          central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
          arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
          inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
        },
        forcedFutureStretchIntentActive: Boolean(forcedCoachSmsCb),
        wave11MemoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
        accountabilityProofHint: proofPromptHintFb != null ? JSON.stringify(proofPromptHintFb) : null,
        rejectedTimeCandidates: [],
        unavailableWindows: [],
        routePurpose: "conversation_brain_unavailable",
        branchName: "conversation_brain_legacy_disabled_lane",
        branchMigratedToLane: true,
        conversationBrainFallbackFacts: cbFallbackFacts,
        victoryBackground: victoryBackgroundFacts,
        relationshipMemoryPacket: inboundRelationshipMemoryPacket,
        turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled ?? null,
        ...(inboundWinRecognitionBundle?.facts
          ? { winRecognition: inboundWinRecognitionBundle.facts }
          : {}),
      });

      const cbLaneRes = await produceInboundV3RelationshipSms({
        facts: cbInboundFacts,
        commitmentRow: commitment,
        telemetry_fact_sources: [
          "classifyV2InboundReply",
          "defaultGatedDecision_conversation_brain_legacy_fallback_disabled",
          "buildV2InboundReplySms_deterministic_template_preview_only",
          "buildInboundNorthStarContextPacket",
          "buildMinimalInboundTranscriptLines",
          "buildConversationBrainFallbackFacts",
          "buildInboundV3RelationshipFacts",
        ],
      });

      const guardedCb = applyGoalChangeMachineBodySafety({
        body: cbLaneRes.body,
        authorization: SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
      });
      cbLaneRes.body = guardedCb.body;
      if (guardedCb.blocked) {
        cbLaneRes.metadata.goal_change_binding_confirmation_blocked = true;
        cbLaneRes.metadata.goal_change_binding_confirmation_block_reason = guardedCb.reason;
      }

      const cbSlimFactsSummary = slimConversationBrainFallbackFactsForTelemetry(cbFallbackFacts);

      const persistConversationBrainLegacyDisabledServerOutcome = async (
        aiMessage: string,
        fallbackReason: string,
        laneNoSendExtras?: Record<string, unknown> | null
      ) => {
        const legacyPersistResult = await tryPersistInboundAccountabilityOutcomeBeforeSend({
          branch: "conversation_brain_legacy_fallback",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision: gdFallback,
          recentEvents,
          timezone,
          effectiveBehavior,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          payloadJson: {
            ai: {
              model: V2_INBOUND_AI_MODEL,
              prompt_version: V2_INBOUND_AI_PROMPT_VERSION,
              server_strategy: strategyForInboundEventType(gdFallback.final_event_type ?? eventType),
              message: aiMessage,
              confidence: null,
              fallback_used: true,
              fallback_reason: fallbackReason,
              ...(laneNoSendExtras ?? {}),
            },
            conversation_brain_v1: {
              enabled: false,
              legacy_fallback_disabled_deterministic: true,
            },
          },
          throwOnPersistError: gdFallback.should_write_outcome_event,
        });

        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_user_outcome",
        });

        if (gdFallback.should_open_blocker_capture) {
          await setBlockerCapturePending(
            commitment.id,
            gdFallback.final_event_type as V2AccountabilityOutcome
          );
        }

        return legacyPersistResult;
      };

      if (!cbLaneRes.shouldSend || !cbLaneRes.body.trim()) {
        const { telemetry: lanePersistTelemetryCb } = await persistExplicitOutcomeBeforeReplyNoSend({
          branch: "conversation_brain_legacy_fallback",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision: gdFallback,
          recentEvents,
          effectiveBehavior,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          payloadJson: {
            lane_no_send_before_final_guard: true,
            lane_no_send_reason: cbLaneRes.noSendReason,
          },
        });
        await persistConversationBrainLegacyDisabledServerOutcome(
          "",
          "conversation_brain_legacy_fallback_disabled_inbound_v3_lane_no_send",
          {
            inbound_v3_relationship_lane_no_send: {
              no_send_reason: cbLaneRes.noSendReason,
              lane_metadata_preview: JSON.stringify(cbLaneRes.metadata).slice(0, 900),
            },
            ...lanePersistTelemetryCb,
          }
        );
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: formatInboundV3LaneNoSendLastError(cbLaneRes, {
            route_purpose: "conversation_brain_unavailable",
            branch_name: "conversation_brain_legacy_disabled_lane",
            branch_migrated_to_lane: true,
            conversation_brain_fallback_facts_summary: cbSlimFactsSummary,
            ...lanePersistTelemetryCb,
          }),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] conversation_brain_legacy_disabled_lane_no_send", {
          message_sid: job.message_sid,
          commitment_id: commitment.id,
          reason: cbLaneRes.noSendReason,
        });
        return;
      }

      const cbV3BrainMetadata: Record<string, unknown> = {
        ...cbLaneRes.metadata,
        inbound_v3_relationship_lane: true,
        v3_lane_turn_purpose: cbLaneRes.turnPurpose,
        route_purpose: "conversation_brain_unavailable",
        branch_migrated_to_lane: true,
        branch_name: "conversation_brain_legacy_disabled_lane",
        conversation_brain_fallback_facts_summary: cbSlimFactsSummary,
        v3_candidate_body: cbLaneRes.body,
      };

      const cbVoicePack = await northStarGatePersistBodyAsync(cbLaneRes.body, {
        job,
        channel: "inbound_coach_reply",
        lastOutboundBody: lastOutboundSmsPreview,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        finalEventType: gdFallback.final_event_type ?? eventType,
        replySource: "v3_inbound_relationship_lane",
        contextPacket: northStarPktCb,
        activeCommitmentId: commitment.id,
        normalCoaching: true,
        v3BrainMetadata: cbV3BrainMetadata,
      });

      if (!cbVoicePack.voice.shouldSend) {
        await persistConversationBrainLegacyDisabledServerOutcome(
          "",
          "conversation_brain_legacy_fallback_disabled_final_voice_no_send",
          {
            final_voice_gate: cbVoicePack.voice.metadata,
          }
        );
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: finalVoiceSkipLastError(cbVoicePack.voice, {
            route_purpose: "conversation_brain_unavailable",
            branch_name: "conversation_brain_legacy_disabled_lane",
            branch_migrated_to_lane: true,
            v3_lane_reply_source: "v3_inbound_relationship_lane",
            v3_candidate_body: cbLaneRes.body.slice(0, 500),
            lane_metadata: cbLaneRes.metadata,
            north_star_gate: {
              original_body: cbVoicePack.northStarMeta.originalBody,
              final_body: cbVoicePack.northStarVisibleBody,
              north_star_gate_source: cbVoicePack.northStarMeta.source,
              north_star_gate_reasons: cbVoicePack.northStarMeta.blockedReasons,
              ...pickNorthStarWriterAttributionFields(cbVoicePack.northStarMeta),
            },
            final_voice_gate: cbVoicePack.voice.metadata,
            should_send: false,
            conversation_brain_fallback_facts_summary: cbSlimFactsSummary,
          }),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] legacy_fallback_final_voice_suppressed", {
          message_sid: job.message_sid,
          skip_reason: cbVoicePack.voice.skipReason ?? null,
        });
        return;
      }

      const outcomeClaimEvidenceLegacy = buildInboundOutcomeClaimEvidence({
        userMessage,
        commitment,
        effectiveBehavior,
        recentEvents,
        memoryPacket: inboundRelationshipMemoryPacket,
        lastOutboundSmsPreview,
        latestOpenQuestion: northStarPktCb.latestOpenQuestion ?? null,
        inboundTurnUnderstandingCtx,
      });
      const finalGuardsLegacy = await applyUnifiedSmsFinalProductLawGuard({
        mode: "normal_coaching_full",
        surface: "inbound",
        preGuardBodyPreview: cbVoicePack.voice.body,
        normalCoachingFull: {
          body: cbVoicePack.voice.body,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          latestOpenQuestion: northStarPktCb.latestOpenQuestion ?? null,
          lastCoachOutbound: lastOutboundSmsPreview,
          evidence: outcomeClaimEvidenceLegacy,
          stage: "legacy_fallback_pre_send",
        },
      });

      if (!finalGuardsLegacy.shouldSend) {
        const legacyGuardMeta = {
          ...finalGuardsLegacy.tuGuard.metadata,
          ...(finalGuardsLegacy.truthGuard?.metadata ?? {}),
          ...compactUnifiedFinalGuardForTelemetry(finalGuardsLegacy),
        };
        const { telemetry: persistTelemetryLegacy } =
          await persistExplicitOutcomeBeforeReplyNoSend({
            branch: "conversation_brain_legacy_fallback",
            job,
            userId,
            commitment,
            userMessage,
            eventType,
            normalizedHint,
            gatedDecision: gdFallback,
            recentEvents,
            timezone,
            effectiveBehavior,
            turnUnderstandingContext: inboundTurnUnderstandingCtx,
            payloadJson: {
              final_body_guard_no_send: true,
              ...legacyGuardMeta,
            },
          });
        await persistConversationBrainLegacyDisabledServerOutcome(
          "",
          "conversation_brain_legacy_fallback_turn_understanding_final_body_blocked",
          {
            turn_understanding_final_body_guard: {
              ...legacyGuardMeta,
              ...persistTelemetryLegacy,
            },
          }
        );
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: formatInboundV3LaneNoSendLastError(
            {
              shouldSend: false,
              body: "",
              noSendReason: finalGuardsLegacy.noSendReason,
              replySource: "v3_inbound_relationship_lane",
              turnPurpose: "no_send",
              voiceConfidence: 0,
              usedFacts: [],
              safetyNotes: ["turn_understanding_final_body_guard"],
              metadata: {
                ...legacyGuardMeta,
                ...persistTelemetryLegacy,
              },
              openAiOk: true,
            },
            {
              route_purpose: "conversation_brain_unavailable",
              branch_name: "conversation_brain_legacy_disabled_lane",
              branch_migrated_to_lane: true,
            }
          ),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] legacy_fallback_final_body_guard_blocked", {
          message_sid: job.message_sid,
          metadata: legacyGuardMeta,
        });
        return;
      }

      const legacyFinalBody = finalGuardsLegacy.body;

      const legacyOutcomePersist = await persistConversationBrainLegacyDisabledServerOutcome(
        legacyFinalBody,
        "conversation_brain_legacy_fallback_disabled",
        {
          turn_understanding_final_body_guard: {
            ...finalGuardsLegacy.tuGuard.metadata,
            ...(finalGuardsLegacy.truthGuard?.metadata ?? {}),
          },
        }
      );

      const legacyConfirmedUserYes = confirmedUserYesWinContextFromPersistResult({
        persistStatus: legacyOutcomePersist.status,
        eventType:
          legacyOutcomePersist.status === "inserted" || legacyOutcomePersist.status === "duplicate"
            ? legacyOutcomePersist.eventType
            : null,
        eventId:
          legacyOutcomePersist.status === "inserted" ? legacyOutcomePersist.eventId : null,
        commitmentId: commitment.id,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        inboundMessage: userMessage,
      });

      const nowFb = new Date().toISOString();
      const { data: persistedFb } = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: legacyFinalBody,
          status: "reply_ready",
          next_retry_at: nowFb,
          updated_at: nowFb,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .select()
        .maybeSingle();

      const legacyFallbackThreadMemoryCtx = {
        commitmentId: commitment.id,
        expectedAnswerType:
          typeof northStarPktCb.expectedReplySemantics === "string"
            ? northStarPktCb.expectedReplySemantics
            : null,
        meaningShadow: buildNormalLaneMeaningShadow({
          commitmentId: commitment.id,
          route: MEANING_INTERPRETER_ROUTES.conversation_brain_legacy_fallback,
          classifierEventType: eventType,
          classifierNormalizedHint: normalizedHint,
          openQuestionText: northStarPktCb.latestOpenQuestion?.trim() || null,
          lastOutboundPreview: lastOutboundSmsPreview,
          behaviorStatement: commitment.behavior_statement ?? null,
        }),
      };

      if (!persistedFb) {
        const jfb = await loadJob(job.message_sid);
        if (jfb?.reply_body?.trim()) {
          await maybePersistInboundWinRecognitionBundle({
            bundle: inboundWinRecognitionBundle,
            clerkUserId: userId,
            messageSid: job.message_sid,
            activeCommitmentId: commitment.id,
            fallbackOccurredAtIso: job.created_at ?? null,
            branch: "conversation_brain_legacy_fallback",
            confirmedUserYes: legacyConfirmedUserYes,
          });
          await commitAndSendInboundRelationshipCoachReply(jfb, userId, legacyFallbackThreadMemoryCtx);
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          return;
        }
        throw new Error("v2_reply_ready_persist_failed");
      }

      const freshFb = (await loadJob(job.message_sid)) ?? job;
      await maybePersistInboundWinRecognitionBundle({
        bundle: inboundWinRecognitionBundle,
        clerkUserId: userId,
        messageSid: job.message_sid,
        activeCommitmentId: commitment.id,
        fallbackOccurredAtIso: job.created_at ?? null,
        branch: "conversation_brain_legacy_fallback",
        confirmedUserYes: legacyConfirmedUserYes,
      });
      await commitAndSendInboundRelationshipCoachReply(freshFb, userId, legacyFallbackThreadMemoryCtx);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      return;
    }
  }

  const needInterpretation = interpretationRequested && conversationBrainControlTurn == null;
  const prForShadow = getPendingResolutionOrNull(commitment);
  const smsPayloadForShadow =
    prForShadow?.payload?.source === "sms_inbound" ? prForShadow.payload : null;
  const shadowInterpretArgs = {
    commitment,
    userMessage,
    deterministicEventType: eventType,
    deterministicNormalizedHint: normalizedHint ?? null,
    effectiveAsk: effectiveBehavior,
    eventsNewestFirst: recentEvents,
    coachingMemory: coachingMemoryRow,
    preferredName,
    lastOutboundSmsPreview,
    lastOutboundNextMove,
    latestBlockerPreview,
    adaptiveProposalPending,
    pendingResolutionKind: commitment.pending_resolution_kind,
    pendingResolutionExpiresAt: commitment.pending_resolution_expires_at,
    pendingResolutionSmsState: smsPayloadForShadow?.sms_state ?? null,
    pendingResolutionSmsInbound: Boolean(smsPayloadForShadow),
    refreshSessionActive: isRefreshSessionActive(commitment),
    afterSilence,
    ...(brokePause ? { brokePause: true as const } : {}),
    relationshipContextTruncated,
    recentSmsContextBlock: smsConvPackBlock,
  };

  const profileIdentitySource =
    typeof inboundProfileRow?.identity_source === "string"
      ? inboundProfileRow.identity_source.trim()
      : null;

  const memorySignalArgs: V2InboundMemorySignalsInput = {
    userMessage,
    commitment,
    coachingMemory: coachingMemoryRow,
    preferredName,
    peopleSummaryToneHint: peopleSummary,
    responsibilityToneHint: responsibility,
    identityAnchorQuotablePreview:
      identityAnchorText && isQuotableIdentitySource(profileIdentitySource)
        ? identityAnchorText.slice(0, 200)
        : null,
    identitySource: profileIdentitySource,
    recentSmsContextBlock: smsConvPackBlock,
    effectiveAsk: effectiveBehavior,
  };

  const memorySignalsEnabled = isV2InboundMemorySignalsEnabled();
  const memoryInterpretAttempt =
    memorySignalsEnabled &&
    shouldAttemptInboundMemorySignalInterpretation(userMessage, {
      forceBecauseInterpretation: interpretationRequested,
    });

  const inboundSolMainLikelyEarly = isLikelyInboundSolMainBeforeHandoff({
    relationshipExitLaneActive: relationshipExitLaneActiveEarly,
    identityEditLaneActive: identityEditLaneActiveEarly,
    commitmentChangeIntentLikely,
    conversationBrainControlTurnActive: conversationBrainControlTurn != null,
  });

  // 4) Shadow / gated interpretation + Wave 9 memory signals (parallel when both on).
  let shadowInterpretationRaw: Awaited<ReturnType<typeof interpretV2InboundAccountabilityReply>> | null =
    null;
  let memorySignalResult: Awaited<ReturnType<typeof interpretV2InboundMemorySignals>> | null = null;

  if (!inboundSolMainLikelyEarly && needInterpretation && memoryInterpretAttempt) {
    const [shadowRes, memRes] = await Promise.all([
      interpretV2InboundAccountabilityReply(shadowInterpretArgs),
      interpretV2InboundMemorySignals(memorySignalArgs),
    ]);
    shadowInterpretationRaw = shadowRes;
    memorySignalResult = memRes;
  } else if (!inboundSolMainLikelyEarly && needInterpretation) {
    shadowInterpretationRaw = await interpretV2InboundAccountabilityReply(shadowInterpretArgs);
  } else if (!inboundSolMainLikelyEarly && memoryInterpretAttempt) {
    memorySignalResult = await interpretV2InboundMemorySignals(memorySignalArgs);
  }

  const gatedEnabled = isV2AiInboundGatedOutcomesEnabled();
  let gatedDecision: V2InboundGatedDecision;
  if (conversationBrainControlTurn != null) {
    const ft = conversationBrainControlTurn.guard.final_event_type!;
    const prop = conversationBrainControlTurn.proposal;
    gatedDecision = {
      mode: "use_ai_outcome",
      final_event_type: ft,
      decision_reason: "conversation_brain_v1",
      confidence_used: prop.outcome_confidence,
      should_write_outcome_event: true,
      should_open_blocker_capture: ft === "user_no" || ft === "user_partial",
      reply_style: "normal_outcome",
      overrode_deterministic: ft !== eventType,
    };
  } else {
    gatedDecision = resolveV2InboundGatedDecision({
      gatedEnabled,
      interpretation: shadowInterpretationRaw,
      deterministicEventType: eventType,
      deterministicNormalizedHint: normalizedHint ?? null,
      rawInboundBody: userMessage,
    });
  }

  if (plannedInterruptionActionable && plannedInterruptionDetection.reasonCategory) {
    await insertSmsPlannedInterruptionMemorySignal({
      commitmentId: commitment.id,
      clerkUserId: userId,
      messageSid: job.message_sid,
      messagePreview: userMessage,
      gatedMode: gatedDecision.mode,
      memorySignal: buildPlannedInterruptionMemorySignalPayload({
        raw: userMessage,
        messageSid: job.message_sid,
        reasonCategory: plannedInterruptionDetection.reasonCategory,
        resumeHint: plannedInterruptionDetection.resumeHint,
        confidence: plannedInterruptionDetection.confidence,
        sourcePath: "sms_inbound_coach_main",
      }),
    });
    gatedDecision = applyPlannedInterruptionGatedOverride(gatedDecision);
  }

  const relationshipExitLaneActive = isRelationshipExitLaneActive({
    detection: relationshipExitDetection,
    deferToGoalHandoff: deferRelationshipExitToGoalHandoff,
  });
  if (relationshipExitLaneActive) {
    gatedDecision = applyRelationshipExitGatedOverride(relationshipExitDetection);
  }

  const identityEditLaneActive = isIdentityEditLaneActive({
    detection: identityEditDetection,
    relationshipExitLaneActive,
  });
  if (identityEditLaneActive) {
    gatedDecision = applyIdentityEditGatedOverride(identityEditDetection);
  }

  const textingSoftOptOutHoldJudgment =
    relationshipExitDetection.category === "texting_soft_opt_out";
  const relationshipExitSuppressesOrdinaryCoaching =
    relationshipExitLaneActive && !textingSoftOptOutHoldJudgment;
  const exceptionalStopLane = selectExceptionalStopLane({
    identityEditLaneActive,
    relationshipExitSuppressesOrdinaryCoaching,
    pendingCompletionSelected: false,
  });
  if (exceptionalStopLane) {
    const protection = await protectExceptionalLaneStop({
      lane: exceptionalStopLane,
      messageSid: job.message_sid,
      clerkUserId: userId,
      timezone,
      clerkTimezone,
      commitment,
      latestInboundText: userMessage,
      receivedAt: job.created_at ?? null,
      currentTurnMessageSids: [...splitSuppressedMessageSids, job.message_sid],
      memberTurnToken: job.member_turn_token ?? null,
    });
    if (protection.action === "protective_stop") {
      await finishExceptionalProtectiveStop({ job, userId, userMessage });
      return;
    }
  }

  const inboundSolMainLikely = isLikelyInboundSolMainBeforeHandoff({
    relationshipExitLaneActive: relationshipExitSuppressesOrdinaryCoaching,
    identityEditLaneActive,
    commitmentChangeIntentLikely: isLikelyCommitmentChangeIntentTurn(userMessage),
    conversationBrainControlTurnActive: conversationBrainControlTurn != null,
  });

  // Shared Win recognition after exclusive route ownership + gated accountability are known.
  // Eligible specialized lanes (pivot/arc/handoff/main) reuse this bundle before drafting.
  if (!inboundWinRecognitionBundle && !inboundSolMainLikely) {
    inboundWinRecognitionBundle = await runInboundWinRecognitionForCoachTurn({
      inboundBody: userMessage,
      isComplianceOrStop: isLikelySmsComplianceOrOptOutTurn(userMessage),
      isSafetyOrCrisisOwned: false,
      context: {
        priorOutboundOrOpenQuestion:
          inboundRelationshipMemoryPacket.latest_open_question?.trim() ||
          inboundRelationshipMemoryPacket.last_outbound_full_body ||
          lastOutboundSmsPreview ||
          null,
        recentExactThreadExcerpt: null,
        currentGoal: resolveWinRecognitionCurrentGoal({
            effectiveAsk: effectiveBehavior,
            behaviorStatement: commitment.behavior_statement,
          }),
        identityStatement: identityAnchorText,
        userFirstName: preferredName,
        pendingRouteSummary: getPendingResolutionOrNull(commitment)
          ? `pending_resolution:${getPendingResolutionOrNull(commitment)?.kind ?? "active"}`
          : null,
        resolvedAccountabilityResult:
          gatedDecision.final_event_type != null
            ? `final_event_type=${gatedDecision.final_event_type};mode=${gatedDecision.mode}`
            : `deterministic=${eventType};mode=${gatedDecision.mode}`,
        routeOwner: relationshipExitLaneActive
          ? "relationship_exit_integrity"
          : identityEditLaneActive
            ? "identity_edit_integrity"
            : gatedDecision.mode,
        recentWinSummary: null,
      },
    });
  }

  let shadowInterpretationStored: Record<string, unknown> | undefined;
  if (needInterpretation && shadowInterpretationRaw != null) {
    shadowInterpretationStored = buildStoredShadowInterpretationPayload({
      interpretationResult: shadowInterpretationRaw,
      deterministicEventType: eventType,
      deterministicNormalizedHint: normalizedHint ?? null,
      smsContextPackMeta: smsConvPackMeta,
    });

    if (shadowInterpretationStored.shadow_ai_failed === true) {
      console.warn("[v2-inbound-shadow] shadow_ai_failed", {
        commitment_id: commitment.id,
        reason: shadowInterpretationStored.failure_reason,
      });
    } else {
      console.log("[v2-inbound-shadow] success", {
        commitment_id: commitment.id,
        classifier: eventType,
        ai_intent: shadowInterpretationStored.ai_intent,
        ai_agrees_with_classifier: shadowInterpretationStored.ai_agrees_with_classifier,
      });
      const detKey = deterministicEventTypeToProposedKey(eventType);
      const aiOutcome = shadowInterpretationStored.ai_proposed_outcome;
      if (
        typeof aiOutcome === "string" &&
        (aiOutcome === "yes" || aiOutcome === "no" || aiOutcome === "partial") &&
        aiOutcome !== detKey
      ) {
        console.warn("[v2-inbound-shadow] disagreement", {
          commitment_id: commitment.id,
          deterministic_outcome_key: detKey,
          ai_proposed_outcome: aiOutcome,
        });
      }
      if (shadowInterpretationStored.ai_would_have_asked_clarification === true) {
        console.log("[v2-inbound-shadow] suggested_clarification", {
          commitment_id: commitment.id,
        });
      }
      if (shadowInterpretationStored.ai_is_repair === true) {
        console.log("[v2-inbound-shadow] detected_repair", {
          commitment_id: commitment.id,
          repair_of: shadowInterpretationStored.ai_repair_of,
        });
      }
      if (shadowInterpretationStored.ai_suggests_commitment_change === true) {
        console.log("[v2-inbound-shadow] commitment_change_intent", {
          commitment_id: commitment.id,
        });
      }
      if (shadowInterpretationStored.ai_substitution_counts === true) {
        console.log("[v2-inbound-shadow] substitution_counts", {
          commitment_id: commitment.id,
        });
      }
    }
  }

  if (gatedEnabled) {
    console.log("[v2-inbound-gated] decision", {
      commitment_id: commitment.id,
      mode: gatedDecision.mode,
      final_event_type: gatedDecision.final_event_type,
      writes_outcome: gatedDecision.should_write_outcome_event,
      overrode: gatedDecision.overrode_deterministic,
    });
  }

  const finalOutcomeType = gatedDecision.final_event_type ?? eventType;
  const isRepairProof =
    gatedDecision.should_write_outcome_event &&
    gatedDecision.reply_style === "repair" &&
    gatedDecision.mode === "use_ai_outcome";

  const accountabilityProofMoment =
    gatedDecision.should_write_outcome_event &&
    (finalOutcomeType === "user_yes" ||
      finalOutcomeType === "user_no" ||
      finalOutcomeType === "user_partial")
      ? buildProofMomentForAccountabilityOutcome({
          finalEventType: finalOutcomeType,
          eventsNewestFirst: recentEvents,
          isRepairOutcome: isRepairProof,
          userMessageCharCount: userMessage.length,
          rawBody: userMessage,
        })
      : null;

  const proofPromptHint = proofMomentToPromptHint(accountabilityProofMoment);

  const proofCalloutHint = buildInboundProofCalloutHint({
    proofMeta: accountabilityProofMoment,
    eventsNewestFirst: recentEvents,
    shouldWriteOutcomeEvent: gatedDecision.should_write_outcome_event,
  });

  let v3BrainPayload: V3SmsBrainResult | null = null;
  let v3DraftAttempt: Awaited<ReturnType<typeof produceV3InboundCoachDraft>> | null = null;
  let inboundCoachingBriefV1Log: ReturnType<typeof compactCoachingBriefV1ForV3Brain> | null =
    null;
  let inboundReplyBriefV1Log: InboundReplyBriefV1Log | null = null;

  const northStarPktForV3 = buildInboundNorthStarContextPacket({
    commitmentId: commitment.id,
    behaviorStatement: commitment.behavior_statement ?? "",
    effectiveAskText: effectiveBehavior,
    timezone,
    userMessage,
    lastOutboundSmsPreview,
    checkPayload: (checkPayload ?? {}) as Record<string, unknown>,
    recentEvents,
    convPack: convPackFull,
    coachingMemory: coachingMemoryRow,
    finalEventType: gatedDecision.final_event_type ?? eventType,
    lifeDesires: null,
    peopleSummary,
    identityAnchorText,
    latestBlockerPreview,
    proofDisplayedOrMoment: Boolean(accountabilityProofMoment),
    inboundMeaning: inboundTurnUnderstandingCtx.inboundMeaningForPersist,
    latestOpenQuestionForContext:
      inboundRelationshipMemoryPacket.latest_open_question ?? null,
    expectedAnswerTypeForContext:
      inboundRelationshipMemoryPacket.open_question_expected_answer_type,
    expectedReplySemanticsForContext: null,
    openQuestionPendingForContext: inboundRelationshipMemoryPacket.open_question_pending === true,
    willPersistUserYes: false,
  });

  const priorYesForV3 = recentEventsIncludeUserYesOnLocalDay(
    recentEvents,
    timezone,
    getDateKeyInTimezone(new Date(), timezone)
  );

  const normalCoachingV3Eligible =
    !isLikelySmsComplianceOrOptOutTurn(userMessage) &&
    !isLikelyCommitmentChangeIntentTurn(userMessage);

  /**
   * Phase 3G-1: compliance phrases are not the legacy transactional composer.
   * texting_soft_opt_out is not an exclusive lane and is not this exception:
   * Sol must see "please stop texting me" and judge yes/no.
   */
  const isInboundTransactionalException =
    isLikelySmsComplianceOrOptOutTurn(userMessage) && !relationshipExitLaneActive &&
    relationshipExitDetection.category !== "texting_soft_opt_out";

  const pendingResolutionPreHandoff = getPendingResolutionOrNull(commitment);
  const patternSignalPreHandoff = deriveSmsPatternSignal({
    eventsNewestFirst: recentEvents,
    coachingMemory: coachingMemoryRow,
    patRead: victoryBackgroundFacts?.pat_read_pattern
      ? {
          pattern_text: victoryBackgroundFacts.pat_read_pattern,
          pattern_confidence: null,
        }
      : null,
    inboundRaw: userMessage,
    nowMs: Date.now(),
  });
  const goalAdjustmentSignalPreHandoff = deriveSmsGoalAdjustmentSignal({
    eventsNewestFirst: recentEvents,
    coachingMemory: coachingMemoryRow,
    patternSignal: patternSignalPreHandoff,
    overlayState: {
      proposalPending: isV2PendingProposalValid(commitment, Date.now()),
      overlayActive: isV2AdaptiveOverlayActive(commitment, Date.now()),
      effectiveAskDiffers:
        effectiveBehavior.trim() !== (commitment.behavior_statement ?? "").trim(),
    },
    pendingResolution: pendingResolutionPreHandoff
      ? {
          kind: pendingResolutionPreHandoff.kind,
          sms_state:
            pendingResolutionPreHandoff.payload?.source === "sms_inbound"
              ? (pendingResolutionPreHandoff.payload.sms_state ?? null)
              : null,
        }
      : null,
    evolutionEval: {
      recommended_action: evaluateCommitmentEvolutionForSms({
        commitment,
        eventsNewestFirst: recentEvents,
        nowMs: Date.now(),
      }).recommended_action,
    },
    inboundRaw: userMessage,
    nowMs: Date.now(),
  });

  const normalInboundV3OwnershipEligible = !isInboundTransactionalException;

  const centralSmsTurnShadowStored =
    conversationBrainControlTurn != null || inboundSolMainLikely
      ? null
      : await interpretV2CentralSmsTurn({
          clerkUserId: userId,
          commitmentId: commitment.id,
          commitment,
          effectiveAsk: effectiveBehavior,
          inboundText: userMessage,
          lastOutboundPromptPreview: lastOutboundSmsPreview,
          recentSmsContextBlock: smsConvPackBlock,
          blockerCapturePending: isBlockerCapturePendingActive(commitment),
          refreshSessionActive: isRefreshSessionActive(commitment),
          smsPendingResolutionActive: isSmsInboundPendingResolutionActionable(commitment),
          contractOverlayProposalActive: isV2PendingProposalValid(commitment),
          memoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
          activeCommitmentPresent: true,
          deterministicClassifierEventType: eventType,
          deterministicNormalizedHint: normalizedHint ?? null,
          gatedSummary: {
            mode: gatedDecision.mode,
            final_event_type: gatedDecision.final_event_type,
            should_write_outcome_event: gatedDecision.should_write_outcome_event,
            reply_style: gatedDecision.reply_style,
          },
          shadowInterpretationRaw,
          routeContext: "normal_accountability",
        });

  const arcWriteOutcomeType = gatedDecision.final_event_type ?? eventType;
  const arcWouldWriteOutcomeEvent =
    gatedDecision.should_write_outcome_event &&
    (arcWriteOutcomeType === "user_yes" ||
      arcWriteOutcomeType === "user_no" ||
      arcWriteOutcomeType === "user_partial");

  const activeGoalReadForBranch = await readActiveGoals(userId);
  if (!activeGoalReadForBranch.ok) throw new Error(`active_goals_${activeGoalReadForBranch.error}`);
  const exactlyOneActiveGoal = activeGoalReadForBranch.goals.length === 1;
  const solOwnsOrdinaryTurn = isInboundSolMainCoachingBranch({
    normalInboundV3OwnershipEligible: true,
    relationshipExitLaneActive: relationshipExitSuppressesOrdinaryCoaching,
    identityEditLaneActive,
    commitmentChangeHeuristicContext: false,
    conversationBrainControlTurnActive: conversationBrainControlTurn != null,
  });
  if (!solOwnsOrdinaryTurn) {
    const pendingResolution = await processV2SmsInboundPendingResolution(
      job,
      userId,
      commitment,
      timezone,
      clerkTimezone
    );
    if (pendingResolution === "protective_stop") {
      await finishExceptionalProtectiveStop({ job, userId, userMessage });
      return;
    }
    if (pendingResolution) return;
  }

  const smsBrainControlEnabled = isV2CentralSmsBrainControlEnabled();
  if (
    exactlyOneActiveGoal &&
    smsBrainControlEnabled &&
    gatedDecision.should_write_outcome_event &&
    centralSmsTurnShadowStored != null &&
    shouldCentralBrainBlockOutcomeScoring({
      stored: centralSmsTurnShadowStored,
      controlEnabled: smsBrainControlEnabled,
    }) &&
    (await ensureLegacyRelationshipMemoryPacket())
  ) {
    const pivotTetherMachine = buildCentralBrainHumanTetherReply({
      turnPurpose: centralSmsTurnShadowStored.central_turn_purpose,
      inboundText: userMessage,
      effectiveAskSnippet: effectiveBehavior,
      lastOutboundPromptPreview: lastOutboundSmsPreview,
      route: "normal_accountability",
    });
    let pivotLegacyPreview = pivotTetherMachine;
    if (shouldRunPhase5aCentralTetherBrain()) {
      pivotLegacyPreview = (
        await finalizePhase5aCentralTetherHumanSms({
          machineDraft: pivotTetherMachine,
          tetherRoute: "normal_accountability",
          centralTurnPurpose: centralSmsTurnShadowStored.central_turn_purpose,
        })
      ).message;
    }
    const wouldHave =
      gatedDecision.final_event_type != null
        ? `outcome:${gatedDecision.final_event_type}`
        : `mode:${gatedDecision.mode}`;
    console.log(
      "[central-sms-brain/control]",
      JSON.stringify({
        wave: "14.2",
        commitment_id: commitment.id,
        control_action: "blocked_outcome_scoring",
        no_event_reason: "central_brain_human_or_meta",
        reply_source: "central_brain_deterministic_v14_2",
        central_purpose: centralSmsTurnShadowStored.central_turn_purpose,
        central_confidence: centralSmsTurnShadowStored.confidence,
        old_path_that_would_have_run: wouldHave,
      })
    );

    const pivotLines = buildMinimalInboundTranscriptLines(
      convPackFull,
      userMessage,
      lastOutboundSmsPreview
    );
    const forcedCoachSmsPivot =
      conversationBrainControlTurn == null
        ? tryBuildForcedInboundCoachSms({
            userMessage,
            gatedDecision,
            lastOutboundSmsPreview,
            eventsNewestFirst: recentEvents,
            effectiveAskFloor: effectiveBehavior,
            messageSid: job.message_sid,
          })
        : null;
    const relationshipTonePivot =
      coachingMemoryRow?.sms_relationship_profile != null
        ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
        : null;

    const conversationBrainFactsPivot: InboundV3ConversationBrainFacts =
      conversationBrainControlTurn != null
        ? {
            enabled: true,
            model: conversationBrainControlTurn.model,
            guardrail_status: conversationBrainControlTurn.guard.status,
            turn_kind: conversationBrainControlTurn.proposal.turn_kind,
            outcome_confidence: conversationBrainControlTurn.proposal.outcome_confidence,
            reply_strategy: conversationBrainControlTurn.proposal.reply_strategy,
            needs_clarification: conversationBrainControlTurn.proposal.needs_clarification,
            repeated_clarification_risk: conversationBrainControlTurn.proposal.repeated_clarification_risk,
            final_event_type: conversationBrainControlTurn.guard.final_event_type ?? null,
          }
        : { enabled: false };

    const centralBrainFactsPivot: InboundV3CentralBrainFacts = {
      shadow_stored: true,
      central_turn_purpose: centralSmsTurnShadowStored.central_turn_purpose ?? null,
      confidence: centralSmsTurnShadowStored.confidence ?? null,
      blocked_outcome_scoring: true,
    };

    let arcFactsPivot: InboundV3ArcFacts = {
      ambiguous_short_reply: false,
      clarification_required: false,
    };
    if (isV2ActiveReplyContextEnabled() && arcWouldWriteOutcomeEvent && conversationBrainControlTurn == null) {
      const activeReplyCtxPivot = buildV2ActiveReplyContext({
        inboundText: userMessage,
        eventsNewestFirst: recentEvents,
        commitmentTitle: commitment.title,
        behaviorStatement: commitment.behavior_statement,
        effectiveAsk: effectiveBehavior,
      });
      arcFactsPivot = {
        ambiguous_short_reply: Boolean(activeReplyCtxPivot.ambiguous_short_reply),
        clarification_required: Boolean(activeReplyCtxPivot.should_force_clarification_for_ambiguous_short_reply),
      };
    }

    const pivotFacts = buildInboundV3RelationshipFacts({
      clerkUserId: userId,
      preferredName,
      timezone,
      localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
      commitment,
      effectiveAsk: effectiveBehavior,
      userMessageRaw: userMessage,
      coalescedInboundText: userMessage,
      suppressedMessageSids: splitSuppressedMessageSids,
      transcriptLines: pivotLines,
      northStarPacket: northStarPktForV3,
      gatedDecision,
      deterministicEventType: eventType,
      doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
      relationshipProfileSummary: relationshipTonePivot,
      conversationBrain: conversationBrainFactsPivot,
      centralBrain: centralBrainFactsPivot,
      arc: arcFactsPivot,
      phase5a: {
        central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
        arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
        inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
      },
      forcedFutureStretchIntentActive: Boolean(forcedCoachSmsPivot),
      wave11MemoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
      accountabilityProofHint: proofPromptHint != null ? JSON.stringify(proofPromptHint) : null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "central_brain_pivot",
      branchName: "central_brain_outcome_blocking_pivot",
      branchMigratedToLane: true,
      centralBrainPivotFacts: {
        blocked_outcome_scoring: true,
        central_turn_purpose: centralSmsTurnShadowStored.central_turn_purpose ?? null,
        confidence:
          typeof centralSmsTurnShadowStored.confidence === "number" &&
          Number.isFinite(centralSmsTurnShadowStored.confidence)
            ? centralSmsTurnShadowStored.confidence
            : null,
        reason: "central_brain_human_or_meta",
        suggested_move: String(centralSmsTurnShadowStored.central_turn_purpose ?? "respond_to_thread").slice(0, 120),
        legacy_tether_text_preview: pivotLegacyPreview.slice(0, 500),
      },
      victoryBackground: victoryBackgroundFacts,
      relationshipMemoryPacket: inboundRelationshipMemoryPacket,
      ...(inboundTurnUnderstandingCtx.reconciled != null
        ? { turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled }
        : {}),
      ...(inboundWinRecognitionBundle?.facts
        ? { winRecognition: inboundWinRecognitionBundle.facts }
        : {}),
    });

    const pivotLaneRes = await produceInboundV3RelationshipSms({
      facts: pivotFacts,
      commitmentRow: commitment,
      telemetry_fact_sources: [
        "classifyV2InboundReply",
        "resolveV2InboundGatedDecision",
        "buildInboundNorthStarContextPacket",
        "buildMinimalInboundTranscriptLines",
        "interpretV2CentralSmsTurn",
        "buildV2ActiveReplyContext",
        "deriveDoNotRepeatHintsFromCoachingMemory",
        "buildCentralBrainHumanTetherReply_legacy_preview_only",
        "finalizePhase5aCentralTetherHumanSms_legacy_preview_only",
      ],
    });

    const guardedPivot = applyGoalChangeMachineBodySafety({
      body: pivotLaneRes.body,
      authorization: SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    });
    pivotLaneRes.body = guardedPivot.body;
    if (guardedPivot.blocked) {
      pivotLaneRes.metadata.goal_change_binding_confirmation_blocked = true;
      pivotLaneRes.metadata.goal_change_binding_confirmation_block_reason = guardedPivot.reason;
    }

    if (!pivotLaneRes.shouldSend || !pivotLaneRes.body.trim()) {
      await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
        lane: pivotLaneRes,
        messageSid: job.message_sid,
        persist: {
          branch: "central_pivot",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision,
          recentEvents,
          timezone,
          effectiveBehavior,
          proofMeta: accountabilityProofMoment,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
        },
        laneExtras: {
          route_purpose: "central_brain_pivot",
          branch_name: "central_brain_outcome_blocking_pivot",
          branch_migrated_to_lane: true,
        },
        logKey: "pivot_inbound_relationship_lane_no_send",
        logContext: {
          message_sid: job.message_sid,
          commitment_id: commitment.id,
          reason: pivotLaneRes.noSendReason,
        },
      });
      return;
    }

    const pivotV3BrainMetadata: Record<string, unknown> = {
      ...pivotLaneRes.metadata,
      inbound_v3_relationship_lane: true,
      v3_lane_turn_purpose: pivotLaneRes.turnPurpose,
      route_purpose: "central_brain_pivot",
      branch_migrated_to_lane: true,
      branch_name: "central_brain_outcome_blocking_pivot",
      central_brain_pivot_facts_summary: slimCentralBrainPivotFactsForTelemetry(pivotFacts.central_brain_pivot_facts),
      v3_candidate_body: pivotLaneRes.body,
    };

    const pivotVoicePack = await northStarGatePersistBodyAsync(pivotLaneRes.body, {
      job,
      channel: "central_brain_pivot",
      lastOutboundBody: lastOutboundSmsPreview,
      effectiveAsk: effectiveBehavior,
      behaviorStatement: commitment.behavior_statement,
      finalEventType: gatedDecision.final_event_type ?? eventType,
      replySource: "v3_inbound_relationship_lane",
      contextPacket: northStarPktForV3,
      activeCommitmentId: commitment.id,
      normalCoaching: true,
      v3BrainMetadata: pivotV3BrainMetadata,
    });
    if (!pivotVoicePack.voice.shouldSend) {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: finalVoiceSkipLastError(pivotVoicePack.voice, {
          route_purpose: "central_brain_pivot",
          branch_name: "central_brain_outcome_blocking_pivot",
          branch_migrated_to_lane: true,
          v3_lane_reply_source: "v3_inbound_relationship_lane",
          v3_candidate_body: pivotLaneRes.body.slice(0, 500),
          lane_metadata: pivotLaneRes.metadata,
          north_star_gate: {
            original_body: pivotVoicePack.northStarMeta.originalBody,
            final_body: pivotVoicePack.northStarVisibleBody,
            north_star_gate_source: pivotVoicePack.northStarMeta.source,
            north_star_gate_reasons: pivotVoicePack.northStarMeta.blockedReasons,
            ...pickNorthStarWriterAttributionFields(pivotVoicePack.northStarMeta),
          },
          final_voice_gate: pivotVoicePack.voice.metadata,
          should_send: false,
        }),
        nextRetry: farFutureIso(),
      });
      console.warn("[sms-inbound-coach] pivot_final_voice_suppressed", {
        message_sid: job.message_sid,
      });
      return;
    }
    let gatedPivot = pivotVoicePack.voice.body;
    const outcomeClaimEvidencePivot = buildInboundOutcomeClaimEvidence({
      userMessage,
      commitment,
      effectiveBehavior,
      recentEvents,
      memoryPacket: inboundRelationshipMemoryPacket,
      lastOutboundSmsPreview,
      latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
      inboundTurnUnderstandingCtx,
    });
    const finalGuardsPivot = await applyUnifiedSmsFinalProductLawGuard({
      mode: "normal_coaching_full",
      surface: "inbound",
      preGuardBodyPreview: gatedPivot,
      normalCoachingFull: {
        body: gatedPivot,
        turnUnderstandingContext: inboundTurnUnderstandingCtx,
        latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
        lastCoachOutbound: lastOutboundSmsPreview,
        evidence: outcomeClaimEvidencePivot,
        stage: "central_pivot_post_final_voice_gate",
      },
    });
    if (!finalGuardsPivot.shouldSend) {
      const guardMetaPivot = {
        ...finalGuardsPivot.tuGuard.metadata,
        ...(finalGuardsPivot.truthGuard?.metadata ?? {}),
        ...compactUnifiedFinalGuardForTelemetry(finalGuardsPivot),
      };
      const { telemetry: persistTelemetryPivot } = await persistExplicitOutcomeBeforeReplyNoSend({
        branch: "central_pivot",
        job,
        userId,
        commitment,
        userMessage,
        eventType,
        normalizedHint,
        gatedDecision,
        recentEvents,
        effectiveBehavior,
        turnUnderstandingContext: inboundTurnUnderstandingCtx,
        payloadJson: {
          final_body_guard_no_send: true,
          ...guardMetaPivot,
        },
      });
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: formatInboundV3LaneNoSendLastError(
          {
            shouldSend: false,
            body: "",
            noSendReason: finalGuardsPivot.noSendReason,
            replySource: "v3_inbound_relationship_lane",
            turnPurpose: "no_send",
            voiceConfidence: 0,
            usedFacts: [],
            safetyNotes: ["turn_understanding_final_body_guard"],
            metadata: {
              ...guardMetaPivot,
              ...persistTelemetryPivot,
            },
            openAiOk: true,
          },
          {
            route_purpose: "central_brain_pivot",
            branch_name: "central_brain_outcome_blocking_pivot",
            branch_migrated_to_lane: true,
          }
        ),
        nextRetry: farFutureIso(),
      });
      return;
    }
    gatedPivot = finalGuardsPivot.body;
    const nowPivot = new Date().toISOString();
    const { data: persistedPivot } = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        reply_body: gatedPivot,
        status: "reply_ready",
        next_retry_at: nowPivot,
        updated_at: nowPivot,
        last_error: null,
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "processing")
      .select()
      .maybeSingle();

    const centralBrainPivotThreadMemoryCtx = {
      commitmentId: commitment.id,
      expectedAnswerType:
        typeof northStarPktForV3.expectedReplySemantics === "string"
          ? northStarPktForV3.expectedReplySemantics
          : null,
      meaningShadow: buildNormalLaneMeaningShadow({
        commitmentId: commitment.id,
        route: MEANING_INTERPRETER_ROUTES.central_brain_pivot,
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint,
        gatedMode: gatedDecision.mode,
        openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
        lastOutboundPreview: lastOutboundSmsPreview,
        behaviorStatement: commitment.behavior_statement ?? null,
      }),
    };

    if (!persistedPivot) {
      const j2 = await loadJob(job.message_sid);
      if (j2?.reply_body?.trim()) {
        const pivotPersistEarly = await tryPersistInboundAccountabilityOutcomeBeforeSend({
          branch: "central_pivot",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision,
          recentEvents,
          timezone,
          effectiveBehavior,
          proofMeta: accountabilityProofMoment,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
        });
        await maybePersistInboundWinRecognitionBundle({
          bundle: inboundWinRecognitionBundle,
          clerkUserId: userId,
          messageSid: job.message_sid,
          activeCommitmentId: commitment.id,
          fallbackOccurredAtIso: job.created_at ?? null,
          branch: "central_brain_pivot",
          confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
            persistStatus: pivotPersistEarly.status,
            eventType:
              pivotPersistEarly.status === "inserted" || pivotPersistEarly.status === "duplicate"
                ? pivotPersistEarly.eventType
                : null,
            eventId: pivotPersistEarly.status === "inserted" ? pivotPersistEarly.eventId : null,
            commitmentId: commitment.id,
            effectiveAsk: effectiveBehavior,
            behaviorStatement: commitment.behavior_statement,
            inboundMessage: userMessage,
          }),
        });
        await commitAndSendInboundRelationshipCoachReply(j2, userId, centralBrainPivotThreadMemoryCtx);
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        return;
      }
      throw new Error("v2_reply_ready_persist_failed");
    }

    const pivotPersist = await tryPersistInboundAccountabilityOutcomeBeforeSend({
      branch: "central_pivot",
      job,
      userId,
      commitment,
      userMessage,
      eventType,
      normalizedHint,
      gatedDecision,
      recentEvents,
      timezone,
      effectiveBehavior,
      proofMeta: accountabilityProofMoment,
      turnUnderstandingContext: inboundTurnUnderstandingCtx,
    });
    const freshPivot = (await loadJob(job.message_sid)) ?? job;
    await maybePersistInboundWinRecognitionBundle({
      bundle: inboundWinRecognitionBundle,
      clerkUserId: userId,
      messageSid: job.message_sid,
      activeCommitmentId: commitment.id,
      fallbackOccurredAtIso: job.created_at ?? null,
      branch: "central_brain_pivot",
      confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
        persistStatus: pivotPersist.status,
        eventType:
          pivotPersist.status === "inserted" || pivotPersist.status === "duplicate"
            ? pivotPersist.eventType
            : null,
        eventId: pivotPersist.status === "inserted" ? pivotPersist.eventId : null,
        commitmentId: commitment.id,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        inboundMessage: userMessage,
      }),
    });
    await commitAndSendInboundRelationshipCoachReply(freshPivot, userId, centralBrainPivotThreadMemoryCtx);
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    return;
  }

  if (
    isV2ActiveReplyContextEnabled() &&
    arcWouldWriteOutcomeEvent &&
    conversationBrainControlTurn == null
  ) {
    const activeReplyCtx = buildV2ActiveReplyContext({
      inboundText: userMessage,
      eventsNewestFirst: recentEvents,
      commitmentTitle: commitment.title,
      behaviorStatement: commitment.behavior_statement,
      effectiveAsk: effectiveBehavior,
    });
    if (
      exactlyOneActiveGoal &&
      activeReplyCtx.should_force_clarification_for_ambiguous_short_reply &&
      (await ensureLegacyRelationshipMemoryPacket())
    ) {
      const clarificationMachine = buildActiveReplyContextClarificationSms({
        inboundText: userMessage,
        tentativeOutcomeType: arcWriteOutcomeType,
      });
      let arcLegacyPreview = clarificationMachine;
      if (shouldRunPhase5aArcClarifyBrain()) {
        arcLegacyPreview = (
          await finalizePhase5aArcClarifyHumanSms({
            machineDraft: clarificationMachine,
            tentativeOutcomeLabel: arcWriteOutcomeType,
          })
        ).message;
      }
      console.info(
        "[active-reply-context] clarification",
        JSON.stringify({
          wave: "14.3a",
          message_sid: job.message_sid,
          commitment_id: commitment.id,
          ambiguous_short_reply: activeReplyCtx.ambiguous_short_reply,
          no_event_reason:
            activeReplyCtx.clarification_reason ?? "ambiguous_short_reply_clarification",
          accountability_prompt_age_minutes: activeReplyCtx.accountability_prompt_age_minutes,
          accountability_prompt_sent_at: activeReplyCtx.accountability_prompt_sent_at,
          latest_outcome_at: activeReplyCtx.latest_outcome_at,
          tentative_outcome: arcWriteOutcomeType,
        })
      );

      const arcLines = buildMinimalInboundTranscriptLines(
        convPackFull,
        userMessage,
        lastOutboundSmsPreview
      );
      const forcedCoachSmsArc = tryBuildForcedInboundCoachSms({
        userMessage,
        gatedDecision,
        lastOutboundSmsPreview,
        eventsNewestFirst: recentEvents,
        effectiveAskFloor: effectiveBehavior,
        messageSid: job.message_sid,
      });
      const relationshipToneArc =
        coachingMemoryRow?.sms_relationship_profile != null
          ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
          : null;

      const conversationBrainFactsArc: InboundV3ConversationBrainFacts = { enabled: false };

      const centralBrainFactsArc: InboundV3CentralBrainFacts =
        centralSmsTurnShadowStored != null
          ? {
              shadow_stored: true,
              central_turn_purpose: centralSmsTurnShadowStored.central_turn_purpose ?? null,
              confidence: centralSmsTurnShadowStored.confidence ?? null,
              blocked_outcome_scoring: false,
            }
          : { shadow_stored: false };

      const arcFactsArc: InboundV3ArcFacts = {
        ambiguous_short_reply: true,
        clarification_required: true,
      };

      const latestCheckQuestion =
        (lastOutboundSmsPreview != null && lastOutboundSmsPreview.trim().length > 0
          ? lastOutboundSmsPreview.trim()
          : null) ??
        (northStarPktForV3.latestOpenQuestion != null && northStarPktForV3.latestOpenQuestion.trim().length > 0
          ? northStarPktForV3.latestOpenQuestion.trim()
          : null);

      const arcInboundFacts = buildInboundV3RelationshipFacts({
        clerkUserId: userId,
        preferredName,
        timezone,
        localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
        commitment,
        effectiveAsk: effectiveBehavior,
        userMessageRaw: userMessage,
        coalescedInboundText: userMessage,
        suppressedMessageSids: splitSuppressedMessageSids,
        transcriptLines: arcLines,
        northStarPacket: northStarPktForV3,
        gatedDecision,
        deterministicEventType: eventType,
        doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
        relationshipProfileSummary: relationshipToneArc,
        conversationBrain: conversationBrainFactsArc,
        centralBrain: centralBrainFactsArc,
        arc: arcFactsArc,
        phase5a: {
          central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
          arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
          inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
        },
        forcedFutureStretchIntentActive: Boolean(forcedCoachSmsArc),
        wave11MemoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
        accountabilityProofHint: proofPromptHint != null ? JSON.stringify(proofPromptHint) : null,
        rejectedTimeCandidates: [],
        unavailableWindows: [],
        routePurpose: "arc_clarify_ambiguous_short",
        branchName: "arc_ambiguous_short_clarify",
        branchMigratedToLane: true,
        arcClarificationFacts: {
          ambiguous_short_reply: true,
          tentative_outcome: arcWriteOutcomeType,
          clarification_reason: activeReplyCtx.clarification_reason,
          context_age: {
            accountability_prompt_age_minutes: activeReplyCtx.accountability_prompt_age_minutes,
            accountability_prompt_sent_at: activeReplyCtx.accountability_prompt_sent_at,
            latest_outcome_at: activeReplyCtx.latest_outcome_at,
          },
          latest_question: latestCheckQuestion,
          legacy_clarification_text_preview: arcLegacyPreview.slice(0, 500),
        },
        victoryBackground: victoryBackgroundFacts,
        relationshipMemoryPacket: inboundRelationshipMemoryPacket,
        ...(inboundTurnUnderstandingCtx.reconciled != null
          ? { turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled }
          : {}),
        ...(inboundWinRecognitionBundle?.facts
          ? { winRecognition: inboundWinRecognitionBundle.facts }
          : {}),
      });

      const arcLaneRes = await produceInboundV3RelationshipSms({
        facts: arcInboundFacts,
        commitmentRow: commitment,
        telemetry_fact_sources: [
          "classifyV2InboundReply",
          "resolveV2InboundGatedDecision",
          "buildInboundNorthStarContextPacket",
          "buildMinimalInboundTranscriptLines",
          "interpretV2CentralSmsTurn",
          "buildV2ActiveReplyContext",
          "deriveDoNotRepeatHintsFromCoachingMemory",
          "buildActiveReplyContextClarificationSms_legacy_preview_only",
          "finalizePhase5aArcClarifyHumanSms_legacy_preview_only",
        ],
      });

      const guardedArc = applyGoalChangeMachineBodySafety({
        body: arcLaneRes.body,
        authorization: SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
      });
      arcLaneRes.body = guardedArc.body;
      if (guardedArc.blocked) {
        arcLaneRes.metadata.goal_change_binding_confirmation_blocked = true;
        arcLaneRes.metadata.goal_change_binding_confirmation_block_reason = guardedArc.reason;
      }

      if (!arcLaneRes.shouldSend || !arcLaneRes.body.trim()) {
        await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
          lane: arcLaneRes,
          messageSid: job.message_sid,
          persist: {
            branch: "arc_clarify",
            job,
            userId,
            commitment,
            userMessage,
            eventType,
            normalizedHint,
            gatedDecision,
            recentEvents,
            timezone,
            effectiveBehavior,
            proofMeta: accountabilityProofMoment,
            laneExclusion: "arc_clarify_only",
            turnUnderstandingContext: inboundTurnUnderstandingCtx,
          },
          laneExtras: {
            route_purpose: "arc_clarify_ambiguous_short",
            branch_name: "arc_ambiguous_short_clarify",
            branch_migrated_to_lane: true,
          },
          logKey: "arc_inbound_relationship_lane_no_send",
          logContext: {
            message_sid: job.message_sid,
            commitment_id: commitment.id,
            reason: arcLaneRes.noSendReason,
          },
        });
        return;
      }

      const arcV3BrainMetadata: Record<string, unknown> = {
        ...arcLaneRes.metadata,
        inbound_v3_relationship_lane: true,
        v3_lane_turn_purpose: arcLaneRes.turnPurpose,
        route_purpose: "arc_clarify_ambiguous_short",
        branch_migrated_to_lane: true,
        branch_name: "arc_ambiguous_short_clarify",
        arc_clarification_facts_summary: slimArcClarificationFactsForTelemetry(arcInboundFacts.arc_clarification_facts),
        v3_candidate_body: arcLaneRes.body,
      };

      const clarifyVoicePack = await northStarGatePersistBodyAsync(arcLaneRes.body, {
        job,
        channel: "clarification",
        lastOutboundBody: lastOutboundSmsPreview,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement,
        finalEventType: arcWriteOutcomeType,
        replySource: "v3_inbound_relationship_lane",
        contextPacket: northStarPktForV3,
        activeCommitmentId: commitment.id,
        normalCoaching: true,
        v3BrainMetadata: arcV3BrainMetadata,
      });
      if (!clarifyVoicePack.voice.shouldSend) {
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: finalVoiceSkipLastError(clarifyVoicePack.voice, {
            route_purpose: "arc_clarify_ambiguous_short",
            branch_name: "arc_ambiguous_short_clarify",
            branch_migrated_to_lane: true,
            v3_lane_reply_source: "v3_inbound_relationship_lane",
            v3_candidate_body: arcLaneRes.body.slice(0, 500),
            lane_metadata: arcLaneRes.metadata,
            north_star_gate: {
              original_body: clarifyVoicePack.northStarMeta.originalBody,
              final_body: clarifyVoicePack.northStarVisibleBody,
              north_star_gate_source: clarifyVoicePack.northStarMeta.source,
              north_star_gate_reasons: clarifyVoicePack.northStarMeta.blockedReasons,
              ...pickNorthStarWriterAttributionFields(clarifyVoicePack.northStarMeta),
            },
            final_voice_gate: clarifyVoicePack.voice.metadata,
            should_send: false,
          }),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] arc_clarify_final_voice_suppressed", {
          message_sid: job.message_sid,
        });
        return;
      }
      let gatedClarify = clarifyVoicePack.voice.body;
      const outcomeClaimEvidenceArc = buildInboundOutcomeClaimEvidence({
        userMessage,
        commitment,
        effectiveBehavior,
        recentEvents,
        memoryPacket: inboundRelationshipMemoryPacket,
        lastOutboundSmsPreview,
        latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
        inboundTurnUnderstandingCtx,
      });
      const finalGuardsArc = await applyUnifiedSmsFinalProductLawGuard({
        mode: "normal_coaching_full",
        surface: "inbound",
        preGuardBodyPreview: gatedClarify,
        normalCoachingFull: {
          body: gatedClarify,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
          lastCoachOutbound: lastOutboundSmsPreview,
          evidence: outcomeClaimEvidenceArc,
          stage: "arc_clarify_post_final_voice_gate",
        },
      });
      if (!finalGuardsArc.shouldSend) {
        const guardMetaArc = {
          ...finalGuardsArc.tuGuard.metadata,
          ...(finalGuardsArc.truthGuard?.metadata ?? {}),
          ...compactUnifiedFinalGuardForTelemetry(finalGuardsArc),
        };
        const { telemetry: persistTelemetryArc } = await persistExplicitOutcomeBeforeReplyNoSend({
          branch: "arc_clarify",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision,
          recentEvents,
          effectiveBehavior,
          laneExclusion: "arc_clarify_only",
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
          payloadJson: {
            final_body_guard_no_send: true,
            ...guardMetaArc,
          },
        });
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: formatInboundV3LaneNoSendLastError(
            {
              shouldSend: false,
              body: "",
              noSendReason: finalGuardsArc.noSendReason,
              replySource: "v3_inbound_relationship_lane",
              turnPurpose: "no_send",
              voiceConfidence: 0,
              usedFacts: [],
              safetyNotes: ["turn_understanding_final_body_guard"],
              metadata: {
                ...guardMetaArc,
                ...persistTelemetryArc,
              },
              openAiOk: true,
            },
            {
              route_purpose: "arc_clarify_ambiguous_short",
              branch_name: "arc_ambiguous_short_clarify",
              branch_migrated_to_lane: true,
            }
          ),
          nextRetry: farFutureIso(),
        });
        return;
      }
      gatedClarify = finalGuardsArc.body;
      const nowArc = new Date().toISOString();
      const { data: persistedArc } = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: gatedClarify,
          status: "reply_ready",
          next_retry_at: nowArc,
          updated_at: nowArc,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .select()
        .maybeSingle();

      const arcClarifyThreadMemoryCtx = {
        commitmentId: commitment.id,
        expectedAnswerType:
          typeof northStarPktForV3.expectedReplySemantics === "string"
            ? northStarPktForV3.expectedReplySemantics
            : null,
        meaningShadow: buildNormalLaneMeaningShadow({
          commitmentId: commitment.id,
          route: MEANING_INTERPRETER_ROUTES.arc_clarify,
          classifierEventType: eventType,
          classifierNormalizedHint: normalizedHint,
          gatedMode: gatedDecision.mode,
          openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
          lastOutboundPreview: lastOutboundSmsPreview,
          behaviorStatement: commitment.behavior_statement ?? null,
        }),
      };

      const arcClarifyLaneExclusion: InboundOutcomePersistLaneExclusion =
        isClearAccountabilityCompletionReply(userMessage) ? "none" : "arc_clarify_only";

      if (!persistedArc) {
        const j2 = await loadJob(job.message_sid);
        if (j2?.reply_body?.trim()) {
          const arcPersistEarly = await tryPersistInboundAccountabilityOutcomeBeforeSend({
            branch: "arc_clarify",
            laneExclusion: arcClarifyLaneExclusion,
            job,
            userId,
            commitment,
            userMessage,
            eventType,
            normalizedHint,
            gatedDecision,
            recentEvents,
            timezone,
            effectiveBehavior,
            proofMeta: accountabilityProofMoment,
            turnUnderstandingContext: inboundTurnUnderstandingCtx,
          });
          await maybePersistInboundWinRecognitionBundle({
            bundle: inboundWinRecognitionBundle,
            clerkUserId: userId,
            messageSid: job.message_sid,
            activeCommitmentId: commitment.id,
            fallbackOccurredAtIso: job.created_at ?? null,
            branch: "arc_clarify",
            confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
              persistStatus: arcPersistEarly.status,
              eventType:
                arcPersistEarly.status === "inserted" || arcPersistEarly.status === "duplicate"
                  ? arcPersistEarly.eventType
                  : null,
              eventId: arcPersistEarly.status === "inserted" ? arcPersistEarly.eventId : null,
              commitmentId: commitment.id,
              effectiveAsk: effectiveBehavior,
              behaviorStatement: commitment.behavior_statement,
              inboundMessage: userMessage,
            }),
          });
          await commitAndSendInboundRelationshipCoachReply(j2, userId, arcClarifyThreadMemoryCtx);
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          return;
        }
        throw new Error("v2_reply_ready_persist_failed");
      }

      const arcPersist = await tryPersistInboundAccountabilityOutcomeBeforeSend({
        branch: "arc_clarify",
        laneExclusion: arcClarifyLaneExclusion,
        job,
        userId,
        commitment,
        userMessage,
        eventType,
        normalizedHint,
        gatedDecision,
        recentEvents,
        timezone,
        effectiveBehavior,
        proofMeta: accountabilityProofMoment,
        turnUnderstandingContext: inboundTurnUnderstandingCtx,
      });
      const freshArc = (await loadJob(job.message_sid)) ?? job;
      await maybePersistInboundWinRecognitionBundle({
        bundle: inboundWinRecognitionBundle,
        clerkUserId: userId,
        messageSid: job.message_sid,
        activeCommitmentId: commitment.id,
        fallbackOccurredAtIso: job.created_at ?? null,
        branch: "arc_clarify",
        confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
          persistStatus: arcPersist.status,
          eventType:
            arcPersist.status === "inserted" || arcPersist.status === "duplicate"
              ? arcPersist.eventType
              : null,
          eventId: arcPersist.status === "inserted" ? arcPersist.eventId : null,
          commitmentId: commitment.id,
          effectiveAsk: effectiveBehavior,
          behaviorStatement: commitment.behavior_statement,
          inboundMessage: userMessage,
        }),
      });
      await commitAndSendInboundRelationshipCoachReply(freshArc, userId, arcClarifyThreadMemoryCtx);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      return;
    }
  }

  let goalChangeConfirmationAuthorization: SolGoalChangeConfirmationAuthorization = {
    ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
    canonical_behavior_statement: (commitment.behavior_statement ?? "").trim(),
  };
  // Exclusive lanes own both the visible writer and first-turn Goal Change state.
  // Do not open hidden saved-replace pending while exit or identity replies.
  // Goal-only abandonment defers exit (relationshipExitLaneActive false) and still
  // reaches this pending-open. Planned interruption must not skip it.
  const goalChangeLastCoachExact = (
    inboundRelationshipMemoryPacket.last_outbound_full_body ?? lastOutboundSmsPreview
  )?.trim();
  const goalChangeRecentExactThread = [
    ...(goalChangeLastCoachExact
      ? [{ sender: "coach" as const, body: goalChangeLastCoachExact }]
      : []),
    { sender: "user" as const, body: userMessage },
  ];
  if (relationshipExitLaneActive || identityEditLaneActive) {
    console.info("[sol-goal-change-pending-open] skipped_exclusive_lane", {
      message_sid: job.message_sid,
      commitment_id: commitment.id,
      relationship_exit_lane_active: relationshipExitLaneActive,
      identity_edit_lane_active: identityEditLaneActive,
      goal_change_commits_before_sol: goalChangeCommitsBeforeInboundSolBrief({
        relationshipExitLaneActive,
        identityEditLaneActive,
      }),
    });
  } else if (
    !isInboundSolMainCoachingBranch({
      normalInboundV3OwnershipEligible: true,
      relationshipExitLaneActive: relationshipExitSuppressesOrdinaryCoaching,
      identityEditLaneActive,
      commitmentChangeHeuristicContext: false,
      conversationBrainControlTurnActive: conversationBrainControlTurn != null,
    })
  ) {
    try {
      const solGoalChangePendingOpen = await runSolGoalChangePendingOpenForInbound({
        clerkUserId: userId,
        commitment,
        inboundRaw: userMessage,
        messageSid: job.message_sid,
        plannedInterruptionKnown: plannedInterruptionActionable,
        timezone,
        now: job.created_at ? new Date(job.created_at) : new Date(),
        recentExactThread: goalChangeRecentExactThread,
      });
      commitment = solGoalChangePendingOpen.commitment;
      goalChangeConfirmationAuthorization = solGoalChangePendingOpen.authorization;
      console.info("[sol-goal-change-pending-open]", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        planned_interruption_known: plannedInterruptionActionable,
        authorized: solGoalChangePendingOpen.authorization.goal_change_confirmation_authorized,
        ...solGoalChangePendingOpen.forensics,
      });
    } catch (e) {
      console.error("[sol-goal-change-pending-open] failed_closed", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        message: e instanceof Error ? e.message : String(e),
      });
      goalChangeConfirmationAuthorization = {
        ...SOL_GOAL_CHANGE_CONFIRMATION_UNAUTHORIZED,
        canonical_behavior_statement: (commitment.behavior_statement ?? "").trim(),
      };
    }
  }

  let inboundRelationshipLane: InboundV3RelationshipLaneResult | null = null;
  let mainInboundMissAdjustmentPolicy: MissAdjustmentPolicyResult | null = null;
  let preWriterTelemetryMain: Record<string, unknown> = {};
  if (normalInboundV3OwnershipEligible) {
    const commitmentChangeHeuristicContext = false;

    if (
      isInboundSolMainCoachingBranch({
        normalInboundV3OwnershipEligible: true,
        relationshipExitLaneActive: relationshipExitSuppressesOrdinaryCoaching,
        identityEditLaneActive,
        commitmentChangeHeuristicContext,
        conversationBrainControlTurnActive: conversationBrainControlTurn != null,
      })
    ) {
      if (await hasAwaitingManualPatAnswer(userId)) {
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: JSON.stringify({
            tag: "inbound_sol_awaiting_manual_pat_answer_blocks_followup",
            no_send_reason: "awaiting_manual_pat_answer",
          }).slice(0, 1900),
          nextRetry: farFutureIso(),
        });
        console.warn(
          "[sms-inbound-coach] inbound_sol_awaiting_manual_pat_answer_blocks_followup",
          {
            message_sid: job.message_sid,
            clerk_user_id: userId,
            commitment_id: commitment.id,
          }
        );
        await insertInboundTurnTelemetryBestEffort({
          commitmentId: commitment.id,
          clerkUserId: userId,
          messageSid: job.message_sid,
          rawBody: userMessage,
          replyBody: "",
          coachingMoveSource: "inbound_sol_relationship_turn",
          laneMetadata: {
            inbound_sol_main: true,
            inbound_sol_awaiting_manual_pat_answer_blocks_followup: true,
          },
          routePurpose: "normal_inbound_reply",
          branchName: "inbound_sol_main",
          visibleSentIntended: false,
          branch: "main",
        });
        return;
      }

      const solTurn = await runInboundSolRelationshipTurn({
        clerkUserId: userId,
        timezone,
        clerkTimezone,
        commitment,
        latestInboundText: userMessage,
        messageSid: job.message_sid,
        recentEventsNewestFirst: recentEvents,
        gatedDecision,
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint ?? null,
        exclusiveLaneOwnsTurn: textingSoftOptOutHoldJudgment,
        relationshipBoundaryTurn: textingSoftOptOutHoldJudgment,
        memberTurnToken: job.member_turn_token ?? null,
        pendingConfirmationConflict: isSmsInboundPendingResolutionActionable(commitment),
        receivedAt: job.created_at ?? null,
        currentTurnMessageSids: [...splitSuppressedMessageSids, job.message_sid],
        goalChangeConfirmationAuthorization,
        applyGoalChanges: true,
        plannedInterruptionKnown: plannedInterruptionActionable,
      });

      const solLaneMetadata: Record<string, unknown> = {
        ...solTurn.forensics,
        inbound_sol_main: true,
      };

      if (
        solTurn.noSendReason === "sms_opt_out_review" ||
        solTurn.noSendReason === "sms_opt_out_review_already_open"
      ) {
        const ack = await sendSmsOptOutReviewAcknowledgment({
          messageSid: job.message_sid,
          clerkUserId: userId,
          toPhone: job.from_phone,
        });
        if (ack.ok) {
          await insertInboundTurnTelemetryBestEffort({
            commitmentId: commitment.id,
            clerkUserId: userId,
            messageSid: job.message_sid,
            rawBody: userMessage,
            replyBody: SMS_OPT_OUT_REVIEW_ACK_BODY,
            coachingMoveSource: "inbound_sol_relationship_turn",
            laneMetadata: {
              ...solLaneMetadata,
              inbound_sol_sms_opt_out_review: true,
              ack_outcome: ack.outcome,
            },
            routePurpose: "normal_inbound_reply",
            branchName: "inbound_sol_sms_opt_out_review",
            visibleSentIntended: ack.outcome === "acknowledged",
            branch: "main",
          });
          if (ack.outcome === "acknowledged") {
            try {
              await notifySmsOptOutReviewNeeded({
                preferredName,
                triggeringText: userMessage,
                messageSid: job.message_sid,
              });
            } catch (notifyErr) {
              console.warn("[sms-inbound-coach] sms_opt_out_review_notification_failed", {
                message_sid: job.message_sid,
                error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
              });
            }
          }
          return;
        }
        if (ack.outcome === "already_open_other") {
          await markJobFinal({
            messageSid: job.message_sid,
            status: "cancelled",
            nextRetry: farFutureIso(),
            replyBody: null,
            lastError: JSON.stringify({
              tag: "inbound_sol_sms_opt_out_review_already_open",
              no_send_reason: solTurn.noSendReason,
            }).slice(0, 1900),
          });
          await insertInboundTurnTelemetryBestEffort({
            commitmentId: commitment.id,
            clerkUserId: userId,
            messageSid: job.message_sid,
            rawBody: userMessage,
            replyBody: "",
            coachingMoveSource: "inbound_sol_relationship_turn",
            laneMetadata: {
              ...solLaneMetadata,
              inbound_sol_sms_opt_out_review_already_open: true,
            },
            routePurpose: "normal_inbound_reply",
            branchName: "inbound_sol_sms_opt_out_review_already_open",
            visibleSentIntended: false,
            branch: "main",
          });
          return;
        }
        console.warn("[sms-inbound-coach] sms_opt_out_review_ack_not_sent", {
          message_sid: job.message_sid,
          error: ack.error,
        });
        return;
      }

      if (solTurn.noSendReason === "exceptional_lane_retained") {
        const storedLane = await loadAcceptedCoachingDecision(job.message_sid);
        const lane = storedLane.ok ? storedLane.decision?.exceptional_stop_lane ?? null : null;
        if (!storedLane.ok || !lane) {
          await supabaseServer
            .from("sms_inbound_coach_jobs")
            .update({
              status: "needs_manual_review",
              last_error:
                "exceptional_lane_retained: the accepted lane could not be read. Automatic retry stopped. This is not an ordinary coaching completion, a Manual Pat answer, or an SMS consent review.",
              next_retry_at: farFutureIso(),
              updated_at: new Date().toISOString(),
            })
            .eq("message_sid", job.message_sid)
            .eq("status", "processing");
          return;
        }
        const recovered = await protectExceptionalLaneStop({
          lane,
          messageSid: job.message_sid,
          clerkUserId: userId,
          timezone,
          clerkTimezone,
          commitment,
          latestInboundText: userMessage,
          receivedAt: job.created_at ?? null,
          currentTurnMessageSids: [...splitSuppressedMessageSids, job.message_sid],
          memberTurnToken: job.member_turn_token ?? null,
        });
        if (recovered.action === "protective_stop") {
          await finishExceptionalProtectiveStop({ job, userId, userMessage });
          return;
        }
        const recoveryDetail =
          recovered.action === "pause_unconfirmed"
            ? `${recovered.action}:${recovered.reason}`
            : recovered.action;
        await supabaseServer
          .from("sms_inbound_coach_jobs")
          .update({
            status: "needs_manual_review",
            last_error: `exceptional_lane_retained: lane=${lane} recovery=${recoveryDetail}. The accepted operation was not turned into an ordinary coaching reply. Automatic retry stopped. No reset control is available because resuming this job could send a reply the member has not been shown.`,
            next_retry_at: farFutureIso(),
            updated_at: new Date().toISOString(),
          })
          .eq("message_sid", job.message_sid)
          .eq("status", "processing");
        return;
      }

      if (!solTurn.shouldSend || !solTurn.body?.trim()) {
        if (solTurn.noSendReason === "manual_pat_answer_needed") {
          await markJobFinal({
            messageSid: job.message_sid,
            status: "awaiting_manual_pat_answer",
            lastError: JSON.stringify({
              tag: "inbound_sol_awaiting_manual_pat_answer",
              no_send_reason: solTurn.noSendReason,
              persist_status: solTurn.persistResult.status,
              ...solLaneMetadata,
            }).slice(0, 1900),
            nextRetry: farFutureIso(),
            replyBody: null,
          });
          console.warn("[sms-inbound-coach] inbound_sol_awaiting_manual_pat_answer", {
            message_sid: job.message_sid,
            commitment_id: commitment.id,
            no_send_reason: solTurn.noSendReason,
          });
          try {
            const parked = await loadJob(job.message_sid);
            if (parked?.status === "awaiting_manual_pat_answer") {
              await notifyManualPatAnswerNeeded({
                preferredName:
                  typeof preferredName === "string" && preferredName.trim()
                    ? preferredName.trim()
                    : null,
                question: userMessage || job.raw_body || "",
                messageSid: job.message_sid,
                occurredAt: job.created_at ?? new Date().toISOString(),
              });
            } else {
              console.warn(
                "[sms-inbound-coach] manual_pat_answer_notification_failed",
                {
                  message_sid: job.message_sid,
                  reason: "park_unconfirmed",
                  status: parked?.status ?? null,
                }
              );
            }
          } catch (notifyErr) {
            console.warn("[sms-inbound-coach] manual_pat_answer_notification_failed", {
              message_sid: job.message_sid,
              error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
            });
          }
        } else {
          const pendingAskFallbackRaw = tryBuildAuthorizedGoalChangeWriterFailureFallback(
            goalChangeConfirmationAuthorization
          );
          if (pendingAskFallbackRaw) {
            const guardedFallback = applyGoalChangeMachineBodySafety({
              body: pendingAskFallbackRaw,
              authorization: goalChangeConfirmationAuthorization,
            });
            const fallbackBody = guardedFallback.body.trim();
            const fallbackLaneMetadata: Record<string, unknown> = {
              ...solLaneMetadata,
              inbound_sol_main_pending_ask_fallback: true,
              goal_change_body_safety_blocked: guardedFallback.blocked,
              goal_change_body_safety_reason: guardedFallback.reason,
            };
            const nowFallback = new Date().toISOString();
            const { data: persistedFallback } = await supabaseServer
              .from("sms_inbound_coach_jobs")
              .update({
                reply_body: fallbackBody,
                status: "reply_ready",
                next_retry_at: nowFallback,
                updated_at: nowFallback,
                last_error: null,
              })
              .eq("message_sid", job.message_sid)
              .eq("status", "processing")
              .select()
              .maybeSingle();

            const fallbackThreadMemory: InboundCoachReplyThreadMemoryContext = {
              commitmentId: commitment.id,
              expectedAnswerType: null,
              meaningShadow: null,
            };

            await insertInboundTurnTelemetryBestEffort({
              commitmentId: commitment.id,
              clerkUserId: userId,
              messageSid: job.message_sid,
              rawBody: userMessage,
              replyBody: fallbackBody,
              coachingMoveSource: "inbound_sol_relationship_turn",
              laneMetadata: fallbackLaneMetadata,
              routePurpose: "normal_inbound_reply",
              branchName: "inbound_sol_main_pending_ask_fallback",
              visibleSentIntended: true,
              branch: "main",
            });

            if (!persistedFallback) {
              const j2 = await loadJob(job.message_sid);
              if (j2?.reply_body?.trim()) {
                await commitAndSendInboundCoachReply(j2, userId, fallbackThreadMemory);
                await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
                return;
              }
              throw new Error("v2_reply_ready_persist_failed");
            }

            const freshFallback = (await loadJob(job.message_sid)) ?? job;
            await commitAndSendInboundCoachReply(freshFallback, userId, fallbackThreadMemory);
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
            console.info("[sms-inbound-coach] inbound_sol_main_pending_ask_fallback", {
              message_sid: job.message_sid,
              commitment_id: commitment.id,
              no_send_reason: solTurn.noSendReason,
              apply_authorized:
                goalChangeConfirmationAuthorization.goal_change_apply_authorized,
              confirmation_authorized:
                goalChangeConfirmationAuthorization.goal_change_confirmation_authorized,
            });
            return;
          }
          await markJobFinal({
            messageSid: job.message_sid,
            status: "cancelled",
            lastError: JSON.stringify({
              tag: "inbound_sol_main_no_send",
              no_send_reason: solTurn.noSendReason,
              persist_status: solTurn.persistResult.status,
              ...solLaneMetadata,
            }).slice(0, 1900),
            nextRetry: farFutureIso(),
          });
          console.warn("[sms-inbound-coach] inbound_sol_main_no_send", {
            message_sid: job.message_sid,
            commitment_id: commitment.id,
            no_send_reason: solTurn.noSendReason,
          });
        }
        await insertInboundTurnTelemetryBestEffort({
          commitmentId: commitment.id,
          clerkUserId: userId,
          messageSid: job.message_sid,
          rawBody: userMessage,
          replyBody: "",
          coachingMoveSource: "inbound_sol_relationship_turn",
          laneMetadata: solLaneMetadata,
          routePurpose: "normal_inbound_reply",
          branchName: "inbound_sol_main",
          visibleSentIntended: false,
          branch: "main",
        });
        return;
      }

      const inboundReplyBody = applyOrdinaryInboundRepeatedCoachEmojiHygiene({
        body: solTurn.body,
        exactThreadMessages: solTurn.packet?.exact_thread.messages ?? [],
      });

      const nowSol = new Date().toISOString();
      const { data: persistedSol } = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: inboundReplyBody,
          status: "reply_ready",
          next_retry_at: nowSol,
          updated_at: nowSol,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .select()
        .maybeSingle();

      const solThreadMemory: InboundCoachReplyThreadMemoryContext = {
        commitmentId:
          inboundReplyBody.trim() === (solTurn.body ?? "").trim()
            ? (solTurn.questionGoalId ?? "")
            : "",
        expectedAnswerType: null,
        meaningShadow: null,
        photoRequested: solTurn.photoRequested === true,
        candidatePhotoTargetWinId: solTurn.candidatePhotoTargetWinId,
      };

      await insertInboundTurnTelemetryBestEffort({
        commitmentId: commitment.id,
        clerkUserId: userId,
        messageSid: job.message_sid,
        rawBody: userMessage,
        replyBody: inboundReplyBody,
        coachingMoveSource: "inbound_sol_relationship_turn",
        laneMetadata: solLaneMetadata,
        routePurpose: "normal_inbound_reply",
        branchName: "inbound_sol_main",
        visibleSentIntended: true,
        branch: "main",
      });

      if (!persistedSol) {
        const j2 = await loadJob(job.message_sid);
        if (j2?.reply_body?.trim()) {
          await commitAndSendInboundCoachReply(j2, userId, solThreadMemory);
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          return;
        }
        throw new Error("v2_reply_ready_persist_failed");
      }

      const freshSol = (await loadJob(job.message_sid)) ?? job;
      await commitAndSendInboundCoachReply(freshSol, userId, solThreadMemory);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      console.info("[sms-inbound-coach] inbound_sol_main_sent", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        persist_status: solTurn.persistResult.status,
      });
      return;
    }

    const forcedCoachSmsForFacts =
      conversationBrainControlTurn == null
        ? tryBuildForcedInboundCoachSms({
            userMessage,
            gatedDecision,
            lastOutboundSmsPreview,
            eventsNewestFirst: recentEvents,
            effectiveAskFloor: effectiveBehavior,
            messageSid: job.message_sid,
          })
        : null;

    const relationshipToneSummaryInbound =
      coachingMemoryRow?.sms_relationship_profile != null
        ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
        : null;

    const conversationBrainFacts: InboundV3ConversationBrainFacts =
      conversationBrainControlTurn != null
        ? {
            enabled: true,
            model: conversationBrainControlTurn.model,
            guardrail_status: conversationBrainControlTurn.guard.status,
            turn_kind: conversationBrainControlTurn.proposal.turn_kind,
            outcome_confidence: conversationBrainControlTurn.proposal.outcome_confidence,
            reply_strategy: conversationBrainControlTurn.proposal.reply_strategy,
            needs_clarification: conversationBrainControlTurn.proposal.needs_clarification,
            repeated_clarification_risk: conversationBrainControlTurn.proposal.repeated_clarification_risk,
            final_event_type: conversationBrainControlTurn.guard.final_event_type ?? null,
          }
        : { enabled: false };

    const centralBrainFacts: InboundV3CentralBrainFacts =
      centralSmsTurnShadowStored != null
        ? {
            shadow_stored: true,
            central_turn_purpose: centralSmsTurnShadowStored.central_turn_purpose ?? null,
            confidence: centralSmsTurnShadowStored.confidence ?? null,
            blocked_outcome_scoring: plannedInterruptionActionable,
          }
        : { shadow_stored: false };

    let arcFactsLane: InboundV3ArcFacts = {
      ambiguous_short_reply: false,
      clarification_required: false,
    };
    if (isV2ActiveReplyContextEnabled() && arcWouldWriteOutcomeEvent && conversationBrainControlTurn == null) {
      const activeReplyCtxLane = buildV2ActiveReplyContext({
        inboundText: userMessage,
        eventsNewestFirst: recentEvents,
        commitmentTitle: commitment.title,
        behaviorStatement: commitment.behavior_statement,
        effectiveAsk: effectiveBehavior,
      });
      arcFactsLane = {
        ambiguous_short_reply: Boolean(activeReplyCtxLane.ambiguous_short_reply),
        clarification_required: Boolean(activeReplyCtxLane.should_force_clarification_for_ambiguous_short_reply),
      };
    }

    const mainTranscriptLines = buildMinimalInboundTranscriptLines(
      convPackFull,
      userMessage,
      lastOutboundSmsPreview
    );

    const mainInboundLaneRoutePurpose: InboundV3RoutePurpose | undefined = relationshipExitLaneActive
      ? "relationship_exit_integrity"
      : identityEditLaneActive
        ? "identity_edit_integrity"
        : undefined;

    const relationshipExitFactsForLane = relationshipExitLaneActive
      ? buildInboundV3RelationshipExitFacts({
          detection: relationshipExitDetection,
          goalAbandonmentDeferredToHandoff: deferRelationshipExitToGoalHandoff,
        })
      : null;

    const identityEditFactsForLane = identityEditLaneActive
      ? buildInboundV3IdentityEditFacts({
          detection: identityEditDetection,
          identityAnchorPreview: identityAnchorText,
        })
      : null;

    const patternSignalMain = deriveSmsPatternSignal({
      eventsNewestFirst: recentEvents,
      coachingMemory: coachingMemoryRow,
      patRead: victoryBackgroundFacts?.pat_read_pattern
        ? {
            pattern_text: victoryBackgroundFacts.pat_read_pattern,
            pattern_confidence: null,
          }
        : null,
      inboundRaw: userMessage,
      nowMs: Date.now(),
    });
    const pendingResolutionMain = getPendingResolutionOrNull(commitment);
    const goalAdjustmentSignalMain = deriveSmsGoalAdjustmentSignal({
      eventsNewestFirst: recentEvents,
      coachingMemory: coachingMemoryRow,
      patternSignal: patternSignalMain,
      overlayState: {
        proposalPending: isV2PendingProposalValid(commitment, Date.now()),
        overlayActive: isV2AdaptiveOverlayActive(commitment, Date.now()),
        effectiveAskDiffers:
          effectiveBehavior.trim() !== (commitment.behavior_statement ?? "").trim(),
      },
      pendingResolution: pendingResolutionMain
        ? {
            kind: pendingResolutionMain.kind,
            sms_state:
              pendingResolutionMain.payload?.source === "sms_inbound"
                ? (pendingResolutionMain.payload.sms_state ?? null)
                : null,
          }
        : null,
      evolutionEval: {
        recommended_action: evaluateCommitmentEvolutionForSms({
          commitment,
          eventsNewestFirst: recentEvents,
          nowMs: Date.now(),
        }).recommended_action,
      },
      inboundRaw: userMessage,
      nowMs: Date.now(),
    });

    let commsPreferencesFactsForLane: InboundV3CommsPreferencesFacts | null = null;
    if (commsPrefsTurn && commsPrefsTurn.parse.action !== "none") {
      const commsBuilt = buildInboundCommsPreferenceV3Facts({
        snapshot: commsPrefsTurn,
        row: commsPrefsTurn.rowAfter,
      });
      commsPreferencesFactsForLane = {
        comms_preference_action: commsBuilt.comms_preference_action,
        preference_write_ok: commsBuilt.preference_write_ok,
        pause_active: commsBuilt.pause_active,
        pause_until_iso: commsBuilt.pause_until_iso,
        pause_reason_category: commsBuilt.pause_reason_category,
        cadence_override: commsBuilt.cadence_override,
        weekend_send_policy: commsBuilt.weekend_send_policy,
        preferred_send_window: commsBuilt.preferred_send_window,
        preferred_local_hour: commsBuilt.preferred_local_hour,
        needs_cadence_clarification: commsBuilt.needs_cadence_clarification,
        required_meaning_summary: commsBuilt.required_meaning_lines.join(" "),
      };
    }

    const priorMemoryRepeatNoSend = await loadPriorInboundMemoryRepeatNoSendContext({
      clerkUserId: userId,
      commitmentId: commitment.id,
      normalizedInboundText: normalizeInboundTextForEscalation(userMessage),
      excludeMessageSid: job.message_sid,
    });

    if (
      !relationshipExitLaneActive &&
      !identityEditLaneActive &&
      !inboundTurnUnderstandingCtx.didRun
    ) {
      const openQ =
        inboundRelationshipMemoryPacket.latest_open_question?.trim() ||
        northStarPktForV3.latestOpenQuestion?.trim() ||
        null;
      const turnRoutePriority = buildInboundMeaningRoutePriorityFromV3BuildArgs({
        rawInbound: userMessage,
        pendingResolutionFacts: pendingResolutionMain ? { kind: pendingResolutionMain.kind } : null,
        relationshipExitFacts: relationshipExitLaneActive ? { active: true } : null,
        identityEditFacts: identityEditLaneActive ? { active: true } : null,
        commitmentChangeFacts: null,
        openQuestionFacts:
          inboundRelationshipMemoryPacket.open_question_pending === true && Boolean(openQ)
            ? { pending: true }
            : null,
      });
      inboundTurnUnderstandingCtx = await runInboundTurnUnderstandingContext({
        inboundBody: userMessage,
        timezone,
        receivedAtIso: new Date().toISOString(),
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint,
        interpreterRoutePurpose: mainInboundLaneRoutePurpose ?? "normal_inbound_reply",
        routePriority: turnRoutePriority,
        effectiveAsk: effectiveBehavior,
        behaviorStatement: commitment.behavior_statement ?? "",
        lastCoachOutbound:
          inboundRelationshipMemoryPacket.last_outbound_full_body ??
          northStarPktForV3.latestOutboundBody ??
          lastOutboundSmsPreview,
        latestOpenQuestion: openQ,
        latestAnswerAfterOpenQuestion:
          inboundRelationshipMemoryPacket.latest_answer_after_open_question ?? null,
        openQuestionPending:
          inboundRelationshipMemoryPacket.open_question_pending === true || Boolean(openQ),
        expectedReplySemantics:
          typeof northStarPktForV3.expectedReplySemantics === "string"
            ? northStarPktForV3.expectedReplySemantics
            : null,
        recentThreadExcerpt: mainTranscriptLines.slice(-6).join(" | ").slice(0, 500),
        temporalContract: buildTemporalContractForInbound({
          timezone,
          receivedAt: new Date(),
          inboundMeaning: buildInboundMeaningFacts({
            rawInbound: userMessage,
            classifierEventType: eventType,
            classifierNormalizedHint: normalizedHint,
            routePriority: turnRoutePriority,
            openQuestionPending:
              inboundRelationshipMemoryPacket.open_question_pending === true || Boolean(openQ),
            latestOpenQuestion: openQ,
          }),
        }),
        proofCalloutClaimSavedAllowed: proofCalloutHint?.proof_callout_claim_saved_allowed === true,
        expectedAnswerType: inboundRelationshipMemoryPacket.open_question_expected_answer_type,
        recentEventsNewestFirst: recentEvents,
        commitmentTitle: commitment.title,
      });
    }

    // Win recognition already ran after gated decision (shared bundle for pivot/arc/main).

    const inboundFacts = buildInboundV3RelationshipFacts({
      clerkUserId: userId,
      preferredName,
      timezone,
      localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
      commitment,
      effectiveAsk: effectiveBehavior,
      userMessageRaw: userMessage,
      coalescedInboundText: userMessage,
      suppressedMessageSids: splitSuppressedMessageSids,
      transcriptLines: mainTranscriptLines,
      northStarPacket: northStarPktForV3,
      gatedDecision,
      deterministicEventType: eventType,
      doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
      relationshipProfileSummary: relationshipToneSummaryInbound,
      conversationBrain: conversationBrainFacts,
      centralBrain: centralBrainFacts,
      arc: arcFactsLane,
      phase5a: {
        central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
        arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
        inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
      },
      forcedFutureStretchIntentActive: Boolean(forcedCoachSmsForFacts),
      wave11MemoryConfirmationPending: pendingAwaitingMemoryConfirmation != null,
      accountabilityProofHint: proofPromptHint != null ? JSON.stringify(proofPromptHint) : null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      ...(mainInboundLaneRoutePurpose != null ? { routePurpose: mainInboundLaneRoutePurpose } : {}),
      victoryBackground: victoryBackgroundFacts,
      relationshipMemoryPacket: inboundRelationshipMemoryPacket,
      patternSignal: patternSignalMain,
      goalAdjustmentSignal: goalAdjustmentSignalMain,
      ...(commsPreferencesFactsForLane != null
        ? { commsPreferencesFacts: commsPreferencesFactsForLane }
        : {}),
      plannedInterruption: plannedInterruptionActionable
        ? {
            active: true,
            reasonCategory: plannedInterruptionDetection.reasonCategory,
            resumeHint: plannedInterruptionDetection.resumeHint,
          }
        : null,
      proofCalloutHint,
      ...(relationshipExitFactsForLane != null ? { relationshipExitFacts: relationshipExitFactsForLane } : {}),
      ...(identityEditFactsForLane != null ? { identityEditFacts: identityEditFactsForLane } : {}),
      ...(priorMemoryRepeatNoSend != null ? { priorMemoryRepeatNoSend: priorMemoryRepeatNoSend } : {}),
      ...(inboundTurnUnderstandingCtx.reconciled != null
        ? { turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled }
        : {}),
      eventsNewestFirst: recentEvents,
      ...(inboundWinRecognitionBundle?.facts
        ? { winRecognition: inboundWinRecognitionBundle.facts }
        : {}),
    });
    mainInboundMissAdjustmentPolicy = inboundFacts.miss_adjustment_policy ?? null;
    inboundCoachingBriefV1Log = compactCoachingBriefV1ForV3Brain(
      buildCoachingBriefV1FromInboundFacts(inboundFacts)
    );
    let inboundReplyBriefV1: ReturnType<typeof buildInboundReplyBriefV1> | null = null;
    let inboundReplyBriefBuildFailed = false;
    try {
      inboundReplyBriefV1 = buildInboundReplyBriefV1({ facts: inboundFacts });
      inboundReplyBriefV1Log = compactInboundReplyBriefV1ForTelemetry(inboundReplyBriefV1);
    } catch (briefErr) {
      inboundReplyBriefBuildFailed = true;
      console.warn("[sms-inbound-coach] inbound_reply_brief_build_failed", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        message: briefErr instanceof Error ? briefErr.message : String(briefErr),
      });
    }

    const laneTelemetryFactSources = [
      "classifyV2InboundReply",
      "detectSmsRelationshipExitIntent",
      "detectSmsIdentityEditIntent",
      "resolveV2InboundGatedDecision",
      ...(commsPreferencesFactsForLane != null ? (["v2_sms_comms_preferences"] as const) : []),
      ...(proofCalloutHint ? (["buildInboundProofCalloutHint"] as const) : []),
      ...(plannedInterruptionActionable ? (["detectSmsPlannedInterruption"] as const) : []),
      "buildInboundNorthStarContextPacket",
      "buildMinimalInboundTranscriptLines",
      "interpretV2CentralSmsTurn",
      "buildV2ActiveReplyContext",
      "deriveDoNotRepeatHintsFromCoachingMemory",
    ];

    const commsPrefActionLane = commsPrefsTurn?.parse.action ?? "none";
    const meaningShadowRouteEarly = resolveNormalInboundMeaningShadowRoute({
      mainInboundLaneRoutePurpose: relationshipExitLaneActive
        ? "relationship_exit_integrity"
        : identityEditLaneActive
          ? "identity_edit_integrity"
          : undefined,
      gatedMode: gatedDecision.mode,
      plannedInterruptionActive: plannedInterruptionActionable,
      forcedFutureStretchActive: Boolean(forcedCoachSmsForFacts),
      commsPreferenceAction: commsPrefActionLane,
    });
    registerInboundMeaningShadowPending({
      job,
      userId,
      rawBody: userMessage,
      schedule: buildNormalLaneMeaningShadow({
        commitmentId: commitment.id,
        route: meaningShadowRouteEarly,
        classifierEventType: eventType,
        classifierNormalizedHint: normalizedHint,
        gatedMode: gatedDecision.mode,
        openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
        pendingResolutionKind: commitment.pending_resolution_kind,
        lastOutboundPreview: lastOutboundSmsPreview,
        behaviorStatement: commitment.behavior_statement ?? null,
        plannedInterruptionCategory: plannedInterruptionDetection.reasonCategory ?? null,
      }),
      extraFacts: buildEnrichedMeaningShadowFacts({
        routePurpose: mainInboundLaneRoutePurpose ?? null,
        branchName: null,
        openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
        expectedReplySemantics:
          typeof northStarPktForV3.expectedReplySemantics === "string"
            ? northStarPktForV3.expectedReplySemantics
            : null,
        openQuestionPending: Boolean(northStarPktForV3.latestOpenQuestion?.trim()),
        lastOutboundFullBodyPreview:
          northStarPktForV3.latestOutboundBody?.slice(0, 280) ?? lastOutboundSmsPreview,
        recentTranscriptPreview: mainTranscriptLines.slice(-4).join(" | ").slice(0, 280),
        effectiveAskPreview: effectiveBehavior,
        adaptiveProposalPending: adaptiveProposalPending,
        overlayConsentPending: isV2PendingProposalValid(commitment),
        gatedOutcome: gatedDecision.final_event_type ?? eventType,
      }),
    });

    preWriterTelemetryMain = await attemptPreWriterExplicitOutcomePersist({
      branch: "main",
      job,
      userId,
      commitment,
      userMessage,
      eventType,
      normalizedHint,
      gatedDecision,
      recentEvents,
      effectiveBehavior,
      proofMeta: accountabilityProofMoment,
      turnUnderstandingContext: inboundTurnUnderstandingCtx,
    });

    const laneRes = await produceInboundV3RelationshipSms({
      facts: inboundFacts,
      commitmentRow: commitment,
      telemetry_fact_sources: laneTelemetryFactSources,
      proof_persisted_before_writer:
        preWriterTelemetryMain.inbound_truth_persist_succeeded_before_writer === true,
      proof_persisted_event_type:
        preWriterTelemetryMain.inbound_truth_persist_succeeded_before_writer === true &&
        preWriterTelemetryMain.inbound_truth_persist_event_type === "user_yes"
          ? "user_yes"
          : null,
      inboundReplyBriefV1,
      inboundReplyBriefBuildFailed,
    });

    if (laneRes.shouldSend && laneRes.body.trim()) {
      const guardedV3 = applyGoalChangeMachineBodySafety({
        body: laneRes.body,
        authorization: goalChangeConfirmationAuthorization,
      });
      laneRes.body = guardedV3.body;
      if (guardedV3.blocked) {
        laneRes.metadata.goal_change_binding_confirmation_blocked = true;
        laneRes.metadata.goal_change_binding_confirmation_block_reason = guardedV3.reason;
      }
    }

    if (inboundReplyBriefV1) {
      attachInboundReplyBriefTelemetryToLaneMetadata(laneRes.metadata, inboundReplyBriefV1);
    }

    attachInboundNotebookTelemetryToLaneMetadata({
      laneMetadata: laneRes.metadata,
      buildTelemetry: inboundContextPacketThreadTelemetry,
      contextPacketUsed: true,
      contextPacketBuildFailed: inboundContextPacketBuildFailed,
      memoryPacket: inboundRelationshipMemoryPacket,
      transcriptLines: mainTranscriptLines,
      writerInvoked: true,
    });

    if (!laneRes.shouldSend || !laneRes.body.trim()) {
      enrichMeaningInterpreterShadowPending(job.message_sid, {
        deterministicFacts: buildEnrichedMeaningShadowFacts({
          openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
          expectedReplySemantics:
            typeof northStarPktForV3.expectedReplySemantics === "string"
              ? northStarPktForV3.expectedReplySemantics
              : null,
          openQuestionPending: inboundRelationshipMemoryPacket.open_question_pending,
          openQuestionRoutingMiss: Boolean(northStarPktForV3.latestOpenQuestion?.trim()),
          lastOutboundPreview: lastOutboundSmsPreview,
          lastOutboundFullBodyPreview:
            northStarPktForV3.latestOutboundBody?.slice(0, 280) ?? lastOutboundSmsPreview,
          v3NoSendReason: laneRes.noSendReason ?? null,
          routePurpose: mainInboundLaneRoutePurpose ?? "normal_inbound_reply",
        }),
      });
      await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
        lane: laneRes,
        messageSid: job.message_sid,
        preWriterTelemetry: preWriterTelemetryMain,
        persist: {
          branch: "main",
          job,
          userId,
          commitment,
          userMessage,
          eventType,
          normalizedHint,
          gatedDecision,
          recentEvents,
          timezone,
          effectiveBehavior,
          proofMeta: accountabilityProofMoment,
          turnUnderstandingContext: inboundTurnUnderstandingCtx,
        },
        logKey: "inbound_relationship_lane_no_send",
        logContext: {
          message_sid: job.message_sid,
          commitment_id: commitment.id,
          reason: laneRes.noSendReason,
        },
      });
      return;
    }

    inboundRelationshipLane = laneRes;

    const ftForBrain = gatedDecision.final_event_type ?? eventType;
    v3BrainPayload = {
      turnPurpose: mapOutcomeToPurpose(ftForBrain),
      confidence:
        laneRes.voiceConfidence != null && laneRes.voiceConfidence >= 0.72 ? "high" : "medium",
      accountabilityEventCandidate: gatedDecision.should_write_outcome_event ? ftForBrain : null,
      shouldWriteOutcomeEvent: gatedDecision.should_write_outcome_event,
      coachReplyDraft: "",
      proofSignal: northStarPktForV3.proofSignal === true,
      learningSignal: deriveV3LearningSignalsFromContext({
        recentEventsNewestFirst: recentEvents,
        coachingMemory: coachingMemoryRow,
        latestInbound: userMessage,
      }),
      metadata: {
        ...laneRes.metadata,
        inbound_v3_relationship_lane: true,
        v3_lane_turn_purpose: laneRes.turnPurpose,
      },
    };
  }

  const priorDraftFromConversationBrain =
    conversationBrainControlTurn != null &&
    typeof conversationBrainControlTurn.guard.final_sms_draft === "string" &&
    conversationBrainControlTurn.guard.final_sms_draft.trim().length > 0
      ? {
          source: "conversation_brain_v1",
          text: conversationBrainControlTurn.guard.final_sms_draft.trim(),
        }
      : null;

  const memorySignalStored =
    memorySignalsEnabled && memorySignalResult != null
      ? buildStoredMemorySignalPayload({ result: memorySignalResult })
      : null;

  if (memorySignalStored != null) {
    if (memorySignalStored.memory_signal_failed === true) {
      console.warn("[v9-memory-signals] failed", {
        commitment_id: commitment.id,
        reason: memorySignalStored.failure_reason,
      });
    } else if (memorySignalStored.memory_signal_detected === true) {
      console.log("[v9-memory-signals] detected", {
        commitment_id: commitment.id,
        type: memorySignalStored.memory_signal_type,
        confidence: memorySignalStored.memory_signal_confidence,
        requires_confirmation: memorySignalStored.requires_user_confirmation,
        sensitive: memorySignalStored.sensitive,
      });
    }
  }

  const nonOutcomeMemoryModes: V2InboundGatedMode[] = [
    "clarify",
    "repair_reply_only",
    "commitment_change_handoff",
    "soft_opt_out_reply",
    "relationship_exit_integrity",
    "identity_edit_integrity",
  ];
  const shouldPersistNonOutcomeMemoryEvent =
    memorySignalStored != null &&
    memorySignalStored.memory_signal_detected === true &&
    !gatedDecision.should_write_outcome_event &&
    nonOutcomeMemoryModes.includes(gatedDecision.mode);

  let usedLegacyResolveHint = false;

  let resolved;
  let replyBody: string;
  let effectiveInboundReplySource: string;
  let forcedCoachSms: string | null = null;
  let wave11SnippetForPreserve: string | null = null;
  let wave11ConfirmationPayload:
    | {
        memory_confirmation_pending: true;
        pending_memory_kind: Wave11PendingMemoryKind;
        candidate_identity_anchor_text?: string | null;
        candidate_people_summary?: string | null;
        candidate_responsibility?: string | null;
        confirmation_question: string;
        expires_at: string;
        source_message_sid: string;
        status: "awaiting_confirmation";
      }
    | undefined;
  let finalReplyBody: string;

  if (inboundRelationshipLane) {
    const lane = inboundRelationshipLane;
    resolved = {
      replyBody: lane.body,
      meta: {
        reply_source: "v3_inbound_relationship_lane",
        reply_mode: gatedDecision.mode,
        suggested_reply_used: false,
        suggested_reply_rejected_reason: null,
        final_event_type: gatedDecision.final_event_type ?? eventType,
        gated_mode: gatedDecision.mode,
      },
      aiTry: lane.openAiOk
        ? {
            ok: true as const,
            message: lane.body,
            confidence: lane.voiceConfidence,
            fallbackUsed: false as const,
          }
        : {
            ok: false as const,
            fallbackUsed: true as const,
            reason: "inbound_v3_lane",
          },
      replyTemplateId: undefined,
    };
    forcedCoachSms = null;
    replyBody = lane.body;
    effectiveInboundReplySource = "v3_inbound_relationship_lane";
    finalReplyBody = replyBody;
  } else {
    /**
     * DOCUMENTED EXCEPTION — Phase 3G-1: legacy inbound composer is allowed only for
     * `isInboundTransactionalException` (compliance / STOP / HELP style turns).
     * Active-commitment coaching must use `produceInboundV3RelationshipSms` above.
     */
    if (!isInboundTransactionalException) {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: JSON.stringify({
          tag: "inbound_active_coaching_legacy_else_invariant",
          detail:
            "non_transactional_inbound_reached_legacy_else_without_inboundRelationshipLane; expected main inbound V3 relationship lane",
          commitment_id: commitment.id,
          gated_mode: gatedDecision.mode,
          heuristic_commitment_change_intent: isLikelyCommitmentChangeIntentTurn(userMessage),
        }).slice(0, 1900),
        nextRetry: farFutureIso(),
      });
      console.error("[sms-inbound-coach] inbound_active_coaching_legacy_else_invariant", {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        gated_mode: gatedDecision.mode,
      });
      return;
    }

  if (v3DraftAttempt == null && normalCoachingV3Eligible) {
    const legacyResolved = await resolveV2InboundCoachReplyBody({
      gatedEnabled,
      gatedDecision,
      interpretation: shadowInterpretationRaw,
      deterministicEventType: eventType,
      userMessage,
      preferredName,
      messageSid: job.message_sid,
      effectiveAsk: effectiveBehavior,
      behaviorStatement: commitment.behavior_statement,
      trySuggestedWhenAgrees: needInterpretation && !gatedEnabled,
      commitmentChangeWave4Body: undefined,
      buildOutcomeAi: async () => {
        const finalEventType = gatedDecision.final_event_type ?? eventType;
        const serverStrategy = strategyForInboundEventType(finalEventType);
        return tryGenerateV2InboundMessage({
          commitment,
          eventType: finalEventType,
          serverStrategy,
          userMessage,
          normalizedHint,
          eventsNewestFirst: recentEvents,
          coachingMemory: coachingMemoryRow,
          preferredName,
          lifeDesires: null,
          peopleSummary,
          responsibility,
          identityAnchorText,
          identityRefreshDue,
          identityReferenceAllowed,
          afterSilence,
          lastOutboundNextMove,
          ...(brokePause ? { brokePause: true } : {}),
          ...(afterSilence
            ? {
                unansweredChecks: silenceCtx.unanswered_checks,
                daysIdle: silenceCtx.days_since_last_user_outcome,
              }
            : {}),
          recentSmsContextBlock: smsConvPackBlock,
          proofMomentForPrompt: proofPromptHint,
        });
      },
      buildTemplate: (finalType) =>
        buildV2InboundReplySms({
          behaviorStatement: effectiveBehavior,
          messageSid: job.message_sid,
          eventType: finalType,
          preferredName,
        }),
    });
    try {
      const linesLegacy = buildMinimalInboundTranscriptLines(
        convPackFull,
        userMessage,
        lastOutboundSmsPreview
      );
      const rec = await recoverV3InboundCoachDraftFromArgs({
        userMessage,
        messageSid: job.message_sid,
        commitment,
        effectiveAsk: effectiveBehavior,
        timezone,
        northStarPacket: northStarPktForV3,
        convPackRecentLines: linesLegacy,
        expectedReplySemantics: northStarPktForV3.expectedReplySemantics as ExpectedReplySemanticsV3,
        latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
        todayCompleted: priorYesForV3,
        coachingMemory: coachingMemoryRow,
        recentEvents,
        gatedDecision,
        deterministicEventType: eventType,
        priorDraftHint: { source: "legacy_resolve_hint", text: legacyResolved.replyBody },
      });
      v3DraftAttempt = rec;
      v3BrainPayload = rec.brain;
      usedLegacyResolveHint = true;
    } catch (eL) {
      console.error("[v3-sms-brain] legacy_hint_recovery_failed", {
        commitment_id: commitment.id,
        message: eL instanceof Error ? eL.message : String(eL),
      });
    }
  }

  if (v3DraftAttempt == null && normalCoachingV3Eligible) {
    try {
      const linesBare = buildMinimalInboundTranscriptLines(
        convPackFull,
        userMessage,
        lastOutboundSmsPreview
      );
      const bare = await recoverV3InboundCoachDraftFromArgs({
        userMessage,
        messageSid: job.message_sid,
        commitment,
        effectiveAsk: effectiveBehavior,
        timezone,
        northStarPacket: northStarPktForV3,
        convPackRecentLines: linesBare,
        expectedReplySemantics: northStarPktForV3.expectedReplySemantics as ExpectedReplySemanticsV3,
        latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
        todayCompleted: priorYesForV3,
        coachingMemory: coachingMemoryRow,
        recentEvents,
        gatedDecision,
        deterministicEventType: eventType,
        priorDraftHint: undefined,
      });
      v3DraftAttempt = bare;
      v3BrainPayload = bare.brain;
    } catch (eBare) {
      console.error("[v3-sms-brain] bare_deterministic_recovery_failed", {
        commitment_id: commitment.id,
        message: eBare instanceof Error ? eBare.message : String(eBare),
      });
    }
  }

  if (v3DraftAttempt == null && normalCoachingV3Eligible) {
    const linesGuaranteed = buildMinimalInboundTranscriptLines(
      convPackFull,
      userMessage,
      lastOutboundSmsPreview
    );
    const syn = guaranteeV3InboundCoachDraft({
      userMessage,
      messageSid: job.message_sid,
      commitment,
      effectiveAsk: effectiveBehavior,
      timezone,
      northStarPacket: northStarPktForV3,
      convPackRecentLines: linesGuaranteed,
      expectedReplySemantics: northStarPktForV3.expectedReplySemantics as ExpectedReplySemanticsV3,
      latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
      todayCompleted: priorYesForV3,
      coachingMemory: coachingMemoryRow,
      recentEvents,
      gatedDecision,
      deterministicEventType: eventType,
      priorDraftHint: undefined,
    });
    v3DraftAttempt = syn;
    v3BrainPayload = syn.brain;
  }

  const hadPriorHintForSource = Boolean(priorDraftFromConversationBrain || usedLegacyResolveHint);

  // 5) Final SMS body — legacy banks only when not normal coaching (compliance / pure transactional slices).
  const trySuggestedWhenAgrees = needInterpretation && !gatedEnabled;
  resolved =
    v3DraftAttempt != null
      ? {
          replyBody: v3DraftAttempt.draft,
          meta: {
            reply_source: inferV3InboundReplySource(
              v3DraftAttempt.brain,
              v3DraftAttempt.openAiOk,
              hadPriorHintForSource
            ),
            reply_mode: gatedDecision.mode,
            suggested_reply_used: false,
            suggested_reply_rejected_reason: null,
            final_event_type: gatedDecision.final_event_type ?? eventType,
            gated_mode: gatedDecision.mode,
          },
          aiTry: v3DraftAttempt.openAiOk
            ? {
                ok: true as const,
                message: v3DraftAttempt.draft,
                confidence: null,
                fallbackUsed: false as const,
              }
            : {
                ok: false as const,
                fallbackUsed: true as const,
                reason: "v3_brain_fallback",
              },
          replyTemplateId: undefined,
        }
      : await resolveV2InboundCoachReplyBody({
          gatedEnabled,
          gatedDecision,
          interpretation: shadowInterpretationRaw,
          deterministicEventType: eventType,
          userMessage,
          preferredName,
          messageSid: job.message_sid,
          effectiveAsk: effectiveBehavior,
          behaviorStatement: commitment.behavior_statement,
          trySuggestedWhenAgrees,
          commitmentChangeWave4Body: undefined,
          buildOutcomeAi: async () => {
            const finalEventType = gatedDecision.final_event_type ?? eventType;
            const serverStrategy = strategyForInboundEventType(finalEventType);
            return tryGenerateV2InboundMessage({
              commitment,
              eventType: finalEventType,
              serverStrategy,
              userMessage,
              normalizedHint,
              eventsNewestFirst: recentEvents,
              coachingMemory: coachingMemoryRow,
              preferredName,
              lifeDesires: null,
              peopleSummary,
              responsibility,
              identityAnchorText,
              identityRefreshDue,
              identityReferenceAllowed,
              afterSilence,
              lastOutboundNextMove,
              ...(brokePause ? { brokePause: true } : {}),
              ...(afterSilence
                ? {
                    unansweredChecks: silenceCtx.unanswered_checks,
                    daysIdle: silenceCtx.days_since_last_user_outcome,
                  }
                : {}),
              recentSmsContextBlock: smsConvPackBlock,
              proofMomentForPrompt: proofPromptHint,
            });
          },
          buildTemplate: (finalType) =>
            buildV2InboundReplySms({
              behaviorStatement: effectiveBehavior,
              messageSid: job.message_sid,
              eventType: finalType,
              preferredName,
            }),
        });

  forcedCoachSms =
    conversationBrainControlTurn == null
      ? tryBuildForcedInboundCoachSms({
          userMessage,
          gatedDecision,
          lastOutboundSmsPreview,
          eventsNewestFirst: recentEvents,
          effectiveAskFloor: effectiveBehavior,
          messageSid: job.message_sid,
        })
      : null;

  if (forcedCoachSms) {
    console.info("[v2-inbound-coach] forced_future_stretch_coach_sms", {
      commitment_id: commitment.id,
      message_sid: job.message_sid,
      decision_reason: gatedDecision.decision_reason,
    });
  }

  replyBody = forcedCoachSms ?? resolved.replyBody;
  effectiveInboundReplySource = resolved.meta.reply_source;

  if (forcedCoachSms && normalCoachingV3Eligible) {
    const linesForcedStretch = buildMinimalInboundTranscriptLines(
      convPackFull,
      userMessage,
      lastOutboundSmsPreview
    );
    try {
      const fr = await produceV3InboundCoachDraft({
        userMessage,
        messageSid: job.message_sid,
        commitment,
        effectiveAsk: effectiveBehavior,
        timezone,
        northStarPacket: northStarPktForV3,
        convPackRecentLines: linesForcedStretch,
        expectedReplySemantics: northStarPktForV3.expectedReplySemantics as ExpectedReplySemanticsV3,
        latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
        todayCompleted: priorYesForV3,
        coachingMemory: coachingMemoryRow,
        recentEvents,
        gatedDecision,
        deterministicEventType: eventType,
        priorDraftHint: { source: "forced_future_stretch_intent", text: forcedCoachSms },
      });
      replyBody = fr.draft;
      effectiveInboundReplySource = inferV3InboundReplySource(fr.brain, fr.openAiOk, true);
    } catch (e) {
      console.warn("[v3-sms-brain] forced_stretch_refine_failed", {
        commitment_id: commitment.id,
        message: e instanceof Error ? e.message : String(e),
      });
      try {
        const fr = await recoverV3InboundCoachDraftFromArgs({
          userMessage,
          messageSid: job.message_sid,
          commitment,
          effectiveAsk: effectiveBehavior,
          timezone,
          northStarPacket: northStarPktForV3,
          convPackRecentLines: linesForcedStretch,
          expectedReplySemantics: northStarPktForV3.expectedReplySemantics as ExpectedReplySemanticsV3,
          latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
          todayCompleted: priorYesForV3,
          coachingMemory: coachingMemoryRow,
          recentEvents,
          gatedDecision,
          deterministicEventType: eventType,
          priorDraftHint: { source: "forced_future_stretch_intent", text: forcedCoachSms },
        });
        replyBody = fr.draft;
        effectiveInboundReplySource = inferV3InboundReplySource(fr.brain, fr.openAiOk, true);
      } catch (e2) {
        console.warn("[v3-sms-brain] forced_stretch_recover_failed", {
          commitment_id: commitment.id,
          message: e2 instanceof Error ? e2.message : String(e2),
        });
      }
    }
  }

  if (
    isV2HumanSmsPhase2NormalInboundEnabled() &&
    !normalCoachingV3Eligible &&
    !isV3OwnedInboundReplySource(effectiveInboundReplySource) &&
    conversationBrainControlTurn == null &&
    v3DraftAttempt == null
  ) {
    warnIfPhase2BrainWithoutValidatorEnforce();
    const unknownOutcome = shouldSkipPhase2BrainForUnknownOutcomeEvent({
      gatedDecision,
      deterministicEventType: eventType,
    });
    if (unknownOutcome.skip) {
      console.info("[human_visible_sms_pipeline]", {
        event: "human_visible_sms_pipeline",
        path: "normal_inbound",
        brain_skipped_reason: "unknown_outcome_event_type",
        outcome_type_key_hash: unknownOutcome.outcomeTypeKeyHash,
        phase2_flag: true,
      });
    } else {
      const brainCase = deriveNormalInboundBrainCase({
        gatedDecision,
        deterministicEventType: eventType,
        replyMode: resolved.meta.reply_mode ?? gatedDecision.mode,
      });
      const outcomeKeyForLog = `${gatedDecision.mode}:${String(resolved.meta.final_event_type ?? "none")}:${resolved.meta.reply_mode ?? gatedDecision.mode}`;
      const serverStrategyForBrain =
        resolved.meta.final_event_type != null
          ? strategyForInboundEventType(resolved.meta.final_event_type)
          : "non_outcome";

      const finalized = await finalizeNormalInboundHumanSms({
        machineDraft: replyBody,
        brainCase,
        outcomeKeyForLog,
        userInboundRaw: userMessage,
        skipBrainRewrite: forcedCoachSms != null,
        brainContext: {
          normalInbound: {
            userReplyPreview: userMessage.slice(0, 280),
            effectiveAskPreview: effectiveBehavior.slice(0, 200),
            behaviorStatementPreview: commitment.behavior_statement?.trim().slice(0, 200) ?? null,
            finalEventType: resolved.meta.final_event_type,
            serverStrategy: serverStrategyForBrain,
            gatedMode: gatedDecision.mode,
            replySource: resolved.meta.reply_source,
            replyMode: resolved.meta.reply_mode ?? gatedDecision.mode,
            latestBlockerPreview,
            recentSmsContextPreview: smsConvPackBlock?.slice(0, 1200) ?? null,
            coachingMemoryPreview: formatCoachingMemoryPromptBlock(coachingMemoryRow).slice(0, 1200),
            identityAnchorPreview:
              identityReferenceAllowed && identityAnchorText
                ? identityAnchorText.slice(0, 160)
                : null,
          },
        },
      });
      replyBody = finalized.message;
    }
  }

  replyBody = appendCommitmentChangeNoteIfNeeded(replyBody, gatedDecision);

  finalReplyBody = replyBody;
  wave11SnippetForPreserve = null;
  wave11ConfirmationPayload = undefined;

  const parsedMem = memorySignalResult?.ok === true ? memorySignalResult.data : null;

  if (shouldPersistNonOutcomeMemoryEvent && parsedMem != null && memorySignalStored != null) {
    const identityCand = parsedMem.candidate_profile_updates.identity_anchor_text;
    const idVal = identityCand != null ? validateOnboardingIdentityAnchorInput(identityCand) : null;
    const identityOk = idVal?.ok === true;
    const identityNormalized = idVal?.ok === true ? idVal.normalized : null;

    const relPeople = conservativeRelationshipCandidate(parsedMem.candidate_profile_updates.people_summary);
    const relResp = conservativeRelationshipCandidate(parsedMem.candidate_profile_updates.responsibility);
    const relationshipOk = Boolean(relPeople || relResp);

    const signalType =
      typeof memorySignalStored.memory_signal_type === "string" ? memorySignalStored.memory_signal_type : "none";
    const conf =
      typeof memorySignalStored.memory_signal_confidence === "number"
        ? memorySignalStored.memory_signal_confidence
        : 0;

    const pendingKind: Wave11PendingMemoryKind | null =
      signalType === "identity_shift"
        ? "identity_anchor_update"
        : signalType === "relationship_context_changed"
          ? "relationship_context_update"
          : null;

    const qtext =
      pendingKind != null
        ? buildWave11MemoryConfirmationQuestion({
            pendingKind,
            confirmationQuestionPreview: parsedMem.confirmation_question,
            sensitive: parsedMem.sensitive,
            shouldNotQuoteDirectly: parsedMem.should_not_quote_directly,
            candidateIdentityAnchor: identityCand,
          })
        : null;

    const offer =
      qtext != null &&
      pendingKind != null &&
      wave11ShouldOfferConfirmationOffer({
        memoryDetected: memorySignalStored.memory_signal_detected === true,
        requiresConfirmation: memorySignalStored.requires_user_confirmation === true,
        confidence: conf,
        signalType,
        shouldWriteOutcome: gatedDecision.should_write_outcome_event,
        gatedMode: gatedDecision.mode,
        identityCandidateOk: pendingKind === "identity_anchor_update" ? identityOk : false,
        relationshipCandidateOk: pendingKind === "relationship_context_update" ? relationshipOk : false,
        hasAwaitingPending: pendingAwaitingMemoryConfirmation != null,
      });

    if (offer) {
      const appended = wave11AppendConfirmationIfFits(replyBody, qtext);
      if (appended) {
        finalReplyBody = appended;
        wave11SnippetForPreserve = qtext;
        wave11ConfirmationPayload = {
          memory_confirmation_pending: true,
          pending_memory_kind: pendingKind,
          candidate_identity_anchor_text:
            pendingKind === "identity_anchor_update" ? identityNormalized : null,
          candidate_people_summary: pendingKind === "relationship_context_update" ? relPeople : null,
          candidate_responsibility: pendingKind === "relationship_context_update" ? relResp : null,
          confirmation_question: qtext,
          expires_at: new Date(Date.now() + WAVE11_MEMORY_CONFIRMATION_TTL_MS).toISOString(),
          source_message_sid: job.message_sid,
          status: "awaiting_confirmation",
        };
      }
    }
  }

  if (
    shouldRunPhase5aInboundStitchedFinalBrain() &&
    !normalCoachingV3Eligible &&
    !isV3OwnedInboundReplySource(effectiveInboundReplySource) &&
    conversationBrainControlTurn == null &&
    v3DraftAttempt == null
  ) {
    const preservationSnippets: string[] = [];
    if (gatedDecision.supplement_commitment_change_guidance) {
      preservationSnippets.push(COMMITMENT_APPEND_FOR_SCORED);
    }
    if (wave11SnippetForPreserve?.trim()) {
      preservationSnippets.push(wave11SnippetForPreserve.trim());
    }
    const stitchedFin = await finalizePhase5aInboundStitchedFinalHumanSms({
      machineDraft: finalReplyBody,
      preservationSnippets,
      appendSegments: {
        wave11: wave11SnippetForPreserve != null,
        victory: false,
        commitment_note: Boolean(gatedDecision.supplement_commitment_change_guidance),
      },
      allowVictoryRoomPhrase: false,
      maxChars: 320,
    });
    finalReplyBody = stitchedFin.message;
  }

  }

  if (v3BrainPayload?.learningSignal && normalCoachingV3Eligible) {
    const nbExtra = buildV1ExtraNotebookAppend({
      learning: v3BrainPayload.learningSignal,
      outcomeHint:
        gatedDecision.final_event_type === "user_yes"
          ? "user_yes"
          : gatedDecision.final_event_type === "user_no"
            ? "user_no"
            : gatedDecision.final_event_type === "user_partial"
              ? "user_partial"
              : null,
      inboundRaw: userMessage,
    });
    if (nbExtra?.trim()) {
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "v3_v1_learning_signals",
        v3LearningNotebookAppend: nbExtra,
      });
    }
  }

  const northStarInboundContextPacket = buildInboundNorthStarContextPacket({
    commitmentId: commitment.id,
    behaviorStatement: commitment.behavior_statement ?? "",
    effectiveAskText: effectiveBehavior,
    timezone,
    userMessage,
    lastOutboundSmsPreview,
    checkPayload: (checkPayload ?? {}) as Record<string, unknown>,
    recentEvents,
    convPack: convPackFull,
    coachingMemory: coachingMemoryRow,
    finalEventType: resolved.meta.final_event_type ?? null,
    lifeDesires: null,
    peopleSummary,
    identityAnchorText,
    latestBlockerPreview,
    proofDisplayedOrMoment: Boolean(accountabilityProofMoment),
    inboundMeaning: inboundTurnUnderstandingCtx.inboundMeaningForPersist,
    latestOpenQuestionForContext:
      inboundRelationshipMemoryPacket.latest_open_question ??
      northStarPktForV3.latestOpenQuestion ??
      null,
    expectedAnswerTypeForContext:
      inboundRelationshipMemoryPacket.open_question_expected_answer_type,
    expectedReplySemanticsForContext:
      typeof northStarPktForV3.expectedReplySemantics === "string"
        ? northStarPktForV3.expectedReplySemantics
        : null,
    openQuestionPendingForContext: inboundRelationshipMemoryPacket.open_question_pending === true,
    willPersistUserYes:
      inboundTurnUnderstandingCtx.inboundMeaningForPersist?.persistence_decision ===
      "write_user_yes_today",
  });

  const northStarInboundPack = await finalizeNorthStarInboundCoachReplyAsync({
    proposedBody: finalReplyBody,
    ctx: {
      userMessage,
      lastOutboundSmsPreview,
      effectiveBehavior,
      behaviorStatement: commitment.behavior_statement,
      finalEventType: resolved.meta.final_event_type ?? null,
      replySource: effectiveInboundReplySource,
      contextPacket: northStarInboundContextPacket,
    },
  });
  finalReplyBody = northStarInboundPack.visibleBody;
  const postNorthStarBodyPreview = capInboundStageBodyPreview(finalReplyBody);

  const finalVoiceGate = await applyFinalVoiceOwnershipGate({
    proposedBody: finalReplyBody,
    replySource: effectiveInboundReplySource ?? resolved.meta.reply_source,
    channel: "inbound_coach_reply",
    activeCommitmentId: commitment.id,
    effectiveAsk: effectiveBehavior,
    behaviorStatement: commitment.behavior_statement,
    latestInboundRaw: userMessage,
    latestOutboundBody: lastOutboundSmsPreview,
    latestOpenQuestion: northStarInboundContextPacket.latestOpenQuestion ?? null,
    contextPacket: northStarInboundContextPacket,
    todayCompleted: northStarInboundContextPacket.todayCompleted ?? null,
    finalEventType: resolved.meta.final_event_type ?? null,
    v3BrainMetadata: v3BrainPayload?.metadata ?? null,
    northStarMeta: northStarInboundPack.meta,
    normalCoaching: true,
  });
  finalReplyBody = finalVoiceGate.body;
  const postFvgBodyPreview = capInboundStageBodyPreview(finalReplyBody);

  const outcomeClaimEvidenceMain = buildInboundOutcomeClaimEvidence({
    userMessage,
    commitment,
    effectiveBehavior,
    recentEvents,
    memoryPacket: inboundRelationshipMemoryPacket,
    lastOutboundSmsPreview,
    latestOpenQuestion: northStarInboundContextPacket.latestOpenQuestion ?? null,
    expectedReplySemantics:
      typeof northStarPktForV3.expectedReplySemantics === "string"
        ? northStarPktForV3.expectedReplySemantics
        : null,
    inboundTurnUnderstandingCtx,
    willPersistOutcomeThisTurn:
      inboundTurnUnderstandingCtx.inboundMeaningForPersist?.persistence_decision ===
        "write_user_yes_today" ||
      inboundTurnUnderstandingCtx.inboundMeaningForPersist?.persistence_decision ===
        "write_user_no" ||
      inboundTurnUnderstandingCtx.inboundMeaningForPersist?.persistence_decision ===
        "write_user_partial",
    missAdjustmentPolicy: mainInboundMissAdjustmentPolicy,
    finalEventType: resolved.meta.final_event_type ?? eventType,
  });
  const finalBodyBeforeIntegrityPreview = capInboundStageBodyPreview(finalReplyBody);
  const finalGuardsMain = await applyUnifiedSmsFinalProductLawGuard({
    mode: "normal_coaching_full",
    surface: "inbound",
    preGuardBodyPreview: finalReplyBody,
    normalCoachingFull: {
      body: finalReplyBody,
      turnUnderstandingContext: inboundTurnUnderstandingCtx,
      latestOpenQuestion: northStarInboundContextPacket.latestOpenQuestion ?? null,
      lastCoachOutbound: lastOutboundSmsPreview,
      evidence: outcomeClaimEvidenceMain,
      stage: "post_final_voice_gate",
    },
  });
  if (!finalGuardsMain.shouldSend) {
    const guardMeta = {
      ...finalGuardsMain.tuGuard.metadata,
      ...(finalGuardsMain.truthGuard?.metadata ?? {}),
      ...compactUnifiedFinalGuardForTelemetry(finalGuardsMain),
    };
    const { telemetry: persistTelemetryMain } = await persistExplicitOutcomeBeforeReplyNoSend({
      branch: "main",
      job,
      userId,
      commitment,
      userMessage,
      eventType,
      normalizedHint,
      gatedDecision,
      recentEvents,
      effectiveBehavior,
      proofMeta: accountabilityProofMoment,
      turnUnderstandingContext: inboundTurnUnderstandingCtx,
      payloadJson: {
        final_body_guard_no_send: true,
        ...guardMeta,
      },
    });
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: formatInboundV3LaneNoSendLastError(
        {
          shouldSend: false,
          body: "",
          noSendReason: finalGuardsMain.noSendReason,
          replySource: "v3_inbound_relationship_lane",
          turnPurpose: "no_send",
          voiceConfidence: 0,
          usedFacts: [],
          safetyNotes: [
            "turn_understanding_final_body_guard",
            ...(finalGuardsMain.truthGuard ? ["unsupported_accountability_claim_guard"] : []),
          ],
          metadata: {
            ...guardMeta,
            ...persistTelemetryMain,
          },
          openAiOk: true,
        },
        {
          route_purpose: inboundThreadRoutePurpose,
          branch_name: isLikelyCommitmentChangeIntentTurn(userMessage)
            ? "commitment_change_context_heuristic"
            : null,
        }
      ),
      nextRetry: farFutureIso(),
    });
    console.warn("[sms-inbound-coach] main_inbound_final_body_guard_blocked", {
      message_sid: job.message_sid,
      metadata: guardMeta,
    });
    return;
  }
  finalReplyBody = finalGuardsMain.body;
  if (identityEditLaneActive || relationshipExitSuppressesOrdinaryCoaching) {
    const pauseNotice = await exceptionalPauseConfirmationForJob(job.message_sid);
    if (pauseNotice && !finalReplyBody.includes(pauseNotice)) {
      finalReplyBody = `${finalReplyBody.trim()}\n\n${pauseNotice}`.trim();
    }
  }
  const finalBodyAfterIntegrityPreview = capInboundStageBodyPreview(finalReplyBody);

  const aiTry = resolved.aiTry;
  const replyTemplateId = resolved.replyTemplateId;
  const replyResolutionMeta = resolved.meta;

  const inboundAiModelUsed =
    conversationBrainControlTurn != null && v3DraftAttempt == null
      ? conversationBrainControlTurn.model
      : V2_INBOUND_AI_MODEL;
  const inboundAiPromptVersionUsed =
    conversationBrainControlTurn != null && v3DraftAttempt == null
      ? V2_SMS_CONVERSATION_BRAIN_PROMPT_VERSION
      : V2_INBOUND_AI_PROMPT_VERSION;

  const conversationBrainSpineMeta =
    conversationBrainControlTurn != null
      ? {
          enabled: true as const,
          model: conversationBrainControlTurn.model,
          guardrail_status: conversationBrainControlTurn.guard.status,
          guardrail_reason: conversationBrainControlTurn.guard.guardrail_reason,
          turn_kind: conversationBrainControlTurn.proposal.turn_kind,
          outcome_confidence: conversationBrainControlTurn.proposal.outcome_confidence,
          reply_strategy: conversationBrainControlTurn.proposal.reply_strategy,
          needs_clarification: conversationBrainControlTurn.proposal.needs_clarification,
          repeated_clarification_risk: conversationBrainControlTurn.proposal.repeated_clarification_risk,
          short_reason_for_logs: conversationBrainControlTurn.proposal.short_reason_for_logs,
        }
      : null;

  const repairPayload =
    gatedDecision.should_write_outcome_event &&
    gatedDecision.reply_style === "repair" &&
    gatedDecision.mode === "use_ai_outcome"
      ? {
          source: "ai_gated_repair_v1",
          ai_repair_of:
            shadowInterpretationRaw?.ok === true ? shadowInterpretationRaw.data.repair_of : null,
          note: gatedDecision.repair_note ?? null,
        }
      : null;

  const gatedPayloadRecord = buildAiGatedDecisionPayload({
    enabled: gatedEnabled,
    decision: gatedDecision,
    deterministicEventType: eventType,
    deterministicNormalizedHint: normalizedHint ?? null,
    repairContext: repairPayload,
  });

  const replyResolutionPayload = {
    reply_source: replyResolutionMeta.reply_source,
    reply_mode: replyResolutionMeta.reply_mode,
    suggested_reply_used: replyResolutionMeta.suggested_reply_used,
    suggested_reply_rejected_reason: replyResolutionMeta.suggested_reply_rejected_reason,
    final_event_type: replyResolutionMeta.final_event_type,
    gated_mode: replyResolutionMeta.gated_mode,
  };

  const northStarGateTelemetry: Record<string, unknown> = {
    original_body: northStarInboundPack.meta.originalBody,
    final_body: northStarInboundPack.visibleBody,
    north_star_gate_source: northStarInboundPack.meta.source,
    north_star_gate_reasons: northStarInboundPack.meta.blockedReasons,
    ...pickNorthStarWriterAttributionFields(northStarInboundPack.meta),
    ...(northStarInboundPack.meta.north_star_structural_replacement
      ? { north_star_structural_replacement: true }
      : {}),
    ...(northStarInboundPack.meta.repeated_question_guard_fired
      ? {
          repeated_question_guard_fired: northStarInboundPack.meta.repeated_question_guard_fired,
          repeated_question_original: northStarInboundPack.meta.repeated_question_original,
          repeated_question_replacement: northStarInboundPack.meta.repeated_question_replacement,
        }
      : {}),
    final_voice_gate: finalVoiceGate.metadata,
  };

  const inboundPacketObservability =
    v3BrainPayload?.metadata != null && typeof v3BrainPayload.metadata === "object"
      ? relationshipObservabilityFromLaneMetadata(v3BrainPayload.metadata)
      : inboundRelationshipLane?.metadata != null
        ? relationshipObservabilityFromLaneMetadata(inboundRelationshipLane.metadata)
        : {};

  const v3BrainEventMeta =
    v3BrainPayload != null
      ? {
          ...buildV3BrainMetadata({
            brain: v3BrainPayload,
            latestOpenQuestion: northStarPktForV3.latestOpenQuestion ?? null,
            expectedSemantics:
              typeof northStarPktForV3.expectedReplySemantics === "string"
                ? northStarPktForV3.expectedReplySemantics
                : null,
            coachReplySource:
              effectiveInboundReplySource ?? replyResolutionMeta.reply_source ?? "v3_sms_brain",
            northStarGate: northStarGateTelemetry,
            priorDraftSource: priorDraftFromConversationBrain?.source ?? null,
          }),
          ...(Object.keys(inboundPacketObservability).length > 0
            ? { relationship_packet_observability: inboundPacketObservability }
            : {}),
          ...(inboundCoachingBriefV1Log != null
            ? { coaching_brief_v1: inboundCoachingBriefV1Log }
            : {}),
          ...(inboundReplyBriefV1Log != null
            ? { inbound_reply_brief_v1: inboundReplyBriefV1Log }
            : {}),
        }
      : null;

  const aiPayload =
    gatedDecision.should_write_outcome_event && gatedDecision.final_event_type
      ? {
          ...buildUserReplyAiPayload({
            model: inboundAiModelUsed,
            promptVersion: inboundAiPromptVersionUsed,
            serverStrategy: strategyForInboundEventType(gatedDecision.final_event_type),
            message: finalReplyBody,
            confidence: aiTry.ok ? aiTry.confidence : null,
            fallbackUsed: !aiTry.ok,
            fallbackReason: !aiTry.ok ? aiTry.reason : null,
            smsContextPackMeta: smsConvPackMeta ?? undefined,
          }),
          reply_resolution: replyResolutionPayload,
          north_star_gate: northStarGateTelemetry,
          final_voice_gate: finalVoiceGate.metadata,
          ...(Object.keys(inboundPacketObservability).length > 0
            ? { relationship_packet_observability: inboundPacketObservability }
            : {}),
        }
      : {
          model: inboundAiModelUsed,
          prompt_version: inboundAiPromptVersionUsed,
          server_strategy: "gated_non_outcome",
          message: finalReplyBody,
          confidence: null,
          fallback_used: true,
          fallback_reason: gatedDecision.mode,
          reply_resolution: replyResolutionPayload,
          north_star_gate: northStarGateTelemetry,
          final_voice_gate: finalVoiceGate.metadata,
          ...(Object.keys(inboundPacketObservability).length > 0
            ? { relationship_packet_observability: inboundPacketObservability }
            : {}),
        };

  // Wave 9.2: sms_memory_signal rows require migration 20260430120000; insert is additive / non-blocking.
  if (shouldPersistNonOutcomeMemoryEvent && memorySignalStored != null) {
    await insertV2SmsMemorySignalEvent({
      commitmentId: commitment.id,
      clerkUserId: userId,
      messageSid: job.message_sid,
      messagePreview: userMessage,
      gatedMode: gatedDecision.mode,
      memorySignal: memorySignalStored,
      ...(wave11ConfirmationPayload != null
        ? { wave11ConfirmationPending: wave11ConfirmationPayload }
        : {}),
    });
  }

  // 6) Accountability event spine — persist before send when appropriate.
  const spinePayloadExtras: Record<string, unknown> = {
    ...(!aiTry.ok && replyTemplateId != null ? { reply_template_id: replyTemplateId } : {}),
    ...(afterSilence
      ? {
          reentry_context: {
            after_silence: true,
            unanswered_checks: silenceCtx.unanswered_checks,
            days_idle: silenceCtx.days_since_last_user_outcome,
          },
        }
      : {}),
    ...(shadowInterpretationStored != null ? { shadow_interpretation: shadowInterpretationStored } : {}),
    ...(gatedPayloadRecord != null ? { ai_gated_decision: gatedPayloadRecord } : {}),
    ...(repairPayload != null ? { repair_context: repairPayload } : {}),
    ...(memorySignalStored != null ? { memory_signal: memorySignalStored } : {}),
    ...(centralSmsTurnShadowStored != null ? { central_sms_turn_shadow: centralSmsTurnShadowStored } : {}),
    ...(v3BrainEventMeta != null ? { v3_brain: v3BrainEventMeta } : {}),
    ai: aiPayload,
    ...(conversationBrainSpineMeta != null ? { conversation_brain_v1: conversationBrainSpineMeta } : {}),
  };

  const persistResult = await tryPersistInboundAccountabilityOutcomeBeforeSend({
    branch: "main",
    job,
    userId,
    commitment,
    userMessage,
    eventType,
    normalizedHint,
    gatedDecision,
    recentEvents,
    timezone,
    effectiveBehavior,
    proofMeta: accountabilityProofMoment,
    payloadJson: {
      ...spinePayloadExtras,
      ...finalGuardsMain.tuGuard.metadata,
      ...(finalGuardsMain.truthGuard?.metadata ?? {}),
    },
    throwOnPersistError: gatedDecision.should_write_outcome_event,
    turnUnderstandingContext: inboundTurnUnderstandingCtx,
  });

  // Win persistence after accountability spine; before send. Failure does not silence the reply.
  // Confirmed user_yes ensures an accountability Win; goal recognition is merged/suppressed.
  await maybePersistInboundWinRecognitionBundle({
    bundle: inboundWinRecognitionBundle,
    clerkUserId: userId,
    messageSid: job.message_sid,
    activeCommitmentId: commitment.id,
    fallbackOccurredAtIso: job.created_at ?? null,
    branch: "main",
    confirmedUserYes: confirmedUserYesWinContextFromPersistResult({
      persistStatus: persistResult.status,
      eventType:
        persistResult.status === "inserted" || persistResult.status === "duplicate"
          ? persistResult.eventType
          : null,
      eventId: persistResult.status === "inserted" ? persistResult.eventId : null,
      commitmentId: commitment.id,
      effectiveAsk: effectiveBehavior,
      behaviorStatement: commitment.behavior_statement,
      inboundMessage: userMessage,
    }),
  });

  const spineInsertSucceeded = persistResult.status === "inserted";
  const resolvedSpineEventType =
    persistResult.status === "inserted" || persistResult.status === "duplicate"
      ? persistResult.eventType
      : (gatedDecision.final_event_type ?? eventType);

  if (spineInsertSucceeded) {
    maybeLogCentralBrainDisagreement({
      commitmentId: commitment.id,
      stored: centralSmsTurnShadowStored ?? undefined,
      spineEventType: resolvedSpineEventType,
      shouldWriteOutcome: gatedDecision.should_write_outcome_event,
    });
  }

  if (spineInsertSucceeded && proofCalloutHint?.eligible) {
    const idempotencyKey = v2UserReplyIdempotencyKey(
      resolvedSpineEventType as V2AccountabilityOutcome,
      job.message_sid
    );
    await patchVictoryCalloutOnSpineEventBestEffort({
      idempotencyKey,
      spineExtras: {
        proof_callout_hint_offered_to_model: true,
        proof_callout_reason: proofCalloutHint.reason,
      },
    });
  }

  const outcomeNotebook =
    v3BrainPayload?.learningSignal?.confidence != null &&
    v3BrainPayload.learningSignal.confidence >= 0.48 &&
    (v3BrainPayload.learningSignal.blockerPattern ||
      v3BrainPayload.learningSignal.workingCondition ||
      v3BrainPayload.learningSignal.currentExperiment)
      ? buildV3LearningNotebookLine(v3BrainPayload.learningSignal!, userMessage)
      : null;

  if (gatedDecision.should_write_outcome_event || spineInsertSucceeded) {
    await recomputeV2CoachingMemory(commitment.id, {
      reasonCode: "inbound_user_outcome",
      ...(outcomeNotebook ? { v3LearningNotebookAppend: outcomeNotebook } : {}),
    });

    if (gatedDecision.should_open_blocker_capture) {
      await setBlockerCapturePending(
        commitment.id,
        (gatedDecision.final_event_type ?? eventType) as V2AccountabilityOutcome
      );
    }
  } else {
    const nonOutcomeNotebook =
      !gatedDecision.should_write_outcome_event &&
      v3BrainPayload?.learningSignal?.confidence != null &&
      v3BrainPayload.learningSignal.confidence >= 0.48 &&
      (v3BrainPayload.learningSignal.blockerPattern ||
        v3BrainPayload.learningSignal.workingCondition ||
        v3BrainPayload.learningSignal.currentExperiment)
        ? buildV3LearningNotebookLine(v3BrainPayload.learningSignal!, userMessage)
        : null;
    if (nonOutcomeNotebook) {
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "v3_non_outcome_learning_notebook",
        v3LearningNotebookAppend: nonOutcomeNotebook,
      });
    }
  }

  // 7) Job reply → shared send pipeline.
  if (!finalVoiceGate.shouldSend) {
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: finalVoiceSkipLastError(
        finalVoiceGate,
        inboundRelationshipLane != null ? { inbound_v3_lane_metadata: inboundRelationshipLane.metadata } : null
      ),
      nextRetry: farFutureIso(),
    });
    console.warn("[sms-inbound-coach] normal_inbound_final_voice_suppressed", {
      message_sid: job.message_sid,
      commitment_id: commitment.id,
      skip_reason: finalVoiceGate.skipReason ?? null,
    });
    return;
  }

  const now = new Date().toISOString();
  const { data: persisted } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: finalReplyBody,
      status: "reply_ready",
      next_retry_at: now,
      updated_at: now,
      last_error: null,
    })
    .eq("message_sid", job.message_sid)
    .eq("status", "processing")
    .select()
    .maybeSingle();

  const commsPrefAction = commsPrefsTurn?.parse.action ?? "none";
  let meaningShadow: MeaningInterpreterShadowScheduleArgs;
  if (commsPrefAction !== "none" && commsPrefAction !== "clarify" && commsPrefsTurn) {
    const commsBuilt = buildInboundCommsPreferenceV3Facts({
      snapshot: commsPrefsTurn,
      row: commsPrefsTurn.rowAfter,
    });
    meaningShadow = buildCommsPreferenceMeaningShadow({
      commitmentId: commitment.id,
      classifierEventType: eventType,
      commsPreferenceAction: commsPrefAction,
      pauseActive: commsBuilt.pause_active,
      cadenceOverride: commsBuilt.cadence_override,
      weekendSendPolicy: commsBuilt.weekend_send_policy,
    });
  } else {
    const meaningShadowRoute = resolveNormalInboundMeaningShadowRoute({
      mainInboundLaneRoutePurpose: relationshipExitLaneActive
        ? "relationship_exit_integrity"
        : identityEditLaneActive
          ? "identity_edit_integrity"
          : undefined,
      gatedMode: gatedDecision.mode,
      plannedInterruptionActive: plannedInterruptionActionable,
      forcedFutureStretchActive: Boolean(forcedCoachSms),
      commsPreferenceAction: commsPrefAction,
    });
    meaningShadow = buildNormalLaneMeaningShadow({
      commitmentId: commitment.id,
      route: meaningShadowRoute,
      classifierEventType: eventType,
      classifierNormalizedHint: normalizedHint,
      gatedMode: gatedDecision.mode,
      openQuestionText: northStarPktForV3.latestOpenQuestion?.trim() || null,
      pendingResolutionKind: commitment.pending_resolution_kind,
      lastOutboundPreview: lastOutboundSmsPreview,
      behaviorStatement: commitment.behavior_statement ?? null,
      plannedInterruptionCategory: plannedInterruptionDetection.reasonCategory ?? null,
    });
  }

  const inboundV3ThreadMemory: InboundCoachReplyThreadMemoryContext = {
    commitmentId: commitment.id,
    expectedAnswerType:
      inboundRelationshipLane != null
        ? identityEditLaneActive
          ? null
          : northStarPktForV3.expectedReplySemantics ?? null
        : null,
    meaningShadow,
  };

  const mainInboundTurnTelemetryArgs = {
    commitmentId: commitment.id,
    clerkUserId: userId,
    messageSid: job.message_sid,
    rawBody: userMessage,
    replyBody: finalReplyBody,
    shortAnswerContext: outcomeClaimEvidenceMain.shortAnswerContext ?? null,
    inboundMeaning: inboundTurnUnderstandingCtx.inboundMeaningForPersist,
    turnUnderstandingReconciled: inboundTurnUnderstandingCtx.reconciled,
    coachingMoveSource: effectiveInboundReplySource ?? resolved.meta.reply_source ?? null,
    truthGuardMetadata: {
      ...(finalGuardsMain.truthGuard?.metadata ?? {}),
      ...compactUnifiedFinalGuardForTelemetry(finalGuardsMain),
    },
    tuGuardMetadata: finalGuardsMain.tuGuard.metadata,
    laneMetadata: inboundRelationshipLane?.metadata ?? null,
    packetObservability:
      Object.keys(inboundPacketObservability).length > 0 ? inboundPacketObservability : null,
    routePurpose: inboundThreadRoutePurpose,
    branchName:
      typeof inboundRelationshipLane?.metadata?.branch_name === "string"
        ? inboundRelationshipLane.metadata.branch_name
        : isLikelyCommitmentChangeIntentTurn(userMessage)
          ? "commitment_change_context_heuristic"
          : null,
    visibleSentIntended: true,
    branch: "main",
    preWriterTelemetry: preWriterTelemetryMain,
    stageTelemetry: {
      post_north_star_body_preview: postNorthStarBodyPreview,
      post_fvg_body_preview: postFvgBodyPreview,
      final_body_before_integrity_preview: finalBodyBeforeIntegrityPreview,
      final_body_after_integrity_preview: finalBodyAfterIntegrityPreview,
    },
  };

  if (!persisted) {
    const j2 = await loadJob(job.message_sid);
    if (j2?.reply_body?.trim()) {
      await insertInboundTurnTelemetryBestEffort(mainInboundTurnTelemetryArgs);
      await commitAndSendInboundCoachReply(j2, userId, inboundV3ThreadMemory);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      return;
    }
    throw new Error("v2_reply_ready_persist_failed");
  }

  const fresh = (await loadJob(job.message_sid)) ?? job;
  await insertInboundTurnTelemetryBestEffort(mainInboundTurnTelemetryArgs);
  await commitAndSendInboundCoachReply(fresh, userId, inboundV3ThreadMemory);
  await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
}

async function processV2BlockerCapture(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  blockerText: string,
  timezone: string
): Promise<void> {
  const following =
    commitment.blocker_capture_after_event === "user_no" ||
    commitment.blocker_capture_after_event === "user_partial"
      ? commitment.blocker_capture_after_event
      : ("user_partial" as const);

  const { data: blockerProfileRow } = await supabaseServer
    .from("user_profiles")
    .select(
      "preferred_name, people_summary, responsibility, identity_anchor_text, identity_source"
    )
    .eq("clerk_user_id", userId)
    .maybeSingle();

  const blockerPreferredName =
    typeof blockerProfileRow?.preferred_name === "string"
      ? blockerProfileRow.preferred_name
      : null;
  const blockerPeopleSummary =
    typeof blockerProfileRow?.people_summary === "string" &&
    blockerProfileRow.people_summary.trim()
      ? blockerProfileRow.people_summary.trim()
      : null;
  const blockerResponsibility =
    typeof blockerProfileRow?.responsibility === "string" &&
    blockerProfileRow.responsibility.trim()
      ? blockerProfileRow.responsibility.trim()
      : null;
  const blockerIdentityAnchorText =
    typeof blockerProfileRow?.identity_anchor_text === "string"
      ? blockerProfileRow.identity_anchor_text.trim()
      : null;
  const blockerIdentitySource =
    typeof blockerProfileRow?.identity_source === "string"
      ? blockerProfileRow.identity_source.trim()
      : null;
  const blockerIdentityForPrompt = isQuotableIdentitySource(blockerIdentitySource)
    ? blockerIdentityAnchorText
    : null;

  const blockerWinRecognition = await runInboundWinRecognitionForCoachTurn({
    inboundBody: blockerText,
    isComplianceOrStop: isLikelySmsComplianceOrOptOutTurn(blockerText),
    isSafetyOrCrisisOwned: false,
    context: {
      priorOutboundOrOpenQuestion: null,
      recentExactThreadExcerpt: null,
      currentGoal: resolveWinRecognitionCurrentGoal({
      effectiveAsk: getEffectiveCoachingAsk(commitment),
      behaviorStatement: commitment.behavior_statement,
    }),
      identityStatement: blockerIdentityAnchorText,
      userFirstName: blockerPreferredName,
      pendingRouteSummary: null,
      resolvedAccountabilityResult: `blocker_capture;following=${following}`,
      routeOwner: "blocker_capture",
      recentWinSummary: null,
    },
  });

  const { body: templateAckBody, ackTemplateId } = buildBlockerAckSms(job.message_sid, {
    preferredName: blockerPreferredName,
  });

  const brokePause = commitment.accountability_phase === "low_pressure_reactivation";
  if (brokePause) {
    await exitLowPressureReactivationOnInbound(commitment.id);
    await recomputeV2CoachingMemory(commitment.id, {
      reasonCode: "inbound_exit_reactivation_before_blocker",
    });
  }

  const blockerCoachingMemory = await loadV2CoachingMemoryForPrompt(commitment.id);
  const blockerRelationshipMemoryPacket = slimMemoryPacketForFacts(
    await buildSmsRelationshipMemoryPacket({
      exactThreadPath: "inbound",
      clerkUserId: userId,
      commitmentId: commitment.id,
      timezone,
    })
  );

  let blockerVictoryBackgroundFacts: V3VictoryBackgroundFacts | null = null;
  try {
    blockerVictoryBackgroundFacts = mapSmsVictoryBackgroundToFacts(
      await loadSmsVictoryBackgroundContext({
        clerkUserId: userId,
        commitmentId: commitment.id,
        timezone,
      })
    );
  } catch (e) {
    console.warn("[sms-inbound-coach] victory_background_load_failed_blocker", {
      clerk_user_id: userId,
      commitment_id: commitment.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  const blockerMemoryTry =
    isV2InboundMemorySignalsEnabled() &&
    shouldAttemptInboundMemorySignalInterpretation(blockerText, {
      forceBecauseInterpretation: false,
    });

  const effectiveBlockerAsk = getEffectiveCoachingAsk(commitment);
  const blockerClassification = classifyV2InboundReply(blockerText.trim());
  const [convPackBlocker, recentEventsForCentral, pendingMemCentral] = await Promise.all([
    blockerMemoryTry
      ? buildV2SmsConversationContextPack({
          clerkUserId: userId,
          commitmentId: commitment.id,
          commitment,
          timezone,
          currentInboundText: blockerText,
          preloadedCoachingMemory: blockerCoachingMemory,
        })
      : Promise.resolve(null as V2SmsConversationContextPack | null),
    getRecentV2EventsForAi(commitment.id),
    fetchLatestAwaitingMemoryConfirmation(commitment.id),
  ]);

  const inboundCheckSentBlock = resolveInboundCheckSentPrompt(recentEventsForCentral);
  const latestCheckEvBlock = inboundCheckSentBlock.checkEvent;
  const checkPayloadBlock = inboundCheckSentBlock.checkPayload;
  const lastOutboundBlockPreview = inboundCheckSentBlock.lastOutboundSmsPreview;

  let blockerMemoryStored: Record<string, unknown> | null = null;
  if (blockerMemoryTry && convPackBlocker) {
    const memRes = await interpretV2InboundMemorySignals({
      userMessage: blockerText,
      commitment,
      coachingMemory: blockerCoachingMemory,
      preferredName: blockerPreferredName,
      peopleSummaryToneHint: blockerPeopleSummary,
      responsibilityToneHint: blockerResponsibility,
      identityAnchorQuotablePreview: blockerIdentityForPrompt
        ? blockerIdentityForPrompt.slice(0, 200)
        : null,
      identitySource: blockerIdentitySource,
      recentSmsContextBlock: convPackBlocker.promptBlock,
      effectiveAsk: effectiveBlockerAsk,
    });
    blockerMemoryStored = buildStoredMemorySignalPayload({ result: memRes });
    if (blockerMemoryStored?.memory_signal_detected === true) {
      console.log("[v9.1-memory-signals] blocker_detected", {
        commitment_id: commitment.id,
        type: blockerMemoryStored?.memory_signal_type,
      });
    }
  }

  const northStarBlockerPkt = buildInboundNorthStarContextPacket({
    commitmentId: commitment.id,
    behaviorStatement: commitment.behavior_statement ?? "",
    effectiveAskText: effectiveBlockerAsk,
    timezone,
    userMessage: blockerText,
    lastOutboundSmsPreview: lastOutboundBlockPreview,
    checkPayload: checkPayloadBlock as Record<string, unknown>,
    recentEvents: recentEventsForCentral,
    convPack: convPackBlocker,
    coachingMemory: blockerCoachingMemory,
    finalEventType: blockerClassification.eventType,
    lifeDesires: null,
    peopleSummary: blockerPeopleSummary,
    identityAnchorText: blockerIdentityForPrompt,
    latestBlockerPreview: null,
  });

  const centralBlockerShadowStored = await interpretV2CentralSmsTurn({
    clerkUserId: userId,
    commitmentId: commitment.id,
    commitment,
    effectiveAsk: effectiveBlockerAsk,
    inboundText: blockerText,
    lastOutboundPromptPreview: lastOutboundBlockPreview,
    recentSmsContextBlock: convPackBlocker?.promptBlock ?? null,
    blockerCapturePending: true,
    refreshSessionActive: isRefreshSessionActive(commitment),
    smsPendingResolutionActive: isSmsInboundPendingResolutionActionable(commitment),
    contractOverlayProposalActive: isV2PendingProposalValid(commitment),
    memoryConfirmationPending: pendingMemCentral != null,
    activeCommitmentPresent: true,
    deterministicClassifierEventType: blockerClassification.eventType,
    deterministicNormalizedHint: blockerClassification.normalizedHint ?? null,
    gatedSummary: null,
    shadowInterpretationRaw: null,
    routeContext: "blocker_capture",
  });

  const blockerBrainControlEnabled = isV2CentralSmsBrainControlEnabled();
  if (
    blockerBrainControlEnabled &&
    shouldCentralBrainBlockBlockerCapture({
      stored: centralBlockerShadowStored,
      controlEnabled: blockerBrainControlEnabled,
    }) &&
    centralBlockerShadowStored != null
  ) {
    await clearBlockerCapturePending(commitment.id);
    const pivotTetherMachine = buildCentralBrainHumanTetherReply({
      turnPurpose: centralBlockerShadowStored.central_turn_purpose,
      inboundText: blockerText,
      effectiveAskSnippet: effectiveBlockerAsk,
      lastOutboundPromptPreview: lastOutboundBlockPreview,
      route: "blocker_capture",
    });
    let pivotLegacyPreview = pivotTetherMachine;
    if (shouldRunPhase5aCentralTetherBrain()) {
      pivotLegacyPreview = (
        await finalizePhase5aCentralTetherHumanSms({
          machineDraft: pivotTetherMachine,
          tetherRoute: "blocker_capture",
          centralTurnPurpose: centralBlockerShadowStored.central_turn_purpose,
        })
      ).message;
    }
    console.log(
      "[central-sms-brain/control]",
      JSON.stringify({
        wave: "14.2",
        commitment_id: commitment.id,
        control_action: "blocked_blocker_capture",
        no_event_reason: "central_brain_human_or_meta",
        reply_source: "central_brain_deterministic_v14_2",
        central_purpose: centralBlockerShadowStored.central_turn_purpose,
        central_confidence: centralBlockerShadowStored.confidence,
        old_path_that_would_have_run: "blocker_captured",
      })
    );

    const blockerPivotLines = buildMinimalInboundTranscriptLines(
      convPackBlocker,
      blockerText,
      lastOutboundBlockPreview
    );
    const forcedCoachSmsBlkPv =
      convPackBlocker &&
      !isLikelySmsComplianceOrOptOutTurn(blockerText) &&
      !isLikelyCommitmentChangeIntentTurn(blockerText) &&
      !isV2PendingProposalValid(commitment)
        ? tryBuildForcedInboundCoachSms({
            userMessage: blockerText,
            gatedDecision: V3_REFINE_ONLY_GATED,
            lastOutboundSmsPreview: lastOutboundBlockPreview,
            eventsNewestFirst: recentEventsForCentral,
            effectiveAskFloor: effectiveBlockerAsk,
            messageSid: job.message_sid,
          })
        : null;
    const relationshipToneBlk =
      blockerCoachingMemory?.sms_relationship_profile != null
        ? JSON.stringify(blockerCoachingMemory.sms_relationship_profile).slice(0, 240)
        : null;

    const conversationBrainFactsBlk: InboundV3ConversationBrainFacts = { enabled: false };
    const centralBrainFactsBlk: InboundV3CentralBrainFacts = {
      shadow_stored: true,
      central_turn_purpose: centralBlockerShadowStored.central_turn_purpose ?? null,
      confidence: centralBlockerShadowStored.confidence ?? null,
      blocked_outcome_scoring: false,
    };
    const arcFactsBlk: InboundV3ArcFacts = {
      ambiguous_short_reply: false,
      clarification_required: false,
    };

    const blkPivotFacts = buildInboundV3RelationshipFacts({
      clerkUserId: userId,
      preferredName: blockerPreferredName,
      timezone,
      localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
      commitment,
      effectiveAsk: effectiveBlockerAsk,
      userMessageRaw: blockerText,
      coalescedInboundText: blockerText,
      suppressedMessageSids: [],
      transcriptLines: blockerPivotLines,
      northStarPacket: northStarBlockerPkt,
      gatedDecision: V3_REFINE_ONLY_GATED,
      deterministicEventType: blockerClassification.eventType,
      doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(blockerCoachingMemory),
      relationshipProfileSummary: relationshipToneBlk,
      conversationBrain: conversationBrainFactsBlk,
      centralBrain: centralBrainFactsBlk,
      arc: arcFactsBlk,
      phase5a: {
        central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
        arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
        inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
      },
      forcedFutureStretchIntentActive: Boolean(forcedCoachSmsBlkPv),
      wave11MemoryConfirmationPending: pendingMemCentral != null,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "central_brain_blocker_pivot",
      branchName: "central_brain_blocker_capture_pivot",
      branchMigratedToLane: true,
      centralBrainBlockerPivotFacts: {
        blocked_blocker_capture: true,
        central_turn_purpose: centralBlockerShadowStored.central_turn_purpose ?? null,
        confidence:
          typeof centralBlockerShadowStored.confidence === "number" &&
          Number.isFinite(centralBlockerShadowStored.confidence)
            ? centralBlockerShadowStored.confidence
            : null,
        reason: "central_brain_human_or_meta",
        suggested_move: String(
          centralBlockerShadowStored.central_turn_purpose ?? "respond_to_blocker_context"
        ).slice(0, 120),
        blocker_text: blockerText.trim().slice(0, 2000),
        legacy_tether_text_preview: pivotLegacyPreview.slice(0, 500),
      },
      victoryBackground: blockerVictoryBackgroundFacts,
      relationshipMemoryPacket: blockerRelationshipMemoryPacket,
      ...(blockerWinRecognition.facts
        ? { winRecognition: blockerWinRecognition.facts }
        : {}),
    });

    const blkPivotLaneRes = await produceInboundV3RelationshipSms({
      facts: blkPivotFacts,
      commitmentRow: commitment,
      telemetry_fact_sources: [
        "buildInboundNorthStarContextPacket",
        "buildMinimalInboundTranscriptLines",
        "interpretV2CentralSmsTurn",
        "deriveDoNotRepeatHintsFromCoachingMemory",
        "buildCentralBrainHumanTetherReply_legacy_preview_only",
        "finalizePhase5aCentralTetherHumanSms_legacy_preview_only",
      ],
    });

    if (!blkPivotLaneRes.shouldSend || !blkPivotLaneRes.body.trim()) {
      await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
        lane: blkPivotLaneRes,
        messageSid: job.message_sid,
        persist: {
          branch: "main",
          job,
          userId,
          commitment,
          userMessage: blockerText,
          eventType: blockerClassification.eventType,
          normalizedHint: blockerClassification.normalizedHint ?? null,
          gatedDecision: V3_REFINE_ONLY_GATED,
          recentEvents: recentEventsForCentral,
          timezone,
          effectiveBehavior: effectiveBlockerAsk,
        },
        laneExtras: {
          route_purpose: "central_brain_blocker_pivot",
          branch_name: "central_brain_blocker_capture_pivot",
          branch_migrated_to_lane: true,
        },
        logKey: "blocker_pivot_inbound_relationship_lane_no_send",
        logContext: {
          message_sid: job.message_sid,
          commitment_id: commitment.id,
          reason: blkPivotLaneRes.noSendReason,
        },
      });
      return;
    }

    const blkPivotV3BrainMetadata: Record<string, unknown> = {
      ...blkPivotLaneRes.metadata,
      inbound_v3_relationship_lane: true,
      v3_lane_turn_purpose: blkPivotLaneRes.turnPurpose,
      route_purpose: "central_brain_blocker_pivot",
      branch_migrated_to_lane: true,
      branch_name: "central_brain_blocker_capture_pivot",
      central_brain_blocker_pivot_facts_summary: slimCentralBrainBlockerPivotFactsForTelemetry(
        blkPivotFacts.central_brain_blocker_pivot_facts
      ),
      v3_candidate_body: blkPivotLaneRes.body,
    };

    const blockerPivotVoicePack = await northStarGatePersistBodyAsync(blkPivotLaneRes.body, {
      job,
      channel: "central_brain_pivot",
      lastOutboundBody: lastOutboundBlockPreview,
      effectiveAsk: effectiveBlockerAsk,
      behaviorStatement: commitment.behavior_statement,
      finalEventType: blockerClassification.eventType,
      replySource: "v3_inbound_relationship_lane",
      contextPacket: northStarBlockerPkt,
      activeCommitmentId: commitment.id,
      normalCoaching: true,
      v3BrainMetadata: blkPivotV3BrainMetadata,
    });
    if (!blockerPivotVoicePack.voice.shouldSend) {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: finalVoiceSkipLastError(blockerPivotVoicePack.voice, {
          route_purpose: "central_brain_blocker_pivot",
          branch_name: "central_brain_blocker_capture_pivot",
          branch_migrated_to_lane: true,
          v3_lane_reply_source: "v3_inbound_relationship_lane",
          v3_candidate_body: blkPivotLaneRes.body.slice(0, 500),
          lane_metadata: blkPivotLaneRes.metadata,
          north_star_gate: {
            original_body: blockerPivotVoicePack.northStarMeta.originalBody,
            final_body: blockerPivotVoicePack.northStarVisibleBody,
            north_star_gate_source: blockerPivotVoicePack.northStarMeta.source,
            north_star_gate_reasons: blockerPivotVoicePack.northStarMeta.blockedReasons,
            ...pickNorthStarWriterAttributionFields(blockerPivotVoicePack.northStarMeta),
          },
          final_voice_gate: blockerPivotVoicePack.voice.metadata,
          should_send: false,
        }),
        nextRetry: farFutureIso(),
      });
      console.warn("[sms-inbound-coach] blocker_pivot_final_voice_suppressed", {
        message_sid: job.message_sid,
      });
      return;
    }
    const blockerPivotPriorCoach = resolvePriorCoachContextFromMemoryPacket({
      memoryPacket: blockerRelationshipMemoryPacket,
      fallbackPriorBody: lastOutboundBlockPreview,
    });
    const outcomeClaimEvidenceBlockerPivot = buildInboundOutcomeClaimEvidence({
      userMessage: blockerText,
      commitment,
      effectiveBehavior: effectiveBlockerAsk,
      recentEvents: recentEventsForCentral,
      memoryPacket: blockerRelationshipMemoryPacket,
      lastOutboundSmsPreview: lastOutboundBlockPreview,
      latestOpenQuestion: northStarBlockerPkt.latestOpenQuestion ?? null,
      finalEventType: blockerClassification.eventType,
    });
    const unifiedGuardBlockerPivot = await applyUnifiedSmsFinalProductLawGuard({
      mode: "transactional_coaching_limited",
      surface: "inbound",
      routePurpose: "central_brain_blocker_pivot",
      branchName: "central_brain_blocker_capture_pivot",
      preGuardBodyPreview: blockerPivotVoicePack.voice.body,
      transactionalCoachingLimited: {
        body: blockerPivotVoicePack.voice.body,
        evidence: outcomeClaimEvidenceBlockerPivot,
        priorCoachBody: blockerPivotPriorCoach.priorCoachBody,
        priorCoachSentAt: blockerPivotPriorCoach.priorCoachSentAt,
        inboundRaw: blockerText,
        routePurpose: "central_brain_blocker_pivot",
        nearDuplicateStage: "central_brain_blocker_pivot_near_duplicate",
        ocegStage: "central_brain_blocker_pivot_oceg",
      },
    });
    if (!unifiedGuardBlockerPivot.shouldSend) {
      const pivotGuardSafetyNotes = ["unified_final_product_law_guard"];
      if (unifiedGuardBlockerPivot.noSendReason === RAPID_NEAR_DUPLICATE_REPLY_NO_SEND) {
        pivotGuardSafetyNotes.push("rapid_near_duplicate_reply_guard");
      }
      if (unifiedGuardBlockerPivot.noSendReason === UNSUPPORTED_ACCOUNTABILITY_CLAIM_NO_SEND) {
        pivotGuardSafetyNotes.push("unsupported_accountability_claim_guard");
      }
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: formatInboundV3LaneNoSendLastError(
          {
            shouldSend: false,
            body: "",
            noSendReason:
              unifiedGuardBlockerPivot.noSendReason ?? "unified_final_product_law_guard_no_send",
            replySource: "v3_inbound_relationship_lane",
            turnPurpose: "no_send",
            voiceConfidence: 0,
            usedFacts: [],
            safetyNotes: pivotGuardSafetyNotes,
            metadata: {
              route_purpose: "central_brain_blocker_pivot",
              branch_name: "central_brain_blocker_capture_pivot",
              sent_body_equals_guard_body: false,
              ...compactUnifiedFinalGuardForTelemetry(unifiedGuardBlockerPivot),
              ...(unifiedGuardBlockerPivot.nearDuplicateGuard?.metadata ?? {}),
              ...(unifiedGuardBlockerPivot.truthGuard?.metadata ?? {}),
            },
            openAiOk: true,
          },
          { route_purpose: "central_brain_blocker_pivot" }
        ),
        nextRetry: farFutureIso(),
      });
      console.warn("[sms-inbound-coach] blocker_pivot_unified_final_guard_blocked", {
        message_sid: job.message_sid,
        reason: unifiedGuardBlockerPivot.noSendReason,
      });
      return;
    }
    const gatedBlockerPivot = unifiedGuardBlockerPivot.body;
    const pivotNow = new Date().toISOString();
    const { data: persistedPivot } = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        reply_body: gatedBlockerPivot,
        status: "reply_ready",
        next_retry_at: pivotNow,
        updated_at: pivotNow,
        last_error: null,
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "processing")
      .select()
      .maybeSingle();
    const blockerPivotThreadMemoryCtx = {
      commitmentId: commitment.id,
      expectedAnswerType:
        typeof northStarBlockerPkt.expectedReplySemantics === "string"
          ? northStarBlockerPkt.expectedReplySemantics
          : null,
      meaningShadow: buildBlockerCaptureMeaningShadow({
        commitmentId: commitment.id,
        classifierEventType: blockerClassification.eventType,
        blockerCaptureAfterEvent: following,
        blockerTextPreview: blockerText,
        lastOutboundPreview: lastOutboundBlockPreview,
        behaviorStatement: commitment.behavior_statement ?? null,
      }),
    };

    if (!persistedPivot) {
      const j2 = await loadJob(job.message_sid);
      if (j2?.reply_body?.trim()) {
        await maybePersistInboundWinRecognitionBundle({
          bundle: blockerWinRecognition,
          clerkUserId: userId,
          messageSid: job.message_sid,
          activeCommitmentId: commitment.id,
          fallbackOccurredAtIso: job.created_at ?? null,
          branch: "blocker_pivot",
        });
        await commitAndSendInboundRelationshipCoachReply(j2, userId, blockerPivotThreadMemoryCtx);
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        return;
      }
      throw new Error("v2_blocker_human_pivot_reply_ready_failed");
    }
    const freshPv = (await loadJob(job.message_sid)) ?? job;
    await maybePersistInboundWinRecognitionBundle({
      bundle: blockerWinRecognition,
      clerkUserId: userId,
      messageSid: job.message_sid,
      activeCommitmentId: commitment.id,
      fallbackOccurredAtIso: job.created_at ?? null,
      branch: "blocker_pivot",
    });
    await commitAndSendInboundRelationshipCoachReply(freshPv, userId, blockerPivotThreadMemoryCtx);
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    return;
  }

  const blockerAckTry = await tryGenerateV2BlockerAckMessage({
    commitment,
    followingEventType: following,
    blockerText,
    preferredName: blockerPreferredName,
    lifeDesires: null,
    peopleSummary: blockerPeopleSummary,
    responsibility: blockerResponsibility,
    identityAnchorText: blockerIdentityForPrompt,
    coachingMemory: blockerCoachingMemory,
    ...(brokePause ? { brokePause: true } : {}),
  });

  const ackMachineBody = blockerAckTry.ok ? blockerAckTry.message : templateAckBody;

  const repeatedBlockerSignal = recentEventsForCentral.some((e) => e.event_type === "blocker_captured");
  let blockerPendingAgeMinRemaining: number | null = null;
  if (commitment.blocker_capture_expires_at) {
    const expMs = new Date(commitment.blocker_capture_expires_at).getTime();
    blockerPendingAgeMinRemaining = Math.max(0, Math.floor((expMs - Date.now()) / 60000));
  }
  const suggestedNextMove =
    effectiveBlockerAsk.trim().length > 0 ? effectiveBlockerAsk.trim().slice(0, 260) : null;
  const blockerCategoryLabel =
    blockerClassification.normalizedHint != null && blockerClassification.normalizedHint.length > 0
      ? `${blockerClassification.eventType}:${blockerClassification.normalizedHint}`
      : blockerClassification.eventType;

  const blockerAckLines = buildMinimalInboundTranscriptLines(
    convPackBlocker,
    blockerText,
    lastOutboundBlockPreview
  );
  const forcedCoachSmsAck = tryBuildForcedInboundCoachSms({
    userMessage: blockerText,
    gatedDecision: V3_REFINE_ONLY_GATED,
    lastOutboundSmsPreview: lastOutboundBlockPreview,
    eventsNewestFirst: recentEventsForCentral,
    effectiveAskFloor: effectiveBlockerAsk,
    messageSid: job.message_sid,
  });

  const ackInboundFacts = buildInboundV3RelationshipFacts({
    clerkUserId: userId,
    preferredName: blockerPreferredName,
    timezone,
    localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: timezone })).toISOString(),
    commitment,
    effectiveAsk: effectiveBlockerAsk,
    userMessageRaw: blockerText,
    coalescedInboundText: blockerText,
    suppressedMessageSids: [],
    transcriptLines: blockerAckLines,
    northStarPacket: northStarBlockerPkt,
    gatedDecision: V3_REFINE_ONLY_GATED,
    deterministicEventType: blockerClassification.eventType,
    doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(blockerCoachingMemory),
    relationshipProfileSummary:
      blockerCoachingMemory?.sms_relationship_profile != null
        ? JSON.stringify(blockerCoachingMemory.sms_relationship_profile).slice(0, 240)
        : null,
    conversationBrain: { enabled: false },
    centralBrain:
      centralBlockerShadowStored != null
        ? {
            shadow_stored: true,
            central_turn_purpose: centralBlockerShadowStored.central_turn_purpose ?? null,
            confidence: centralBlockerShadowStored.confidence ?? null,
            blocked_outcome_scoring: false,
          }
        : { shadow_stored: false },
    arc: { ambiguous_short_reply: false, clarification_required: false },
    phase5a: {
      central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
      arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
      inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
    },
    forcedFutureStretchIntentActive: Boolean(forcedCoachSmsAck),
    wave11MemoryConfirmationPending: pendingMemCentral != null,
    accountabilityProofHint: null,
    rejectedTimeCandidates: [],
    unavailableWindows: [],
    routePurpose: "blocker_capture_ack",
    branchName: "blocker_capture_ack",
    branchMigratedToLane: true,
    blockerFacts: {
      blocker_text: blockerText.trim().slice(0, 2000),
      blocker_category: blockerCategoryLabel,
      repeated_blocker_signal: repeatedBlockerSignal,
      following_event_type: following,
      blocker_pending_age_minutes_remaining: blockerPendingAgeMinRemaining,
      suggested_next_move: suggestedNextMove,
      legacy_blocker_ack_preview: ackMachineBody.slice(0, 500),
    },
    victoryBackground: blockerVictoryBackgroundFacts,
    relationshipMemoryPacket: blockerRelationshipMemoryPacket,
    ...(blockerWinRecognition.facts
      ? { winRecognition: blockerWinRecognition.facts }
      : {}),
  });

  const ackLaneRes = await produceInboundV3RelationshipSms({
    facts: ackInboundFacts,
    commitmentRow: commitment,
    telemetry_fact_sources: [
      "tryGenerateV2BlockerAckMessage_legacy_preview_only",
      "buildBlockerAckSms_legacy_preview_only",
      "buildInboundNorthStarContextPacket",
      "buildMinimalInboundTranscriptLines",
      "interpretV2CentralSmsTurn",
      "deriveDoNotRepeatHintsFromCoachingMemory",
    ],
  });

  let gatedAckBody = "";
  let ackVoicePackForPayload: Awaited<ReturnType<typeof northStarGatePersistBodyAsync>> | null = null;
  let visibleSent = false;
  let ackSid: string | null = null;
  let blockerAckUnifiedGuardNoSendReason: string | null = null;
  let blockerAckUnifiedGuardTelemetry: Record<string, unknown> | null = null;

  if (!ackLaneRes.shouldSend || !ackLaneRes.body.trim()) {
    await cancelInboundV3LaneNoSendWithExplicitOutcomePersist({
      lane: ackLaneRes,
      messageSid: job.message_sid,
      persist: {
        branch: "main",
        job,
        userId,
        commitment,
        userMessage: blockerText,
        eventType: blockerClassification.eventType,
        normalizedHint: blockerClassification.normalizedHint ?? null,
        gatedDecision: V3_REFINE_ONLY_GATED,
        recentEvents: recentEventsForCentral,
        timezone,
        effectiveBehavior: effectiveBlockerAsk,
      },
      laneExtras: {
        route_purpose: "blocker_capture_ack",
        branch_name: "blocker_capture_ack",
        branch_migrated_to_lane: true,
      },
      logKey: "blocker_ack_inbound_relationship_lane_no_send",
      logContext: {
        message_sid: job.message_sid,
        commitment_id: commitment.id,
        reason: ackLaneRes.noSendReason,
      },
    });
  } else {
    const ackV3BrainMetadata: Record<string, unknown> = {
      ...ackLaneRes.metadata,
      inbound_v3_relationship_lane: true,
      v3_lane_turn_purpose: ackLaneRes.turnPurpose,
      route_purpose: "blocker_capture_ack",
      branch_migrated_to_lane: true,
      branch_name: "blocker_capture_ack",
      blocker_facts_summary: slimBlockerFactsForTelemetry(ackInboundFacts.blocker_facts),
      v3_candidate_body: ackLaneRes.body,
    };
    const ackVoicePack = await northStarGatePersistBodyAsync(ackLaneRes.body, {
      job,
      channel: "blocker_followup",
      lastOutboundBody: lastOutboundBlockPreview,
      effectiveAsk: effectiveBlockerAsk,
      behaviorStatement: commitment.behavior_statement,
      finalEventType: blockerClassification.eventType,
      replySource: "v3_inbound_relationship_lane",
      contextPacket: northStarBlockerPkt,
      activeCommitmentId: commitment.id,
      normalCoaching: true,
      v3BrainMetadata: ackV3BrainMetadata,
    });
    ackVoicePackForPayload = ackVoicePack;
    if (!ackVoicePack.voice.shouldSend) {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: finalVoiceSkipLastError(ackVoicePack.voice, {
          route_purpose: "blocker_capture_ack",
          branch_name: "blocker_capture_ack",
          branch_migrated_to_lane: true,
          v3_lane_reply_source: "v3_inbound_relationship_lane",
          v3_candidate_body: ackLaneRes.body.slice(0, 500),
          lane_metadata: ackLaneRes.metadata,
          north_star_gate: {
            original_body: ackVoicePack.northStarMeta.originalBody,
            final_body: ackVoicePack.northStarVisibleBody,
            north_star_gate_source: ackVoicePack.northStarMeta.source,
            north_star_gate_reasons: ackVoicePack.northStarMeta.blockedReasons,
            ...pickNorthStarWriterAttributionFields(ackVoicePack.northStarMeta),
          },
          final_voice_gate: ackVoicePack.voice.metadata,
          should_send: false,
        }),
        nextRetry: farFutureIso(),
      });
      console.warn("[sms-inbound-coach] blocker_ack_final_voice_suppressed", {
        message_sid: job.message_sid,
      });
    } else {
      const blockerAckPriorCoach = resolvePriorCoachContextFromMemoryPacket({
        memoryPacket: blockerRelationshipMemoryPacket,
        fallbackPriorBody: lastOutboundBlockPreview,
      });
      const outcomeClaimEvidenceBlockerAck = buildInboundOutcomeClaimEvidence({
        userMessage: blockerText,
        commitment,
        effectiveBehavior: effectiveBlockerAsk,
        recentEvents: recentEventsForCentral,
        memoryPacket: blockerRelationshipMemoryPacket,
        lastOutboundSmsPreview: lastOutboundBlockPreview,
        latestOpenQuestion: northStarBlockerPkt.latestOpenQuestion ?? null,
        finalEventType: blockerClassification.eventType,
      });
      const unifiedGuardBlockerAck = await applyUnifiedSmsFinalProductLawGuard({
        mode: "transactional_coaching_limited",
        surface: "inbound",
        routePurpose: "blocker_capture_ack",
        branchName: "blocker_capture_ack",
        preGuardBodyPreview: ackVoicePack.voice.body,
        transactionalCoachingLimited: {
          body: ackVoicePack.voice.body,
          evidence: outcomeClaimEvidenceBlockerAck,
          priorCoachBody: blockerAckPriorCoach.priorCoachBody,
          priorCoachSentAt: blockerAckPriorCoach.priorCoachSentAt,
          inboundRaw: blockerText,
          routePurpose: "blocker_capture_ack",
          nearDuplicateStage: "blocker_capture_ack_near_duplicate",
          ocegStage: "blocker_capture_ack_oceg",
        },
      });
      if (!unifiedGuardBlockerAck.shouldSend) {
        const ackGuardSafetyNotes = ["unified_final_product_law_guard"];
        if (unifiedGuardBlockerAck.noSendReason === RAPID_NEAR_DUPLICATE_REPLY_NO_SEND) {
          ackGuardSafetyNotes.push("rapid_near_duplicate_reply_guard");
        }
        if (unifiedGuardBlockerAck.noSendReason === UNSUPPORTED_ACCOUNTABILITY_CLAIM_NO_SEND) {
          ackGuardSafetyNotes.push("unsupported_accountability_claim_guard");
        }
        blockerAckUnifiedGuardNoSendReason =
          unifiedGuardBlockerAck.noSendReason ?? "unified_final_product_law_guard_no_send";
        blockerAckUnifiedGuardTelemetry = compactUnifiedFinalGuardForTelemetry(unifiedGuardBlockerAck);
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: formatInboundV3LaneNoSendLastError(
            {
              shouldSend: false,
              body: "",
              noSendReason: blockerAckUnifiedGuardNoSendReason,
              replySource: "v3_inbound_relationship_lane",
              turnPurpose: "no_send",
              voiceConfidence: 0,
              usedFacts: [],
              safetyNotes: ackGuardSafetyNotes,
              metadata: {
                route_purpose: "blocker_capture_ack",
                branch_name: "blocker_capture_ack",
                sent_body_equals_guard_body: false,
                blocker_ack_no_send_truth_persisted: true,
                ...blockerAckUnifiedGuardTelemetry,
                ...(unifiedGuardBlockerAck.nearDuplicateGuard?.metadata ?? {}),
                ...(unifiedGuardBlockerAck.truthGuard?.metadata ?? {}),
              },
              openAiOk: true,
            },
            { route_purpose: "blocker_capture_ack" }
          ),
          nextRetry: farFutureIso(),
        });
        console.warn("[sms-inbound-coach] blocker_ack_unified_final_guard_blocked", {
          message_sid: job.message_sid,
          reason: unifiedGuardBlockerAck.noSendReason,
          blocker_ack_no_send_truth_persisted: true,
        });
      } else {
      gatedAckBody = unifiedGuardBlockerAck.body;
      visibleSent = true;
      const now = new Date().toISOString();

      const { data: persisted } = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: gatedAckBody,
          status: "reply_ready",
          next_retry_at: now,
          updated_at: now,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .select()
        .maybeSingle();

      const blockerAckThreadMemoryCtx = {
        commitmentId: commitment.id,
        expectedAnswerType:
          typeof northStarBlockerPkt.expectedReplySemantics === "string"
            ? northStarBlockerPkt.expectedReplySemantics
            : null,
        meaningShadow: buildBlockerCaptureMeaningShadow({
          commitmentId: commitment.id,
          classifierEventType: blockerClassification.eventType,
          blockerCaptureAfterEvent: following,
          blockerTextPreview: blockerText,
          lastOutboundPreview: lastOutboundBlockPreview,
          behaviorStatement: commitment.behavior_statement ?? null,
        }),
      };

      if (!persisted) {
        const j2 = await loadJob(job.message_sid);
        if (j2?.reply_body?.trim()) {
          await maybePersistInboundWinRecognitionBundle({
            bundle: blockerWinRecognition,
            clerkUserId: userId,
            messageSid: job.message_sid,
            activeCommitmentId: commitment.id,
            fallbackOccurredAtIso: job.created_at ?? null,
            branch: "blocker_ack",
          });
          await commitAndSendInboundRelationshipCoachReply(j2, userId, blockerAckThreadMemoryCtx);
        } else {
          throw new Error("v2_blocker_ack_reply_ready_persist_failed");
        }
      } else {
        const fresh = (await loadJob(job.message_sid)) ?? job;
        await maybePersistInboundWinRecognitionBundle({
          bundle: blockerWinRecognition,
          clerkUserId: userId,
          messageSid: job.message_sid,
          activeCommitmentId: commitment.id,
          fallbackOccurredAtIso: job.created_at ?? null,
          branch: "blocker_ack",
        });
        await commitAndSendInboundRelationshipCoachReply(fresh, userId, blockerAckThreadMemoryCtx);
      }

      const afterSend = (await loadJob(job.message_sid)) ?? job;
      ackSid =
        typeof afterSend.outbound_message_sid === "string" && afterSend.outbound_message_sid.length > 0
          ? afterSend.outbound_message_sid
          : null;
      }
    }
  }

  let blockerAckFallbackReason: string | null = null;
  if (!blockerAckTry.ok) blockerAckFallbackReason = blockerAckTry.reason;
  else if (!ackLaneRes.shouldSend || !ackLaneRes.body.trim()) {
    blockerAckFallbackReason = ackLaneRes.noSendReason ?? "inbound_v3_lane_no_send";
  } else if (ackVoicePackForPayload && !ackVoicePackForPayload.voice.shouldSend) {
    blockerAckFallbackReason = "final_voice_gate_no_send";
  } else if (blockerAckUnifiedGuardNoSendReason != null) {
    blockerAckFallbackReason = blockerAckUnifiedGuardNoSendReason;
  }

  const blockerAiPayload = {
    ...buildBlockerAckAiPayload({
      model: V2_BLOCKER_ACK_AI_MODEL,
      promptVersion: V2_BLOCKER_ACK_PROMPT_VERSION,
      message: visibleSent ? gatedAckBody : "",
      confidence: blockerAckTry.ok ? blockerAckTry.confidence : null,
      fallbackUsed: blockerAckFallbackReason != null,
      fallbackReason: blockerAckFallbackReason,
    }),
    old_inbound_writer_used_as_voice: false,
    ...(ackVoicePackForPayload != null ? { final_voice_gate: ackVoicePackForPayload.voice.metadata } : {}),
    ...(visibleSent && ackVoicePackForPayload != null
      ? {
          north_star_gate: {
            original_body: ackVoicePackForPayload.northStarMeta.originalBody,
            final_body: ackVoicePackForPayload.northStarVisibleBody,
            north_star_gate_source: ackVoicePackForPayload.northStarMeta.source,
            north_star_gate_reasons: ackVoicePackForPayload.northStarMeta.blockedReasons,
            ...pickNorthStarWriterAttributionFields(ackVoicePackForPayload.northStarMeta),
          },
        }
      : {}),
  };

  const blockerProofMoment = buildProofMomentForBlockerCaptured({
    blockerMessageCharCount: blockerText.trim().length,
  });

  const blockerAckObservability = buildBlockerCapturedAckObservability({
    jobMessageSid: job.message_sid,
    ackLaneRes: ackLaneRes,
    visibleSent,
    ackVoicePackForPayload,
    gatedAckBody,
    unifiedGuardNoSendReason: blockerAckUnifiedGuardNoSendReason,
  });

  const { error: evErr } = await supabaseServer.from("v2_commitment_event").insert({
    commitment_id: commitment.id,
    clerk_user_id: userId,
    event_type: "blocker_captured",
    source: "sms_v2_accountability",
    payload_json: {
      message: blockerText,
      following_event_type: following,
      captured_at_context: "post_miss_question",
      ...blockerAckObservability,
      ...(!blockerAckTry.ok ? { ack_template_id: ackTemplateId } : {}),
      ...(ackSid ? { ack_message_sid: ackSid } : {}),
      ...(blockerMemoryStored != null ? { memory_signal: blockerMemoryStored } : {}),
      ...proofMomentPayloadFields(blockerProofMoment, blockerText),
      ...(centralBlockerShadowStored != null ? { central_sms_turn_shadow: centralBlockerShadowStored } : {}),
      ...(blockerAckUnifiedGuardTelemetry != null ? blockerAckUnifiedGuardTelemetry : {}),
      ai: blockerAiPayload,
    },
    idempotency_key: `v2_blocker_captured:${job.message_sid}`,
  });

  if (evErr) {
    const code = (evErr as { code?: string }).code;
    if (code === "23505") {
      await clearBlockerCapturePending(commitment.id);
      return;
    }
    console.error("[sms-inbound-coach] blocker_captured insert failed", {
      message_sid: job.message_sid,
      message: evErr.message,
    });
    return;
  }

  maybeLogCentralBrainDisagreement({
    commitmentId: commitment.id,
    stored: centralBlockerShadowStored ?? undefined,
    spineEventType: "blocker_captured",
    shouldWriteOutcome: true,
  });

  await clearBlockerCapturePending(commitment.id);
  if (visibleSent) {
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
  }
  await recomputeV2CoachingMemory(commitment.id, {
    reasonCode: "inbound_blocker_captured",
  });
}

async function processV2ContractProposalConsent(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string
): Promise<boolean> {
  let workingCommitment = commitment;
  if (!isV2PendingProposalValid(workingCommitment)) return false;

  const proposalText = workingCommitment.adaptive_proposal_text?.trim();
  if (!proposalText) return false;

  const classification = classifyV2InboundReply((job.raw_body || "").trim());
  if (classification.eventType !== "user_yes" && classification.eventType !== "user_no") return false;

  // Critical: only consume YES/NO as proposal consent if outbound context still indicates
  // we are inside the proposal consent prompt (semantic daily snapshot match OR legacy needle).
  const outboundOk = await shouldConsumeInboundAsContractProposalConsentAsync({
    commitmentId: workingCommitment.id,
    clerkUserId: userId,
    inboundBody: (job.raw_body || "").trim(),
    proposalText,
  });
  if (!outboundOk) {
    const gateDiagnosis = await diagnoseContractConsentOutboundGateAsync({
      commitmentId: workingCommitment.id,
      clerkUserId: userId,
      inboundBody: (job.raw_body || "").trim(),
      proposalText,
    });
    console.warn("[sms-inbound-coach] contract_consent_outbound_gate_miss", {
      message_sid: job.message_sid,
      commitment_id: workingCommitment.id,
      clerk_user_id: userId,
      inbound_event_type: gateDiagnosis.details.inbound_event_type,
      gate_reason: gateDiagnosis.reason,
      gate_details: gateDiagnosis.details,
    });
    registerInboundMeaningShadowPending({
      job,
      userId,
      rawBody: (job.raw_body || "").trim(),
      schedule: buildMeaningShadowScheduleArgs({
        deterministicRoute: MEANING_INTERPRETER_ROUTES.contract_consent_gate_miss,
        commitmentId: workingCommitment.id,
        deterministicFacts: {
          classifier_event_type: classification.eventType,
          overlay_consent_pending: true,
          adaptive_proposal_pending: true,
        },
      }),
      extraFacts: buildEnrichedMeaningShadowFacts({
        contractConsentGateMiss: true,
        gateReason: gateDiagnosis.reason,
        gateDetails: gateDiagnosis.details as Record<string, unknown>,
        adaptiveProposalPending: true,
        overlayConsentPending: true,
      }),
    });
    return false;
  }

  if (
    workingCommitment.accountability_phase === "low_pressure_reactivation" &&
    (classification.eventType === "user_yes" || classification.eventType === "user_no")
  ) {
    await exitLowPressureReactivationOnInbound(workingCommitment.id);
    await recomputeV2CoachingMemory(workingCommitment.id, {
      reasonCode: "inbound_exit_reactivation_before_contract_consent",
    });
    const refreshed = await getActiveCommitment(userId);
    if (!refreshed?.id) {
      throw new Error("contract_consent_commitment_missing_after_reactivation_exit");
    }
    workingCommitment = refreshed;
  }

  const inboundRawTrim = (job.raw_body || "").trim();
  const proposalDigest =
    proposalText.length > 180 ? `${proposalText.slice(0, 177)}...` : proposalText;
  const proposalExpiresAt = workingCommitment.adaptive_proposal_expires_at ?? null;

  const stateMutationCompleted = (overlay: InboundV3ContractConsentFacts["overlay_action"]) =>
    overlay === "activated" ||
    overlay === "declined" ||
    overlay === "noop_already_applied";

  if (classification.eventType === "user_yes") {
    const contractKind = await resolvePendingProposalContractKind({
      commitmentId: commitment.id,
      proposalText,
    });
    const act = await activateAdaptiveOverlayFromProposal({
      commitmentId: workingCommitment.id,
      clerkUserId: userId,
      proposalText,
      inboundMessageSid: job.message_sid,
      contractKind,
      expectedProposalExpiresAt: workingCommitment.adaptive_proposal_expires_at,
      expectedUpdatedAt: workingCommitment.updated_at,
    });

    const yesTmplPreview = () =>
      buildV2ContractOverlayYesAckSms({
        messageSid: job.message_sid,
        adoptedAskText: proposalText,
        contractKind,
      }).body.slice(0, 500);

    if (act.result === "already_applied") {
      await persistContractConsentInboundLaneAckAndSend({
        job,
        userId,
        commitment: workingCommitment,
        timezone,
        inboundRaw: inboundRawTrim,
        routePurpose: "adaptive_proposal_consent_noop_ack",
        contractConsentFacts: {
          consent_parse: "user_yes",
          latest_outbound_was_proposal: true,
          proposal_kind: String(contractKind),
          proposal_text_digest: proposalDigest,
          overlay_action: "noop_already_applied",
          rpc_result: "already_applied",
          server_state_transition_summary:
            "RPC returned already_applied for overlay accept; commitment overlay state was already applied before this inbound.",
          required_meaning_summary:
            "Thread already recorded their acceptance; reassure daily accountability continues; do not claim a fresh activation.",
          legacy_contract_ack_preview: yesTmplPreview(),
          inbound_message_sid: job.message_sid,
          proposal_expires_at: proposalExpiresAt,
        },
        stateMutationCompletedBeforeSms: stateMutationCompleted("noop_already_applied"),
        proposalText,
        contractKind,
      });
      return true;
    }
    if (act.result === "state_conflict" || act.result === "not_found") {
      const overlayAction = act.result === "not_found" ? "noop_not_found" : "noop_state_conflict";
      await persistContractConsentInboundLaneAckAndSend({
        job,
        userId,
        commitment: workingCommitment,
        timezone,
        inboundRaw: inboundRawTrim,
        routePurpose: "adaptive_proposal_consent_noop_ack",
        contractConsentFacts: {
          consent_parse: "user_yes",
          latest_outbound_was_proposal: true,
          proposal_kind: String(contractKind),
          proposal_text_digest: proposalDigest,
          overlay_action: overlayAction,
          rpc_result: act.result,
          server_state_transition_summary: `RPC returned ${act.result}; no pending overlay proposal matched for this YES.`,
          required_meaning_summary:
            "No active pending proposal matched this YES reply; daily checks continue unchanged; do not invent a new commitment or overlay.",
          legacy_contract_ack_preview: yesTmplPreview(),
          inbound_message_sid: job.message_sid,
          proposal_expires_at: proposalExpiresAt,
        },
        stateMutationCompletedBeforeSms: stateMutationCompleted(overlayAction),
        proposalText,
        contractKind,
      });
      return true;
    }
    if (!act.ok) {
      throw new Error(`contract_overlay_activate_failed:${act.error}`);
    }
    await recomputeV2CoachingMemory(workingCommitment.id, {
      reasonCode: "inbound_contract_overlay_accepted",
    });

    const bindingSlice = contractConsentYesBindingVerbatimSubstring(proposalText);
    const requiredVerb = bindingSlice ? [bindingSlice] : undefined;

    const sendContractYes = await persistContractConsentInboundLaneAckAndSend({
      job,
      userId,
      commitment: workingCommitment,
      timezone,
      inboundRaw: inboundRawTrim,
      routePurpose: "adaptive_proposal_consent_accept",
      contractConsentFacts: {
        consent_parse: "user_yes",
        latest_outbound_was_proposal: true,
        proposal_kind: String(contractKind),
        proposal_text_digest: proposalDigest,
        overlay_action: "activated",
        rpc_result: "applied",
        server_state_transition_summary:
          "RPC applied adaptive overlay from pending proposal; tighter ask is now active per server row.",
        required_verbatim_substrings: requiredVerb,
        required_meaning_summary:
          "Acknowledge the adaptive proposal was accepted and the new ask from facts is now in effect; honor verbatim binding substring(s) exactly.",
        legacy_contract_ack_preview: yesTmplPreview(),
        inbound_message_sid: job.message_sid,
        proposal_expires_at: proposalExpiresAt,
      },
      stateMutationCompletedBeforeSms: true,
      proposalText,
      contractKind,
    });
    if (sendContractYes.ok) {
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    }
    return true;
  }

  if (classification.eventType === "user_no") {
    const contractKind = await resolvePendingProposalContractKind({
      commitmentId: commitment.id,
      proposalText,
    });
    const dec = await declineAdaptiveProposal({
      commitmentId: workingCommitment.id,
      clerkUserId: userId,
      proposalText,
      inboundMessageSid: job.message_sid,
      contractKind,
      expectedProposalExpiresAt: workingCommitment.adaptive_proposal_expires_at,
      expectedUpdatedAt: workingCommitment.updated_at,
    });

    const noTmplPreview = () =>
      buildV2ContractOverlayNoAckSms({
        messageSid: job.message_sid,
        originalBehaviorStatement: workingCommitment.behavior_statement,
      }).body.slice(0, 500);

    if (dec.result === "already_applied") {
      await persistContractConsentInboundLaneAckAndSend({
        job,
        userId,
        commitment: workingCommitment,
        timezone,
        inboundRaw: inboundRawTrim,
        routePurpose: "adaptive_proposal_consent_noop_ack",
        contractConsentFacts: {
          consent_parse: "user_no",
          latest_outbound_was_proposal: true,
          proposal_kind: String(contractKind),
          proposal_text_digest: proposalDigest,
          overlay_action: "noop_already_applied",
          rpc_result: "already_applied",
          server_state_transition_summary:
            "RPC returned already_applied for overlay decline; decline state was already applied before this inbound.",
          required_meaning_summary:
            "This thread already recorded their decline of the proposal; reassure daily checks continue without implying acceptance.",
          legacy_contract_ack_preview: noTmplPreview(),
          inbound_message_sid: job.message_sid,
          proposal_expires_at: proposalExpiresAt,
        },
        stateMutationCompletedBeforeSms: stateMutationCompleted("noop_already_applied"),
        proposalText,
        contractKind,
      });
      return true;
    }
    if (dec.result === "state_conflict" || dec.result === "not_found") {
      const overlayAction = dec.result === "not_found" ? "noop_not_found" : "noop_state_conflict";
      await persistContractConsentInboundLaneAckAndSend({
        job,
        userId,
        commitment: workingCommitment,
        timezone,
        inboundRaw: inboundRawTrim,
        routePurpose: "adaptive_proposal_consent_noop_ack",
        contractConsentFacts: {
          consent_parse: "user_no",
          latest_outbound_was_proposal: true,
          proposal_kind: String(contractKind),
          proposal_text_digest: proposalDigest,
          overlay_action: overlayAction,
          rpc_result: dec.result,
          server_state_transition_summary: `RPC returned ${dec.result}; no pending overlay proposal matched for this NO.`,
          required_meaning_summary:
            "No active pending proposal matched this NO; current written commitment remains the anchor; do not imply an overlay was active or accepted.",
          legacy_contract_ack_preview: noTmplPreview(),
          inbound_message_sid: job.message_sid,
          proposal_expires_at: proposalExpiresAt,
        },
        stateMutationCompletedBeforeSms: stateMutationCompleted(overlayAction),
        proposalText,
        contractKind,
      });
      return true;
    }
    if (!dec.ok) {
      throw new Error(`contract_overlay_decline_failed:${dec.error}`);
    }
    await recomputeV2CoachingMemory(workingCommitment.id, {
      reasonCode: "inbound_contract_overlay_declined",
    });

    const sendContractDecline = await persistContractConsentInboundLaneAckAndSend({
      job,
      userId,
      commitment: workingCommitment,
      timezone,
      inboundRaw: inboundRawTrim,
      routePurpose: "adaptive_proposal_consent_decline",
      contractConsentFacts: {
        consent_parse: "user_no",
        latest_outbound_was_proposal: true,
        proposal_kind: String(contractKind),
        proposal_text_digest: proposalDigest,
        overlay_action: "declined",
        rpc_result: "applied",
        server_state_transition_summary:
          "RPC recorded decline of pending adaptive overlay proposal; base written commitment remains per server row.",
        required_meaning_summary:
          "Acknowledge the pending adaptive proposal was declined clearly—they keep their existing written commitment as the standard. Neutral tone; do not shame; do not imply the tighter overlay was adopted.",
        legacy_contract_ack_preview: noTmplPreview(),
        inbound_message_sid: job.message_sid,
        proposal_expires_at: proposalExpiresAt,
      },
      stateMutationCompletedBeforeSms: true,
      proposalText,
      contractKind,
    });
    if (sendContractDecline.ok) {
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    }
    return true;
  }

  return false;
}

async function fetchPreferredNameForInboundLane(clerkUserId: string): Promise<string | null> {
  const { data } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name")
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();
  return typeof data?.preferred_name === "string" ? data.preferred_name : null;
}

async function buildTransactionalInboundLaneFactsPackage(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  inboundRaw: string;
  splitSuppressedMessageSids: string[];
  routePurpose: InboundV3RoutePurpose;
  branchName: string;
  wave11MemoryConfirmationPending: boolean;
  refreshFacts?: InboundV3RefreshFacts | null;
  pendingResolutionFacts?: InboundV3PendingResolutionFacts | null;
  seasonTransitionFacts?: import("@/lib/v3-inbound-pending-replacement-truth").InboundV3SeasonTransitionFacts | null;
  memoryConfirmationFacts?: InboundV3MemoryConfirmationFacts | null;
  contractConsentFacts?: InboundV3ContractConsentFacts | null;
  adaptiveConsentClarificationFacts?: InboundV3AdaptiveConsentClarificationFacts | null;
  pendingResolutionAppliedOverride?: boolean;
  gatedDecisionOverride?: V2InboundGatedDecision | null;
  deterministicClassifierOverride?: "user_yes" | "user_no" | "user_partial" | null;
}): Promise<{
  facts: InboundV3RelationshipFacts;
  contextPacket: NorthStarSmsContextPacket;
  winRecognition: InboundWinRecognitionBundle;
}> {
  const coachingMemoryRow = await loadV2CoachingMemoryForPrompt(args.commitment.id);
  const recentEvents = await getRecentV2EventsForAi(args.commitment.id);

  await persistInboundSmsThreadMemoryProjectionBestEffort({
    commitmentId: args.commitment.id,
    clerkUserId: args.userId,
    inboundBody: args.inboundRaw,
    messageSid: args.job.message_sid,
    classification:
      args.deterministicClassifierOverride ??
      classifyV2InboundReply(args.inboundRaw.trim()).eventType,
    routePurpose: args.routePurpose,
  });

  const relationshipMemoryPacket = slimMemoryPacketForFacts(
    await buildSmsRelationshipMemoryPacket({
      exactThreadPath: "inbound",
      clerkUserId: args.userId,
      commitmentId: args.commitment.id,
      timezone: args.timezone,
    })
  );
  let transactionalVictoryBackgroundFacts: V3VictoryBackgroundFacts | null = null;
  try {
    transactionalVictoryBackgroundFacts = mapSmsVictoryBackgroundToFacts(
      await loadSmsVictoryBackgroundContext({
        clerkUserId: args.userId,
        commitmentId: args.commitment.id,
        timezone: args.timezone,
      })
    );
  } catch (e) {
    console.warn("[sms-inbound-coach] victory_background_load_failed_transactional", {
      clerk_user_id: args.userId,
      commitment_id: args.commitment.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }
  const convPack = await buildV2SmsConversationContextPack({
    clerkUserId: args.userId,
    commitmentId: args.commitment.id,
    commitment: args.commitment,
    timezone: args.timezone,
    currentInboundText: args.inboundRaw,
    preloadedCoachingMemory: coachingMemoryRow,
    preloadedEventsNewestFirst: recentEvents,
  });
  const classification = classifyV2InboundReply(args.inboundRaw.trim());
  const inboundCheckSentLane = resolveInboundCheckSentPrompt(recentEvents);
  const latestCheckEv = inboundCheckSentLane.checkEvent;
  const checkPayload = inboundCheckSentLane.checkPayload as Record<string, unknown>;
  const lastOut = inboundCheckSentLane.lastOutboundSmsPreview;
  const preferredName = await fetchPreferredNameForInboundLane(args.userId);
  const northStarFinalEventType =
    args.gatedDecisionOverride != null
      ? args.gatedDecisionOverride.final_event_type ?? null
      : classification.eventType;
  const northStarPkt = buildInboundNorthStarContextPacket({
    commitmentId: args.commitment.id,
    behaviorStatement: args.commitment.behavior_statement ?? "",
    effectiveAskText: getEffectiveCoachingAsk(args.commitment, Date.now()),
    timezone: args.timezone,
    userMessage: args.inboundRaw,
    lastOutboundSmsPreview: lastOut,
    checkPayload,
    recentEvents,
    convPack,
    coachingMemory: coachingMemoryRow,
    finalEventType: northStarFinalEventType,
    lifeDesires: null,
    peopleSummary: null,
    identityAnchorText: null,
    latestBlockerPreview: null,
  });
  const minimalLines = buildMinimalInboundTranscriptLines(convPack, args.inboundRaw, lastOut);
  const relationshipTone =
    coachingMemoryRow?.sms_relationship_profile != null
      ? JSON.stringify(coachingMemoryRow.sms_relationship_profile).slice(0, 240)
      : null;
  const forcedCoachSms =
    convPack &&
    !isLikelySmsComplianceOrOptOutTurn(args.inboundRaw) &&
    !isLikelyCommitmentChangeIntentTurn(args.inboundRaw) &&
    !isV2PendingProposalValid(args.commitment)
      ? tryBuildForcedInboundCoachSms({
          userMessage: args.inboundRaw,
          gatedDecision: V3_REFINE_ONLY_GATED,
          lastOutboundSmsPreview: lastOut,
          eventsNewestFirst: recentEvents,
          effectiveAskFloor: getEffectiveCoachingAsk(args.commitment, Date.now()),
          messageSid: args.job.message_sid,
        })
      : null;

  const patternSignal = deriveSmsPatternSignal({
    eventsNewestFirst: recentEvents,
    coachingMemory: coachingMemoryRow,
    patRead: transactionalVictoryBackgroundFacts?.pat_read_pattern
      ? {
          pattern_text: transactionalVictoryBackgroundFacts.pat_read_pattern,
          pattern_confidence: null,
        }
      : null,
    inboundRaw: args.inboundRaw,
    nowMs: Date.now(),
  });

  const pendingResolutionInbound = getPendingResolutionOrNull(args.commitment);
  const goalAdjustmentSignal = deriveSmsGoalAdjustmentSignal({
    eventsNewestFirst: recentEvents,
    coachingMemory: coachingMemoryRow,
    patternSignal,
    overlayState: {
      proposalPending: isV2PendingProposalValid(args.commitment, Date.now()),
      overlayActive: isV2AdaptiveOverlayActive(args.commitment, Date.now()),
      effectiveAskDiffers:
        getEffectiveCoachingAsk(args.commitment, Date.now()).trim() !==
        args.commitment.behavior_statement.trim(),
    },
    pendingResolution: pendingResolutionInbound
      ? {
          kind: pendingResolutionInbound.kind,
          sms_state:
            pendingResolutionInbound.payload?.source === "sms_inbound"
              ? (pendingResolutionInbound.payload.sms_state ?? null)
              : null,
        }
      : null,
    evolutionEval: {
      recommended_action: evaluateCommitmentEvolutionForSms({
        commitment: args.commitment,
        eventsNewestFirst: recentEvents,
        nowMs: Date.now(),
      }).recommended_action,
    },
    inboundRaw: args.inboundRaw,
    nowMs: Date.now(),
  });

  const preferredNameForWin =
    typeof preferredName === "string" ? preferredName : null;
  const identityForWin = await (async () => {
    const { data } = await supabaseServer
      .from("user_profiles")
      .select("identity_anchor_text")
      .eq("clerk_user_id", args.userId)
      .maybeSingle();
    return typeof data?.identity_anchor_text === "string"
      ? data.identity_anchor_text.trim()
      : null;
  })();

  const winRecognition = await runInboundWinRecognitionForCoachTurn({
    inboundBody: args.inboundRaw,
    isComplianceOrStop: isLikelySmsComplianceOrOptOutTurn(args.inboundRaw),
    isSafetyOrCrisisOwned: false,
    context: {
      priorOutboundOrOpenQuestion:
        relationshipMemoryPacket.latest_open_question?.trim() ||
        northStarPkt.latestOpenQuestion?.trim() ||
        relationshipMemoryPacket.last_outbound_full_body ||
        northStarPkt.latestOutboundBody ||
        null,
      recentExactThreadExcerpt: minimalLines.slice(-8).join(" | ").slice(0, 800),
      currentGoal: resolveWinRecognitionCurrentGoal({
        effectiveAsk: getEffectiveCoachingAsk(args.commitment, Date.now()),
        behaviorStatement: args.commitment.behavior_statement,
      }),
      identityStatement: identityForWin,
      userFirstName: preferredNameForWin,
      pendingRouteSummary: args.pendingResolutionFacts
        ? `pending_resolution:${args.pendingResolutionFacts.resolution_type || "active"}`
        : null,
      resolvedAccountabilityResult: args.gatedDecisionOverride
        ? `final_event_type=${args.gatedDecisionOverride.final_event_type};mode=${args.gatedDecisionOverride.mode}`
        : args.deterministicClassifierOverride
          ? `deterministic=${args.deterministicClassifierOverride}`
          : null,
      routeOwner: args.routePurpose,
      recentWinSummary: null,
    },
  });

  const facts = buildInboundV3RelationshipFacts({
    clerkUserId: args.userId,
    preferredName,
    timezone: args.timezone,
    localTimeIso: new Date(new Date().toLocaleString("en-US", { timeZone: args.timezone })).toISOString(),
    commitment: args.commitment,
    effectiveAsk: getEffectiveCoachingAsk(args.commitment, Date.now()),
    userMessageRaw: args.inboundRaw,
    coalescedInboundText: args.inboundRaw,
    suppressedMessageSids: args.splitSuppressedMessageSids,
    transcriptLines: minimalLines,
    northStarPacket: northStarPkt,
    gatedDecision: args.gatedDecisionOverride ?? V3_REFINE_ONLY_GATED,
    deterministicEventType: args.deterministicClassifierOverride ?? classification.eventType,
    doNotRepeatHints: deriveDoNotRepeatHintsFromCoachingMemory(coachingMemoryRow),
    relationshipProfileSummary: relationshipTone,
    conversationBrain: { enabled: false },
    centralBrain: { shadow_stored: false },
    arc: { ambiguous_short_reply: false, clarification_required: false },
    phase5a: {
      central_tether_brain_enabled: shouldRunPhase5aCentralTetherBrain(),
      arc_clarify_brain_enabled: shouldRunPhase5aArcClarifyBrain(),
      inbound_stitched_final_enabled: shouldRunPhase5aInboundStitchedFinalBrain(),
    },
    forcedFutureStretchIntentActive: Boolean(forcedCoachSms),
    wave11MemoryConfirmationPending: args.wave11MemoryConfirmationPending,
    accountabilityProofHint: null,
    rejectedTimeCandidates: [],
    unavailableWindows: [],
    routePurpose: args.routePurpose,
    branchName: args.branchName,
    branchMigratedToLane: true,
    refreshFacts: args.refreshFacts ?? undefined,
    pendingResolutionFacts: args.pendingResolutionFacts ?? undefined,
    seasonTransitionFacts: args.seasonTransitionFacts ?? undefined,
    memoryConfirmationFacts: args.memoryConfirmationFacts ?? undefined,
    contractConsentFacts: args.contractConsentFacts ?? undefined,
    adaptiveConsentClarificationFacts: args.adaptiveConsentClarificationFacts ?? undefined,
    ...(args.pendingResolutionAppliedOverride !== undefined
      ? { pendingResolutionAppliedOverride: args.pendingResolutionAppliedOverride }
      : {}),
    victoryBackground: transactionalVictoryBackgroundFacts,
    relationshipMemoryPacket,
    patternSignal,
    goalAdjustmentSignal,
    ...(winRecognition.facts ? { winRecognition: winRecognition.facts } : {}),
  });
  return { facts, contextPacket: northStarPkt, winRecognition };
}

type InboundLaneUnifiedFinalGuardConfig = {
  mode: "transactional_coaching_limited";
  routePurpose: string;
  branchName: string;
  outcomeClaimEvidence: OutcomeClaimEvidenceBundle;
  memoryNoSendTruthPolicy?: MemoryConfirmationNoSendTruthPolicyContext;
  pendingNoSendTruthPolicy?: PendingResolutionNoSendTruthPolicyContext;
  refreshNoSendTruthPolicy?: RefreshNoSendTruthPolicyContext;
  refreshPostUnifiedRecheck?: {
    mutationFlags: RefreshPostUnifiedMutationFlags;
    requiredVerbatimSubstrings?: string[] | null;
    requiredMeaningSummary?: string | null;
  };
};

function evaluatePostUnifiedGuardPendingTruthRecheck(args: {
  body: string;
  relationshipFacts: InboundV3RelationshipFacts;
}): {
  blocked: boolean;
  noSendReason: string | null;
  pendingTruthFailed: boolean;
  seasonTruthFailed: boolean;
  verbatimMissing: string[] | null;
} {
  const requiredVerbatim = args.relationshipFacts.constraints.required_verbatim_substrings;
  let verbatimMissing: string[] | null = null;
  if (requiredVerbatim && requiredVerbatim.length > 0) {
    const verbatimCheck = assertRequiredVerbatimSubstringsPresent(
      "post_final_voice_gate",
      args.body,
      requiredVerbatim
    );
    if (!verbatimCheck.ok) {
      verbatimMissing = verbatimCheck.missing;
    }
  }

  let pendingTruthFailed = false;
  const prFacts = args.relationshipFacts.pending_replacement_facts;
  if (prFacts?.pending_resolution_active && !prFacts.pending_resolution_applied) {
    const violations = detectPendingReplacementStateTruthViolations(args.body, prFacts);
    pendingTruthFailed = violations.length > 0;
  }

  let seasonTruthFailed = false;
  const seasonViolations = detectSeasonTransitionTruthViolations(
    args.body,
    args.relationshipFacts.season_transition_facts
  );
  if (seasonViolations.length > 0) {
    seasonTruthFailed = true;
  }

  let noSendReason: string | null = null;
  if (verbatimMissing != null) {
    noSendReason = "required_verbatim_missing_post_unified_final_guard";
  } else if (pendingTruthFailed) {
    noSendReason = "pending_resolution_truth_violation_after_final_guard";
  } else if (seasonTruthFailed) {
    noSendReason = "season_transition_truth_violation_after_final_guard";
  }

  return {
    blocked: noSendReason != null,
    noSendReason,
    pendingTruthFailed,
    seasonTruthFailed,
    verbatimMissing,
  };
}

async function runMemoryConfirmationNoSendTruthPolicyIfConfigured(args: {
  unifiedFinalGuard?: InboundLaneUnifiedFinalGuardConfig;
  noSendStage: "lane" | "final_voice_gate" | "unified_final_guard" | "post_unified_truth_recheck";
  noSendReason: string;
  stageMetadata?: Record<string, unknown>;
  logTag: string;
}): Promise<Record<string, unknown> | null> {
  const policy = args.unifiedFinalGuard?.memoryNoSendTruthPolicy;
  if (!policy) return null;
  const memoryStage =
    args.noSendStage === "post_unified_truth_recheck" ? "unified_final_guard" : args.noSendStage;
  const telemetry = await persistMemoryConfirmationTruthOnNoSend({
    ...policy,
    noSendStage: memoryStage,
    noSendReason: args.noSendReason,
    stageMetadata: args.stageMetadata,
  });
  console.info(`[sms-inbound-coach] ${args.logTag}_memory_confirmation_no_send_truth`, {
    message_sid: policy.inboundMessageSid,
    commitment_id: policy.commitmentId,
    ...telemetry,
  });
  return telemetry;
}

async function runPendingResolutionNoSendTruthPolicyIfConfigured(args: {
  unifiedFinalGuard?: InboundLaneUnifiedFinalGuardConfig;
  noSendStage: "lane" | "final_voice_gate" | "unified_final_guard" | "post_unified_truth_recheck";
  noSendReason: string;
  stageMetadata?: Record<string, unknown>;
  logTag: string;
}): Promise<Record<string, unknown> | null> {
  const policy = args.unifiedFinalGuard?.pendingNoSendTruthPolicy;
  if (!policy) return null;
  const telemetry = await persistPendingResolutionTruthOnNoSend({
    ...policy,
    noSendStage: args.noSendStage === "post_unified_truth_recheck" ? "unified_final_guard" : args.noSendStage,
    noSendReason: args.noSendReason,
    stageMetadata: args.stageMetadata,
  });
  console.info(`[sms-inbound-coach] ${args.logTag}_pending_resolution_no_send_truth`, {
    message_sid: policy.inboundMessageSid,
    commitment_id: policy.commitmentId,
    ...telemetry,
  });
  return telemetry;
}

async function runRefreshNoSendTruthPolicyIfConfigured(args: {
  unifiedFinalGuard?: InboundLaneUnifiedFinalGuardConfig;
  noSendStage: RefreshNoSendStage;
  noSendReason: string;
  stageMetadata?: Record<string, unknown>;
  logTag: string;
  requiredVerbatimMissing?: string[] | null;
  refreshTruthViolation?: string | null;
  sendTimeEngagementRecordedBeforeSms?: boolean;
}): Promise<Record<string, unknown> | null> {
  const policy = args.unifiedFinalGuard?.refreshNoSendTruthPolicy;
  if (!policy) return null;
  const telemetry = await persistRefreshTruthOnNoSend({
    ...policy,
    noSendStage: args.noSendStage,
    noSendReason: args.noSendReason,
    requiredVerbatimMissing: args.requiredVerbatimMissing,
    refreshTruthViolation: args.refreshTruthViolation,
    sendTimeEngagementRecordedBeforeSms: args.sendTimeEngagementRecordedBeforeSms ?? false,
    stageMetadata: args.stageMetadata,
  });
  console.info(`[sms-inbound-coach] ${args.logTag}_refresh_no_send_truth`, {
    message_sid: policy.inboundMessageSid,
    commitment_id: policy.commitmentId,
    ...telemetry,
  });
  return telemetry;
}

async function runInboundLaneNoSendTruthPoliciesIfConfigured(args: {
  unifiedFinalGuard?: InboundLaneUnifiedFinalGuardConfig;
  noSendStage: "lane" | "final_voice_gate" | "unified_final_guard" | "post_unified_truth_recheck";
  noSendReason: string;
  stageMetadata?: Record<string, unknown>;
  logTag: string;
  requiredVerbatimMissing?: string[] | null;
  refreshTruthViolation?: string | null;
  sendTimeEngagementRecordedBeforeSms?: boolean;
}): Promise<{
  memoryTruth: Record<string, unknown> | null;
  pendingTruth: Record<string, unknown> | null;
  refreshTruth: Record<string, unknown> | null;
}> {
  const [memoryTruth, pendingTruth, refreshTruth] = await Promise.all([
    runMemoryConfirmationNoSendTruthPolicyIfConfigured(args),
    runPendingResolutionNoSendTruthPolicyIfConfigured(args),
    runRefreshNoSendTruthPolicyIfConfigured(args),
  ]);
  return { memoryTruth, pendingTruth, refreshTruth };
}

async function buildMemoryLaneOutcomeClaimEvidence(args: {
  inboundRaw: string;
  commitment: ActiveV2CommitmentRow;
  contextPacket: NorthStarSmsContextPacket;
  relationshipFacts: InboundV3RelationshipFacts;
}): Promise<OutcomeClaimEvidenceBundle> {
  const recentEvents = await getRecentV2EventsForAi(args.commitment.id);
  const memoryPacket = args.relationshipFacts.thread.memory_packet ?? {};
  return buildInboundOutcomeClaimEvidence({
    userMessage: args.inboundRaw,
    commitment: args.commitment,
    effectiveBehavior: getEffectiveCoachingAsk(args.commitment, Date.now()),
    recentEvents,
    memoryPacket,
    lastOutboundSmsPreview: args.contextPacket.latestOutboundBody ?? null,
    latestOpenQuestion: args.contextPacket.latestOpenQuestion ?? null,
    expectedReplySemantics: args.relationshipFacts.thread.expected_reply_semantics ?? null,
    finalEventType: args.contextPacket.finalEventType ?? null,
  });
}

function memoryUnifiedGuardNoSendTelemetry(
  unifiedGuard: UnifiedFinalGuardResult,
  verbatimMissing: string[] | null
): Record<string, unknown> {
  return {
    ...compactUnifiedFinalGuardForTelemetry(unifiedGuard),
    visible_sent: false,
    unified_final_guard_no_send_reason: unifiedGuard.noSendReason,
    ...(verbatimMissing?.length ? { required_verbatim_missing: verbatimMissing } : {}),
  };
}

async function persistInboundV3RelationshipLaneReplyReadyAndSend(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  splitSuppressedMessageSids: string[];
  inboundRaw: string;
  relationshipFacts: InboundV3RelationshipFacts;
  telemetry_fact_sources: string[];
  northStarChannel: NorthStarCoachChannel;
  contextPacket: NorthStarSmsContextPacket;
  branchName: string;
  logTag: string;
  meaningShadow?: MeaningInterpreterShadowScheduleArgs | null;
  unifiedFinalGuard?: InboundLaneUnifiedFinalGuardConfig;
  winRecognition?: InboundWinRecognitionBundle | null;
}): Promise<{ ok: true; sentBody: string } | { ok: false }> {
  const lane = await produceInboundV3RelationshipSms({
    facts: args.relationshipFacts,
    telemetry_fact_sources: args.telemetry_fact_sources,
    commitmentRow: args.commitment,
  });
  if (!lane.shouldSend || !lane.body.trim()) {
    if (args.meaningShadow) {
      registerInboundMeaningShadowPending({
        job: args.job,
        userId: args.userId,
        rawBody: args.inboundRaw,
        schedule: args.meaningShadow,
        extraFacts: buildEnrichedMeaningShadowFacts({
          routePurpose: args.relationshipFacts.route_purpose ?? null,
          branchName: args.branchName,
          v3NoSendReason: lane.noSendReason ?? null,
        }),
      });
    }
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      lastError: formatInboundV3LaneNoSendLastError(lane, {
        route_purpose: args.relationshipFacts.route_purpose,
        branch_name: args.branchName,
        branch_migrated_to_lane: true,
      }),
      nextRetry: farFutureIso(),
    });
    const laneNoSendReason = lane.noSendReason ?? "inbound_lane_no_send";
    const { memoryTruth: memoryTruthLane, pendingTruth: pendingTruthLane, refreshTruth: refreshTruthLane } =
      await runInboundLaneNoSendTruthPoliciesIfConfigured({
        unifiedFinalGuard: args.unifiedFinalGuard,
        noSendStage: "lane",
        noSendReason: laneNoSendReason,
        stageMetadata: { lane_metadata: lane.metadata, lane_stage: lane.metadata?.lane_stage ?? null },
        logTag: args.logTag,
        sendTimeEngagementRecordedBeforeSms: false,
      });
    console.warn(`[sms-inbound-coach] ${args.logTag}_inbound_lane_no_send`, {
      message_sid: args.job.message_sid,
      commitment_id: args.commitment.id,
      reason: laneNoSendReason,
      ...(memoryTruthLane ? { memory_no_send_truth: memoryTruthLane } : {}),
      ...(pendingTruthLane ? { pending_resolution_no_send_truth: pendingTruthLane } : {}),
      ...(refreshTruthLane ? { refresh_no_send_truth: refreshTruthLane } : {}),
    });
    return { ok: false };
  }
  const v3BrainMetadata: Record<string, unknown> = {
    ...lane.metadata,
    inbound_v3_relationship_lane: true,
    v3_lane_turn_purpose: lane.turnPurpose,
    route_purpose: args.relationshipFacts.route_purpose,
    branch_migrated_to_lane: true,
    branch_name: args.branchName,
    v3_candidate_body: lane.body,
    coaching_brief_v1: compactCoachingBriefV1ForV3Brain(
      buildCoachingBriefV1FromInboundFacts(args.relationshipFacts)
    ),
  };
  const voicePack = await northStarGatePersistBodyAsync(lane.body, {
    job: args.job,
    channel: args.northStarChannel,
    lastOutboundBody: args.contextPacket.latestOutboundBody ?? null,
    effectiveAsk: getEffectiveCoachingAsk(args.commitment, Date.now()),
    behaviorStatement: args.commitment.behavior_statement,
    finalEventType: args.contextPacket.finalEventType ?? null,
    replySource: "v3_inbound_relationship_lane",
    contextPacket: args.contextPacket,
    activeCommitmentId: args.commitment.id,
    normalCoaching: true,
    v3BrainMetadata,
  });
  if (!voicePack.voice.shouldSend) {
    if (args.meaningShadow) {
      registerInboundMeaningShadowPending({
        job: args.job,
        userId: args.userId,
        rawBody: args.inboundRaw,
        schedule: args.meaningShadow,
        extraFacts: buildEnrichedMeaningShadowFacts({
          routePurpose: args.relationshipFacts.route_purpose ?? null,
          branchName: args.branchName,
          v3NoSendReason: voicePack.voice.skipReason ?? "final_voice_gate_no_send",
        }),
      });
    }
    await markJobFinal({
      messageSid: args.job.message_sid,
      status: "cancelled",
      lastError: finalVoiceSkipLastError(voicePack.voice, {
        route_purpose: args.relationshipFacts.route_purpose,
        branch_name: args.branchName,
        branch_migrated_to_lane: true,
        v3_lane_reply_source: "v3_inbound_relationship_lane",
        v3_candidate_body: lane.body.slice(0, 500),
        lane_metadata: lane.metadata,
        north_star_gate: {
          original_body: voicePack.northStarMeta.originalBody,
          final_body: voicePack.northStarVisibleBody,
          north_star_gate_source: voicePack.northStarMeta.source,
          north_star_gate_reasons: voicePack.northStarMeta.blockedReasons,
          ...pickNorthStarWriterAttributionFields(voicePack.northStarMeta),
        },
        final_voice_gate: voicePack.voice.metadata,
        should_send: false,
      }),
      nextRetry: farFutureIso(),
    });
    const fvgNoSendReason = voicePack.voice.skipReason ?? "final_voice_gate_no_send";
    const { memoryTruth: memoryTruthFvg, pendingTruth: pendingTruthFvg, refreshTruth: refreshTruthFvg } =
      await runInboundLaneNoSendTruthPoliciesIfConfigured({
        unifiedFinalGuard: args.unifiedFinalGuard,
        noSendStage: "final_voice_gate",
        noSendReason: fvgNoSendReason,
        stageMetadata: {
          final_voice_gate: voicePack.voice.metadata,
          north_star_gate_source: voicePack.northStarMeta.source,
        },
        logTag: args.logTag,
        sendTimeEngagementRecordedBeforeSms: false,
      });
    console.warn(`[sms-inbound-coach] ${args.logTag}_final_voice_suppressed`, {
      message_sid: args.job.message_sid,
      reason: fvgNoSendReason,
      ...(memoryTruthFvg ? { memory_no_send_truth: memoryTruthFvg } : {}),
      ...(pendingTruthFvg ? { pending_resolution_no_send_truth: pendingTruthFvg } : {}),
      ...(refreshTruthFvg ? { refresh_no_send_truth: refreshTruthFvg } : {}),
    });
    return { ok: false };
  }
  let gatedBody = voicePack.voice.body;

  if (args.unifiedFinalGuard) {
    const ug = args.unifiedFinalGuard;
    const memoryPacket = args.relationshipFacts.thread.memory_packet ?? {};
    const priorCoach = resolvePriorCoachContextFromMemoryPacket({
      memoryPacket,
      fallbackPriorBody: args.contextPacket.latestOutboundBody ?? null,
    });
    const unifiedGuard = await applyUnifiedSmsFinalProductLawGuard({
      mode: "transactional_coaching_limited",
      surface: "inbound",
      routePurpose: ug.routePurpose,
      branchName: ug.branchName,
      preGuardBodyPreview: gatedBody,
      transactionalCoachingLimited: {
        body: gatedBody,
        evidence: ug.outcomeClaimEvidence,
        priorCoachBody: priorCoach.priorCoachBody,
        priorCoachSentAt: priorCoach.priorCoachSentAt,
        inboundRaw: args.inboundRaw,
        routePurpose: ug.routePurpose,
        nearDuplicateStage: `${ug.branchName}_near_duplicate`,
        ocegStage: `${ug.branchName}_oceg`,
      },
    });

    const refreshPostRecheck =
      ug.refreshNoSendTruthPolicy && ug.refreshPostUnifiedRecheck
        ? evaluatePostUnifiedGuardRefreshTruthRecheck({
            body: unifiedGuard.body,
            refreshIntent: ug.refreshNoSendTruthPolicy.refreshIntent,
            refreshFamily: ug.refreshNoSendTruthPolicy.refreshFamily,
            stateTransitionSummary: ug.refreshNoSendTruthPolicy.stateTransitionSummary,
            requiredMeaningSummary: ug.refreshPostUnifiedRecheck.requiredMeaningSummary,
            requiredVerbatimSubstrings: ug.refreshPostUnifiedRecheck.requiredVerbatimSubstrings,
            refreshFacts: args.relationshipFacts.refresh_facts ?? null,
            mutationFlags: ug.refreshPostUnifiedRecheck.mutationFlags,
            routePurpose: ug.routePurpose,
            branchName: ug.branchName,
          })
        : null;

    const pendingPostRecheck =
      refreshPostRecheck == null
        ? evaluatePostUnifiedGuardPendingTruthRecheck({
            body: unifiedGuard.body,
            relationshipFacts: args.relationshipFacts,
          })
        : null;

    const postGuardRecheckBlocked =
      refreshPostRecheck?.blocked === true || pendingPostRecheck?.blocked === true;
    const postGuardNoSendReason =
      refreshPostRecheck?.noSendReason ?? pendingPostRecheck?.noSendReason ?? null;
    const postGuardVerbatimMissing =
      refreshPostRecheck?.verbatimMissing ?? pendingPostRecheck?.verbatimMissing ?? null;
    const postGuardRefreshViolations = refreshPostRecheck?.refreshTruthViolations ?? [];

    const unifiedGuardBlocked =
      !unifiedGuard.shouldSend || postGuardRecheckBlocked;
    if (unifiedGuardBlocked) {
      const noSendStage: RefreshNoSendStage =
        !unifiedGuard.shouldSend
          ? "unified_final_guard"
          : "post_unified_truth_recheck";
      const noSendReason =
        postGuardNoSendReason ??
        unifiedGuard.noSendReason ??
        "unified_final_product_law_guard_no_send";
      const guardSafetyNotes = ["unified_final_product_law_guard"];
      if (unifiedGuard.noSendReason === RAPID_NEAR_DUPLICATE_REPLY_NO_SEND) {
        guardSafetyNotes.push("rapid_near_duplicate_reply_guard");
      }
      if (unifiedGuard.noSendReason === UNSUPPORTED_ACCOUNTABILITY_CLAIM_NO_SEND) {
        guardSafetyNotes.push("unsupported_accountability_claim_guard");
      }
      if (postGuardVerbatimMissing != null) {
        guardSafetyNotes.push("required_verbatim_missing_post_unified_final_guard");
      }
      if (pendingPostRecheck?.pendingTruthFailed) {
        guardSafetyNotes.push("pending_resolution_truth_violation_after_final_guard");
      }
      if (pendingPostRecheck?.seasonTruthFailed) {
        guardSafetyNotes.push("season_transition_truth_violation_after_final_guard");
      }
      if (postGuardRefreshViolations.length > 0) {
        guardSafetyNotes.push("refresh_truth_violation_after_final_guard");
      }
      if (args.meaningShadow) {
        registerInboundMeaningShadowPending({
          job: args.job,
          userId: args.userId,
          rawBody: args.inboundRaw,
          schedule: args.meaningShadow,
          extraFacts: buildEnrichedMeaningShadowFacts({
            routePurpose: args.relationshipFacts.route_purpose ?? null,
            branchName: args.branchName,
            v3NoSendReason: noSendReason,
          }),
        });
      }
      await markJobFinal({
        messageSid: args.job.message_sid,
        status: "cancelled",
        lastError: formatInboundV3LaneNoSendLastError(
          {
            shouldSend: false,
            body: "",
            noSendReason,
            replySource: "v3_inbound_relationship_lane",
            turnPurpose: "no_send",
            voiceConfidence: 0,
            usedFacts: [],
            safetyNotes: guardSafetyNotes,
            metadata: {
              route_purpose: ug.routePurpose,
              branch_name: ug.branchName,
              branch_migrated_to_lane: true,
              unified_final_guard: compactUnifiedFinalGuardForTelemetry(unifiedGuard),
              required_verbatim_missing: postGuardVerbatimMissing,
              pending_truth_recheck_failed: pendingPostRecheck?.pendingTruthFailed ?? false,
              season_transition_truth_recheck_failed: pendingPostRecheck?.seasonTruthFailed ?? false,
              ...(postGuardRefreshViolations.length
                ? { refresh_truth_violations: postGuardRefreshViolations }
                : {}),
            },
            openAiOk: true,
          },
          {
            route_purpose: args.relationshipFacts.route_purpose,
            branch_name: args.branchName,
            branch_migrated_to_lane: true,
          }
        ),
        nextRetry: farFutureIso(),
      });
      const { memoryTruth: memoryTruthUnified, pendingTruth: pendingTruthUnified, refreshTruth: refreshTruthUnified } =
        await runInboundLaneNoSendTruthPoliciesIfConfigured({
          unifiedFinalGuard: ug,
          noSendStage: noSendStage,
          noSendReason,
          stageMetadata: {
            unified_final_guard: compactUnifiedFinalGuardForTelemetry(unifiedGuard),
            required_verbatim_missing: postGuardVerbatimMissing,
            pending_truth_recheck_failed: pendingPostRecheck?.pendingTruthFailed ?? false,
            season_transition_truth_recheck_failed: pendingPostRecheck?.seasonTruthFailed ?? false,
            ...(postGuardRefreshViolations.length
              ? { refresh_truth_violations: postGuardRefreshViolations }
              : {}),
            ...memoryUnifiedGuardNoSendTelemetry(unifiedGuard, postGuardVerbatimMissing),
          },
          logTag: args.logTag,
          requiredVerbatimMissing: postGuardVerbatimMissing,
          refreshTruthViolation: postGuardRefreshViolations[0] ?? null,
          sendTimeEngagementRecordedBeforeSms: false,
        });
      console.warn(`[sms-inbound-coach] ${args.logTag}_unified_final_guard_no_send`, {
        message_sid: args.job.message_sid,
        commitment_id: args.commitment.id,
        route_purpose: ug.routePurpose,
        branch_name: ug.branchName,
        no_send_reason: noSendReason,
        no_send_stage: noSendStage,
        ...(memoryTruthUnified ? { memory_no_send_truth: memoryTruthUnified } : {}),
        ...(pendingTruthUnified ? { pending_resolution_no_send_truth: pendingTruthUnified } : {}),
        ...(refreshTruthUnified ? { refresh_no_send_truth: refreshTruthUnified } : {}),
      });
      return { ok: false };
    }
    gatedBody = unifiedGuard.body;
  }

  const threadMemoryCtx: InboundCoachReplyThreadMemoryContext = {
    commitmentId: args.commitment.id,
    expectedAnswerType: args.relationshipFacts.thread.expected_reply_semantics,
    meaningShadow: args.meaningShadow ?? null,
  };
  const now = new Date().toISOString();
  const { data: persistedLane } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: gatedBody,
      status: "reply_ready",
      next_retry_at: now,
      updated_at: now,
      last_error: null,
    })
    .eq("message_sid", args.job.message_sid)
    .eq("status", "processing")
    .select()
    .maybeSingle();

  if (!persistedLane) {
    const j2 = await loadJob(args.job.message_sid);
    if (j2?.reply_body?.trim()) {
      await maybePersistInboundWinRecognitionBundle({
        bundle: args.winRecognition,
        clerkUserId: args.userId,
        messageSid: args.job.message_sid,
        activeCommitmentId: args.commitment.id,
        fallbackOccurredAtIso: args.job.created_at ?? null,
        branch: args.branchName,
      });
      await commitAndSendInboundCoachReply(j2, args.userId, threadMemoryCtx);
      return { ok: true, sentBody: j2.reply_body.trim() };
    }
    throw new Error(`${args.logTag}_reply_ready_persist_failed`);
  }
  const fresh = (await loadJob(args.job.message_sid)) ?? args.job;
  await maybePersistInboundWinRecognitionBundle({
    bundle: args.winRecognition,
    clerkUserId: args.userId,
    messageSid: args.job.message_sid,
    activeCommitmentId: args.commitment.id,
    fallbackOccurredAtIso: args.job.created_at ?? null,
    branch: args.branchName,
  });
  await commitAndSendInboundCoachReply(fresh, args.userId, threadMemoryCtx);
  console.info(`[sms-inbound-coach] ${args.logTag}_lane_sent`, {
    message_sid: args.job.message_sid,
    commitment_id: args.commitment.id,
    inbound_v3_lane_used: true,
    route_purpose: args.relationshipFacts.route_purpose,
    branch_migrated_to_lane: true,
    branch_name: args.branchName,
    v3_lane_reply_source: "v3_inbound_relationship_lane",
    v3_candidate_body: gatedBody.slice(0, 500),
    refresh_facts_summary: slimRefreshFactsForTelemetry(args.relationshipFacts.refresh_facts ?? null),
    pending_resolution_facts_summary: slimPendingResolutionFactsForTelemetry(
      args.relationshipFacts.pending_resolution_facts ?? null
    ),
    memory_confirmation_facts_summary: slimMemoryConfirmationFactsForTelemetry(
      args.relationshipFacts.memory_confirmation_facts ?? null
    ),
    required_verbatim_substrings: args.relationshipFacts.constraints.required_verbatim_substrings ?? null,
    required_meaning_summary: args.relationshipFacts.constraints.required_meaning_summary ?? null,
    north_star_gate: {
      original_body: voicePack.northStarMeta.originalBody,
      final_body: voicePack.northStarVisibleBody,
      north_star_gate_source: voicePack.northStarMeta.source,
      north_star_gate_reasons: voicePack.northStarMeta.blockedReasons,
      ...pickNorthStarWriterAttributionFields(voicePack.northStarMeta),
    },
    final_voice_gate: voicePack.voice.metadata,
    should_send: true,
    twilio_send_attempted: true,
  });
  return { ok: true, sentBody: gatedBody };
}

const REFRESH_LANE_SUMMARY = {
  alreadyApplied: "Server reports this refresh inbound was already applied for the active step.",
  inactiveIdentity: "No active identity refresh step matched this reply.",
  inactiveCommitment: "No active commitment refresh step matched this reply.",
  identityStillAdvance: "User confirmed identity still fits; server advanced refresh session toward commitment alignment.",
  identityChangeHandoff: "User chose to change identity context; server opened guided resolution handoff.",
  identityClarify: "Ambiguous identity refresh reply; server consumed a clarification turn and re-prompted.",
  identityAborted: "Identity refresh clarifications exhausted; server closed the step without saving ambiguous context.",
  commitmentKeep: "User chose to keep the current daily commitment bar; server recorded keep.",
  commitmentTightenHandoff: "User chose to tighten the bar; server opened guided tighten flow.",
  commitmentNewHandoff: "User chose a new daily bar; server opened guided replace flow.",
  commitmentClarify: "Ambiguous commitment refresh reply; server consumed a clarification turn and re-prompted.",
  commitmentAborted: "Commitment refresh clarifications exhausted; server closed the step without overwriting the bar.",
} as const;

const REFRESH_LANE_INTENTS = {
  identity_already_applied: {
    routePurpose: "refresh_identity" as const,
    branchName: "refresh_identity_already_applied",
    summary: REFRESH_LANE_SUMMARY.alreadyApplied,
  },
  identity_inactive_step: {
    routePurpose: "refresh_identity" as const,
    branchName: "refresh_identity_inactive_step",
    summary: REFRESH_LANE_SUMMARY.inactiveIdentity,
  },
  identity_still_commitment_prompt: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_identity_still_commitment_prompt",
    summary: REFRESH_LANE_SUMMARY.identityStillAdvance,
  },
  identity_change_handoff: {
    routePurpose: "refresh_identity" as const,
    branchName: "refresh_identity_change_guided_handoff",
    summary: REFRESH_LANE_SUMMARY.identityChangeHandoff,
  },
  identity_clarify_prompt: {
    routePurpose: "refresh_clarification" as const,
    branchName: "refresh_identity_clarify_reprompt",
    summary: REFRESH_LANE_SUMMARY.identityClarify,
  },
  identity_aborted_unclear: {
    routePurpose: "refresh_identity" as const,
    branchName: "refresh_identity_aborted_unclear",
    summary: REFRESH_LANE_SUMMARY.identityAborted,
  },
  commitment_already_applied: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_commitment_already_applied",
    summary: REFRESH_LANE_SUMMARY.alreadyApplied,
  },
  commitment_inactive_step: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_commitment_inactive_step",
    summary: REFRESH_LANE_SUMMARY.inactiveCommitment,
  },
  commitment_keep_ack: {
    routePurpose: "refresh_confirmation" as const,
    branchName: "refresh_commitment_keep_ack",
    summary: REFRESH_LANE_SUMMARY.commitmentKeep,
  },
  commitment_tighten_handoff: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_commitment_tighten_handoff",
    summary: REFRESH_LANE_SUMMARY.commitmentTightenHandoff,
  },
  commitment_new_handoff: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_commitment_new_handoff",
    summary: REFRESH_LANE_SUMMARY.commitmentNewHandoff,
  },
  commitment_clarify_prompt: {
    routePurpose: "refresh_clarification" as const,
    branchName: "refresh_commitment_clarify_reprompt",
    summary: REFRESH_LANE_SUMMARY.commitmentClarify,
  },
  commitment_aborted_unclear: {
    routePurpose: "refresh_commitment" as const,
    branchName: "refresh_commitment_aborted_unclear",
    summary: REFRESH_LANE_SUMMARY.commitmentAborted,
  },
} as const;

type RefreshLaneIntent = keyof typeof REFRESH_LANE_INTENTS;

type RefreshIdentityTruthContext = {
  refreshSessionId?: string | null;
  stateMutationCompletedBeforeSms: boolean;
  refreshSessionAdvancedBeforeSms?: boolean;
  identityUpdatedBeforeSms?: boolean;
  pendingCreatedBeforeSms?: boolean;
  refreshClearedBeforeSms?: boolean;
  commitmentPromptDeliveredBeforeSms?: boolean;
  refreshClarificationConsumedBeforeSms?: boolean;
  requiredVerbatimSubstrings?: string[] | null;
  mutationFlags: RefreshPostUnifiedMutationFlags;
};

type RefreshCommitmentTruthContext = {
  refreshSessionId?: string | null;
  stateMutationCompletedBeforeSms: boolean;
  commitmentUpdatedBeforeSms?: boolean;
  commitmentKeepRecordedBeforeSms?: boolean;
  pendingCreatedBeforeSms?: boolean;
  pendingResolutionKind?: string | null;
  refreshClearedBeforeSms?: boolean;
  refreshClarificationConsumedBeforeSms?: boolean;
  sideEffectsRecordedBeforeSms?: boolean;
  requiredVerbatimSubstrings?: string[] | null;
  mutationFlags: RefreshPostUnifiedMutationFlags;
};

async function persistRefreshSmsLaneAndSend(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  machineBody: string;
  inboundRaw: string;
  laneIntent: RefreshLaneIntent;
  identityTruthContext?: RefreshIdentityTruthContext | null;
  commitmentTruthContext?: RefreshCommitmentTruthContext | null;
}): Promise<{ ok: true; sentBody: string } | { ok: false }> {
  const meta = REFRESH_LANE_INTENTS[args.laneIntent];
  const session = parseRefreshSession(args.commitment.refresh_session);
  const token =
    session != null
      ? parseRefreshInboundWithNaturalLanguage(args.inboundRaw.trim(), session.step)
      : "UNKNOWN";
  const exactToken = parseRefreshInboundToken(args.inboundRaw.trim());
  const identityIntent = isRefreshIdentityLaneIntent(args.laneIntent) ? args.laneIntent : null;
  const commitmentIntent = isRefreshCommitmentLaneIntent(args.laneIntent) ? args.laneIntent : null;
  const requiredMeaningSummary =
    identityIntent != null
      ? buildRefreshIdentityRequiredMeaningSummary(identityIntent)
      : commitmentIntent != null
        ? buildRefreshCommitmentRequiredMeaningSummary(commitmentIntent)
        : null;
  const requiredVerbatimSubstrings =
    args.identityTruthContext?.requiredVerbatimSubstrings ??
    args.commitmentTruthContext?.requiredVerbatimSubstrings ??
    null;
  const refreshFacts: InboundV3RefreshFacts = {
    refresh_step: session?.step ?? "unknown",
    expected_answer: exactToken !== "UNKNOWN" ? exactToken : String(token),
    user_answer_type: String(token),
    state_transition_summary: meta.summary,
    legacy_refresh_reply_preview: args.machineBody.trim().slice(0, 500),
    ...(requiredVerbatimSubstrings?.length
      ? { required_verbatim_substrings: requiredVerbatimSubstrings }
      : {}),
    ...(requiredMeaningSummary ? { required_meaning_summary: requiredMeaningSummary } : {}),
  };
  const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    timezone: args.timezone,
    inboundRaw: args.inboundRaw,
    splitSuppressedMessageSids: [],
    routePurpose: meta.routePurpose,
    branchName: meta.branchName,
    wave11MemoryConfirmationPending: false,
    refreshFacts,
  });

  let unifiedFinalGuard: InboundLaneUnifiedFinalGuardConfig | undefined;
  if (
    (identityIntent != null && args.identityTruthContext) ||
    (commitmentIntent != null && args.commitmentTruthContext)
  ) {
    const outcomeClaimEvidence = await buildMemoryLaneOutcomeClaimEvidence({
      inboundRaw: args.inboundRaw,
      commitment: args.commitment,
      contextPacket,
      relationshipFacts: facts,
    });
    const refreshNoSendTruthPolicy: RefreshNoSendTruthPolicyContext =
      identityIntent != null && args.identityTruthContext
        ? buildRefreshIdentityNoSendTruthPolicyContext({
            refreshIntent: identityIntent,
            commitmentId: args.commitment.id,
            clerkUserId: args.userId,
            inboundMessageSid: args.job.message_sid,
            refreshSessionId:
              args.identityTruthContext.refreshSessionId ?? session?.session_id ?? null,
            stateMutationCompletedBeforeSms:
              args.identityTruthContext.stateMutationCompletedBeforeSms,
            refreshSessionAdvancedBeforeSms:
              args.identityTruthContext.refreshSessionAdvancedBeforeSms,
            identityUpdatedBeforeSms: args.identityTruthContext.identityUpdatedBeforeSms,
            pendingCreatedBeforeSms: args.identityTruthContext.pendingCreatedBeforeSms,
            refreshClearedBeforeSms: args.identityTruthContext.refreshClearedBeforeSms,
            commitmentPromptDeliveredBeforeSms:
              args.identityTruthContext.commitmentPromptDeliveredBeforeSms,
            refreshClarificationConsumedBeforeSms:
              args.identityTruthContext.refreshClarificationConsumedBeforeSms,
            stateTransitionSummary: meta.summary,
          })
        : buildRefreshCommitmentNoSendTruthPolicyContext({
            refreshIntent: commitmentIntent!,
            commitmentId: args.commitment.id,
            clerkUserId: args.userId,
            inboundMessageSid: args.job.message_sid,
            refreshSessionId:
              args.commitmentTruthContext!.refreshSessionId ?? session?.session_id ?? null,
            stateMutationCompletedBeforeSms:
              args.commitmentTruthContext!.stateMutationCompletedBeforeSms,
            commitmentUpdatedBeforeSms: args.commitmentTruthContext!.commitmentUpdatedBeforeSms,
            commitmentKeepRecordedBeforeSms:
              args.commitmentTruthContext!.commitmentKeepRecordedBeforeSms,
            pendingCreatedBeforeSms: args.commitmentTruthContext!.pendingCreatedBeforeSms,
            pendingResolutionKind: args.commitmentTruthContext!.pendingResolutionKind,
            refreshClearedBeforeSms: args.commitmentTruthContext!.refreshClearedBeforeSms,
            refreshClarificationConsumedBeforeSms:
              args.commitmentTruthContext!.refreshClarificationConsumedBeforeSms,
            sideEffectsRecordedBeforeSms: args.commitmentTruthContext!.sideEffectsRecordedBeforeSms,
            stateTransitionSummary: meta.summary,
          });
    const truthContext = args.identityTruthContext ?? args.commitmentTruthContext!;
    unifiedFinalGuard = {
      mode: "transactional_coaching_limited",
      routePurpose: meta.routePurpose,
      branchName: meta.branchName,
      outcomeClaimEvidence,
      refreshNoSendTruthPolicy,
      refreshPostUnifiedRecheck: {
        mutationFlags: truthContext.mutationFlags,
        requiredVerbatimSubstrings:
          requiredVerbatimSubstrings ?? facts.constraints.required_verbatim_substrings ?? null,
        requiredMeaningSummary: requiredMeaningSummary,
      },
    };
  }

  return persistInboundV3RelationshipLaneReplyReadyAndSend({
    job: args.job,
    userId: args.userId,
    commitment: args.commitment,
    timezone: args.timezone,
    splitSuppressedMessageSids: [],
    inboundRaw: args.inboundRaw,
    relationshipFacts: facts,
    winRecognition,
    telemetry_fact_sources: [
      "parseRefreshSession",
      "classifyV2InboundReply",
      "buildInboundNorthStarContextPacket",
      "buildMinimalInboundTranscriptLines",
      "v2_refresh_machine_body_legacy_preview_only",
    ],
    northStarChannel: "refresh",
    contextPacket,
    branchName: meta.branchName,
    logTag: "refresh",
    meaningShadow: buildCoachingRefreshMeaningShadow({
      commitmentId: args.commitment.id,
      refreshStep: session?.step ?? "unknown",
      userAnswerToken: exactToken !== "UNKNOWN" ? exactToken : String(token),
      classifierEventType: classifyV2InboundReply(args.inboundRaw.trim()).eventType,
    }),
    unifiedFinalGuard,
  });
}

/**
 * Wave 9.1 — After SMS pending-resolution handler runs, merge bounded memory snapshot into payload (CAS).
 */
async function mergeInboundMemoryIntoSmsPendingResolution(args: {
  job: JobRow;
  userId: string;
  commitmentAfterHandle: ActiveV2CommitmentRow;
  timezone: string;
}): Promise<void> {
  if (!isV2InboundMemorySignalsEnabled()) return;
  const raw = (args.job.raw_body || "").trim();
  if (!shouldAttemptInboundMemorySignalInterpretation(raw, { forceBecauseInterpretation: false })) return;

  const c = (await getActiveCommitment(args.userId)) ?? args.commitmentAfterHandle;
  if (!isSmsInboundPendingResolutionActionable(c)) return;
  const pend = getPendingResolutionOrNull(c);
  if (!pend?.payload || pend.payload.source !== "sms_inbound") return;

  const { data: pr } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name, people_summary, responsibility, identity_anchor_text, identity_source")
    .eq("clerk_user_id", args.userId)
    .maybeSingle();

  const preferredName =
    typeof pr?.preferred_name === "string" ? pr.preferred_name : null;
  const peopleSummary =
    typeof pr?.people_summary === "string" && pr.people_summary.trim()
      ? pr.people_summary.trim()
      : null;
  const responsibility =
    typeof pr?.responsibility === "string" && pr.responsibility.trim()
      ? pr.responsibility.trim()
      : null;
  const identityAnchorText =
    typeof pr?.identity_anchor_text === "string" ? pr.identity_anchor_text.trim() : null;
  const profileIdentitySource =
    typeof pr?.identity_source === "string" ? pr.identity_source.trim() : null;

  const coachingMemory = await loadV2CoachingMemoryForPrompt(c.id);
  const recentEvents = await getRecentV2EventsForAi(c.id);
  const convPack = await buildV2SmsConversationContextPack({
    clerkUserId: args.userId,
    commitmentId: c.id,
    commitment: c,
    timezone: args.timezone,
    currentInboundText: raw,
    preloadedCoachingMemory: coachingMemory,
    preloadedEventsNewestFirst: recentEvents,
  });

  const memRes = await interpretV2InboundMemorySignals({
    userMessage: raw,
    commitment: c,
    coachingMemory,
    preferredName,
    peopleSummaryToneHint: peopleSummary,
    responsibilityToneHint: responsibility,
    identityAnchorQuotablePreview:
      identityAnchorText && isQuotableIdentitySource(profileIdentitySource)
        ? identityAnchorText.slice(0, 200)
        : null,
    identitySource: profileIdentitySource,
    recentSmsContextBlock: convPack.promptBlock,
    effectiveAsk: getEffectiveCoachingAsk(c),
  });

  const stored = buildStoredMemorySignalPayload({ result: memRes });
  if (stored.memory_signal_detected !== true) return;

  const merged = await mergeSmsPendingResolutionPayload({
    commitmentId: c.id,
    merge: (prev) => ({
      ...prev,
      memory_signal_snapshot: pickBoundedMemorySnapshotForPending(stored),
      last_inbound_memory_signal_at: new Date().toISOString(),
    }),
  });

  if (!merged.ok) {
    console.warn("[v9.1-memory-signals] sms_pending_merge_failed", {
      commitment_id: c.id,
      error: merged.error,
    });
  }
}

/**
 * Wave 11 — Reply to pending memory confirmation (identity / relationship) before normal accountability.
 * Does not consume strong yes/no/partial accountability classifications.
 */
async function processV2MemoryConfirmationInbound(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string,
  classification: ReturnType<typeof classifyV2InboundReply>
): Promise<boolean> {
  if (!isV2InboundMemorySignalsEnabled()) return false;
  const raw = (job.raw_body || "").trim();
  if (!raw) return false;

  const lowSys = raw.trim().toLowerCase();
  if (/^(stop|start|help|unstop|cancel)$/i.test(lowSys)) {
    return false;
  }

  if (isStrongV2YesNoOutcome(classification.eventType)) {
    return false;
  }

  const pending = await fetchLatestAwaitingMemoryConfirmation(commitment.id);
  if (!pending) return false;

  const replyKind = parseMemoryConfirmationReply(raw);

  const candidateSummary = JSON.stringify({
    pending_kind: pending.pendingKind,
    has_identity_candidate: Boolean(pending.candidateIdentityAnchorText?.trim()),
    has_people_candidate: Boolean(pending.candidatePeopleSummary?.trim()),
    has_responsibility_candidate: Boolean(pending.candidateResponsibility?.trim()),
  }).slice(0, 400);

  if (replyKind === "ambiguous") {
    const legacyMachine =
      "Should I remember that going forward, or leave the current profile as-is?";
    const memFacts: InboundV3MemoryConfirmationFacts = {
      pending_memory_kind: pending.pendingKind,
      candidate_memory_fields: candidateSummary,
      user_confirmation_parse: "ambiguous",
      memory_applied: false,
      memory_declined: false,
      ambiguous: true,
      legacy_memory_reply_preview: legacyMachine,
      memory_proof_structured_hint: null,
    };
    const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
      job,
      userId,
      commitment,
      timezone,
      inboundRaw: raw,
      splitSuppressedMessageSids: [],
      routePurpose: "memory_clarification",
      branchName: "wave11_memory_ambiguous",
      wave11MemoryConfirmationPending: true,
      memoryConfirmationFacts: memFacts,
    });
    const outcomeClaimEvidenceAmb = await buildMemoryLaneOutcomeClaimEvidence({
      inboundRaw: raw,
      commitment,
      contextPacket,
      relationshipFacts: facts,
    });
    const sendAmb = await persistInboundV3RelationshipLaneReplyReadyAndSend({
      job,
      userId,
      commitment,
      timezone,
      splitSuppressedMessageSids: [],
      inboundRaw: raw,
      relationshipFacts: facts,
      winRecognition,
      telemetry_fact_sources: [
        "fetchLatestAwaitingMemoryConfirmation",
        "parseMemoryConfirmationReply",
        "v2_memory_confirmation_machine_legacy_preview_only",
      ],
      northStarChannel: "memory_confirmation",
      contextPacket,
      branchName: "wave11_memory_ambiguous",
      logTag: "memory_clarification",
      meaningShadow: buildMemoryConfirmationMeaningShadow({
        commitmentId: commitment.id,
        route: MEANING_INTERPRETER_ROUTES.memory_clarification,
        memoryPendingKind: pending.pendingKind,
        confirmationParse: "ambiguous",
        memoryApplied: false,
        classifierEventType: classification.eventType,
      }),
      unifiedFinalGuard: {
        mode: "transactional_coaching_limited",
        routePurpose: "memory_clarification",
        branchName: "wave11_memory_ambiguous",
        outcomeClaimEvidence: outcomeClaimEvidenceAmb,
        memoryNoSendTruthPolicy: {
          branch: "ambiguous",
          commitmentId: commitment.id,
          clerkUserId: userId,
          inboundMessageSid: job.message_sid,
          pendingSourceMessageSid: pending.sourceMessageSid,
          pendingEventId: pending.eventId,
        },
      },
    });
    if (!sendAmb.ok) {
      return true;
    }
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    await insertWave11MemoryResolutionEvent({
      commitmentId: commitment.id,
      clerkUserId: userId,
      inboundMessageSid: job.message_sid,
      resolvedPendingSourceMessageSid: pending.sourceMessageSid,
      outcome: "ambiguous_clarify",
      priorEventId: pending.eventId,
      appliedIdentity: false,
      appliedPeopleSummary: false,
      appliedResponsibility: false,
    });
    return true;
  }

  if (replyKind === "no") {
    const legacyDecline = "Got it. I won’t save that. We’ll keep the current context.";
    const memFacts: InboundV3MemoryConfirmationFacts = {
      pending_memory_kind: pending.pendingKind,
      candidate_memory_fields: candidateSummary,
      user_confirmation_parse: "no",
      memory_applied: false,
      memory_declined: true,
      ambiguous: false,
      legacy_memory_reply_preview: legacyDecline,
      memory_proof_structured_hint: null,
    };
    const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
      job,
      userId,
      commitment,
      timezone,
      inboundRaw: raw,
      splitSuppressedMessageSids: [],
      routePurpose: "memory_decline",
      branchName: "wave11_memory_declined",
      wave11MemoryConfirmationPending: true,
      memoryConfirmationFacts: memFacts,
    });
    const outcomeClaimEvidenceDecl = await buildMemoryLaneOutcomeClaimEvidence({
      inboundRaw: raw,
      commitment,
      contextPacket,
      relationshipFacts: facts,
    });
    const sendDecl = await persistInboundV3RelationshipLaneReplyReadyAndSend({
      job,
      userId,
      commitment,
      timezone,
      splitSuppressedMessageSids: [],
      inboundRaw: raw,
      relationshipFacts: facts,
      winRecognition,
      telemetry_fact_sources: [
        "fetchLatestAwaitingMemoryConfirmation",
        "parseMemoryConfirmationReply",
        "v2_memory_confirmation_machine_legacy_preview_only",
      ],
      northStarChannel: "memory_confirmation",
      contextPacket,
      branchName: "wave11_memory_declined",
      logTag: "memory_decline",
      meaningShadow: buildMemoryConfirmationMeaningShadow({
        commitmentId: commitment.id,
        route: MEANING_INTERPRETER_ROUTES.memory_confirmation,
        memoryPendingKind: pending.pendingKind,
        confirmationParse: "no",
        memoryApplied: false,
        classifierEventType: classification.eventType,
      }),
      unifiedFinalGuard: {
        mode: "transactional_coaching_limited",
        routePurpose: "memory_decline",
        branchName: "wave11_memory_declined",
        outcomeClaimEvidence: outcomeClaimEvidenceDecl,
        memoryNoSendTruthPolicy: {
          branch: "decline",
          commitmentId: commitment.id,
          clerkUserId: userId,
          inboundMessageSid: job.message_sid,
          pendingSourceMessageSid: pending.sourceMessageSid,
          pendingEventId: pending.eventId,
        },
      },
    });
    if (!sendDecl.ok) {
      return true;
    }
    await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
    await insertWave11MemoryResolutionEvent({
      commitmentId: commitment.id,
      clerkUserId: userId,
      inboundMessageSid: job.message_sid,
      resolvedPendingSourceMessageSid: pending.sourceMessageSid,
      outcome: "declined",
      priorEventId: pending.eventId,
      appliedIdentity: false,
      appliedPeopleSummary: false,
      appliedResponsibility: false,
    });
    return true;
  }

  const applied = await applyWave11ConfirmedProfileUpdates({ clerkUserId: userId, pending });
  const anyApplied = applied.appliedIdentity || applied.appliedPeopleSummary || applied.appliedResponsibility;

  const legacyAck = anyApplied
    ? "Got it. I’ll remember that going forward."
    : "I couldn’t safely save that from what we have on file. We’ll keep your current profile as-is.";

  const memProofMeta = anyApplied
    ? buildProofMomentForMemoryUpdated({
        appliedIdentity: applied.appliedIdentity,
        appliedPeopleSummary: applied.appliedPeopleSummary,
        appliedResponsibility: applied.appliedResponsibility,
      })
    : null;
  const proofHint =
    memProofMeta != null ? JSON.stringify(proofMomentPayloadFields(memProofMeta)).slice(0, 500) : null;

  const memFacts: InboundV3MemoryConfirmationFacts = {
    pending_memory_kind: pending.pendingKind,
    candidate_memory_fields: candidateSummary,
    user_confirmation_parse: "yes",
    memory_applied: anyApplied,
    memory_declined: false,
    ambiguous: false,
    legacy_memory_reply_preview: legacyAck,
    memory_proof_structured_hint: proofHint,
  };
  const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
    job,
    userId,
    commitment,
    timezone,
    inboundRaw: raw,
    splitSuppressedMessageSids: [],
    routePurpose: "memory_confirmation",
    branchName: "wave11_memory_confirmed",
    wave11MemoryConfirmationPending: true,
    memoryConfirmationFacts: memFacts,
  });
  const outcomeClaimEvidenceYes = await buildMemoryLaneOutcomeClaimEvidence({
    inboundRaw: raw,
    commitment,
    contextPacket,
    relationshipFacts: facts,
  });
  const sendYes = await persistInboundV3RelationshipLaneReplyReadyAndSend({
    job,
    userId,
    commitment,
    timezone,
    splitSuppressedMessageSids: [],
    inboundRaw: raw,
    relationshipFacts: facts,
    winRecognition,
    telemetry_fact_sources: [
      "fetchLatestAwaitingMemoryConfirmation",
      "parseMemoryConfirmationReply",
      "applyWave11ConfirmedProfileUpdates",
      "v2_memory_confirmation_machine_legacy_preview_only",
    ],
    northStarChannel: "memory_confirmation",
    contextPacket,
    branchName: "wave11_memory_confirmed",
    logTag: "memory_confirmation",
    meaningShadow: buildMemoryConfirmationMeaningShadow({
      commitmentId: commitment.id,
      route: MEANING_INTERPRETER_ROUTES.memory_confirmation,
      memoryPendingKind: pending.pendingKind,
      confirmationParse: "yes",
      memoryApplied: anyApplied,
      classifierEventType: classification.eventType,
    }),
    unifiedFinalGuard: {
      mode: "transactional_coaching_limited",
      routePurpose: "memory_confirmation",
      branchName: "wave11_memory_confirmed",
      outcomeClaimEvidence: outcomeClaimEvidenceYes,
      memoryNoSendTruthPolicy: {
        branch: "yes",
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        pendingSourceMessageSid: pending.sourceMessageSid,
        pendingEventId: pending.eventId,
        applied,
        anyApplied,
      },
    },
  });
  if (!sendYes.ok) {
    return true;
  }
  await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
  if (anyApplied) {
    await recomputeV2CoachingMemory(commitment.id, {
      reasonCode: "wave11_sms_memory_confirmation",
    });
  }
  await insertWave11MemoryResolutionEvent({
    commitmentId: commitment.id,
    clerkUserId: userId,
    inboundMessageSid: job.message_sid,
    resolvedPendingSourceMessageSid: pending.sourceMessageSid,
    outcome: "confirmed",
    priorEventId: pending.eventId,
    appliedIdentity: applied.appliedIdentity,
    appliedPeopleSummary: applied.appliedPeopleSummary,
    appliedResponsibility: applied.appliedResponsibility,
  });
  return true;
}

async function sendSolGoalChangeOwnedPendingInboundReply(args: {
  job: JobRow;
  userId: string;
  timezone: string;
  clerkTimezone?: unknown;
  inboundRaw: string;
  commitment: ActiveV2CommitmentRow;
  authorization: SolGoalChangeConfirmationAuthorization;
  forensics: Record<string, unknown>;
  consequence: string;
  decisionReason: string;
  coachingMoveSource: string;
  branchName: string;
  laneTag: string;
}): Promise<void> {
  const { job, userId, timezone, inboundRaw, commitment, authorization } = args;
  const fallbackRaw =
    tryBuildAuthorizedGoalChangeWriterFailureFallback(authorization) ??
    buildSolGoalChangePendingConfirmFallbackBody(authorization);
  const fallbackGuarded = applyGoalChangeMachineBodySafety({
    body: fallbackRaw,
    authorization,
  });
  let body = fallbackGuarded.body;
  let photoRequested = false;
  let candidatePhotoTargetWinId: string | null = null;
  let laneMetadata: Record<string, unknown> = {
    ...args.forensics,
    [args.laneTag]: true,
    consequence: args.consequence,
    goal_change_apply_authorized: authorization.goal_change_apply_authorized,
    goal_change_confirmation_authorized: authorization.goal_change_confirmation_authorized,
  };

  try {
    const recentEventsPr = await getRecentV2EventsForAi(commitment.id);
    const gated = {
      mode: "use_deterministic" as const,
      final_event_type: "user_partial" as const,
      decision_reason: args.decisionReason,
      confidence_used: null,
      should_write_outcome_event: false,
      should_open_blocker_capture: false,
      reply_style: "normal_outcome" as const,
      overrode_deterministic: false,
    };
    const solTurn = await runInboundSolRelationshipTurn({
      clerkUserId: userId,
      timezone,
      clerkTimezone: args.clerkTimezone,
      commitment,
      latestInboundText: inboundRaw,
      messageSid: job.message_sid,
      recentEventsNewestFirst: recentEventsPr,
      gatedDecision: gated,
      classifierEventType: classifyV2InboundReply(inboundRaw).eventType,
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: true,
      memberTurnToken: job.member_turn_token ?? null,
      pendingConfirmationConflict: isSmsInboundPendingResolutionActionable(commitment),
      receivedAt: job.created_at ?? null,
      currentTurnMessageSids: [job.message_sid],
      goalChangeConfirmationAuthorization: authorization,
    });
    laneMetadata = { ...laneMetadata, ...solTurn.forensics };
    if (solTurn.shouldSend && solTurn.body?.trim()) {
      body = solTurn.body.trim();
    }
    photoRequested = solTurn.photoRequested === true;
    candidatePhotoTargetWinId = solTurn.candidatePhotoTargetWinId;
  } catch (e) {
    console.warn(`[${args.branchName}] writer_failed_closed`, {
      message_sid: job.message_sid,
      commitment_id: commitment.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  const pauseNotice = await exceptionalPauseConfirmationForJob(job.message_sid);
  if (pauseNotice && !body.includes(pauseNotice)) {
    body = `${body.trim()}\n\n${pauseNotice}`.trim();
  }

  const now = new Date().toISOString();
  const { data: persisted } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      reply_body: body,
      status: "reply_ready",
      next_retry_at: now,
      updated_at: now,
      last_error: null,
    })
    .eq("message_sid", job.message_sid)
    .eq("status", "processing")
    .select()
    .maybeSingle();

  const threadMemory: InboundCoachReplyThreadMemoryContext = {
    commitmentId: commitment.id,
    expectedAnswerType: null,
    meaningShadow: null,
    photoRequested,
    candidatePhotoTargetWinId,
  };

  await insertInboundTurnTelemetryBestEffort({
    commitmentId: commitment.id,
    clerkUserId: userId,
    messageSid: job.message_sid,
    rawBody: inboundRaw,
    replyBody: body,
    coachingMoveSource: args.coachingMoveSource,
    laneMetadata,
    routePurpose: "pending_resolution",
    branchName: args.branchName,
    visibleSentIntended: true,
    branch: "main",
  });

  if (!persisted) {
    const j2 = await loadJob(job.message_sid);
    if (j2?.reply_body?.trim()) {
      await commitAndSendInboundCoachReply(j2, userId, threadMemory);
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      return;
    }
    throw new Error(`${args.branchName}_reply_ready_persist_failed`);
  }

  const fresh = (await loadJob(job.message_sid)) ?? job;
  await commitAndSendInboundCoachReply(fresh, userId, threadMemory);
  await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
}

async function sendSolGoalChangePendingConfirmInboundReply(args: {
  job: JobRow;
  userId: string;
  timezone: string;
  clerkTimezone?: unknown;
  inboundRaw: string;
  slice3: SolGoalChangePendingConfirmResult;
}): Promise<void> {
  await sendSolGoalChangeOwnedPendingInboundReply({
    job: args.job,
    userId: args.userId,
    timezone: args.timezone,
    clerkTimezone: args.clerkTimezone,
    inboundRaw: args.inboundRaw,
    commitment: args.slice3.commitment,
    authorization: args.slice3.authorization,
    forensics: args.slice3.forensics,
    consequence: args.slice3.consequence,
    decisionReason: "sol_goal_change_pending_confirm",
    coachingMoveSource: "sol_goal_change_pending_confirm",
    branchName: "sol_goal_change_pending_confirm",
    laneTag: "sol_goal_change_pending_confirm",
  });
}

async function sendSolGoalChangeAwaitingCandidateInboundReply(args: {
  job: JobRow;
  userId: string;
  timezone: string;
  clerkTimezone?: unknown;
  inboundRaw: string;
  hallway: SolGoalChangeAwaitingCandidateResult;
}): Promise<void> {
  await sendSolGoalChangeOwnedPendingInboundReply({
    job: args.job,
    userId: args.userId,
    timezone: args.timezone,
    clerkTimezone: args.clerkTimezone,
    inboundRaw: args.inboundRaw,
    commitment: args.hallway.commitment,
    authorization: args.hallway.authorization,
    forensics: args.hallway.forensics,
    consequence: args.hallway.consequence,
    decisionReason: "sol_goal_change_awaiting_candidate",
    coachingMoveSource: "sol_goal_change_awaiting_candidate",
    branchName: "sol_goal_change_awaiting_candidate",
    laneTag: "sol_goal_change_awaiting_candidate",
  });
}

/**
 * Slice 7C — exclusive Sol-owned temp overlay confirmation for tagged pending.
 * Overlay apply only after overlay RPC + post-RPC reload proof + pending clear.
 * Canonical Current Goal never mutates here.
 */
async function sendSolTemporaryOverlayConfirmInboundReply(args: {
  job: JobRow;
  userId: string;
  timezone: string;
  clerkTimezone?: unknown;
  inboundRaw: string;
  confirm: SolTemporaryConfirmResult;
}): Promise<void> {
  await sendSolGoalChangeOwnedPendingInboundReply({
    job: args.job,
    userId: args.userId,
    timezone: args.timezone,
    clerkTimezone: args.clerkTimezone,
    inboundRaw: args.inboundRaw,
    commitment: args.confirm.commitment,
    authorization: args.confirm.authorization,
    forensics: {
      leftover_saved_replace_english: false,
      leftover_candidate_ai_invoked: false,
      parse_sms_confirmation_used: false,
      leftover_tighten_english: false,
      exclusive_temp_confirm: true,
      ...args.confirm.forensics,
    },
    consequence: args.confirm.consequence,
    decisionReason: "sol_temporary_overlay_confirm",
    coachingMoveSource: "sol_temporary_overlay_confirm",
    branchName: "sol_temporary_overlay_confirm",
    laneTag: "sol_temporary_overlay_confirm",
  });
}

/**
 * Slice 6 — malformed saved-replace pending that Sol hallway / Slice 3 cannot own.
 * No English interpretation, no leftover apply, no synonym confirmation.
 */
async function sendDegenerateSavedReplacePendingSafetyReply(args: {
  job: JobRow;
  userId: string;
  timezone: string;
  clerkTimezone?: unknown;
  inboundRaw: string;
  commitment: ActiveV2CommitmentRow;
}): Promise<void> {
  const pending = getPendingResolutionOrNull(args.commitment);
  const payload =
    pending?.payload && pending.payload.source === "sms_inbound"
      ? pending.payload
      : null;
  const smsState = payload?.sms_state ?? "awaiting_candidate";
  const candidate =
    payload?.candidate_behavior_statement?.trim() ||
    payload?.candidate_new_bar?.trim() ||
    payload?.candidate_tightened_bar?.trim() ||
    "";

  let live = args.commitment;
  let consequence = "degenerate_replace_fail_closed";
  if (smsState === "awaiting_confirmation" && !candidate) {
    await mergeSmsPendingResolutionPayload({
      commitmentId: args.commitment.id,
      merge: (prev) => ({
        ...prev,
        sms_state: "awaiting_candidate",
      }),
    });
    live = (await getActiveCommitment(args.userId)) ?? args.commitment;
    consequence = "degenerate_empty_candidate_regress";
  }

  const livePayload = getPendingResolutionOrNull(live)?.payload;
  const liveSmsState =
    livePayload && livePayload.source === "sms_inbound"
      ? livePayload.sms_state ?? "awaiting_candidate"
      : "awaiting_candidate";
  const authorization =
    liveSmsState === "awaiting_candidate"
      ? awaitingCandidateAuthorizationFromReloadedCommitment(live)
      : confirmationAuthorizationFromReloadedCommitment(live);

  await sendSolGoalChangeOwnedPendingInboundReply({
    job: args.job,
    userId: args.userId,
    timezone: args.timezone,
    clerkTimezone: args.clerkTimezone,
    inboundRaw: args.inboundRaw,
    commitment: live,
    authorization,
    forensics: {
      leftover_saved_replace_english: false,
      leftover_candidate_ai_invoked: false,
      parse_sms_confirmation_used: false,
      degenerate_replace_safety: true,
    },
    consequence,
    decisionReason: "sol_goal_change_degenerate_replace_safety",
    coachingMoveSource: "sol_goal_change_degenerate_replace_safety",
    branchName: "sol_goal_change_degenerate_replace_safety",
    laneTag: "sol_goal_change_degenerate_replace_safety",
  });
}

/**
 * Wave 4.1 — SMS pending tighten/replace completion before accountability scoring or overlay consent.
 */
async function processV2SmsInboundPendingResolution(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string,
  clerkTimezone?: unknown
): Promise<boolean | "protective_stop"> {
  let c = commitment;
  const reloaded = await loadCommitmentById({
    clerkUserId: userId,
    commitmentId: commitment.id,
  });
  if (!reloaded.ok) throw new Error("goal_read_failed");
  if (reloaded.commitment) c = reloaded.commitment;
  if (!isSmsInboundPendingResolutionActionable(c)) {
    const active = await readActiveGoals(userId);
    if (!active.ok) throw new Error(`active_goals_${active.error}`);
    const actionable = [];
    for (const goal of active.goals) {
      const loaded = await loadCommitmentById({ clerkUserId: userId, commitmentId: goal.id });
      if (!loaded.ok) throw new Error("goal_read_failed");
      if (loaded.commitment && isSmsInboundPendingResolutionActionable(loaded.commitment)) {
        actionable.push(loaded.commitment);
      }
    }
    if (actionable.length === 1 && actionable[0]) c = actionable[0];
  }

  // Write-back clear expired pending BEFORE the actionable early-return so ghost
  // columns cannot linger when inbound decides the pending is no longer actionable.
  const clearedExpired = await clearPendingResolutionIfExpired(c.id, c);
  if (clearedExpired) {
    c = await reloadOwnedCommitment(c);
  }

  if (!isSmsInboundPendingResolutionActionable(c)) {
    return false;
  }

  const rawPrEarly = (job.raw_body || "").trim();
  const pendingStop = await protectExceptionalLaneStop({
    lane: "pending_completion",
    messageSid: job.message_sid,
    clerkUserId: userId,
    timezone,
    clerkTimezone,
    commitment: c,
    latestInboundText: rawPrEarly,
    receivedAt: job.created_at ?? null,
    currentTurnMessageSids: [job.message_sid],
    memberTurnToken: job.member_turn_token ?? null,
  });
  if (pendingStop.action === "protective_stop") return "protective_stop";

  const slice3 = await runSolGoalChangePendingConfirmForInbound({
    clerkUserId: userId,
    commitment: c,
    inboundRaw: rawPrEarly,
    messageSid: job.message_sid,
    timezone,
  });
  console.info("[sol-goal-change-pending-confirm]", {
    message_sid: job.message_sid,
    commitment_id: slice3.commitment.id,
    handled: slice3.handled,
    consequence: slice3.consequence,
    apply_authorized: slice3.authorization.goal_change_apply_authorized,
    confirmation_authorized: slice3.authorization.goal_change_confirmation_authorized,
    ...slice3.forensics,
  });
  if (slice3.handled) {
    await sendSolGoalChangePendingConfirmInboundReply({
      job,
      userId,
      timezone,
      clerkTimezone,
      inboundRaw: rawPrEarly,
      slice3,
    });
    return true;
  }

  const hallway = await runSolGoalChangeAwaitingCandidateForInbound({
    clerkUserId: userId,
    commitment: c,
    inboundRaw: rawPrEarly,
    messageSid: job.message_sid,
    timezone,
    now: job.created_at ? new Date(job.created_at) : new Date(),
  });
  console.info("[sol-goal-change-awaiting-candidate]", {
    message_sid: job.message_sid,
    commitment_id: hallway.commitment.id,
    handled: hallway.handled,
    consequence: hallway.consequence,
    apply_authorized: hallway.authorization.goal_change_apply_authorized,
    confirmation_authorized: hallway.authorization.goal_change_confirmation_authorized,
    ...hallway.forensics,
  });
  if (hallway.handled) {
    await sendSolGoalChangeAwaitingCandidateInboundReply({
      job,
      userId,
      timezone,
      clerkTimezone,
      inboundRaw: rawPrEarly,
      hallway,
    });
    return true;
  }

  const pendBefore = getPendingResolutionOrNull(c);
  if (
    pendBefore?.kind === "commitment_replace" &&
    pendBefore.payload?.source === "sms_inbound" &&
    isSmsInboundPendingResolutionActionable(c) &&
    c.accountability_phase !== "low_pressure_reactivation"
  ) {
    await sendDegenerateSavedReplacePendingSafetyReply({
      job,
      userId,
      timezone,
      clerkTimezone,
      inboundRaw: rawPrEarly,
      commitment: c,
    });
    return true;
  }

  if (isSolOwnedTemporaryOverlayPending(c)) {
    const confirm = await runSolTemporaryOverlayConfirmForInbound({
      clerkUserId: userId,
      commitment: c,
      inboundRaw: rawPrEarly,
      messageSid: job.message_sid,
      timezone,
      // Semantic/turn time only. Overlay apply/proof uses Date.now() internally.
      now: job.created_at ? new Date(job.created_at) : new Date(),
    });
    console.info("[sol-temporary-overlay-confirm]", {
      message_sid: job.message_sid,
      commitment_id: confirm.commitment.id,
      handled: true,
      consequence: confirm.consequence,
      apply_authorized: confirm.authorization.goal_change_apply_authorized,
      confirmation_authorized: confirm.authorization.goal_change_confirmation_authorized,
      temporary_confirmation_authorized:
        confirm.authorization.temporary_adjustment_confirmation_authorized === true,
      temporary_apply_authorized:
        confirm.authorization.temporary_adjustment_apply_authorized === true,
      ...confirm.forensics,
    });
    await sendSolTemporaryOverlayConfirmInboundReply({
      job,
      userId,
      timezone,
      clerkTimezone,
      inboundRaw: rawPrEarly,
      confirm,
    });
    return true;
  }

  const result = await tryHandleSmsInboundPendingResolution({
    job: { message_sid: job.message_sid, raw_body: job.raw_body },
    clerkUserId: userId,
    commitment: c,
  });

  if (!result.handled) {
    const leftoverPend = getPendingResolutionOrNull(c);
    if (
      leftoverPend?.kind === "commitment_replace" &&
      leftoverPend.payload?.source === "sms_inbound" &&
      isSmsInboundPendingResolutionActionable(c)
    ) {
      await sendDegenerateSavedReplacePendingSafetyReply({
        job,
        userId,
        timezone,
        clerkTimezone,
        inboundRaw: rawPrEarly,
        commitment: c,
      });
      return true;
    }
    return false;
  }

  const rawPr = (job.raw_body || "").trim();
  const cAfter = await reloadOwnedCommitment(c);
  const classificationPr = classifyV2InboundReply(rawPr);
  const pendingConfirmationParse = parseSmsConfirmation(rawPr);
  const pendingConfirmationParseReasonText = pendingConfirmationParseReason(pendingConfirmationParse);
  const pendingConfirmationClassifierDivergence =
    classificationPr.eventType === "user_yes" &&
    (pendingConfirmationParse === "ambiguous" || pendingConfirmationParse === "no");
  const pendingVisible = result.replyBody.trim();
  const snapshot = JSON.stringify({
    title: cAfter.title,
    behavior_preview: (cAfter.behavior_statement ?? "").slice(0, 160),
    effective_ask: getEffectiveCoachingAsk(cAfter, Date.now()).slice(0, 200),
    pending_cleared: !isSmsInboundPendingResolutionActionable(cAfter),
    pending_kind_after: getPendingResolutionOrNull(cAfter)?.kind ?? null,
  }).slice(0, 900);

  const pendingCleared = !isSmsInboundPendingResolutionActionable(cAfter);
  const pendingReplaceApplied =
    pendBefore != null &&
    pendBefore.kind === "commitment_replace" &&
    computePendingCommitmentReplaceApplied({
      commitmentBefore: c,
      commitmentAfter: cAfter,
    });
  const pendingResolutionAppliedForLane =
    result.pendingResolutionApplied || pendingReplaceApplied;

  const pendingFacts: InboundV3PendingResolutionFacts = {
    resolution_type: pendBefore?.kind ?? "unknown",
    pending_action: pendBefore?.kind ?? "unknown",
    user_answer_type: mapPendingConfirmationParseToUserAnswerType(pendingConfirmationParse),
    state_transition_summary: result.stateTransitionSummary,
    updated_commitment_snapshot: snapshot,
    legacy_pending_reply_preview: pendingVisible.slice(0, 500),
    pending_confirmation_parse: pendingConfirmationParse,
    pending_confirmation_parse_reason: pendingConfirmationParseReasonText,
    pending_confirmation_classifier_divergence: pendingConfirmationClassifierDivergence,
  };
  const seasonTransitionFacts = buildInboundSeasonTransitionFacts(result.seasonMutation);

  const wave11MemoryPending =
    (await fetchLatestAwaitingMemoryConfirmation(cAfter.id)) != null;

  const { facts, contextPacket, winRecognition } = await buildTransactionalInboundLaneFactsPackage({
    job,
    userId,
    commitment: cAfter,
    timezone,
    inboundRaw: rawPr,
    splitSuppressedMessageSids: [],
    routePurpose: "pending_resolution",
    branchName: "sms_pending_resolution_complete",
    wave11MemoryConfirmationPending: wave11MemoryPending,
    pendingResolutionFacts: pendingFacts,
    seasonTransitionFacts,
    pendingResolutionAppliedOverride: pendingResolutionAppliedForLane,
    deterministicClassifierOverride: "user_partial",
  });

  const recentEventsPr = await getRecentV2EventsForAi(cAfter.id);
  const memoryPacketPr = facts.thread.memory_packet ?? {};
  const outcomeClaimEvidencePr = buildInboundOutcomeClaimEvidence({
    userMessage: rawPr,
    commitment: cAfter,
    effectiveBehavior: getEffectiveCoachingAsk(cAfter, Date.now()),
    recentEvents: recentEventsPr,
    memoryPacket: memoryPacketPr,
    lastOutboundSmsPreview: contextPacket.latestOutboundBody ?? null,
    latestOpenQuestion: contextPacket.latestOpenQuestion ?? null,
    expectedReplySemantics: facts.thread.expected_reply_semantics ?? null,
    finalEventType: contextPacket.finalEventType ?? null,
  });

  const pendingNoSendTruthPolicy: PendingResolutionNoSendTruthPolicyContext = {
    policyBranch: result.pendingNoSendPolicyBranch,
    pendingResolutionKind: result.pendingResolutionKind,
    commitmentId: cAfter.id,
    clerkUserId: userId,
    inboundMessageSid: job.message_sid,
    pendingResolutionApplied: result.pendingResolutionApplied,
    stateMutationCompletedBeforeSms:
      result.pendingNoSendPolicyBranch === "mutation_applied"
        ? true
        : result.pendingStateMutatedBeforeSms,
    pendingClearedBeforeSms: result.pendingClearedBeforeSms,
    pendingStillActiveAfterPhase1: result.pendingStillActiveAfterPhase1,
    pendingProgressed: result.pendingProgressed,
    stateTransitionSummary: result.stateTransitionSummary,
    seasonTransitionFacts,
  };

  const sendStill = await persistInboundV3RelationshipLaneReplyReadyAndSend({
    job,
    userId,
    commitment: cAfter,
    timezone,
    splitSuppressedMessageSids: [],
    inboundRaw: rawPr,
    relationshipFacts: facts,
    winRecognition,
    telemetry_fact_sources: [
      "getPendingResolutionOrNull",
      "tryHandleSmsInboundPendingResolution",
      "parseSmsConfirmation",
      "classifyV2InboundReply",
      "v2_pending_resolution_legacy_reply_preview_only",
    ],
    northStarChannel: "pending_resolution",
    contextPacket,
    branchName: "sms_pending_resolution_complete",
    logTag: "pending_resolution",
    meaningShadow: buildPendingResolutionMeaningShadow({
      commitmentId: cAfter.id,
      pendingKind: pendBefore?.kind ?? null,
      userAnswerType: mapPendingConfirmationParseToUserAnswerType(pendingConfirmationParse),
      pendingApplied: pendingResolutionAppliedForLane,
      pendingCleared,
      seasonMutationKind: result.seasonMutation?.ok
        ? result.seasonMutation.seasonTransitionApplied
          ? "season_transition"
          : result.seasonMutation.sameSeasonGoalSnapshotSynced
            ? "same_season_sync"
            : "mutation_ok"
        : null,
      behaviorStatement: cAfter.behavior_statement ?? null,
    }),
    unifiedFinalGuard: {
      mode: "transactional_coaching_limited",
      routePurpose: "pending_resolution",
      branchName: "sms_pending_resolution_complete",
      outcomeClaimEvidence: outcomeClaimEvidencePr,
      pendingNoSendTruthPolicy,
    },
  });

  if (!sendStill.ok) {
    return true;
  }

  await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
  await mergeInboundMemoryIntoSmsPendingResolution({
    job,
    userId,
    commitmentAfterHandle: cAfter,
    timezone,
  });
  return true;
}

/**
 * Strict refresh-session SMS flow (no AI interpretation of tokens).
 * Returns true when this inbound was fully handled as refresh traffic.
 */
async function processV2CoachingRefreshInbound(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string
): Promise<boolean> {
  const session = parseRefreshSession(commitment.refresh_session);
  if (!session) return false;
  let expectedCommitmentUpdatedAt = commitment.updated_at;

  const rawTrimmed = (job.raw_body || "").trim();
  const exactToken = parseRefreshInboundToken(rawTrimmed);
  const token = parseRefreshInboundWithNaturalLanguage(rawTrimmed, session.step);
  if (exactToken === "UNKNOWN" && token !== "UNKNOWN") {
    console.info("[sms-inbound-coach] refresh_natural_language_mapped", {
      step: session.step,
      resolved: token,
    });
  }
  if (exactToken === "UNKNOWN" && token === "UNKNOWN") {
    console.info("[sms-inbound-coach] refresh_natural_language_unknown", { step: session.step });
  }

  if (session.step === "identity") {
    if (token === "STILL") {
      await bumpIdentityRefreshCycleAfterRefreshStillReply({ clerkUserId: userId });
      const still = await applyRefreshIdentityStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "still",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!still.ok) {
        if (still.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "identity_already_applied",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (still.result === "state_conflict" || still.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active identity refresh step to update from this reply. Normal checks continue.",
            laneIntent: "identity_inactive_step",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_identity_still_failed:${still.error}`);
      }
      const advanced = advanceSessionToCommitment(session, new Date().toISOString());
      expectedCommitmentUpdatedAt = typeof still.updatedAt === "string" ? still.updatedAt : null;
      const effectiveAsk = getEffectiveCoachingAsk(commitment, Date.now());
      const { body: stepB } = buildRefreshStepCommitmentSms({ effectiveAsk });
      const sendStill = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: stepB,
        laneIntent: "identity_still_commitment_prompt",
        identityTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          refreshSessionAdvancedBeforeSms: true,
          identityUpdatedBeforeSms: true,
          commitmentPromptDeliveredBeforeSms: false,
          requiredVerbatimSubstrings: [`Today's bar: ${effectiveAsk.trim()}`],
          mutationFlags: { identityStill: true, sessionAdvanced: true },
        },
      });
      if (!sendStill.ok) {
        return true;
      }
      const delivered: V2RefreshSessionState = {
        ...advanced,
        commitment_prompt_delivered: true,
      };
      const after = (await loadJob(job.message_sid)) ?? job;
      const outSid =
        typeof after.outbound_message_sid === "string" && after.outbound_message_sid.length > 0
          ? after.outbound_message_sid
          : null;
      if (outSid) {
        const booked = await applyRefreshPromptedPostSendBookkeepingMutation({
          commitmentId: commitment.id,
          clerkUserId: userId,
          messageSid: outSid,
          promptStep: "commitment",
          promptKind: "commitment_daily",
          bodyPreview: sendStill.sentBody.slice(0, 260),
          nextRefreshSession: delivered,
          expectedSessionId: delivered.session_id,
          expectedUpdatedAt: expectedCommitmentUpdatedAt,
        });
        if (!booked.ok) {
          throw new Error(`refresh_still_step_b_bookkeeping_failed:${booked.error}`);
        }
      }
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "inbound_refresh_still",
      });
      return true;
    }

    if (token === "CHANGE") {
      const change = await applyRefreshIdentityStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "change",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!change.ok) {
        if (change.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "identity_already_applied",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (change.result === "state_conflict" || change.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active identity refresh step to update from this reply. Normal checks continue.",
            laneIntent: "identity_inactive_step",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_identity_change_failed:${change.error}`);
      }
      const { body } = buildGuidedResolutionChangeHandoffSms();
      const sendChange = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "identity_change_handoff",
        identityTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          pendingCreatedBeforeSms: true,
          refreshClearedBeforeSms: true,
          mutationFlags: {
            identityChangedHandoff: true,
            pendingCreated: true,
            refreshCleared: true,
          },
        },
      });
      if (sendChange.ok) {
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_refresh_change",
        });
      }
      return true;
    }

    if (session.clarifications_remaining > 0) {
      const clarify = await applyRefreshIdentityStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "clarify_identity",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!clarify.ok) {
        if (clarify.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "identity_already_applied",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (clarify.result === "state_conflict" || clarify.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active identity refresh step to update from this reply. Normal checks continue.",
            laneIntent: "identity_inactive_step",
            identityTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_identity_clarify_failed:${clarify.error}`);
      }
      const { body } = buildRefreshClarifyIdentitySms();
      const sendClarify = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "identity_clarify_prompt",
        identityTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          refreshClarificationConsumedBeforeSms: true,
          mutationFlags: { identityClarify: true },
        },
      });
      if (sendClarify.ok) {
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_refresh_identity_clarify",
        });
      }
      return true;
    }

    const abortIdentity = await applyRefreshIdentityStepResolutionMutation({
      commitmentId: commitment.id,
      clerkUserId: userId,
      inboundMessageSid: job.message_sid,
      resolution: "aborted_unclear",
      expectedSessionId: session.session_id,
      expectedUpdatedAt: commitment.updated_at,
    });
    if (!abortIdentity.ok) {
      if (abortIdentity.result === "already_applied") {
        const sendAlready = await persistRefreshSmsLaneAndSend({
          job,
          userId,
          commitment,
          timezone,
          inboundRaw: rawTrimmed,
          machineBody:
            "Already recorded from a prior reply in this thread. Normal checks continue.",
          laneIntent: "identity_already_applied",
          identityTruthContext: {
            refreshSessionId: session.session_id,
            stateMutationCompletedBeforeSms: false,
            mutationFlags: { alreadyApplied: true },
          },
        });
        if (sendAlready.ok) {
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        }
        return true;
      }
      if (abortIdentity.result === "state_conflict" || abortIdentity.result === "not_found") {
        const sendInactive = await persistRefreshSmsLaneAndSend({
          job,
          userId,
          commitment,
          timezone,
          inboundRaw: rawTrimmed,
          machineBody:
            "No active identity refresh step to update from this reply. Normal checks continue.",
          laneIntent: "identity_inactive_step",
          identityTruthContext: {
            refreshSessionId: session.session_id,
            stateMutationCompletedBeforeSms: false,
            mutationFlags: { inactiveStep: true },
          },
        });
        if (sendInactive.ok) {
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        }
        return true;
      }
      throw new Error(`refresh_identity_aborted_unclear_failed:${abortIdentity.error}`);
    }
    const sendAbort = await persistRefreshSmsLaneAndSend({
      job,
      userId,
      commitment,
      timezone,
      inboundRaw: rawTrimmed,
      machineBody:
        "Closing that alignment check for now—no changes saved from this thread. Normal checks continue.",
      laneIntent: "identity_aborted_unclear",
      identityTruthContext: {
        refreshSessionId: session.session_id,
        stateMutationCompletedBeforeSms: true,
        refreshClearedBeforeSms: true,
        mutationFlags: { identityAborted: true, refreshCleared: true },
      },
    });
    if (sendAbort.ok) {
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "inbound_refresh_identity_aborted_unclear",
      });
    }
    return true;
  }

  if (session.step === "commitment") {
    if (token === "KEEP") {
      const keep = await applyRefreshCommitmentStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "keep",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!keep.ok) {
        if (keep.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "commitment_already_applied",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentAlreadyApplied: true, alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (keep.result === "state_conflict" || keep.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active commitment refresh step to update from this reply. Normal checks continue.",
            laneIntent: "commitment_inactive_step",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentInactive: true, inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_commitment_keep_failed:${keep.error}`);
      }
      await touchCommitmentRefreshPromptedTimestamp(commitment.id);
      const { body } = buildRefreshKeepAckSms();
      const sendKeep = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "commitment_keep_ack",
        commitmentTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          refreshClearedBeforeSms: true,
          commitmentUpdatedBeforeSms: false,
          commitmentKeepRecordedBeforeSms: true,
          sideEffectsRecordedBeforeSms: true,
          mutationFlags: { commitmentKeep: true, refreshCleared: true },
        },
      });
      if (!sendKeep.ok) {
        return true;
      }
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "inbound_refresh_keep",
      });
      return true;
    }

    if (token === "TIGHTEN") {
      const tighten = await applyRefreshCommitmentStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "tighten",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!tighten.ok) {
        if (tighten.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "commitment_already_applied",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentAlreadyApplied: true, alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (tighten.result === "state_conflict" || tighten.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active commitment refresh step to update from this reply. Normal checks continue.",
            laneIntent: "commitment_inactive_step",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentInactive: true, inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_commitment_tighten_failed:${tighten.error}`);
      }
      const { body } = buildGuidedTightenHandoffSms();
      const sendTighten = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "commitment_tighten_handoff",
        commitmentTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          pendingCreatedBeforeSms: true,
          pendingResolutionKind: tighten.pendingResolutionKind ?? "commitment_tighten",
          refreshClearedBeforeSms: true,
          commitmentUpdatedBeforeSms: false,
          mutationFlags: {
            commitmentTightenHandoff: true,
            pendingCreated: true,
            refreshCleared: true,
          },
        },
      });
      if (sendTighten.ok) {
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_refresh_tighten",
        });
      }
      return true;
    }

    if (token === "NEW") {
      const replace = await applyRefreshCommitmentStepResolutionMutation({
        commitmentId: commitment.id,
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        resolution: "new",
        expectedSessionId: session.session_id,
        expectedUpdatedAt: commitment.updated_at,
      });
      if (!replace.ok) {
        if (replace.result === "already_applied") {
          const sendAlready = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "Already recorded from a prior reply in this thread. Normal checks continue.",
            laneIntent: "commitment_already_applied",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentAlreadyApplied: true, alreadyApplied: true },
            },
          });
          if (sendAlready.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        if (replace.result === "state_conflict" || replace.result === "not_found") {
          const sendInactive = await persistRefreshSmsLaneAndSend({
            job,
            userId,
            commitment,
            timezone,
            inboundRaw: rawTrimmed,
            machineBody:
              "No active commitment refresh step to update from this reply. Normal checks continue.",
            laneIntent: "commitment_inactive_step",
            commitmentTruthContext: {
              refreshSessionId: session.session_id,
              stateMutationCompletedBeforeSms: false,
              mutationFlags: { commitmentInactive: true, inactiveStep: true },
            },
          });
          if (sendInactive.ok) {
            await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
          }
          return true;
        }
        throw new Error(`refresh_commitment_new_failed:${replace.error}`);
      }
      const { body } = buildGuidedResolutionNewHandoffSms();
      const sendNew = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "commitment_new_handoff",
        commitmentTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          pendingCreatedBeforeSms: true,
          pendingResolutionKind: replace.pendingResolutionKind ?? "commitment_replace",
          refreshClearedBeforeSms: true,
          commitmentUpdatedBeforeSms: false,
          mutationFlags: {
            commitmentNewHandoff: true,
            pendingCreated: true,
            refreshCleared: true,
          },
        },
      });
      if (sendNew.ok) {
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_refresh_new",
        });
      }
      return true;
    }

    if (session.clarifications_remaining > 0) {
      const nextSess = {
        ...session,
        clarifications_remaining: session.clarifications_remaining - 1,
      };
      expectedCommitmentUpdatedAt = await persistRefreshSession(commitment.id, nextSess, {
        expectedUpdatedAt: expectedCommitmentUpdatedAt,
      });
      const { body } = buildRefreshClarifyCommitmentSms();
      const sendClarify = await persistRefreshSmsLaneAndSend({
        job,
        userId,
        commitment,
        timezone,
        inboundRaw: rawTrimmed,
        machineBody: body,
        laneIntent: "commitment_clarify_prompt",
        commitmentTruthContext: {
          refreshSessionId: session.session_id,
          stateMutationCompletedBeforeSms: true,
          refreshClarificationConsumedBeforeSms: true,
          mutationFlags: { commitmentClarify: true },
        },
      });
      if (sendClarify.ok) {
        await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        await recomputeV2CoachingMemory(commitment.id, {
          reasonCode: "inbound_refresh_commitment_clarify",
        });
      }
      return true;
    }

    const aborted = await applyRefreshCommitmentStepResolutionMutation({
      commitmentId: commitment.id,
      clerkUserId: userId,
      inboundMessageSid: job.message_sid,
      resolution: "aborted_unclear",
      expectedSessionId: session.session_id,
      expectedUpdatedAt: commitment.updated_at,
    });
    if (!aborted.ok) {
      if (aborted.result === "already_applied") {
        const sendAlready = await persistRefreshSmsLaneAndSend({
          job,
          userId,
          commitment,
          timezone,
          inboundRaw: rawTrimmed,
          machineBody:
            "Already recorded from a prior reply in this thread. Normal checks continue.",
          laneIntent: "commitment_already_applied",
          commitmentTruthContext: {
            refreshSessionId: session.session_id,
            stateMutationCompletedBeforeSms: false,
            mutationFlags: { commitmentAlreadyApplied: true, alreadyApplied: true },
          },
        });
        if (sendAlready.ok) {
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        }
        return true;
      }
      if (aborted.result === "state_conflict" || aborted.result === "not_found") {
        const sendInactive = await persistRefreshSmsLaneAndSend({
          job,
          userId,
          commitment,
          timezone,
          inboundRaw: rawTrimmed,
          machineBody:
            "No active commitment refresh step to update from this reply. Normal checks continue.",
          laneIntent: "commitment_inactive_step",
          commitmentTruthContext: {
            refreshSessionId: session.session_id,
            stateMutationCompletedBeforeSms: false,
            mutationFlags: { commitmentInactive: true, inactiveStep: true },
          },
        });
        if (sendInactive.ok) {
          await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
        }
        return true;
      }
      throw new Error(`refresh_commitment_aborted_unclear_failed:${aborted.error}`);
    }
    const sendAbort = await persistRefreshSmsLaneAndSend({
      job,
      userId,
      commitment,
      timezone,
      inboundRaw: rawTrimmed,
      machineBody:
        "Didn’t catch a clear answer on that. Normal checks continue—update the commitment in the app when you’re ready.",
      laneIntent: "commitment_aborted_unclear",
      commitmentTruthContext: {
        refreshSessionId: session.session_id,
        stateMutationCompletedBeforeSms: true,
        refreshClearedBeforeSms: true,
        commitmentUpdatedBeforeSms: false,
        mutationFlags: { commitmentAborted: true, refreshCleared: true },
      },
    });
    if (sendAbort.ok) {
      await recordV2SendTimeProfileInboundEngagement(userId, timezone, new Date());
      await recomputeV2CoachingMemory(commitment.id, {
        reasonCode: "inbound_refresh_commitment_aborted_unclear",
      });
    }
    return true;
  }

  return false;
}

async function processInboundSmsSafetyShortCircuit(
  job: JobRow,
  userId: string,
  commitmentId?: string | null
): Promise<boolean> {
  const raw = (job.raw_body || "").trim();
  if (!raw) return false;

  const safety = classifyInboundSmsSafetyTier(raw, {
    fromPhone: job.from_phone,
    messageSid: job.message_sid,
  });
  if (safety.tier === "safe") return false;

  const safetyBody = buildInboundSmsSafetyReplyBody(safety);
  let outboundSid: string | null = null;

  if (
    safety.shouldSendSafetyReply &&
    safetyBody &&
    !job.sent_at &&
    !job.outbound_message_sid
  ) {
    if (isTwilioReady()) {
      const eligibility = await checkInboundCoachSmsEligibility({
        clerkUserId: userId,
        destinationPhone: job.from_phone,
        messageSid: job.message_sid,
        expectedJobStatuses: [
          "pending",
          "processing",
          "generating_reply",
          "reply_ready",
          "sending",
        ],
      });
      if (!eligibility.ok) {
        recordInboundMeaningShadowSuppressedNoSend({
          job,
          userId,
          commitmentId: commitmentId ?? "",
          skipReason: "safety_turn",
          rawBody: raw,
          lastErrorTag: eligibility.lastErrorCode,
          routeOverride: MEANING_INTERPRETER_ROUTES.safety_short_circuit_skipped,
          extraFacts: buildSkippedMeaningShadowFacts({
            skipReason: "safety_turn",
            jobFinalStatus: "cancelled",
            lastErrorTag: eligibility.lastErrorCode,
            safetyTier: safety.tier,
          }),
        });
        await markJobFinal({
          messageSid: job.message_sid,
          status: "cancelled",
          lastError: eligibility.lastErrorCode,
          nextRetry: farFutureIso(),
        });
        console.info("[sms-inbound-coach] inbound_safety_send_blocked", {
          ...safety.logSafe,
          clerk_user_id: userId,
          reason: eligibility.reason,
          safety_reply_sent: false,
        });
        return true;
      }
      try {
        const sendResult = await sendSMSChunked({
          to: job.from_phone,
          body: safetyBody,
          lastOutbound: {
            clerkUserId: userId,
            messageKind: "coach",
          },
        });
        outboundSid =
          sendResult.firstSid && sendResult.firstSid.length > 0
            ? sendResult.firstSid
            : null;
      } catch (e) {
        if (isAccountDeletionOutboundSmsError(e)) {
          const disposition = dispositionInboundCoachDeletionSendError(e);
          if (disposition.action === "retryable_rethrow") {
            // lookup_failed: do not cancel — let the worker retry when DB recovers.
            throw disposition.error;
          }
          console.warn("[sms-inbound-coach] inbound_safety_send_blocked_deletion", {
            message_sid: job.message_sid,
            code: e.code,
            metric: isIntentionalDeletionSmsBlock(e)
              ? "blocked_due_to_deletion"
              : "missing_clerk_user_id",
          });
          // Intentional deletion / missing identity: fall through to terminal cancel.
        } else {
          console.error("[sms-inbound-coach] inbound_safety_send_failed", {
            message_sid: job.message_sid,
            reason_code: safety.reasonCode,
            message: e instanceof Error ? e.message : String(e),
            metric: "twilio_provider_failure",
          });
        }
      }
    }
  }

  recordInboundMeaningShadowSuppressedNoSend({
    job,
    userId,
    commitmentId: commitmentId ?? "",
    skipReason: "safety_turn",
    rawBody: raw,
    lastErrorTag: "inbound_safety_cron_short_circuit",
    routeOverride: MEANING_INTERPRETER_ROUTES.safety_short_circuit_skipped,
    extraFacts: buildSkippedMeaningShadowFacts({
      skipReason: "safety_turn",
      jobFinalStatus: "cancelled",
      lastErrorTag: "inbound_safety_cron_short_circuit",
      safetyTier: safety.tier,
    }),
  });
  await markJobFinal({
    messageSid: job.message_sid,
    status: "cancelled",
    lastError: inboundSmsSafetyLastErrorPayload(safety, "inbound_safety_cron_short_circuit", {
      safety_reply_sent: Boolean(outboundSid),
      outbound_message_sid: outboundSid,
    }),
    nextRetry: farFutureIso(),
  });

  console.info("[sms-inbound-coach] inbound_safety_cron_short_circuit", {
    ...safety.logSafe,
    clerk_user_id: userId,
    safety_reply_sent: Boolean(outboundSid),
  });

  return true;
}

async function runBlockerPendingPreCaptureGate(args: {
  job: JobRow;
  userId: string;
  commitment: ActiveV2CommitmentRow;
  timezone: string;
  original: string;
  classification: ReturnType<typeof classifyV2InboundReply>;
  lastCoachBody: string;
  latestOpenQuestion: string | null;
  proposalAckBypass: ReturnType<typeof shouldBypassBlockerCaptureForProposalAck>;
}): Promise<{
  routeDecision: ReturnType<typeof evaluateBlockerPendingRouteDecision>;
  turnUnderstandingCtx: InboundTurnUnderstandingContext;
}> {
  const effectiveBehavior = getEffectiveCoachingAsk(args.commitment);
  const [recentEvents, memoryPacket] = await Promise.all([
    getRecentV2EventsForAi(args.commitment.id),
    buildSmsRelationshipMemoryPacket({
      exactThreadPath: "inbound",
      clerkUserId: args.userId,
      commitmentId: args.commitment.id,
      timezone: args.timezone,
    }),
  ]);
  const slimPacket = slimMemoryPacketForFacts(memoryPacket);

  const inboundCheckSentFacts = resolveInboundCheckSentPrompt(recentEvents);
  const latestCheckEv = inboundCheckSentFacts.checkEvent;
  const checkPayload = inboundCheckSentFacts.checkPayload;
  const lastOutboundSmsPreview = inboundCheckSentFacts.lastOutboundSmsPreview;

  const openQ =
    args.latestOpenQuestion?.trim() || slimPacket.latest_open_question?.trim() || null;

  const turnRoutePriority = buildInboundMeaningRoutePriorityFromV3BuildArgs({
    rawInbound: args.original,
    openQuestionFacts:
      slimPacket.open_question_pending === true && Boolean(openQ) ? { pending: true } : null,
  });

  const inboundMeaningForGate = buildInboundMeaningFacts({
    rawInbound: args.original,
    classifierEventType: args.classification.eventType,
    classifierNormalizedHint: args.classification.normalizedHint,
    routePriority: turnRoutePriority,
    openQuestionPending: slimPacket.open_question_pending === true || Boolean(openQ),
    latestOpenQuestion: openQ,
    latestOutboundBody: args.lastCoachBody || lastOutboundSmsPreview,
  });

  const turnUnderstandingCtx = await runInboundTurnUnderstandingContext({
    inboundBody: args.original,
    timezone: args.timezone,
    receivedAtIso: new Date().toISOString(),
    classifierEventType: args.classification.eventType,
    classifierNormalizedHint: args.classification.normalizedHint,
    interpreterRoutePurpose: "normal_inbound_reply",
    routePriority: turnRoutePriority,
    effectiveAsk: effectiveBehavior,
    behaviorStatement: args.commitment.behavior_statement ?? "",
    lastCoachOutbound:
      slimPacket.last_outbound_full_body ?? args.lastCoachBody ?? lastOutboundSmsPreview,
    latestOpenQuestion: openQ,
    latestAnswerAfterOpenQuestion: slimPacket.latest_answer_after_open_question ?? null,
    openQuestionPending: slimPacket.open_question_pending === true || Boolean(openQ),
    expectedReplySemantics: null,
    recentThreadExcerpt: args.original.slice(0, 500),
    temporalContract: buildTemporalContractForInbound({
      timezone: args.timezone,
      receivedAt: new Date(),
      inboundMeaning: inboundMeaningForGate,
    }),
    proofCalloutClaimSavedAllowed: false,
    expectedAnswerType: slimPacket.open_question_expected_answer_type,
    recentEventsNewestFirst: recentEvents,
    commitmentTitle: args.commitment.title,
  });

  const routeDecision = evaluateBlockerPendingRouteDecision({
    rawInbound: args.original,
    blockerCapturePendingActive: true,
    blockerCaptureAfterEvent: args.commitment.blocker_capture_after_event,
    blockerCaptureExpiresAt: args.commitment.blocker_capture_expires_at,
    lastCoachBody: args.lastCoachBody,
    latestOpenQuestion: openQ,
    blockerClassification: args.classification,
    turnUnderstandingContext: turnUnderstandingCtx,
    saca: args.proposalAckBypass.saca,
    stepEProposalAck: {
      bypass: args.proposalAckBypass.bypass,
      reason: args.proposalAckBypass.reason,
    },
    inboundRelationshipMeaning: inboundMeaningForGate,
  });

  return { routeDecision, turnUnderstandingCtx };
}

async function handleV2SmsInboundCoachJob(
  job: JobRow,
  userId: string,
  commitment: ActiveV2CommitmentRow,
  timezone: string,
  splitSuppressedMessageSids: string[] = [],
  clerkTimezone?: unknown
): Promise<void> {
  let c = commitment;

  try {
    const reconcile = await reconcileRefreshPostSendBookkeepingForCommitment({
      commitmentId: c.id,
      clerkUserId: userId,
    });
    if (reconcile.failures > 0) {
      console.warn("[sms-inbound-coach] refresh reconcile unresolved", {
        clerk_user_id: userId,
        commitment_id: c.id,
        attempted: reconcile.attempted,
        recovered: reconcile.recovered,
        failures: reconcile.failures,
        state_conflicts: reconcile.stateConflicts,
        rpc_failures: reconcile.rpcFailures,
        repeated_likely: reconcile.repeatedLikely,
        snapshot_candidates_found: reconcile.snapshotCandidatesFound,
        snapshot_replay_attempted: reconcile.snapshotReplayAttempted,
        snapshot_replay_applied: reconcile.snapshotReplayApplied,
        heuristic_fallback_attempted: reconcile.heuristicFallbackAttempted,
        heuristic_fallback_applied: reconcile.heuristicFallbackApplied,
        unresolved_after_both: reconcile.unresolvedAfterBoth,
      });
    }
    const refreshedAfterReconcile = await getActiveCommitment(userId);
    if (refreshedAfterReconcile) {
      c = refreshedAfterReconcile;
    }
  } catch (e) {
    console.error("[sms-inbound-coach] refresh post-send reconcile failed", {
      clerk_user_id: userId,
      commitment_id: c.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  if (isBlockerCapturePendingExpired(c)) {
    await clearBlockerCapturePending(c.id);
    c = { ...c, blocker_capture_expires_at: null, blocker_capture_after_event: null };
  }

  const rawInboundEarly = (job.raw_body || "").trim();
  if (isAppleMessengerTapbackLine(rawInboundEarly)) {
    recordInboundMeaningShadowSuppressedNoSend({
      job,
      userId,
      commitmentId: c.id,
      skipReason: "tapback_suppressed",
      rawBody: rawInboundEarly,
      lastErrorTag: "imessage_tapback_suppressed",
      routeOverride: MEANING_INTERPRETER_ROUTES.suppressed_tapback,
    });
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "imessage_tapback_suppressed",
      nextRetry: farFutureIso(),
    });
    console.log("[sms-inbound-coach] suppressed_apple_tapback_inbound", job.message_sid);
    return;
  }

  if (await processInboundSmsSafetyShortCircuit(job, userId, c.id)) {
    return;
  }

  const commsPrefsTurn = null;

  let deferredBlockerGate: DeferredBlockerGateAfterTransactionalDispatch | null = null;

  if (isBlockerCapturePendingActive(c)) {
    const original = (job.raw_body || "").trim();
    if (!original) {
      await clearBlockerCapturePending(c.id);
      c = {
        ...c,
        blocker_capture_expires_at: null,
        blocker_capture_after_event: null,
      };
      deferredBlockerGate = {
        commitment: c,
        classification: classifyV2InboundReply(""),
        precomputedTurnUnderstandingCtx: null,
        telemetry: {
          blocker_gate_deferred_to_transactional_dispatch: true,
          did_transactional_dispatch_continue_after_blocker_gate: true,
          transactional_handler_consumed_after_blocker_gate: null,
          blocker_route_decision: "not_blocker_normal_inbound",
          blocker_route_decision_source: "fallback",
          blocker_capture_decision_reason: "empty_inbound_deferred_to_transactional_dispatch",
        },
        decision: "not_blocker_normal_inbound",
        source: "fallback",
      };
    } else {
    const classification = classifyV2InboundReply(original);

    const { data: blockerBypassLastCtx } = await supabaseServer
      .from("sms_last_outbound_context")
      .select("full_body")
      .eq("clerk_user_id", userId)
      .maybeSingle();
    const blockerBypassLastBody =
      typeof blockerBypassLastCtx?.full_body === "string" ? blockerBypassLastCtx.full_body.trim() : "";
    const blockerBypassOpenQuestion = extractLatestCoachQuestionFromOutboundBody(blockerBypassLastBody);
    const proposalAckBypass = shouldBypassBlockerCaptureForProposalAck({
      rawInbound: original,
      latestOutboundBody: blockerBypassLastBody || null,
      latestOpenQuestion: blockerBypassOpenQuestion,
      openQuestionPending: Boolean(blockerBypassOpenQuestion),
    });

    const { routeDecision, turnUnderstandingCtx: blockerTuCtx } =
      await runBlockerPendingPreCaptureGate({
        job,
        userId,
        commitment: c,
        timezone,
        original,
        classification,
        lastCoachBody: blockerBypassLastBody,
        latestOpenQuestion: blockerBypassOpenQuestion,
        proposalAckBypass,
      });

    console.info("[sms-inbound-coach] blocker_pending_pre_capture_gate", {
      message_sid: job.message_sid,
      commitment_id: c.id,
      ...routeDecision.telemetry,
    });

    if (routeDecision.shouldRunProcessV2BlockerCapture) {
      await processV2BlockerCapture(job, userId, c, original, timezone);
      return;
    }

    let workingCommitment = c;
    if (routeDecision.shouldClearBlockerPending) {
      await clearBlockerCapturePending(c.id);
      workingCommitment = {
        ...c,
        blocker_capture_expires_at: null,
        blocker_capture_after_event: null,
      };
    }

    const normalClassification = routeDecision.normalInboundClassificationOverride
      ? {
          eventType: routeDecision.normalInboundClassificationOverride.eventType,
          normalizedHint: routeDecision.normalInboundClassificationOverride.normalizedHint,
        }
      : classification;

    if (routeDecision.decision === "proposal_ack") {
      console.info("[sms-inbound-coach] blocker_capture_bypassed_proposal_ack", {
        message_sid: job.message_sid,
        commitment_id: c.id,
        bypass_reason: proposalAckBypass.reason,
        prior_question_type: proposalAckBypass.saca.prior_question_type,
        response_intent_hint: proposalAckBypass.saca.response_intent_hint,
        blocker_route_decision_source: routeDecision.source,
      });
    }

    c = workingCommitment;
    deferredBlockerGate = {
      commitment: workingCommitment,
      classification: normalClassification,
      precomputedTurnUnderstandingCtx: blockerTuCtx,
      telemetry: {
        ...routeDecision.telemetry,
        blocker_gate_deferred_to_transactional_dispatch: true,
        did_transactional_dispatch_continue_after_blocker_gate: true,
        transactional_handler_consumed_after_blocker_gate: null,
      },
      decision: routeDecision.decision,
      source: routeDecision.source,
    };
    }
  }

  await clearStaleAdaptiveContractColumns(c.id);
  const reloadedCommitment = await getActiveCommitment(userId);
  if (reloadedCommitment) {
    c = reloadedCommitment;
  }

  if (await processV2CoachingRefreshInbound(job, userId, c, timezone)) {
    if (deferredBlockerGate) {
      logBlockerGateTransactionalHandlerConsumed({
        job,
        commitmentId: c.id,
        handler: "refresh",
        deferredBlockerGate,
      });
    }
    return;
  }

  if (await processV2ContractProposalConsent(job, userId, c, timezone)) {
    if (deferredBlockerGate) {
      logBlockerGateTransactionalHandlerConsumed({
        job,
        commitmentId: c.id,
        handler: "contract",
        deferredBlockerGate,
      });
    }
    return;
  }

  if (await handleAdaptiveProposalConsentAmbiguousInbound(job, userId, c, timezone)) {
    if (deferredBlockerGate) {
      logBlockerGateTransactionalHandlerConsumed({
        job,
        commitmentId: c.id,
        handler: "adaptive",
        deferredBlockerGate,
      });
    }
    return;
  }

  const inboundClassification =
    deferredBlockerGate?.classification ??
    classifyV2InboundReply((job.raw_body || "").trim());
  if (await processV2MemoryConfirmationInbound(job, userId, c, timezone, inboundClassification)) {
    if (deferredBlockerGate) {
      logBlockerGateTransactionalHandlerConsumed({
        job,
        commitmentId: c.id,
        handler: "memory",
        deferredBlockerGate,
      });
    }
    return;
  }

  if (deferredBlockerGate) {
    const normalCommitment =
      (await getActiveCommitment(userId)) ?? deferredBlockerGate.commitment;
    await processV2NormalInboundOutcome(
      job,
      userId,
      normalCommitment,
      deferredBlockerGate.classification,
      timezone,
      splitSuppressedMessageSids,
      commsPrefsTurn,
      {
        precomputedTurnUnderstandingCtx: deferredBlockerGate.precomputedTurnUnderstandingCtx,
        blockerRouteTelemetry: {
          ...deferredBlockerGate.telemetry,
          did_normal_inbound_run_after_blocker_deferral: true,
          transactional_handler_consumed_after_blocker_gate: null,
          blocker_tu_reused_in_normal_path: Boolean(
            deferredBlockerGate.precomputedTurnUnderstandingCtx?.didRun
          ),
        },
      },
      clerkTimezone
    );
    return;
  }

  await processV2NormalInboundOutcome(
    job,
    userId,
    c,
    inboundClassification,
    timezone,
    splitSuppressedMessageSids,
    commsPrefsTurn,
    null,
    clerkTimezone
  );
}

type InboundCoachReplyThreadMemoryContext = {
  commitmentId: string;
  expectedAnswerType?: string | null;
  clearBindingOpenQuestion?: boolean;
  meaningShadow?: MeaningInterpreterShadowScheduleArgs | null;
  photoRequested?: boolean;
  candidatePhotoTargetWinId?: string | null;
};

/** Relationship/coaching inbound sends — always pass durable thread memory context (Slice 1+). */
async function commitAndSendInboundRelationshipCoachReply(
  job: JobRow,
  userId: string,
  ctx: {
    commitmentId: string;
    expectedAnswerType?: string | null;
    clearBindingOpenQuestion?: boolean;
    meaningShadow?: MeaningInterpreterShadowScheduleArgs | null;
  }
): Promise<void> {
  await commitAndSendInboundCoachReply(job, userId, {
    commitmentId: ctx.commitmentId,
    expectedAnswerType: ctx.expectedAnswerType ?? null,
    clearBindingOpenQuestion: ctx.clearBindingOpenQuestion === true,
    meaningShadow: ctx.meaningShadow ?? null,
  });
}

/** Finalize job: reply_ready → Twilio send → sent (shared by legacy coach path + V2). */
async function commitAndSendInboundCoachReply(
  job: JobRow,
  userId: string,
  threadMemory?: InboundCoachReplyThreadMemoryContext | null
): Promise<void> {
  const replyBody = (job.reply_body || "").trim();
  if (!replyBody) {
    throw new Error("missing_reply_body_before_send");
  }

  if (job.sent_at || job.outbound_message_sid) {
    if (job.outbound_message_sid && !job.sent_at) {
      await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          status: "sent",
          sent_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          last_error: null,
        })
        .eq("message_sid", job.message_sid);
    }
    return;
  }

  const { data: sendClaim } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      status: "sending",
      updated_at: new Date().toISOString(),
    })
    .eq("message_sid", job.message_sid)
    .eq("status", "reply_ready")
    .eq("member_turn_token", job.member_turn_token ?? "")
    .gt("member_turn_lease_until", new Date().toISOString())
    .select()
    .maybeSingle();

  if (!sendClaim) {
    const j = (await loadJob(job.message_sid)) ?? job;
    if (j.status === "cancelled") {
      return;
    }
    if (j.status === "sending" && j.outbound_message_sid) {
      await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          status: "sent",
          sent_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("message_sid", j.message_sid);
      return;
    }
    if (j.sent_at) return;
    throw new Error("send_claim_lost: could not move reply_ready → sending");
  }

  if (!isTwilioReady()) {
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "reply_ready",
        next_retry_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_error: "twilio_not_configured_reverted_to_reply_ready",
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "sending");
    throw new Error("twilio_not_configured");
  }

  const latestForSend = (await loadJob(job.message_sid)) ?? job;
  const toPhone = latestForSend.from_phone;
  const bodyToSend = (latestForSend.reply_body || "").trim() || replyBody;

  // APP-041B2a: final eligibility gate immediately before Twilio (in-flight workers).
  const eligibility = await checkInboundCoachSmsEligibility({
    clerkUserId: userId,
    destinationPhone: toPhone,
    messageSid: job.message_sid,
    expectedJobStatuses: ["sending"],
  });
  if (!eligibility.ok) {
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: eligibility.lastErrorCode,
      nextRetry: farFutureIso(),
    });
    return;
  }

  const storedDecision = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .select("accepted_coaching_decision")
    .eq("message_sid", job.message_sid)
    .maybeSingle();
  const acceptedForBoundary = storedDecision.data?.accepted_coaching_decision as
    | { outbound_reply?: { lifetime_evidence_ids?: unknown; boundary_acknowledgement?: unknown } }
    | null
    | undefined;
  const replyEvidenceIds = Array.isArray(acceptedForBoundary?.outbound_reply?.lifetime_evidence_ids)
    ? acceptedForBoundary.outbound_reply.lifetime_evidence_ids.filter(
        (id): id is string => typeof id === "string" && id.includes(":")
      )
    : [];
  const boundary = await readLifetimeBoundaryGate(userId);
  const boundaryActive = boundary.withhold || boundary.pending;
  const explicitBoundaryAcknowledgement =
    acceptedForBoundary?.outbound_reply?.boundary_acknowledgement === true &&
    boundary.boundaryMessageSid != null &&
    boundary.boundaryMessageSid === job.message_sid &&
    replyEvidenceIds.length === 0;
  const boundaryReadFailed = !boundary.ok && !boundary.missing;
  if (
    (boundaryActive && !explicitBoundaryAcknowledgement) ||
    (replyEvidenceIds.length > 0 && boundaryReadFailed)
  ) {
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "needs_manual_review",
        updated_at: new Date().toISOString(),
        last_error: "lifetime_boundary_blocks_unsent_reply",
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "sending");
    return;
  }

  const turnToken = job.member_turn_token;
  if (turnToken) {
    const { data: stillOwner } = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({ updated_at: new Date().toISOString() })
      .eq("message_sid", job.message_sid)
      .eq("status", "sending")
      .eq("member_turn_token", turnToken)
      .gt("member_turn_lease_until", new Date().toISOString())
      .select("message_sid")
      .maybeSingle();
    if (!stillOwner) return;
  }

  console.log("[sms-inbound-coach] sending sms", job.message_sid);
  let sendResult;
  try {
    sendResult = await sendSMSChunked({
      to: toPhone,
      body: bodyToSend,
      lastOutbound: {
        clerkUserId: userId,
        messageKind: "coach",
      },
    });
  } catch (sendErr) {
    if (isAccountDeletionOutboundSmsError(sendErr)) {
      const disposition = dispositionInboundCoachDeletionSendError(sendErr);
      if (disposition.action === "retryable_rethrow") {
        // lookup_failed: no Twilio call; keep retryable via outer job failure path.
        // Do not far-future cancel — DB recovery must be able to deliver the reply.
        console.warn("[sms-inbound-coach] send deferred (deletion_lookup_failed)", {
          message_sid: job.message_sid,
          code: sendErr.code,
          metric: "deletion_lookup_failed",
        });
        throw disposition.error;
      }
      // blocked_due_to_deletion or missing_clerk_user_id (data-integrity): terminal.
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: disposition.lastError,
        nextRetry: farFutureIso(),
      });
      console.warn("[sms-inbound-coach] send cancelled (account deletion)", {
        message_sid: job.message_sid,
        code: disposition.lastError,
        metric: isIntentionalDeletionSmsBlock(sendErr)
          ? "blocked_due_to_deletion"
          : "missing_clerk_user_id",
      });
      return;
    }
    if (classifyTwilioSendFailure(sendErr) === "uncertain") {
      let uncertain = supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          status: "provider_uncertain",
          last_error: "provider_outcome_uncertain",
          updated_at: new Date().toISOString(),
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "sending");
      if (turnToken) uncertain = uncertain.eq("member_turn_token", turnToken);
      await uncertain;
      return;
    }
    throw sendErr;
  }

  const sid =
    sendResult.firstSid && sendResult.firstSid.length > 0
      ? sendResult.firstSid
      : null;

  const { error: sidErr } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      outbound_message_sid: sid,
      updated_at: new Date().toISOString(),
    })
    .eq("message_sid", job.message_sid)
    .eq("status", "sending");

  if (sidErr) {
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "provider_uncertain",
        outbound_message_sid: sid,
        last_error: "provider_accepted_persist_incomplete",
        updated_at: new Date().toISOString(),
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "sending");
    return;
  }

  try {
    await tryWritePhotoRequestStateAfterTwilioSuccess({
      clerkUserId: userId,
      photoRequested: threadMemory?.photoRequested === true,
      candidatePhotoTargetWinId: threadMemory?.candidatePhotoTargetWinId ?? null,
    });
  } catch (photoStateErr) {
    console.warn("[sms-inbound-coach] photo_request_state_write_failed_soft", {
      message_sid: job.message_sid,
      message:
        photoStateErr instanceof Error
          ? photoStateErr.message.slice(0, 120)
          : "unknown",
    });
  }

  const { error: finalErr } = await supabaseServer
    .from("sms_inbound_coach_jobs")
    .update({
      status: "sent",
      sent_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_error: null,
    })
    .eq("message_sid", job.message_sid)
    .eq("status", "sending");

  if (finalErr) {
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "provider_uncertain",
        outbound_message_sid: sid,
        last_error: "provider_accepted_persist_incomplete",
        updated_at: new Date().toISOString(),
      })
      .eq("message_sid", job.message_sid)
      .eq("status", "sending");
    return;
  }

  try {
    const stored = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("accepted_coaching_decision, reply_body")
      .eq("message_sid", job.message_sid)
      .maybeSingle();
    const decision = stored.data?.accepted_coaching_decision as
      | { outbound_reply?: { body?: unknown; lifetime_evidence_ids?: unknown } }
      | null;
    const reply = decision?.outbound_reply;
    const ids = Array.isArray(reply?.lifetime_evidence_ids)
      ? reply.lifetime_evidence_ids.filter((id): id is string => typeof id === "string" && id.includes(":"))
      : [];
    const acceptedBody = typeof reply?.body === "string" ? reply.body.trim() : "";
    if (ids.length > 0 && acceptedBody && acceptedBody === bodyToSend.trim()) {
      await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({ delivered_lifetime_evidence: { lifetime_evidence_ids: ids } })
        .eq("message_sid", job.message_sid)
        .eq("clerk_user_id", userId);
    }
  } catch (evidenceErr) {
    console.warn("[sms-inbound-coach] delivered_lifetime_evidence_failed_soft", {
      message_sid: job.message_sid,
      message: evidenceErr instanceof Error ? evidenceErr.message.slice(0, 120) : "unknown",
    });
  }

  console.log("[sms-inbound-coach] sms sent", job.message_sid, {
    chunkCount: sendResult.chunkCount,
    firstSid: sendResult.firstSid,
  });

  if (threadMemory?.commitmentId && sid && bodyToSend) {
    const mem = await upsertCommitmentSmsThreadMemoryFromOutbound({
      commitmentId: threadMemory.commitmentId,
      clerkUserId: userId,
      sentBody: bodyToSend,
      sentAt: new Date(),
      messageSid: sid,
      source: "inbound_coach_reply",
      expectedAnswerType: threadMemory.expectedAnswerType ?? null,
      clearBindingOpenQuestion: threadMemory.clearBindingOpenQuestion === true,
    });
    if (!mem.ok) {
      console.warn("[sms-inbound-coach] v2_sms_thread_memory_outbound_upsert_failed", {
        message_sid: job.message_sid,
        commitment_id: threadMemory.commitmentId,
        error: mem.error,
      });
    }
  }

  if (threadMemory?.meaningShadow) {
    const pending = takeMeaningInterpreterShadowPending(job.message_sid);
    const finalizeInput =
      pending ??
      buildMeaningInterpreterShadowFinalizeFromSchedule({
        clerkUserId: userId,
        inboundMessageSid: job.message_sid,
        coachJobMessageSid: job.message_sid,
        commitmentId: threadMemory.meaningShadow.commitmentId ?? threadMemory.commitmentId ?? null,
        rawBody: latestForSend.raw_body ?? job.raw_body ?? "",
        replyBody: bodyToSend,
        outcomeSent: true,
        jobStatus: "sent",
        deterministicRoute: threadMemory.meaningShadow.deterministicRoute,
        deterministicFacts: threadMemory.meaningShadow.deterministicFacts,
        skipReason: threadMemory.meaningShadow.skipReason,
      });
    scheduleFinalizeMeaningInterpreterShadowForInboundJob({
      ...finalizeInput,
      outcomeSent: true,
      jobStatus: "sent",
      replyBody: bodyToSend,
    });
  }
}

async function processJob(claimedJob: JobRow): Promise<void> {
  const fresh = await loadJob(claimedJob.message_sid);
  if (!fresh) {
    throw new Error("job_missing");
  }

  let job = fresh;

  if (job.status === "awaiting_manual_pat_answer") {
    console.info("[sms-inbound-coach] inbound_sol_awaiting_manual_pat_answer_idempotent", {
      message_sid: job.message_sid,
    });
    return;
  }

  if (job.status === AWAITING_SMS_OPT_OUT_REVIEW_STATUS) {
    console.info("[sms-inbound-coach] sms_opt_out_review_idempotent", {
      message_sid: job.message_sid,
    });
    return;
  }

  let splitSuppressedMessageSids: string[] = [];

  if (job.status === "processing" && typeof job.created_at === "string" && job.created_at.trim()) {
    const { mergedRawBody, cancelledMessageSids } = await coalesceOlderPendingSplitJobsForClaimedJob({
      message_sid: job.message_sid,
      clerk_user_id: job.clerk_user_id,
      created_at: job.created_at,
      raw_body: job.raw_body || "",
    });
    if (cancelledMessageSids.length > 0) {
      splitSuppressedMessageSids = cancelledMessageSids;
      console.info("[sms-inbound-coach] split_inbound_coalesced", {
        kept_message_sid: job.message_sid,
        cancelled_message_sids: cancelledMessageSids,
      });
      job = { ...job, raw_body: mergedRawBody };
    }
  }

  if (job.outbound_message_sid && !job.sent_at) {
    console.log("[sms-inbound-coach] repair sent_at from outbound sid", job.message_sid);
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "sent",
        sent_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_error: null,
      })
      .eq("message_sid", job.message_sid);
    return;
  }

  if (job.sent_at) {
    await supabaseServer
      .from("sms_inbound_coach_jobs")
      .update({
        status: "sent",
        updated_at: new Date().toISOString(),
      })
      .eq("message_sid", job.message_sid);
    return;
  }

  const userId = job.clerk_user_id;

  const { data: identity } = await supabaseServer
    .from("sms_identities")
    .select("phone_number, clerk_user_id, sms_enabled, stopped_at")
    .eq("phone_number", job.from_phone)
    .maybeSingle();

  if (!identity?.clerk_user_id || identity.clerk_user_id !== userId) {
    console.log("[sms-inbound-coach] cancelled: identity missing", job.message_sid);
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "identity_missing",
      nextRetry: farFutureIso(),
    });
    return;
  }

  if (identity.sms_enabled !== true || typeof identity.stopped_at === "string") {
    console.log("[sms-inbound-coach] cancelled: sms disabled", job.message_sid);
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "sms_disabled",
      nextRetry: farFutureIso(),
    });
    return;
  }

  const md = await getClerkPublicMetadata(userId);
  if (md.smsEnabled !== true) {
    console.log("[sms-inbound-coach] cancelled: clerk sms off", job.message_sid);
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "clerk_sms_disabled",
      nextRetry: farFutureIso(),
    });
    return;
  }

  if (!isSummittSubscribedFromClerkMetadata(md)) {
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "not_subscribed",
      nextRetry: farFutureIso(),
    });
    return;
  }
  const deletion = await evaluateOutboundSmsForAccountDeletion(userId);
  if (deletion.decision === "lookup_failed") {
    throw new Error("deletion_lookup_failed");
  }
  if (deletion.decision !== "allowed") {
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "account_deleting",
      nextRetry: farFutureIso(),
    });
    return;
  }
  const activeGoals = await readActiveGoals(userId);
  if (!activeGoals.ok) {
    throw new Error(`active_goals_${activeGoals.error}`);
  }
  const onboardingCompleted = md.onboardingCompleted === true;
  if (!onboardingCompleted && activeGoals.goals.length === 0) {
    await markJobFinal({
      messageSid: job.message_sid,
      status: "cancelled",
      lastError: "onboarding_incomplete",
      nextRetry: farFutureIso(),
    });
    return;
  }
  if (activeGoals.goals.length !== 1) {
    const rawZero = (job.raw_body || "").trim();
    if (isAppleMessengerTapbackLine(rawZero)) {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: "imessage_tapback_suppressed",
        nextRetry: farFutureIso(),
      });
      return;
    }
    if (await processInboundSmsSafetyShortCircuit(job, userId, null)) {
      return;
    }
    const v2Timezone = resolveUserTimezone(md.timezone);
    const exitDetection = detectSmsRelationshipExitIntent(rawZero);
    const exitActive = isRelationshipExitLaneActive({
      detection: exitDetection,
      deferToGoalHandoff: shouldDeferRelationshipExitToGoalHandoff({
        detection: exitDetection,
        plannedInterruptionActionable: isPlannedInterruptionActionable(
          detectSmsPlannedInterruption(rawZero)
        ),
      }),
    });
    const identityActive = isIdentityEditLaneActive({
      detection: detectSmsIdentityEditIntent(rawZero),
      relationshipExitLaneActive: exitActive,
    });
    const solTurn = await runInboundSolRelationshipTurn({
      clerkUserId: userId,
      timezone: v2Timezone,
      clerkTimezone: md.timezone,
      commitment: null,
      latestInboundText: job.raw_body,
      messageSid: job.message_sid,
      recentEventsNewestFirst: [],
      gatedDecision: exitActive
        ? applyRelationshipExitGatedOverride(exitDetection)
        : identityActive
          ? applyIdentityEditGatedOverride(detectSmsIdentityEditIntent(rawZero))
          : defaultGatedDecision(
              "user_partial",
              activeGoals.goals.length === 0 ? "zero_active_goals" : "multiple_active_goals"
            ),
      classifierEventType: "user_partial",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: exitActive || identityActive,
      relationshipBoundaryTurn: exitActive,
      memberTurnToken: job.member_turn_token ?? null,
      pendingConfirmationConflict: false,
      receivedAt: job.created_at ?? null,
      applyGoalChanges: true,
      onboardingCompleted: true,
    });
    if (solTurn.shouldSend && solTurn.body?.trim()) {
      const now = new Date().toISOString();
      await supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          reply_body: solTurn.body.trim(),
          status: "reply_ready",
          next_retry_at: now,
          updated_at: now,
          last_error: null,
        })
        .eq("message_sid", job.message_sid)
        .eq("status", "processing")
        .eq("member_turn_token", job.member_turn_token ?? "");
      const fresh = (await loadJob(job.message_sid)) ?? job;
      await commitAndSendInboundCoachReply(fresh, userId);
    } else {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: solTurn.noSendReason ?? "zero_goal_no_send",
        nextRetry: farFutureIso(),
      });
    }
    return;
  }
  const primary = await loadCommitmentById({
    clerkUserId: userId,
    commitmentId: activeGoals.goals[0]?.id ?? "",
  });
  if (!primary.ok) throw new Error("primary_goal_read_failed");
  if (primary.commitment) {
    const v2Timezone = resolveUserTimezone(md.timezone);
    await handleV2SmsInboundCoachJob(
      job,
      userId,
      primary.commitment,
      v2Timezone,
      splitSuppressedMessageSids,
      md.timezone
    );
    return;
  }

  // PR6: Inbound accountability is V2-only (active commitment handled above). No legacy completeDay / coachEngine.
  console.warn("[sms-inbound-coach][v2-only] inbound_cancelled_no_active_commitment", {
    clerk_user_id: userId,
    message_sid: job.message_sid,
    note: "legacy_inbound_accountability_removed_pr6",
  });
  await markJobFinal({
    messageSid: job.message_sid,
    status: "cancelled",
    lastError: "v2_only_no_active_commitment",
    nextRetry: farFutureIso(),
  });
  return;
}

export async function GET(req: Request) {
  if (!validateCronSecret(req)) {
    console.error("[sms-inbound-coach] unauthorized");
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const stats = {
    ok: true as boolean,
    scanned: 0,
    claimed: 0,
    completed: 0,
    errors: 0,
    repairedPartialSends: 0,
  };

  const tickDeadline = Date.now() + INBOUND_TICK_BUDGET_MS;

  stats.repairedPartialSends = await repairOutboundSidWithoutSentAt();
  await reclaimStaleJobs(new Date().toISOString());

  async function liveIndependentTurns(): Promise<number | null> {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("message_sid")
      .in("status", ["processing", "generating_reply"])
      .is("sent_at", null)
      .is("outbound_message_sid", null)
      .gt("member_turn_lease_until", nowIso)
      .limit(BATCH_SIZE);
    if (error) return null;
    return data?.length ?? 0;
  }

  while (Date.now() + INBOUND_JOB_RESERVE_MS < tickDeadline) {
  const live = await liveIndependentTurns();
  if (live == null) break;
  if (live >= BATCH_SIZE) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    continue;
  }
  const nowIso = new Date().toISOString();
  const staleLeaseCutoff = new Date(
    Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000
  ).toISOString();
  const room = BATCH_SIZE - live;
  const [readyResult, expiredResult] = await Promise.all([
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("*")
      .in("status", ["pending", "failed", "reply_ready"])
      .lte("next_retry_at", nowIso)
      .lt("attempt_count", MAX_ATTEMPTS)
      .order("next_retry_at", { ascending: true })
      .order("created_at", { ascending: false })
      .limit(room),
    supabaseServer
      .from("sms_inbound_coach_jobs")
      .select("*")
      .in("status", ["processing", "generating_reply"])
      .is("sent_at", null)
      .is("outbound_message_sid", null)
      .or(
        `member_turn_lease_until.lte.${nowIso},and(member_turn_lease_until.is.null,updated_at.lt.${staleLeaseCutoff})`
      )
      .order("updated_at", { ascending: true })
      .limit(room),
  ]);

  if (readyResult.error || expiredResult.error) {
    const listErr = readyResult.error ?? expiredResult.error;
    console.error("[sms-inbound-coach] list error", listErr);
    if (stats.claimed === 0) {
      return NextResponse.json(
        { ok: false, error: listErr?.message ?? "list_failed" },
        { status: 500 }
      );
    }
    break;
  }

  const seen = new Set<string>();
  const candidates = [...(readyResult.data ?? []), ...(expiredResult.data ?? [])].filter((row) => {
    const sid = typeof row.message_sid === "string" ? row.message_sid : "";
    if (!sid || seen.has(sid)) return false;
    seen.add(sid);
    return true;
  }).slice(0, room);

  stats.scanned += candidates.length;
  if (candidates.length === 0) break;

  const claimedJobs: JobRow[] = [];
  for (const row of candidates) {
    if (Date.now() + INBOUND_JOB_RESERVE_MS >= tickDeadline) break;
    const liveNow = await liveIndependentTurns();
    if (liveNow == null || liveNow >= BATCH_SIZE) break;
    const job = row as JobRow;

    if (
      job.status === "pending" &&
      typeof job.created_at === "string" &&
      job.created_at.trim()
    ) {
      const newer = await supabaseServer
        .from("sms_inbound_coach_jobs")
        .select("message_sid")
        .eq("clerk_user_id", job.clerk_user_id)
        .eq("status", "pending")
        .neq("message_sid", job.message_sid)
        .gt("created_at", job.created_at)
        .lte("next_retry_at", nowIso)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (newer.error) {
        await deferCoachJobBurstQuiet({
          messageSid: job.message_sid,
          lastError: "ownership_read_failed",
        });
        continue;
      }
      const newerSid = typeof newer.data?.message_sid === "string" ? newer.data.message_sid : null;
      if (newerSid) {
        await deferCoachJobForNewerPendingBurst({
          messageSid: job.message_sid,
          newerMessageSid: newerSid,
        });
        console.info("[sms-inbound-coach] inbound_burst_newer_pending_deferred", {
          message_sid: job.message_sid,
          clerk_user_id: job.clerk_user_id,
          newer_message_sid: newerSid,
        });
        continue;
      }
    }

    const claimed = await supabaseServer.rpc("v2_claim_inbound_member_turn", {
      p_message_sid: job.message_sid,
      p_lease_seconds: INBOUND_TURN_LEASE_SECONDS,
    });
    if (claimed.error) {
      await deferCoachJobBurstQuiet({
        messageSid: job.message_sid,
        lastError: "ownership_read_failed",
      });
      continue;
    }
    const claimRow = (Array.isArray(claimed.data) ? claimed.data[0] : claimed.data) as
      | { outcome?: string; turn_token?: string | null }
      | null
      | undefined;
    const claimOutcome = claimRow?.outcome ?? "not_claimable";
    if (claimOutcome === "member_busy") {
      await deferCoachJobForUserInFlight({
        messageSid: job.message_sid,
        blockingMessageSid: job.clerk_user_id,
      });
      continue;
    }
    if (claimOutcome === "account_deletion_blocked") {
      await markJobFinal({
        messageSid: job.message_sid,
        status: "cancelled",
        lastError: "account_deleting",
        nextRetry: farFutureIso(),
      });
      continue;
    }
    if (claimOutcome !== "claimed" || typeof claimRow?.turn_token !== "string") {
      continue;
    }

    stats.claimed += 1;
    claimedJobs.push({ ...job, status: "processing", member_turn_token: claimRow.turn_token });
  }
  if (claimedJobs.length === 0) break;
  await Promise.all(claimedJobs.map(async (claimedJob) => {
    try {
      await processJob(claimedJob);
      stats.completed += 1;
      await enqueueMemberMemoryIndex(
        claimedJob.clerk_user_id,
        claimedJob.message_sid,
        claimedJob.created_at ?? null
      );
    } catch (err) {
      stats.errors += 1;
      const msg =
        err instanceof Error ? err.message : typeof err === "string" ? err : "unknown_error";

      console.error("[sms-inbound-coach] job failed", claimedJob.message_sid, err);

      const nextAttempt = claimedJob.attempt_count + 1;
      const terminal = nextAttempt >= MAX_ATTEMPTS;

      const failState = await loadJob(claimedJob.message_sid);
      const orphanedCoach =
        failState?.status === "generating_reply" &&
        !(failState.reply_body || "").trim();

      if (orphanedCoach) {
        await supabaseServer
          .from("sms_inbound_coach_jobs")
          .update({
            status: "needs_manual_review",
            attempt_count: nextAttempt,
            last_error: `coach_step_failed_or_incomplete_persist (no_auto_retry): ${msg.slice(
              0,
              1700
            )}`,
            next_retry_at: farFutureIso(),
            updated_at: new Date().toISOString(),
          })
          .eq("message_sid", claimedJob.message_sid);
        console.error(
          "[sms-inbound-coach] needs_manual_review orphan generating_reply",
          claimedJob.message_sid
        );
        return;
      }

      let failureUpdate = supabaseServer
        .from("sms_inbound_coach_jobs")
        .update({
          status: terminal ? "needs_manual_review" : "failed",
          attempt_count: nextAttempt,
          last_error: terminal
            ? `max_attempts_exceeded_no_auto_retry (attempts=${nextAttempt}): ${msg.slice(0, 1500)}`
            : msg.slice(0, 2000),
          next_retry_at: terminal
            ? farFutureIso()
            : computeNextRetryIso(nextAttempt),
          updated_at: new Date().toISOString(),
        })
        .eq("message_sid", claimedJob.message_sid);
      if (claimedJob.member_turn_token) {
        failureUpdate = failureUpdate.eq("member_turn_token", claimedJob.member_turn_token);
      }
      failureUpdate = failureUpdate.neq("status", "provider_uncertain").neq("status", "sent");
      await failureUpdate;

      if (terminal) {
        console.error(
          "[sms-inbound-coach] needs_manual_review (max attempts)",
          claimedJob.message_sid,
          { attempts: nextAttempt }
        );
      }
    }
  }));
  }

  try {
    if (Date.now() + 5_000 < tickDeadline) {
      await reconcileMissingMemberMemoryIndex(4);
      await processMemberMemoryIndexQueue(2);
    }
  } catch {
    // Indexing is optional and must not change the coaching result.
  }

  return NextResponse.json(stats);
}
