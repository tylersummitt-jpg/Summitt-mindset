/**
 * Shared result shape for scheduled coaching sends.
 * The obsolete daily memory packet builder has been removed.
 * Morning, Evening, and Sunday send the exact saved text.
 */
import type { V2AdaptiveContractKind } from "@/lib/v2-adaptive-contract";
import type { V2RefreshOutboundPlan } from "@/lib/v2-refresh-session";
import type { V2CadencePayload } from "@/lib/v2-cadence";
import type { DailySatisfiedAskContext } from "@/lib/daily-satisfied-ask-context";
import type { DailyOutboundUnifiedGuardCtx } from "@/lib/daily-outbound-final-guard-evidence";
import type { TylerTextOverviewWriterOpenAiCapture } from "@/lib/tyler-text-overview-writer-capture";

export type DailySmsBuilt =
  | {
      ok: true;
      smsBody: string;
      deliveryStateSnapshot: null;
      day2SpecialUsed: boolean;
      sentPatQuoteId?: string;
      sentRespondQuestionId?: string;
      v2Accountability: boolean;
      v2CommitmentId?: string;
      v2TemplateId?: number;
      v2TemplateFamily?: "standard" | "recovery" | "reactivation";
      v2PriorOutcome?: string | null;
      v2BlockerPreview?: string | null;
      v2AiPayload?: Record<string, unknown> | null;
      v2SilencePayload?: Record<string, unknown> | null;
      v2ReentryPayload?: Record<string, unknown> | null;
      v2NextMovePayload?: Record<string, unknown> | null;
      v2CadencePayload?: V2CadencePayload | null;
      /** True when sending shrink_ask or recommit_same overlay proposal SMS. */
      v2ContractProposalMode?: boolean;
      v2ContractProposalKind?: V2AdaptiveContractKind | null;
      v2ProposalBindingText?: string | null;
      v2ContractProposalPayload?: Record<string, unknown> | null;
      /** Canonical anchor from user_profiles for post-send reference tracking only. */
      v2IdentityAnchorText?: string | null;
      /** When set, post-Twilio success runs refresh session + `coaching_refresh_prompted` side effects. */
      v2RefreshOutboundPlan?: V2RefreshOutboundPlan | null;
      /** Guided-resolution pending nudge — not a normal YES/NO accountability check. */
      v2PendingResolutionReminder?: boolean;
      /** Weekly low-pressure nudge while paused (no check_sent row). */
      v2ReactivationNudge?: boolean;
      /** Effective ask context at send time for deterministic post-send snapshot. */
      v2EffectiveAskText?: string | null;
      /** Daily body drafted by V3 SMS Brain (North Star deterministic guard still applies). */
      v3DailySms?: boolean;
      /** True when visible line came from deterministic V3 fallback (no successful OpenAI daily draft). */
      v3DailyDeterministicFallback?: boolean;
      /** Central V3 daily relationship lane (Phase 2 — all daily branches). */
      v3DailyRelationshipLane?: boolean;
      /** Lane-built praise policy context for Final Voice Gate parity. */
      v3PraisePolicyContext?: Record<string, unknown>;
      /** Satisfied-ask truth fed into daily lane + post-FVG stale guard. */
      dailySatisfiedAskContext?: DailySatisfiedAskContext | null;
      /** Phase 2.3-C1 unified final guard evidence (main + reactivation only). */
      dailyUnifiedGuardCtx?: DailyOutboundUnifiedGuardCtx | null;
      /** Exact OpenAI writer notebook when V3 lane invoked (Tyler Text Overview capture). */
      writerOpenAiCapture?: TylerTextOverviewWriterOpenAiCapture | null;
    }
  | {
      ok: false;
      error: string;
      adaptiveProposalWithheldMeta?: Record<string, unknown>;
      dailyLaneMeta?: Record<string, unknown>;
      writerOpenAiCapture?: TylerTextOverviewWriterOpenAiCapture | null;
    };
