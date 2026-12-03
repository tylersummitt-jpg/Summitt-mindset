/**
 * Sol meaningful_win → existing v2_win merge inputs.
 * No win-recognition OpenAI. No win-equivalence OpenAI.
 */

import {
  WIN_RECOGNITION_VERSION,
  type WinCandidateV1,
  type WinRecognitionResultV1,
} from "@/lib/openai-win-recognition-v1";
import type { WinEquivalenceJudgment } from "@/lib/openai-win-candidate-equivalence-v1";
import {
  normalizeSolTrophyTitle,
  normalizeWinArchivalDetail,
  type InboundSolBriefExtras,
} from "@/lib/inbound-sol-coaching-brief";
import type { InboundOutcomePersistResult } from "@/lib/v2-inbound-accountability-outcome-persist";
import {
  persistInboundWinsWithAccountability,
  persistRecognizedWins,
  type PersistRecognizedWinsResult,
} from "@/lib/v2-win-persist";
import { scheduleC1IfWinsDurable } from "@/lib/victory-media/correlate-inbound-mms-c1";
import { limitWinDisplayTitleOrFallback } from "@/lib/v2-win-display-title";
import { validateWinSupportingQuote } from "@/lib/v2-win-supporting-quote";

export type SolInboundWinPlanInput = {
  recognition: WinRecognitionResultV1 | null;
  equivalenceByOrdinal: Record<number, WinEquivalenceJudgment> | null;
};

const emptyRecognition = (): WinRecognitionResultV1 => ({
  version: WIN_RECOGNITION_VERSION,
  has_win: false,
  wins: [],
});

function lifeWinCandidate(groundedAction: string): WinCandidateV1 {
  const action = groundedAction.trim().slice(0, 240);
  return {
    ordinal: 0,
    grounded_action: action,
    why_meaningful: null,
    suggested_title: limitWinDisplayTitleOrFallback(action),
    suggested_body: "",
    evidence_quote: null,
    relationship_type: "whole_life",
    recognition_mode: "user_identified",
    user_expressed_pride: false,
    identity_related: false,
    sensitivity_caution: false,
    celebration_appropriate: true,
    model_confidence: null,
  };
}

/**
 * After allowed user_yes:
 * - goal / mixed / unclear / null → accountability Win only (no ordinal 1)
 * - life → distinct whole_life ordinal 1
 */
export function buildSolInboundWinPlanInput(args: {
  inbound: InboundSolBriefExtras;
  inboundText: string;
}): SolInboundWinPlanInput {
  const win = args.inbound.accomplishments.find(
    (item) => item.kind === "proud_moment" && item.outcome === "completed" && item.grounded_action
  );
  if (!win || !win.grounded_action) {
    return {
      recognition: emptyRecognition(),
      equivalenceByOrdinal: {},
    };
  }

  return {
    recognition: {
      version: WIN_RECOGNITION_VERSION,
      has_win: true,
      wins: [lifeWinCandidate(win.grounded_action)],
    },
    equivalenceByOrdinal: { 0: "distinct" },
  };
}

function insertedEventId(result: InboundOutcomePersistResult): string | null {
  return result.status === "inserted" ? result.eventId : null;
}

function persistedUserYes(
  persistResult: InboundOutcomePersistResult
): persistResult is Extract<InboundOutcomePersistResult, { status: "inserted" | "duplicate" }> {
  return (
    (persistResult.status === "inserted" || persistResult.status === "duplicate") &&
    persistResult.eventType === "user_yes"
  );
}

/** Named trophy overlays. Life title is null unless this turn independently has a life Win. */
export function solWinDisplayTitleOverrides(inbound: InboundSolBriefExtras): {
  accountability: string | null;
  independent: string | null;
} {
  const presentation = inbound.win_presentation;
  const hasLife = inbound.accomplishments.some(
    (item) => item.kind === "proud_moment" && item.outcome === "completed"
  );
  return {
    accountability: normalizeSolTrophyTitle(presentation?.accountability_trophy_title),
    independent: hasLife ? normalizeSolTrophyTitle(presentation?.life_trophy_title) : null,
  };
}

/** Raw quote fields. Persist validates exact-substring grounding. Life quote only when a life Win exists. */
export function solWinSupportingQuoteOverrides(inbound: InboundSolBriefExtras): {
  accountability: string | null;
  independent: string | null;
} {
  const presentation = inbound.win_presentation;
  const hasLife = inbound.accomplishments.some(
    (item) => item.kind === "proud_moment" && item.outcome === "completed"
  );
  return {
    accountability: presentation?.accountability_supporting_quote ?? null,
    independent: hasLife ? presentation?.life_supporting_quote ?? null : null,
  };
}

/** Raw archival-detail fields. Persist validates length/shape. Life detail only when a life Win exists. */
export function solWinDisplayBodyOverrides(inbound: InboundSolBriefExtras): {
  accountability: string | null;
  independent: string | null;
} {
  const presentation = inbound.win_presentation;
  const hasLife = inbound.accomplishments.some(
    (item) => item.kind === "proud_moment" && item.outcome === "completed"
  );
  return {
    accountability: presentation?.accountability_detail ?? null,
    independent: hasLife ? presentation?.life_detail ?? null : null,
  };
}

function recognitionWithLifePresentation(args: {
  recognition: WinRecognitionResultV1;
  lifeTitle: string | null;
  lifeQuote: string | null;
  lifeDetail: string | null;
  inboundText: string;
}): WinRecognitionResultV1 {
  const { recognition, lifeTitle, lifeQuote, lifeDetail, inboundText } = args;
  if (!recognition.has_win || recognition.wins.length === 0) return recognition;
  const first = recognition.wins[0]!;
  const suggested_title = lifeTitle ?? first.suggested_title;
  const evidence_quote = first.sensitivity_caution
    ? null
    : validateWinSupportingQuote(lifeQuote, inboundText);
  const suggested_body = normalizeWinArchivalDetail(lifeDetail) ?? "";
  return {
    ...recognition,
    wins: [
      { ...first, suggested_title, evidence_quote, suggested_body },
      ...recognition.wins.slice(1),
    ],
  };
}

/**
 * Accountability Win stays on user_yes (existing merge).
 * Distinct life Win persists even when user_yes did not.
 * Never double-call persistRecognizedWins on the same SID when the yes merge already owns yes+life.
 */
export async function persistSolInboundWins(args: {
  persistResult: InboundOutcomePersistResult;
  inbound: InboundSolBriefExtras;
  inboundText: string;
  clerkUserId: string;
  messageSid: string;
  commitmentId: string;
  occurredAtIso: string;
  effectiveAsk: string;
  behaviorStatement: string;
}): Promise<PersistRecognizedWinsResult | null> {
  const winPlan = buildSolInboundWinPlanInput({
    inbound: args.inbound,
    inboundText: args.inboundText,
  });
  const titles = solWinDisplayTitleOverrides(args.inbound);
  const quotes = solWinSupportingQuoteOverrides(args.inbound);
  const bodies = solWinDisplayBodyOverrides(args.inbound);

  if (persistedUserYes(args.persistResult)) {
    const result = await persistInboundWinsWithAccountability({
      clerkUserId: args.clerkUserId,
      messageSid: args.messageSid,
      sourceMessageId: null,
      userYesEventId: insertedEventId(args.persistResult),
      commitmentId: args.commitmentId,
      occurredAtIso: args.occurredAtIso,
      effectiveAsk: args.effectiveAsk,
      behaviorStatement: args.behaviorStatement,
      recognition: winPlan.recognition,
      inboundMessage: args.inboundText,
      equivalenceByOrdinal: winPlan.equivalenceByOrdinal,
      displayTitleOverrides: {
        accountability: titles.accountability,
        independent: titles.independent,
      },
      supportingQuoteOverrides: {
        accountability: quotes.accountability,
        independent: quotes.independent,
      },
      displayBodyOverrides: {
        accountability: bodies.accountability,
        independent: bodies.independent,
      },
    });
    scheduleC1IfWinsDurable({
      persisted: result.persisted,
      conflicts: result.conflicts,
      clerkUserId: args.clerkUserId,
      messageSid: args.messageSid,
    });
    return result;
  }

  const lifeRecognition = winPlan.recognition;
  if (!lifeRecognition || !lifeRecognition.has_win) {
    return null;
  }

  const recognition = recognitionWithLifePresentation({
    recognition: lifeRecognition,
    lifeTitle: titles.independent,
    lifeQuote: quotes.independent,
    lifeDetail: bodies.independent,
    inboundText: args.inboundText,
  });
  const recognized = await persistRecognizedWins({
    clerkUserId: args.clerkUserId,
    sourceType: "sms_inbound",
    sourceMessageSid: args.messageSid,
    sourceMessageId: null,
    sourceEventId: null,
    activeCommitmentId: args.commitmentId,
    activeCommitmentClerkUserId: args.clerkUserId,
    occurredAtIso: args.occurredAtIso,
    recognition,
    suggestedBodyIsSolArchivalDetail: true,
  });
  scheduleC1IfWinsDurable({
    persisted: recognized.persisted,
    conflicts: recognized.conflicts,
    clerkUserId: args.clerkUserId,
    messageSid: args.messageSid,
  });
  return recognized;
}
