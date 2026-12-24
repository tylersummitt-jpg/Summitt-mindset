import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { recordAccomplishments, recordAccomplishmentsDefault } = vi.hoisted(() => {
  const recordAccomplishmentsDefault = async (args: { items: Array<Record<string, unknown>> }) => ({
    status: "completed" as "completed",
    items: args.items.map((item, index) => ({
      status: "recorded" as "recorded" | "replayed",
      outcome: "recorded" as "recorded" | "replayed",
      index,
      winId: item.kind === "missed" || item.kind === "partial" ? null : `win-${index}`,
      eventId: item.kind === "proud_moment" ? null : `event-${index}`,
      commitmentId: typeof item.commitmentId === "string" ? item.commitmentId : null,
      occurredAt: typeof item.occurredAt === "string" ? item.occurredAt : "2026-08-18T16:00:00.000Z",
      winStatus: item.kind === "missed" || item.kind === "partial" ? null : ("active" as const),
      winKind: item.kind === "goal_win" || item.kind === "proud_moment" ? item.kind : null,
      idempotencyKey: typeof item.accomplishmentId === "string" ? item.accomplishmentId : `acc-${index}`,
    })),
  });
  return {
    recordAccomplishments: vi.fn(recordAccomplishmentsDefault),
    recordAccomplishmentsDefault,
  };
});

vi.mock("@/lib/v2-accomplishment-persist", () => ({
  recordAccomplishments,
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: vi.fn(() => {
      const builder = {
        select: () => builder,
        update: () => builder,
        eq: () => builder,
        is: () => builder,
        or: () => builder,
        maybeSingle: async () => ({
          data: { message_sid: "SM_TEST", accepted_coaching_decision: null },
          error: null,
        }),
        then: (resolve: (value: { data: null; error: null }) => void) =>
          resolve({ data: null, error: null }),
      };
      return builder;
    }),
    rpc: vi.fn(async () => ({ data: 1, error: null })),
  },
}));

import { supabaseServer } from "@/lib/supabase-server";
import { buildTextScheduleNow, EMPTY_TEXT_SCHEDULE } from "@/lib/inbound-text-schedule";
import type { TextScheduleDecision } from "@/lib/inbound-text-schedule";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { defaultGatedDecision } from "@/lib/v2-ai-inbound";
import { MORNING_COACHING_BRIEF_VERSION } from "@/lib/morning-tto-coaching-brief-v1";
import type { InboundCoachingBriefV1 } from "@/lib/inbound-sol-coaching-brief";
import { EMPTY_INBOUND_SOL_WIN_PRESENTATION } from "@/lib/inbound-sol-coaching-brief";

const persistSolInboundUserEvidence = vi.hoisted(() => vi.fn());
const persistFutureContextChanges = vi.hoisted(() => vi.fn());
const persistSolCoachRelationshipMemory = vi.hoisted(() => vi.fn());
const readAuthoritativeCoachRelationshipMemory = vi.hoisted(() => vi.fn());
const persistInboundAccountabilityOutcomeEvent = vi.hoisted(() => vi.fn());
const persistInboundWinsWithAccountability = vi.hoisted(() => vi.fn());
const persistRecognizedWins = vi.hoisted(() => vi.fn());
const scheduleC1IfWinsDurable = vi.hoisted(() => vi.fn());
const scheduleInboundMmsD1SemanticClaim = vi.hoisted(() => vi.fn(() => null));
const scheduleInboundMmsD2cSemanticClaim = vi.hoisted(() => vi.fn(() => null));
const loadInboundRelationshipPacket = vi.hoisted(() => vi.fn());
const runInboundSolBriefInterpreter = vi.hoisted(() => vi.fn());
const writeInboundSolBody = vi.hoisted(() => vi.fn());
const loadPhotoRequestEligibilityState = vi.hoisted(() => vi.fn());
const hasCurrentTurnInboundMediaOccupancy = vi.hoisted(() => vi.fn());
const getPatEvidenceForSms = vi.hoisted(() => vi.fn());
const recognizeWinsFromInboundV1 = vi.hoisted(() => vi.fn());
const classifyWinCandidatesEquivalenceV1 = vi.hoisted(() => vi.fn());
const recomputeV2CoachingMemory = vi.hoisted(() => vi.fn());
const setBlockerCapturePending = vi.hoisted(() => vi.fn());
const applySolAnsweredOpenCoachQuestion = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true as const, applied: false as const, reason: "no_answered_question" }))
);

vi.mock("@/lib/coach-relationship-memory-load", () => ({
  readAuthoritativeCoachRelationshipMemory,
}));

vi.mock("@/lib/inbound-sol-coach-relationship-memory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/inbound-sol-coach-relationship-memory")>();
  return {
    ...actual,
    persistSolCoachRelationshipMemory,
  };
});

vi.mock("@/lib/future-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/future-context")>();
  return {
    ...actual,
    persistFutureContextChanges,
  };
});

vi.mock("@/lib/inbound-sol-user-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-user-evidence")>();
  return {
    ...actual,
    persistSolInboundUserEvidence,
  };
});

vi.mock("@/lib/v2-inbound-accountability-outcome-persist", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/v2-inbound-accountability-outcome-persist")>();
  return {
    ...actual,
    persistInboundAccountabilityOutcomeEvent,
  };
});

vi.mock("@/lib/v2-win-persist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-win-persist")>();
  return {
    ...actual,
    persistInboundWinsWithAccountability,
    persistRecognizedWins,
  };
});

vi.mock("@/lib/victory-media/correlate-inbound-mms-c1", () => ({
  scheduleC1IfWinsDurable,
}));

vi.mock("@/lib/victory-media/inbound-mms-d1-claim", () => ({
  scheduleInboundMmsD1SemanticClaim,
}));

vi.mock("@/lib/victory-media/inbound-mms-d2c-claim", () => ({
  scheduleInboundMmsD2cSemanticClaim,
}));

vi.mock("@/lib/v2-coaching-memory", () => ({
  recomputeV2CoachingMemory,
}));

vi.mock("@/lib/v2-commitment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment")>();
  return {
    ...actual,
    setBlockerCapturePending,
  };
});

vi.mock("@/lib/v2-commitment-sms-thread-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment-sms-thread-memory")>();
  return {
    ...actual,
    applySolAnsweredOpenCoachQuestion,
  };
});

vi.mock("@/lib/inbound-relationship-packet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-relationship-packet")>();
  return {
    ...actual,
    loadInboundRelationshipPacket,
  };
});

vi.mock("@/lib/inbound-sol-brief-interpreter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-brief-interpreter")>();
  return {
    ...actual,
    runInboundSolBriefInterpreter,
  };
});

vi.mock("@/lib/inbound-sol-writer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-writer")>();
  return {
    ...actual,
    writeInboundSolBody,
  };
});

vi.mock("@/lib/inbound-photo-request-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-photo-request-state")>();
  return {
    ...actual,
    loadPhotoRequestEligibilityState,
    hasCurrentTurnInboundMediaOccupancy,
  };
});

vi.mock("@/lib/inbound-pat-source-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-pat-source-evidence")>();
  return {
    ...actual,
    getPatEvidenceForSms,
  };
});

vi.mock("@/lib/openai-win-recognition-v1", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openai-win-recognition-v1")>();
  return {
    ...actual,
    recognizeWinsFromInboundV1,
  };
});

vi.mock("@/lib/openai-win-candidate-equivalence-v1", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openai-win-candidate-equivalence-v1")>();
  return {
    ...actual,
    classifyWinCandidatesEquivalenceV1,
  };
});

vi.mock("@/lib/sms-opt-out-review-hold", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sms-opt-out-review-hold")>();
  return {
    ...actual,
    findOpenSmsOptOutReviewMessageSid: vi.fn(async () => null),
  };
});

import {
  buildInboundSolAccomplishmentInputs,
  classifyPersistedInboundAccomplishments,
  inboundSolFreshWinInsertProof,
  isLikelyInboundSolMainBeforeHandoff,
  preservePermanentGoalExecution,
  runInboundSolRelationshipTurn,
} from "@/lib/inbound-sol-relationship-turn";
import { isV2SmsConversationBrainControlEnabled } from "@/lib/v2-sms-conversation-brain";
import { shouldUseSmsConversationBrainControl } from "@/lib/v2-sms-conversation-brain-eligibility";

const commitment = {
  id: "c1",
  behavior_statement: "Lift 30 minutes",
  title: "Lift",
} as ActiveV2CommitmentRow;

const YES_CONFIDENCE_QUOTE = "I was an insecure young coach. I had to project confidence.";

function groundedYesWriter(body: string, sourceId = "PAT_0339", quote = YES_CONFIDENCE_QUOTE) {
  return {
    ok: true as const,
    body,
    needs_manual_pat_answer: false,
    needs_manual_pat_answer_explicit: true,
    used_pat_sources: [{ source_id: sourceId, supporting_quote: quote }],
    capture: { retry_occurred: false },
  };
}

function recordedItems(): Array<Record<string, unknown>> {
  return recordAccomplishments.mock.calls.flatMap(
    (call) => (call[0] as { items: Array<Record<string, unknown>> }).items
  );
}

function returnProudMomentWin(winId: string) {
  recordAccomplishments.mockImplementation(async (args) => {
    const result = await recordAccomplishmentsDefault(args);
    return {
      ...result,
      items: result.items.map((item) =>
        item.winKind === "proud_moment" ? { ...item, winId } : item
      ),
    };
  });
}

function brief(
  overrides: Partial<InboundCoachingBriefV1["inbound"]> & {
    accountability_interpretation?: {
      relevance?: string;
      outcome?: string;
      confidence?: string;
      evidence?: string;
    };
    meaningful_win?: unknown;
  } = {},
  continuityOverrides: Partial<InboundCoachingBriefV1["conversation_continuity"]> = {}
): InboundCoachingBriefV1 {
  const {
    likely_all_proactive_sms_stop,
    accountability_interpretation: legacyAccountability,
    meaningful_win: legacyWin,
    pending_photo_relation: photoRelation,
    accomplishments: suppliedAccomplishments,
    ...inboundRest
  } = overrides;
  const legacy =
    legacyAccountability ??
    (suppliedAccomplishments
      ? null
      : {
          relevance: "central",
          outcome: "completed",
          confidence: "high",
          evidence: "Got the whole thing finished before lunch.",
        });
  const goalAccomplishment: InboundCoachingBriefV1["inbound"]["accomplishments"] = [];
  if (
    !suppliedAccomplishments &&
    legacy &&
    (legacy.relevance === "central" || legacy.relevance === "related") &&
    (legacy.outcome === "completed" || legacy.outcome === "missed" || legacy.outcome === "partial")
  ) {
    const outcome = legacy.outcome;
    goalAccomplishment.push({
      kind: outcome === "completed" ? "goal_win" : outcome === "missed" ? "missed" : "partial",
      goal_id: "c1",
      attribution: "accountability_reply",
      existing_win_id: null,
      outcome,
      confidence:
        legacy.confidence === "high" || legacy.confidence === "medium" ? legacy.confidence : "low",
      evidence: legacy.evidence ?? "",
      grounded_action: legacy.evidence ?? null,
      question_text: null,
      question_source_message_sid: null,
      question_asked_at: null,
      recognition_mode: null,
      display_title: overrides.win_presentation?.accountability_trophy_title ?? null,
      display_body: overrides.win_presentation?.accountability_detail ?? null,
      supporting_quote: null,
      why_meaningful: null,
    });
  }
  const lifeWin =
    legacyWin &&
    typeof legacyWin === "object" &&
    (legacyWin as { relationship?: string }).relationship === "life" &&
    typeof (legacyWin as { grounded_action?: string }).grounded_action === "string"
      ? [
          {
            kind: "proud_moment" as const,
            goal_id: null,
            attribution: "independent" as const,
            existing_win_id: null,
            outcome: "completed" as const,
            confidence: "high" as const,
            evidence: (legacyWin as { grounded_action: string }).grounded_action,
            grounded_action: (legacyWin as { grounded_action: string }).grounded_action,
            question_text: null,
            question_source_message_sid: null,
            question_asked_at: null,
            recognition_mode: "user_identified" as const,
            display_title: null,
            display_body: null,
            supporting_quote: null,
            why_meaningful: null,
          },
        ]
      : [];
  const accomplishments = suppliedAccomplishments ?? [...goalAccomplishment, ...lifeWin];
  return {
    version: MORNING_COACHING_BRIEF_VERSION,
    confidence: "high",
    human_situation: {
      most_alive: "Completed the lift",
      direct_question_or_need: null,
      relevant_life_event: null,
      context_use: "background",
      identity_use: "background",
      person_use: "do_not_force",
      selected_person: null,
      selected_person_reason: null,
    },
    truth_and_evidence: {
      latest_user_truth: "Got the whole thing finished before lunch.",
      outcome: "completed",
      evidence_note: "User reported finishing",
      evidence_strength: "stated_once",
      consistency_supported: false,
      proof_claims_allowed: {
        completion: true,
        miss: false,
        partial: false,
        proof: false,
      },
    },
    conversation_continuity: {
      already_acknowledged: [],
      answered_question: null,
      open_loop: null,
      stale_or_exhausted_topics: [],
      do_not_repeat: [],
      ...continuityOverrides,
    },
    goal_role_today: {
      canonical_goal: "Lift 30 minutes",
      pending_goal: null,
      goal_alignment: "aligned",
      role: "central",
      note: "Completion today",
    },
    coaching_direction: {
      primary_move: "celebrate",
      question_policy: "none",
      action_guidance: "none",
      pressure: "normal",
      proactive_decision: "send",
    },
    boundaries: {
      claims_to_avoid: [],
      topics_not_to_force: [],
      unsupported_capabilities: [],
      goal_authority_boundaries: [],
      identity_people_boundaries: [],
      coach_history_is_not_style: "History is not style.",
    },
    inbound: {
      answer_priority: "normal",
      coaching_after_answer: "no",
      requires_pat_personal_knowledge: "unknown",
      user_is_correcting_coach: false,
      accomplishments,
      pending_photo_relation: {
        relation: photoRelation?.relation ?? "none",
        target_win_id: photoRelation?.target_win_id ?? null,
        target_grounded_action: photoRelation?.target_grounded_action ?? null,
      },
      durable_user_evidence: null,
      win_presentation: EMPTY_INBOUND_SOL_WIN_PRESENTATION,
      coach_relationship_memory_changes: null,
      future_context_changes: null,
      memory_boundary: null,
      likely_all_proactive_sms_stop: likely_all_proactive_sms_stop ?? "no",
      ...inboundRest,
    },
  };
}

describe("runInboundSolRelationshipTurn", () => {
  let loadedPacketLatestInboundText = "Got the whole thing finished before lunch.";
  let loadedPacketExactThreadMessages: Array<{ sender: string; body: string; source_id?: string }> = [];
  let loadedPacketHistoricalEvidence: Array<{
    source: string;
    occurred_at: string;
    evidence: string;
    user_quote?: string;
  }> = [];

  beforeEach(() => {
    vi.mocked(supabaseServer.rpc).mockReset();
    vi.mocked(supabaseServer.rpc).mockImplementation(() => ({ data: 1, error: null }) as never);
    loadedPacketLatestInboundText = "Got the whole thing finished before lunch.";
    loadedPacketExactThreadMessages = [];
    loadedPacketHistoricalEvidence = [];
    persistSolInboundUserEvidence.mockReset();
    persistSolInboundUserEvidence.mockResolvedValue({ status: "none", reason: "null_capture" });
    persistFutureContextChanges.mockReset();
    persistFutureContextChanges.mockResolvedValue({ status: "none", reason: null });
    persistSolCoachRelationshipMemory.mockReset();
    readAuthoritativeCoachRelationshipMemory.mockReset();
    readAuthoritativeCoachRelationshipMemory.mockResolvedValue({ ok: false });
    persistSolCoachRelationshipMemory.mockResolvedValue({
      status: "none",
      reason: "null_or_empty_changes",
      add_count: 0,
      update_count: 0,
      delete_count: 0,
      old_item_count: 0,
      new_item_count: null,
      old_total_chars: 0,
      new_total_chars: null,
    });
    recordAccomplishments.mockReset();
    recordAccomplishments.mockImplementation(recordAccomplishmentsDefault);
    persistInboundAccountabilityOutcomeEvent.mockReset();
    scheduleC1IfWinsDurable.mockReset();
    scheduleInboundMmsD1SemanticClaim.mockReset();
    scheduleInboundMmsD1SemanticClaim.mockReturnValue(null);
    scheduleInboundMmsD2cSemanticClaim.mockReset();
    scheduleInboundMmsD2cSemanticClaim.mockReturnValue(null);
    persistInboundWinsWithAccountability.mockReset();
    persistRecognizedWins.mockReset();
    loadInboundRelationshipPacket.mockReset();
    runInboundSolBriefInterpreter.mockReset();
    writeInboundSolBody.mockReset();
    loadPhotoRequestEligibilityState.mockReset();
    hasCurrentTurnInboundMediaOccupancy.mockReset();
    loadPhotoRequestEligibilityState.mockResolvedValue({
      pending: null,
      lastSentAt: null,
    });
    hasCurrentTurnInboundMediaOccupancy.mockResolvedValue(false);
    getPatEvidenceForSms.mockReset();
    getPatEvidenceForSms.mockImplementation(async () => {
      throw new Error("unexpected_pat_retrieval");
    });
    recognizeWinsFromInboundV1.mockReset();
    classifyWinCandidatesEquivalenceV1.mockReset();
    recomputeV2CoachingMemory.mockReset();
    setBlockerCapturePending.mockReset();
    applySolAnsweredOpenCoachQuestion.mockReset();
    recomputeV2CoachingMemory.mockResolvedValue(undefined);
    setBlockerCapturePending.mockResolvedValue(undefined);
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({
      ok: true,
      applied: false,
      reason: "no_answered_question",
    });

    loadInboundRelationshipPacket.mockImplementation(async (args: { receivedAt?: Date | string | null }) => ({
      ok: true,
      receivedAt:
        args.receivedAt instanceof Date
          ? args.receivedAt
          : typeof args.receivedAt === "string"
            ? new Date(args.receivedAt)
            : new Date("2026-08-18T16:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-18",
          local_weekday: "Tuesday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: loadedPacketLatestInboundText,
        latest_inbound_message_sid: "SMfin",
        pending_media_context: {
          candidate_count: 0,
          candidate: null,
          recent_wins: [],
        },
        historical_evidence: loadedPacketHistoricalEvidence,
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: loadedPacketExactThreadMessages,
          omitted_older_turn_count: 0,
        },
      },
    }));

    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "inserted",
      eventType: "user_yes",
      eventId: "evt1",
      idempotencyKey: "k",
      overrideGatedNoWrite: false,
    });
    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "w1", status: "inserted", idempotency_key: "win_v1:acc_yes:SMfin" }],
    });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "win_v1:SMfin:0" }],
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you finished before lunch.",
      capture: { retry_occurred: false },
    });
  });

  it("persists user_yes from Sol even when classifier is other, then sends body A unchanged", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Got the whole thing finished before lunch.",
      messageSid: "SMfin",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you finished before lunch.");
    expect(recordedItems()).toEqual([
      expect.objectContaining({
        kind: "goal_win",
        commitmentId: "c1",
        attribution: "accountability_reply",
        sourceType: "sms_inbound",
      }),
    ]);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(recognizeWinsFromInboundV1).not.toHaveBeenCalled();
    expect(classifyWinCandidatesEquivalenceV1).not.toHaveBeenCalled();
    expect(recomputeV2CoachingMemory).toHaveBeenCalledWith("c1", {
      reasonCode: "inbound_user_outcome",
    });
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
    expect(scheduleC1IfWinsDurable).not.toHaveBeenCalled();
  });

  it("keeps Sol in authority when the production conversation-brain flag is true", () => {
    const previous = process.env.V2_SMS_CONVERSATION_BRAIN_CONTROL_ENABLED;
    process.env.V2_SMS_CONVERSATION_BRAIN_CONTROL_ENABLED = "true";
    try {
      expect(isV2SmsConversationBrainControlEnabled()).toBe(true);
      const handoff = isLikelyInboundSolMainBeforeHandoff({
        relationshipExitLaneActive: false,
        identityEditLaneActive: false,
        commitmentChangeIntentLikely: false,
        conversationBrainControlTurnActive: false,
      });
      expect(handoff).toBe(true);
      const ordinaryGate = shouldUseSmsConversationBrainControl({
        controlEnabled: true,
        allowlisted: true,
        pendingResolutionActive: false,
        contractOverlayActive: false,
        optOutOrComplianceTurn: false,
        commitmentChangeIntentLikely: false,
      });
      expect(ordinaryGate && !handoff).toBe(false);
      const route = readFileSync(
        join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts"),
        "utf8"
      );
      const gate = route.indexOf("brainControlGate &&");
      const call = route.indexOf("conversationBrainControlTurnActive: false", gate);
      expect(gate).toBeGreaterThan(0);
      expect(call).toBeGreaterThan(gate);
      expect(route.slice(gate, call)).toContain("!isLikelyInboundSolMainBeforeHandoff");
    } finally {
      if (previous === undefined) delete process.env.V2_SMS_CONVERSATION_BRAIN_CONTROL_ENABLED;
      else process.env.V2_SMS_CONVERSATION_BRAIN_CONTROL_ENABLED = previous;
    }
  });

  it("removes a newly excluded source from the writer packet after the restriction is saved", async () => {
    loadedPacketLatestInboundText = "Please don't remember the lake house.";
    loadedPacketExactThreadMessages = [
      { sender: "user", source_id: "SM_OLD", body: "We talked about the lake house." },
      { sender: "user", source_id: "SMfin", body: "Please don't remember the lake house." },
    ];
    loadedPacketHistoricalEvidence = [
      {
        source: "user_message",
        occurred_at: "2026-07-01",
        evidence: "We talked about the lake house.",
        user_quote: "We talked about the lake house.",
      },
      { source: "v2_win", occurred_at: "2026-04-01", evidence: "Kept the writing hour" },
    ];
    const saved: Array<Record<string, unknown>> = [];
    const fromFn = supabaseServer.from as unknown as {
      mockImplementation: (impl: () => unknown) => void;
    };
    fromFn.mockImplementation(() => {
      const builder = {
        select: () => builder,
        update: (payload: Record<string, unknown>) => {
          saved.push(payload);
          return builder;
        },
        eq: () => builder,
        is: () => builder,
        or: () => builder,
        order: () => builder,
        range: () => builder,
        maybeSingle: async () => ({
          data: { message_sid: "SMfin", accepted_coaching_decision: null },
          error: null,
        }),
        then: (resolve: (value: { data: null; error: null }) => void) =>
          resolve({ data: null, error: null }),
      };
      return builder;
    });
    const rpcFn = supabaseServer.rpc as unknown as {
      mockImplementation: (
        impl: (fn: string, params?: Record<string, unknown>) => Promise<unknown>
      ) => void;
    };
    const recordTokenlessSave = (fn: string, params?: Record<string, unknown>) => {
      if (fn !== "v2_save_tokenless_accepted_decision") return false;
      saved.push({ accepted_coaching_decision: params?.p_decision });
      return true;
    };
    rpcFn.mockImplementation(async (fn: string, params?: Record<string, unknown>) => {
      if (recordTokenlessSave(fn, params)) return { data: saved.length, error: null };
      if (fn === "v2_persist_member_memory_boundary") return { data: "applied", error: null };
      return { data: false, error: null };
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accomplishments: [],
        memory_boundary: {
          action: "do_not_remember",
          source_ids: ["inbound:SM_OLD"],
          withhold_historical_retrieval: false,
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I won't bring the lake house back up.",
      capture: { retry_occurred: false },
      used_lifetime_evidence_ids: [],
    });

    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Please don't remember the lake house.",
      messageSid: "SMfin",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(result.shouldSend).toBe(true);
    const writerPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(writerPacket.latest_inbound_text).toBe("Please don't remember the lake house.");
    expect(JSON.stringify(writerPacket.exact_thread.messages)).not.toContain("We talked about the lake house.");
    expect(JSON.stringify(writerPacket.exact_thread.messages)).toContain("Please don't remember the lake house.");
    expect(JSON.stringify(writerPacket.historical_evidence)).not.toContain("We talked about the lake house.");
    expect(JSON.stringify(writerPacket.historical_evidence)).toContain("Kept the writing hour");
    expect(writerPacket.lifetime_boundary).toEqual({ persistence: "applied" });
    expect(writerPacket.coached_goals[0]?.statement).toBe("Lift 30 minutes");
    const stored = saved.at(-1)?.accepted_coaching_decision as {
      outbound_reply?: { boundary_acknowledgement?: boolean };
    };
    expect(stored.outbound_reply?.boundary_acknowledgement).toBe(true);

    saved.length = 0;
    rpcFn.mockImplementation(async (fn: string, params?: Record<string, unknown>) => {
      if (recordTokenlessSave(fn, params)) return { data: saved.length, error: null };
      if (fn === "v2_persist_member_memory_boundary") {
        return { data: null, error: { message: "connection reset" } };
      }
      return { data: false, error: null };
    });
    writeInboundSolBody.mockClear();
    const failed = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Please don't remember the lake house.",
      messageSid: "SMfin",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });
    expect(failed.shouldSend).toBe(true);
    const failedPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(failedPacket.latest_inbound_text).toBe("Please don't remember the lake house.");
    expect(JSON.stringify(failedPacket.exact_thread.messages)).not.toContain("We talked about the lake house.");
    expect(failedPacket.lifetime_boundary).toEqual({ persistence: "failed" });
    const failedStored = saved.at(-1)?.accepted_coaching_decision as {
      outbound_reply?: { boundary_acknowledgement?: boolean };
    };
    expect(failedStored.outbound_reply?.boundary_acknowledgement).toBeUndefined();
  });

  it("fills an empty archival body from the grounded action and reports a rejected save as unsaved", () => {
    const item = {
      kind: "goal_win" as const,
      goal_id: "c1",
      attribution: "independent" as const,
      existing_win_id: null,
      outcome: "completed" as const,
      confidence: "high" as const,
      evidence: "I finished reading today.",
      grounded_action: "Read for 20 minutes",
      question_text: null,
      question_source_message_sid: null,
      question_asked_at: null,
      recognition_mode: "user_identified" as const,
      display_title: "Read for 20 Minutes",
      display_body: null,
      supporting_quote: null,
      why_meaningful: null,
      goal_link: "named" as const,
      occurrence_local_date: null,
    };
    const filled = buildInboundSolAccomplishmentInputs({
      accomplishments: [item],
      accomplishmentIds: ["acc-1"],
      answerTarget: null,
      suppliedGoalCount: 1,
      messageSid: "SMread",
      receivedAt: new Date("2026-12-10T19:00:00.000Z"),
      timezone: "America/New_York",
    });
    expect(filled).toEqual([
      expect.objectContaining({
        displayTitle: "Read for 20 Minutes",
        displayBody: "Read for 20 minutes",
        displayBodyIsArchivalDetail: false,
        actionFact: "Read for 20 minutes",
        recognitionMode: "user_identified",
      }),
    ]);
    const untitled = { ...item, display_title: null };
    const open = buildInboundSolAccomplishmentInputs({
      accomplishments: [untitled],
      accomplishmentIds: ["acc-2"],
      answerTarget: null,
      suppliedGoalCount: 1,
      messageSid: "SMread",
      receivedAt: new Date("2026-12-10T19:00:00.000Z"),
      timezone: "America/New_York",
    });
    expect(open[0]?.displayTitle).toBeNull();
    expect(open[0]?.displayBody).toBeNull();
    const rejected = classifyPersistedInboundAccomplishments({
      inputs: filled,
      saved: {
        status: "completed",
        items: [{ status: "rejected", outcome: "invalid_input", index: 0, current: null }],
      },
      accomplishments: [item],
      accomplishmentIds: ["acc-1"],
    });
    expect(rejected.savedAccomplishments).toEqual([]);
    expect(rejected.unsavedAccomplishments).toEqual([{ kind: "goal_win", goal_id: "c1" }]);
    expect(rejected.goalWinFreshlyInserted).toBe(false);
    expect(rejected.persisted).toEqual([]);
  });

  it("passes display-only trophy overlays after user_yes without a second persist path", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        win_presentation: {
          ...EMPTY_INBOUND_SOL_WIN_PRESENTATION,
          accountability_trophy_title: "Lifted Weights",
          life_trophy_title: null,
        },
      }),
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "yes",
      messageSid: "SMfin",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(recordedItems()).toEqual([
      expect.objectContaining({
        kind: "goal_win",
        commitmentId: "c1",
        displayTitle: "Lifted Weights",
        displayBody: "Got the whole thing finished before lunch.",
        displayBodyIsArchivalDetail: false,
      }),
    ]);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(recognizeWinsFromInboundV1).not.toHaveBeenCalled();
  });

  it("photo-claim hook throw cannot block Sol Coach send", async () => {
    scheduleInboundMmsD1SemanticClaim.mockImplementation(() => {
      throw new Error("d1 boom");
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Got the whole thing finished before lunch.",
      messageSid: "SMfin",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you finished before lunch.");
    expect(recordedItems().map((item) => item.kind)).toEqual(["goal_win"]);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
  });

  it("classifier user_yes + Sol plan → no proof row and still writes", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "central",
          outcome: "plan",
          confidence: "high",
          evidence: "I'm going to do it tomorrow.",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Tomorrow works. One lift when you can.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "I'm going to do it tomorrow.",
      messageSid: "SMplan",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_yes", "test"),
      classifierEventType: "user_yes",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(recordedItems().filter((item) => item.kind !== "proud_moment")).toEqual([]);
    expect(persistInboundAccountabilityOutcomeEvent).not.toHaveBeenCalled();
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(recomputeV2CoachingMemory).not.toHaveBeenCalled();
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
    expect(result.persistResult.status).toBe("skipped");
    expect(result.shouldSend).toBe(true);
  });

  it("no-send on interpreter failure — no fallback writer", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: false,
      brief: null,
      error: "invalid_json",
      capture: { retry_occurred: true },
    });

    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "hello",
      messageSid: "SMfail",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      pendingConfirmationConflict: false,
    });

    expect(result.shouldSend).toBe(false);
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
    expect(result.noSendReason).toContain("interpreter_");
  });

  const turnArgs = (messageSid: string, text: string) => ({
    clerkUserId: "user_1",
    timezone: "America/Chicago",
    commitment,
    latestInboundText: text,
    messageSid,
    recentEventsNewestFirst: [] as [],
    gatedDecision: defaultGatedDecision("user_no", "test"),
    classifierEventType: "user_no" as const,
    classifierNormalizedHint: null,
    exclusiveLaneOwnsTurn: false,
    pendingConfirmationConflict: false,
    receivedAt: new Date("2026-08-18T16:00:00.000Z"),
  });

  it("user_no: event persisted and memory recomputed before writer, no blocker window", async () => {
    const order: string[] = [];
    recordAccomplishments.mockImplementation(async (args) => {
      order.push("persist");
      return recordAccomplishmentsDefault(args);
    });
    recomputeV2CoachingMemory.mockImplementation(async () => {
      order.push("recompute");
    });
    writeInboundSolBody.mockImplementation(async () => {
      order.push("writer");
      return { ok: true, body: "Got it. What got in the way?", capture: { retry_occurred: false } };
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "central",
          outcome: "missed",
          confidence: "high",
          evidence: "I missed it.",
        },
      }),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMno", "I missed it."));
    expect(result.shouldSend).toBe(true);
    expect(recordedItems()).toEqual([
      expect.objectContaining({ kind: "missed", commitmentId: "c1", sourceType: "sms_inbound" }),
    ]);
    expect(recomputeV2CoachingMemory).toHaveBeenCalledTimes(1);
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
    expect(order).toEqual(["persist", "recompute", "writer"]);
  });

  it("user_partial: event persisted and memory recomputed before writer, no blocker window", async () => {
    const order: string[] = [];
    recordAccomplishments.mockImplementation(async (args) => {
      order.push("persist");
      return recordAccomplishmentsDefault(args);
    });
    recomputeV2CoachingMemory.mockImplementation(async () => {
      order.push("recompute");
    });
    writeInboundSolBody.mockImplementation(async () => {
      order.push("writer");
      return { ok: true, body: "Ten minutes is a start. What got in the way of the rest?", capture: { retry_occurred: false } };
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "central",
          outcome: "partial",
          confidence: "high",
          evidence: "I got 15 minutes in.",
        },
      }),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMpart", "I got 15 minutes in."));
    expect(result.shouldSend).toBe(true);
    expect(recordedItems()).toEqual([
      expect.objectContaining({ kind: "partial", commitmentId: "c1", sourceType: "sms_inbound" }),
    ]);
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
    expect(order).toEqual(["persist", "recompute", "writer"]);
  });

  it("user_no + life: user_no row and distinct life win, no accountability merge", async () => {
    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "inserted",
      eventType: "user_no",
      eventId: "e-no",
      idempotencyKey: "k",
      overrideGatedNoWrite: false,
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "central",
          outcome: "missed",
          confidence: "high",
          evidence: "Missed the lift.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Helped my brother through a hard situation",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Sorry about the lift. Proud you showed up for your brother.",
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn(
      turnArgs("SMnl", "Missed the lift. Helped my brother through a hard situation.")
    );
    expect(recordedItems().some((item) => item.kind === "missed" && item.commitmentId === "c1")).toBe(true);
    expect(recordedItems().some((item) => item.kind === "proud_moment" && item.commitmentId == null)).toBe(true);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    const life = recordedItems().find((item) => item.kind === "proud_moment");
    expect(life?.actionFact).toBe("Helped my brother through a hard situation");
    expect(life?.occurredAt).toBe("2026-08-18T16:00:00.000Z");
  });

  it("user_partial + life: user_partial row and distinct life win", async () => {
    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "inserted",
      eventType: "user_partial",
      eventId: "e-p",
      idempotencyKey: "k",
      overrideGatedNoWrite: false,
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "central",
          outcome: "partial",
          confidence: "high",
          evidence: "Got 10 minutes.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Sat with my dad at the hospital",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Ten minutes is real. Glad you were with your dad.",
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn(turnArgs("SMpl", "Got 10 minutes. Sat with my dad at the hospital."));
    expect(recordedItems().some((item) => item.kind === "partial" && item.commitmentId === "c1")).toBe(true);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
  });

  it("same-day yes skip + life: no second yes, life win still persists", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        meaningful_win: {
          present: true,
          grounded_action: "Helped my brother through a hard situation",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Already counted the lift. Proud you helped your brother.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMskip", "I completed my lift and helped my brother."),
      recentEventsNewestFirst: [
        {
          event_type: "user_yes",
          occurred_at: "2026-08-18T12:00:00.000Z",
          payload_json: {},
        } as never,
      ],
    });

    expect(recordedItems().map((item) => item.kind).sort()).toEqual(["goal_win", "proud_moment"]);
    expect(persistInboundAccountabilityOutcomeEvent).not.toHaveBeenCalled();
    expect(result.shouldSend).toBe(true);
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(recomputeV2CoachingMemory).toHaveBeenCalledWith("c1", {
      reasonCode: "inbound_user_outcome",
    });
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
  });

  it("life-only: no accountability row, life win persists", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "Life update, not the goal.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Helped my brother through a hard situation",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you showed up for your brother.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMlife", "Helped my brother through a hard situation.")
    );
    expect(recordedItems().filter((item) => item.kind !== "proud_moment")).toEqual([]);
    expect(persistInboundAccountabilityOutcomeEvent).not.toHaveBeenCalled();
    expect(result.persistResult.status).toBe("skipped");
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(recomputeV2CoachingMemory).not.toHaveBeenCalled();
    expect(setBlockerCapturePending).not.toHaveBeenCalled();
  });

  it("uses receive-time ISO for life-win occurredAt, not process now", async () => {
    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "inserted",
      eventType: "user_yes",
      eventId: "e-yes",
      idempotencyKey: "k",
      overrideGatedNoWrite: false,
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn({
      ...turnArgs("SMrecv", "Got the whole thing finished before lunch."),
      receivedAt: new Date("2026-08-19T04:59:00.000Z"),
    });
    expect(recordedItems().find((item) => item.kind === "goal_win")?.occurredAt).toBe(
      "2026-08-19T04:59:00.000Z"
    );
  });

  const PHOTO_JOB = "aaaaaaaa-1111-4111-8111-111111111111";
  const WIN_HIKING = "cccccccc-3333-4333-8333-333333333333";
  const onePending = {
    candidate_count: 1 as const,
    candidate: {
      job_id: PHOTO_JOB,
      age_seconds: 120,
      message_sid: "SMdddddddddddddddddddddddddddddddd",
      normalized_ready: true as const,
    },
    recent_wins: [
      {
        id: WIN_HIKING,
        text: "Kids hiking",
        occurred_at: "2026-08-20T12:00:00.000Z",
        relationship_type: "whole_life",
        commitment_id: null,
        has_media: false,
      },
    ],
  };

  function packetWithPending() {
    loadInboundRelationshipPacket.mockImplementation(async (args: { receivedAt?: Date | string | null }) => ({
      ok: true,
      receivedAt:
        args.receivedAt instanceof Date
          ? args.receivedAt
          : new Date("2026-08-18T16:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-18",
          local_weekday: "Tuesday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: "This was me finally taking the kids hiking.",
        latest_inbound_message_sid: "SMhike",
        pending_media_context: onePending,
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
      },
    }));
  }

  it("D1 current_turn_win schedules claim after one durable Win", async () => {
    packetWithPending();
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "This was me finally taking the kids hiking.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took the kids hiking",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took the kids hiking",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you took the kids hiking.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMhike", "This was me finally taking the kids hiking.")
    );
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    const arg = scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0];
    expect(arg.context.candidate_count).toBe(1);
    expect(arg.currentMessageSid).toBe("SMhike");
    expect(arg.relation.relation).toBe("current_turn_win");
    expect(arg.winResult?.wins).toEqual([
      expect.objectContaining({ id: "wlife", status: "inserted" }),
    ]);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
  });

  it("D1 claim scheduler throw cannot block Coach send", async () => {
    packetWithPending();
    scheduleInboundMmsD1SemanticClaim.mockImplementation(() => {
      throw new Error("d1 boom");
    });
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "hiking",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took the kids hiking",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took the kids hiking",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you took the kids hiking.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMhike", "This was me finally taking the kids hiking.")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you took the kids hiking.");
  });

  it("D1 blocks photo-saved Coach copy before canonical attach", async () => {
    packetWithPending();
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "hiking",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took the kids hiking",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took the kids hiking",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I saved your photo.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMhike", "This was me finally taking the kids hiking.")
    );
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("blocked_photo_saved_before_canonical_attach");
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
  });

  it("D1 still allows Win-saved language when a photo claim is only queued", async () => {
    packetWithPending();
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "hiking",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took the kids hiking",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took the kids hiking",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you took the kids hiking. I saved that Win.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMhike", "This was me finally taking the kids hiking.")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you took the kids hiking. I saved that Win.");
  });

  it("D1 production caption: family-day text with one ~5min photo claims current_turn_win", async () => {
    const familyText =
      "Awesome family day today! Loved spending time with Brooke and the kids";
    const familyWinId = "ffffffff-6666-4666-8666-666666666666";
    loadInboundRelationshipPacket.mockImplementation(async () => ({
      ok: true,
      receivedAt: new Date("2026-08-22T00:15:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/New_York",
          local_date: "2026-08-21",
          local_weekday: "Friday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: familyText,
        latest_inbound_message_sid: "SMfamily",
        pending_media_context: {
          candidate_count: 1,
          candidate: {
            job_id: PHOTO_JOB,
            age_seconds: 300,
            message_sid: "MM0c95783f12557186ce311ef3e03c1801",
            normalized_ready: true,
          },
          recent_wins: [],
        },
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
      },
    }));
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: familyWinId, status: "inserted", idempotency_key: "kfam" }],
    });
    returnProudMomentWin(familyWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: familyText,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Spent an enjoyable family day with Brooke and the kids.",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Spent an enjoyable family day with Brooke and the kids.",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Sounds like a really good day with Brooke and the kids.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMfamily", familyText));
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    const arg = scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0];
    expect(arg.context.candidate_count).toBe(1);
    expect(arg.context.candidate.job_id).toBe(PHOTO_JOB);
    expect(arg.context.candidate.age_seconds).toBe(300);
    expect(arg.relation).toEqual({
      relation: "current_turn_win",
      target_win_id: null,
      target_grounded_action: "Spent an enjoyable family day with Brooke and the kids.",
    });
    expect(arg.winResult?.wins).toEqual([
      expect.objectContaining({ id: familyWinId, status: "inserted" }),
    ]);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
  });

  it("D1 production vacation: 17m photo claims current_turn_win; 10h photo is not the candidate", async () => {
    const vacationText =
      "So proud that we took our kids on a family vacation. It was the best yet.";
    const freshJobId = "2cf694ea-ba64-4323-a56f-bdb9a4075136";
    const oldJobId = "dba40005-52c2-43bd-a4c1-edadc3ebff7e";
    const vacationWinId = "cecc9398-ca3b-46a6-9393-87c9be246665";
    loadInboundRelationshipPacket.mockImplementation(async () => ({
      ok: true,
      receivedAt: new Date("2026-08-22T11:15:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/New_York",
          local_date: "2026-08-22",
          local_weekday: "Saturday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: vacationText,
        latest_inbound_message_sid: "SMvacation",
        pending_media_context: {
          candidate_count: 1,
          candidate: {
            job_id: freshJobId,
            age_seconds: 17 * 60,
            message_sid: "MM2cf694eaba644323a56fbdb9a4075136",
            normalized_ready: true,
          },
          recent_wins: [],
        },
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
      },
    }));
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: vacationWinId, status: "inserted", idempotency_key: "kvac" }],
    });
    returnProudMomentWin(vacationWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: vacationText,
        },
        meaningful_win: {
          present: true,
          grounded_action:
            "Tyler and Brooke took their kids on a family vacation that he describes as their best yet.",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action:
            "Tyler and Brooke took their kids on a family vacation that he describes as their best yet.",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "That sounds like a trip worth keeping.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMvacation", vacationText)
    );
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    const arg = scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0];
    expect(arg.context.candidate_count).toBe(1);
    expect(arg.context.candidate.job_id).toBe(freshJobId);
    expect(arg.context.candidate.job_id).not.toBe(oldJobId);
    expect(JSON.stringify(arg.context)).not.toContain(oldJobId);
    expect(arg.context.candidate.age_seconds).toBe(17 * 60);
    expect(arg.relation).toEqual({
      relation: "current_turn_win",
      target_win_id: null,
      target_grounded_action:
        "Tyler and Brooke took their kids on a family vacation that he describes as their best yet.",
    });
    expect(arg.winResult?.wins).toEqual([
      expect.objectContaining({ id: vacationWinId, status: "inserted" }),
    ]);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
  });

  it("D1 unrelated later text does not claim the pending photo", async () => {
    packetWithPending();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "What time is my check-in tomorrow?",
        },
        meaningful_win: null,
        pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Check-in is in the morning text.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMchk", "What time is my check-in tomorrow?")
    );
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    const arg = scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0];
    expect(arg.relation.relation).toBe("none");
  });

  it("D1 genuine uncertainty does not claim", async () => {
    packetWithPending();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "low",
          evidence: "ok",
        },
        meaningful_win: null,
        pending_photo_relation: { relation: "uncertain", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Got you.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMok", "ok"));
    expect(result.shouldSend).toBe(true);
    const arg = scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0];
    expect(arg.relation.relation).toBe("uncertain");
  });

  it("D2c pending_user answer schedules D0 after the durable Win, not D1", async () => {
    const question = "What made this one a win for you?";
    const lakeText = "I took Lakelyn to her first dance class.";
    const lakeWinId = "ffffffff-7777-4777-8777-777777777777";
    loadInboundRelationshipPacket.mockImplementation(async () => ({
      ok: true,
      receivedAt: new Date("2026-08-22T16:10:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-22",
          local_weekday: "Saturday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: lakeText,
        latest_inbound_message_sid: "SMlake",
        pending_media_context: {
          candidate_count: 1,
          candidate: {
            job_id: PHOTO_JOB,
            age_seconds: 2400,
            message_sid: "SMdddddddddddddddddddddddddddddddd",
            normalized_ready: true,
            awaiting_user: true,
            clarification_body: question,
          },
          recent_wins: [],
        },
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
      },
    }));
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: lakeWinId, status: "inserted", idempotency_key: "klake" }],
    });
    returnProudMomentWin(lakeWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: lakeText,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took Lakelyn to her first dance class",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took Lakelyn to her first dance class",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Love that you took Lakelyn to her first dance class.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMlake", lakeText));
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Love that you took Lakelyn to her first dance class.");
    expect(scheduleInboundMmsD2cSemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim).not.toHaveBeenCalled();
    const arg = scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0];
    expect(arg.context.candidate.awaiting_user).toBe(true);
    expect(arg.context.candidate.clarification_body).toBe(question);
    expect(arg.relation).toEqual({
      relation: "current_turn_win",
      target_win_id: null,
      target_grounded_action: "Took Lakelyn to her first dance class",
    });
    expect(arg.winResult?.wins).toEqual([
      expect.objectContaining({ id: lakeWinId, status: "inserted" }),
    ]);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
  });

  const MEETING_Q = "How did the meeting go?";
  const PHOTO_Q = "What made this one a win for you?";
  const d2cPending = {
    candidate_count: 1 as const,
    candidate: {
      job_id: PHOTO_JOB,
      age_seconds: 2400,
      message_sid: "SMdddddddddddddddddddddddddddddddd",
      normalized_ready: true as const,
      awaiting_user: true as const,
      clarification_body: PHOTO_Q,
    },
    recent_wins: [] as [],
  };

  function packetWithD2c(overrides: {
    latestInboundText: string;
    latestInboundMessageSid?: string;
    openCoachQuestion?: {
      text: string;
      expected_answer_type: string | null;
      pending: boolean;
      asked_at: string | null;
    } | null;
    pendingMedia?: {
      candidate_count: 0 | 1 | 2;
      candidate: (typeof d2cPending)["candidate"] | (typeof onePending)["candidate"] | null;
      recent_wins: unknown[];
    };
    exactThreadMessages?: unknown[];
  }) {
    loadInboundRelationshipPacket.mockImplementation(async (args: {
      receivedAt?: Date | string | null;
      currentTurnMessageSids?: string[];
    }) => {
      void args.currentTurnMessageSids;
      return {
      ok: true,
      receivedAt:
        args.receivedAt instanceof Date
          ? args.receivedAt
          : new Date("2026-08-22T16:10:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-22",
          local_weekday: "Saturday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            open_question:
              overrides.openCoachQuestion == null
                ? null
                : {
                    ...overrides.openCoachQuestion,
                    source_message_sid: "SMquestion",
                  },
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: {
          pending_goal_change: null,
          open_coach_question:
            overrides.openCoachQuestion == null
              ? null
              : {
                  ...overrides.openCoachQuestion,
                  source_message_sid: "SMquestion",
                },
        },
        latest_inbound_text: overrides.latestInboundText,
        latest_inbound_message_sid: overrides.latestInboundMessageSid ?? "SMlake",
        pending_media_context: overrides.pendingMedia ?? d2cPending,
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: overrides.exactThreadMessages ?? [],
          omitted_older_turn_count: 0,
        },
      },
    };
    });
  }

  it("O: answering the photo does not clear an unrelated open Coach question in this turn", async () => {
    const lakeText = "Taking Lakelyn to her first dance class.";
    const lakeWinId = "ffffffff-7777-4777-8777-777777777777";
    packetWithD2c({
      latestInboundText: lakeText,
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
    });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: lakeWinId, status: "inserted", idempotency_key: "klake" }],
    });
    returnProudMomentWin(lakeWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: lakeText,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took Lakelyn to her first dance class",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took Lakelyn to her first dance class",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Love that you took Lakelyn.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMlake", lakeText));
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD2cSemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim).not.toHaveBeenCalled();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(recomputeV2CoachingMemory).not.toHaveBeenCalled();
    expect(result.packet?.hard_state.open_coach_question?.text).toBe(MEETING_Q);
    expect(result.packet?.hard_state.open_coach_question?.pending).toBe(true);
    const writerPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(writerPacket?.hard_state.open_coach_question?.text).toBe(MEETING_Q);
    expect(writerPacket?.hard_state.open_coach_question?.pending).toBe(true);
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
  });

  it("P: answering the other live question does not claim the pending photo", async () => {
    const meetingText = "The meeting went well — we locked the timeline.";
    packetWithD2c({
      latestInboundText: meetingText,
      latestInboundMessageSid: "SMmeet",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          answer_priority: "first",
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: meetingText,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        {
          answered_question: {
            question: MEETING_Q,
            answer: meetingText,
          },
        }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Glad the meeting locked the timeline.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMmeet", meetingText)
    );
    expect(result.shouldSend).toBe(true);
    expect(scheduleInboundMmsD2cSemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0]?.relation.relation).toBe(
      "none"
    );
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(result.packet?.pending_media_context.candidate?.awaiting_user).toBe(true);
    expect(result.packet?.pending_media_context.candidate?.clarification_body).toBe(
      PHOTO_Q
    );
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        messageSid: "SMmeet",
        expectedOpenQuestion: expect.objectContaining({ text: MEETING_Q, pending: true }),
        answeredQuestion: { question: MEETING_Q, answer: meetingText },
        canonicalHumanTurnText: meetingText,
      })
    );
  });

  it("A: Sol-authored meeting answer closes via post-Sol apply with no photo", async () => {
    const meetingText = "The meeting went really well.";
    packetWithD2c({
      latestInboundText: meetingText,
      latestInboundMessageSid: "SMmeetA",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
      pendingMedia: { candidate_count: 0, candidate: null, recent_wins: [] },
    });
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({ ok: true, applied: true });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: meetingText,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        { answered_question: { question: MEETING_Q, answer: meetingText } }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Glad the meeting went well.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMmeetA", meetingText));
    expect(result.shouldSend).toBe(true);
    expect(result.packet?.hard_state.open_coach_question?.pending).toBe(true);
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledTimes(1);
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        answeredQuestion: { question: MEETING_Q, answer: meetingText },
        expectedOpenQuestion: expect.objectContaining({ pending: true, text: MEETING_Q }),
        canonicalHumanTurnText: meetingText,
      })
    );
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
  });

  it("generic answered_question for another exact-thread Coach Q is passed through", async () => {
    const otherQ = "What will you protect tomorrow?";
    const humanText = "The first 30 minutes before email.";
    packetWithD2c({
      latestInboundText: humanText,
      latestInboundMessageSid: "SMprotect",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
      pendingMedia: { candidate_count: 0, candidate: null, recent_wins: [] },
    });
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({
      ok: true,
      applied: false,
      reason: "question_mismatch",
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: humanText,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        { answered_question: { question: otherQ, answer: humanText } }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Protect that first half hour.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMprotect", humanText));
    expect(result.shouldSend).toBe(true);
    expect(result.packet?.hard_state.open_coach_question?.pending).toBe(true);
    expect(result.brief?.conversation_continuity.answered_question).toEqual({
      question: otherQ,
      answer: humanText,
    });
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalledWith(
      expect.objectContaining({
        answeredQuestion: { question: otherQ, answer: humanText },
        expectedOpenQuestion: expect.objectContaining({ text: MEETING_Q, pending: true }),
        canonicalHumanTurnText: humanText,
      })
    );
  });

  it("last-ask apply receives coalesced human turn text, not a raw SID fragment", async () => {
    const coalesced = "I took Lakelyn to her first dance class.";
    packetWithD2c({
      latestInboundText: coalesced,
      latestInboundMessageSid: "SMpart3",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
      pendingMedia: { candidate_count: 0, candidate: null, recent_wins: [] },
    });
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({ ok: true, applied: true });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: coalesced,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        {
          answered_question: {
            question: MEETING_Q,
            answer: "Lakelyn's first dance class.",
          },
        }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Love that first class.",
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn({
      ...turnArgs("SMpart3", coalesced),
      currentTurnMessageSids: ["SMpart1", "SMpart2", "SMpart3"],
    });

    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        messageSid: "SMpart3",
        canonicalHumanTurnText: coalesced,
        answeredQuestion: {
          question: MEETING_Q,
          answer: "Lakelyn's first dance class.",
        },
      })
    );
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledTimes(1);
  });

  it("E: one turn can apply meeting close and photo current_turn_win independently", async () => {
    const bothText =
      "The meeting went great, and that picture was from taking Lakelyn to her first dance class.";
    const lakeWinId = "ffffffff-7777-4777-8777-777777777777";
    packetWithD2c({
      latestInboundText: bothText,
      latestInboundMessageSid: "SMboth",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
    });
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({ ok: true, applied: true });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: lakeWinId, status: "inserted", idempotency_key: "kboth" }],
    });
    returnProudMomentWin(lakeWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: bothText,
          },
          meaningful_win: {
            present: true,
            grounded_action: "Took Lakelyn to her first dance class",
            relationship: "life",
          },
          pending_photo_relation: { relation: "current_turn_win", target_win_id: null, target_grounded_action: null },
        },
        { answered_question: { question: MEETING_Q, answer: "The meeting went great" } }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Glad the meeting went great — and love that first class.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMboth", bothText));
    expect(result.shouldSend).toBe(true);
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        answeredQuestion: { question: MEETING_Q, answer: "The meeting went great" },
      })
    );
    expect(scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0]?.relation.relation).toBe(
      "current_turn_win"
    );
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
  });

  it("F: direct question leaves the old open question for apply to skip", async () => {
    const q = "What time does Tennessee play?";
    packetWithD2c({
      latestInboundText: q,
      latestInboundMessageSid: "SMtennQ",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          answer_priority: "first",
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: q,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        { answered_question: null }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I don't have live game times.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMtennQ", q));
    expect(result.shouldSend).toBe(true);
    expect(result.packet?.hard_state.open_coach_question?.pending).toBe(true);
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0]?.relation.relation).toBe("none");
  });

  it("writer failure after Sol close apply still does not send and applies once", async () => {
    const meetingText = "The meeting went really well.";
    packetWithD2c({
      latestInboundText: meetingText,
      latestInboundMessageSid: "SMmeetFail",
      openCoachQuestion: {
        text: MEETING_Q,
        expected_answer_type: null,
        pending: true,
        asked_at: "2026-08-22T15:00:00.000Z",
      },
      pendingMedia: { candidate_count: 0, candidate: null, recent_wins: [] },
    });
    applySolAnsweredOpenCoachQuestion.mockResolvedValue({ ok: true, applied: true });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(
        {
          accountability_interpretation: {
            relevance: "unrelated",
            outcome: "not_applicable",
            confidence: "high",
            evidence: meetingText,
          },
          meaningful_win: null,
          pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
        },
        { answered_question: { question: MEETING_Q, answer: meetingText } }
      ),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: false,
      error: "openai_request_failed",
      body: null,
      capture: { retry_occurred: true },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMmeetFail", meetingText));
    expect(result.shouldSend).toBe(false);
    expect(applySolAnsweredOpenCoachQuestion).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
  });

  it("writer failure after D2c schedule still persists one Win and does not send", async () => {
    const lakeText = "I took Lakelyn to her first dance class.";
    const lakeWinId = "ffffffff-7777-4777-8777-777777777777";
    packetWithD2c({ latestInboundText: lakeText });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: lakeWinId, status: "inserted", idempotency_key: "klake" }],
    });
    returnProudMomentWin(lakeWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: lakeText,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took Lakelyn to her first dance class",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took Lakelyn to her first dance class",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: false,
      error: "openai_request_failed",
      body: null,
      capture: { retry_occurred: true },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMlake", lakeText));
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("writer_openai_request_failed");
    expect(result.body).toBeNull();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD2cSemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim).not.toHaveBeenCalled();
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
  });

  it("D2c Tennessee-game direct question: Sol none → no D0, one writer reply", async () => {
    const q = "What time does the Tennessee game start?";
    packetWithD2c({ latestInboundText: q, latestInboundMessageSid: "SMtenn" });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        answer_priority: "first",
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: q,
        },
        meaningful_win: null,
        pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I don't have live game times — check the kickoff listing.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMtenn", q));
    expect(result.shouldSend).toBe(true);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0]?.relation.relation).toBe(
      "none"
    );
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(result.packet?.pending_media_context.candidate?.awaiting_user).toBe(true);
  });

  it("D2c different unrelated Win does not claim the pending photo", async () => {
    const text = "I also crushed my presentation today.";
    const winId = "aaaaaaaa-8888-4888-8888-888888888888";
    packetWithD2c({ latestInboundText: text, latestInboundMessageSid: "SMpres" });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: winId, status: "inserted", idempotency_key: "kpres" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: text,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Crushed the presentation",
          relationship: "life",
        },
        pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you crushed that presentation.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMpres", text));
    expect(result.shouldSend).toBe(true);
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD2cSemanticClaim.mock.calls[0]?.[0]?.relation.relation).toBe(
      "none"
    );
    expect(result.packet?.pending_media_context.candidate?.awaiting_user).toBe(true);
  });

  it("reserved-unsent clarification is not treated as a sent D2c question", async () => {
    const text = "I took Lakelyn to her first dance class.";
    packetWithD2c({
      latestInboundText: text,
      pendingMedia: onePending,
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: text,
        },
        meaningful_win: null,
        pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Got you.",
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn(turnArgs("SMlake", text));
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0]?.context.candidate?.awaiting_user).toBeUndefined();
    expect(
      scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0]?.context.candidate?.clarification_body
    ).toBeUndefined();
  });

  it("coalesced burst is one Sol turn, one persist, one D2c claim, one writer", async () => {
    const coalesced = "I took Lakelyn to dance class for the first time";
    const lakeWinId = "ffffffff-7777-4777-8777-777777777777";
    packetWithD2c({ latestInboundText: coalesced });
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: lakeWinId, status: "inserted", idempotency_key: "klake" }],
    });
    returnProudMomentWin(lakeWinId);
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: coalesced,
        },
        meaningful_win: {
          present: true,
          grounded_action: "Took Lakelyn to dance class",
          relationship: "life",
        },
        pending_photo_relation: {
          relation: "current_turn_win",
          target_win_id: null,
          target_grounded_action: "Took Lakelyn to dance class",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Love that first dance class.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMpart3", coalesced),
      currentTurnMessageSids: ["SMpart1", "SMpart2", "SMpart3"],
    });
    expect(result.shouldSend).toBe(true);
    expect(runInboundSolBriefInterpreter).toHaveBeenCalledTimes(1);
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
    expect(recordedItems().some((item) => item.kind === "proud_moment")).toBe(true);
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD2cSemanticClaim).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(loadInboundRelationshipPacket.mock.calls[0]?.[0]?.currentTurnMessageSids).toEqual([
      "SMpart1",
      "SMpart2",
      "SMpart3",
    ]);
    expect(loadInboundRelationshipPacket.mock.calls[0]?.[0]?.latestInboundText).toBe(
      coalesced
    );
  });

  it("two pending_user jobs: no D2c claim and no D1 substitute", async () => {
    const text = "Taking Lakelyn to dance class.";
    packetWithD2c({
      latestInboundText: text,
      pendingMedia: {
        candidate_count: 2,
        candidate: null,
        recent_wins: [],
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: text,
        },
        meaningful_win: null,
        pending_photo_relation: { relation: "none", target_win_id: null, target_grounded_action: null },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Got you.",
      capture: { retry_occurred: false },
    });

    await runInboundSolRelationshipTurn(turnArgs("SMlake", text));
    expect(scheduleInboundMmsD2cSemanticClaim).not.toHaveBeenCalled();
    expect(scheduleInboundMmsD1SemanticClaim).toHaveBeenCalledOnce();
    expect(scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0]?.context.candidate_count).toBe(
      2
    );
    expect(scheduleInboundMmsD1SemanticClaim.mock.calls[0]?.[0]?.context.candidate).toBeNull();
  });

  it("persists durable user evidence from loaded.receivedAt before writer", async () => {
    const receivedAt = new Date("2026-08-18T16:00:00.000Z");
    const order: string[] = [];
    persistSolInboundUserEvidence.mockImplementation(async () => {
      order.push("evidence");
      return { status: "inserted", reason: null };
    });
    writeInboundSolBody.mockImplementation(async () => {
      order.push("writer");
      return { ok: true, body: "Got it.", capture: { retry_occurred: false } };
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        durable_user_evidence: {
          exact_user_evidence: "I like when you challenge me directly.",
        },
      }),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMpref", "I like when you challenge me directly. Don't sugarcoat it."),
      receivedAt,
    });
    expect(result.shouldSend).toBe(true);
    expect(persistSolInboundUserEvidence).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      messageSid: "SMpref",
      latestInboundText: "Got the whole thing finished before lunch.",
      occurredAtIso: receivedAt.toISOString(),
      durableUserEvidence: {
        exact_user_evidence: "I like when you challenge me directly.",
      },
      turn: null,
    });
    expect(order).toEqual(["evidence", "writer"]);
    expect(result.forensics.inbound_sol_durable_user_evidence_persist_status).toBe("inserted");
    expect(result.forensics.inbound_sol_durable_user_evidence_returned).toBe(true);
    expect(result.forensics.inbound_sol_historical_evidence_count).toBe(0);
  });

  it("durable evidence persist failure or throw cannot block Sol Coach send", async () => {
    persistSolInboundUserEvidence.mockRejectedValue(new Error("evidence boom"));
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        durable_user_evidence: { exact_user_evidence: "Don't sugarcoat it." },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you finished before lunch.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(turnArgs("SMfin", "Got the whole thing finished before lunch."));
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you finished before lunch.");
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(result.forensics.inbound_sol_durable_user_evidence_persist_status).toBe("failed");
  });

  it("durable evidence validation_rejected still sends Coach reply", async () => {
    persistSolInboundUserEvidence.mockResolvedValue({
      status: "validation_rejected",
      reason: "not_latest_inbound_substring",
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        durable_user_evidence: { exact_user_evidence: "User prefers direct coaching." },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you finished before lunch.",
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(result.shouldSend).toBe(true);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(result.forensics.inbound_sol_durable_user_evidence_persist_status).toBe(
      "validation_rejected"
    );
  });

  it("gives the writer the reloaded standing memory after a successful add", async () => {
    const oldMemory =
      "Quiet one-on-one time with Brooke matters more than elaborate plans.";
    const oldItems = [
      {
        memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        text: oldMemory,
      },
    ];
    const added = "Breck initiating time together is especially meaningful to Tyler.";
    const changes = {
      add: [added],
      delete: [] as [],
    };
    readAuthoritativeCoachRelationshipMemory.mockResolvedValue({
      ok: true,
      snapshot: {
        items: [
          ...oldItems,
          {
            memory_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            text: added,
            updated_at: "2026-08-18T16:05:00.000Z",
          },
        ],
        rendered: `${oldMemory}\n${added}`,
      },
    });
    loadInboundRelationshipPacket.mockImplementation(async (args: { receivedAt?: Date | string | null }) => ({
      ok: true,
      receivedAt:
        args.receivedAt instanceof Date
          ? args.receivedAt
          : new Date("2026-08-18T16:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-18",
          local_weekday: "Tuesday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [
          {
            goal_id: "c1",
            statement: "Lift 30 minutes",
            effective_ask: "Lift 30 minutes",
            temporary_adjustment: null,
            pending_change: null,
            outstanding_question: null,
            recent_accomplishments: [],
            recent_outcomes: [],
          },
        ],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: "It means a lot when Breck asks me to do things.",
        latest_inbound_message_sid: "SMf",
        pending_media_context: {
          candidate_count: 0,
          candidate: null,
          recent_wins: [],
        },
        historical_evidence: [],
        coach_relationship_memory: oldMemory,
        coach_relationship_memory_items: oldItems,
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
      },
    }));
    const order: string[] = [];
    persistSolCoachRelationshipMemory.mockImplementation(async () => {
      order.push("memory");
      return {
        status: "applied",
        reason: null,
        add_count: 1,
        update_count: 0,
        delete_count: 0,
        old_item_count: 1,
        new_item_count: 2,
        old_total_chars: oldMemory.length,
        new_total_chars: oldMemory.length + added.length,
      };
    });
    writeInboundSolBody.mockImplementation(async () => {
      order.push("writer");
      return { ok: true, body: "Got it.", capture: { retry_occurred: false } };
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ coach_relationship_memory_changes: changes }),
      capture: { retry_occurred: false },
    });

    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMf", "It means a lot when Breck asks me to do things.")
    );
    expect(result.shouldSend).toBe(true);
    expect(loadInboundRelationshipPacket).toHaveBeenCalledTimes(1);
    expect(persistSolCoachRelationshipMemory).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      changes,
      oldItems,
      turn: null,
    });
    expect(order).toEqual(["memory", "writer"]);
    const writerPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(writerPacket.coach_relationship_memory).toBe(`${oldMemory}\n${added}`);
    expect(writerPacket.coach_relationship_memory_receipt).toBe("applied_addition");
    expect(writerPacket.coach_relationship_memory_facts).toEqual([
      { text: oldMemory, updated_at: null },
      { text: added, updated_at: "2026-08-18T16:05:00.000Z" },
    ]);
    expect(result.forensics.inbound_sol_coach_relationship_memory_returned).toBe(true);
    expect(result.forensics.inbound_sol_coach_relationship_memory_persist_status).toBe(
      "applied"
    );
    expect(result.forensics.inbound_sol_coach_relationship_memory_add_count).toBe(1);
    expect(result.forensics.inbound_sol_coach_relationship_memory_old_item_count).toBe(1);
    expect(result.forensics.inbound_sol_coach_relationship_memory_new_item_count).toBe(2);
  });

  it("hides stale standing memory when the write succeeds and the reload fails", async () => {
    const oldMemory = "Husband's name is David.";
    loadInboundRelationshipPacket.mockImplementation(async () => ({
      ok: true,
      receivedAt: new Date("2026-08-18T16:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-08-18",
          local_weekday: "Tuesday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "" },
        coached_goals: [],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [{ type: "partner_name", value: "David" }],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: "Actually, my husband's name is Daniel.",
        latest_inbound_message_sid: "SMname",
        pending_media_context: { candidate_count: 0, candidate: null, recent_wins: [] },
        historical_evidence: [],
        coach_relationship_memory: oldMemory,
        coach_relationship_memory_items: [
          { memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", text: oldMemory },
        ],
        exact_thread: { window_days: 21, max_messages: 30, messages: [], omitted_older_turn_count: 0 },
      },
    }));
    persistSolCoachRelationshipMemory.mockResolvedValue({
      status: "applied",
      reason: null,
      add_count: 0,
      update_count: 1,
      delete_count: 0,
      old_item_count: 1,
      new_item_count: 1,
      old_total_chars: oldMemory.length,
      new_total_chars: 28,
    });
    readAuthoritativeCoachRelationshipMemory.mockResolvedValue({ ok: false });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accomplishments: [],
        coach_relationship_memory_changes: {
          add: [],
          update: [
            {
              memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              text: "Husband's name is Daniel.",
            },
          ],
          delete: [],
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Daniel. I'll stay with what you just told me.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMname", "Actually, my husband's name is Daniel.")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Daniel. I'll stay with what you just told me.");
    expect(result.forensics.inbound_sol_coach_relationship_memory_persist_status).toBe(
      "applied"
    );
    expect(result.forensics.inbound_sol_coach_relationship_memory_update_count).toBe(1);
    const writerPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(writerPacket.latest_inbound_text).toBe("Actually, my husband's name is Daniel.");
    expect(writerPacket.coach_relationship_memory).toBeNull();
    expect(writerPacket.coach_relationship_memory_items).toEqual([]);
    expect(writerPacket.coach_relationship_memory_facts).toEqual([]);
    expect(writerPacket.coach_relationship_memory_receipt).toBe("applied_unverified");
    expect(JSON.stringify(writerPacket)).not.toContain("Husband's name is Daniel.");
    expect(writerPacket.personal_context).toEqual([{ type: "partner_name", value: "David" }]);
  });

  it("keeps an active do-not-remember subject on a later mention and still saves an unrelated fact", async () => {
    const restriction = {
      subject_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      text: "the divorce",
      restriction: "do_not_remember" as const,
    };
    const inbound =
      "The divorce still hurts, and Sunday breakfast with Brooke is the part of the week I protect.";
    const unrelated = "Sunday breakfast with Brooke is the part of the week Tyler protects.";
    vi.mocked(supabaseServer.rpc).mockClear();
    loadInboundRelationshipPacket.mockImplementation(async () => ({
      ok: true,
      receivedAt: new Date("2026-09-08T16:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-09-08",
          local_weekday: "Tuesday",
          daypart: "inbound",
          current_local_time: "11:00",
        },
        preferred_name: "Tyler",
        current_goal: { text: "" },
        coached_goals: [],
        saved_goals: { goals: [] },
        current_identity: { text: null },
        personal_context: [],
        hard_state: { pending_goal_change: null, open_coach_question: null },
        latest_inbound_text: inbound,
        latest_inbound_message_sid: "SMlater",
        pending_media_context: { candidate_count: 0, candidate: null, recent_wins: [] },
        historical_evidence: [],
        coach_relationship_memory: null,
        coach_relationship_memory_items: [],
        subject_restrictions: [restriction],
        exact_thread: { window_days: 21, max_messages: 30, messages: [], omitted_older_turn_count: 0 },
      },
    }));
    persistSolCoachRelationshipMemory.mockResolvedValue({
      status: "applied",
      reason: null,
      add_count: 1,
      update_count: 0,
      delete_count: 0,
      old_item_count: 0,
      new_item_count: 1,
      old_total_chars: 0,
      new_total_chars: unrelated.length,
    });
    readAuthoritativeCoachRelationshipMemory.mockResolvedValue({
      ok: true,
      snapshot: {
        items: [
          {
            memory_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            text: unrelated,
            updated_at: "2026-09-08T16:05:00.000Z",
          },
        ],
        rendered: unrelated,
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accomplishments: [],
        memory_boundary: null,
        durable_user_evidence: {
          exact_user_evidence: "Sunday breakfast with Brooke is the part of the week I protect.",
        },
        future_context_changes: null,
        coach_relationship_memory_changes: {
          add: [unrelated],
          delete: [],
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Sunday breakfast with Brooke. I'll stay with that.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(turnArgs("SMlater", inbound));
    expect(result.shouldSend).toBe(true);
    expect(persistSolCoachRelationshipMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: { add: [unrelated], delete: [] },
      })
    );
    expect(persistSolInboundUserEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        durableUserEvidence: {
          exact_user_evidence: "Sunday breakfast with Brooke is the part of the week I protect.",
        },
      })
    );
    const boundaryCalls = vi
      .mocked(supabaseServer.rpc)
      .mock.calls.filter((call) => call[0] === "v2_persist_member_memory_boundary");
    expect(boundaryCalls).toHaveLength(0);
    const writerPacket = writeInboundSolBody.mock.calls[0]?.[0]?.packet;
    expect(writerPacket.latest_inbound_text).toBe(inbound);
    expect(writerPacket.subject_restrictions).toEqual([restriction]);
    expect(writerPacket.coach_relationship_memory).toBe(unrelated);
    expect(writerPacket.coach_relationship_memory_receipt).toBe("applied_addition");
  });

  it("does not store future context about a subject on the turn that asks not to remember it", async () => {
    const divorcePlan = {
      meaning: "The divorce hearing is next month.",
      timing_note: "next month",
      local_date: null,
      local_date_end: null,
      goal_id: null,
    };
    const close = {
      context_id: "22222222-2222-4222-8222-222222222222",
      expected_version: 1,
      reason: "do_not_remember" as const,
    };
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accomplishments: [],
        memory_boundary: {
          action: "do_not_remember",
          source_ids: [],
          withhold_historical_retrieval: false,
          subject_changes: {
            add: [{ text: "the divorce", restriction: "do_not_remember" }],
            lift: [],
            set_restriction: [],
          },
          lift_withhold: false,
        },
        future_context_changes: {
          remember: [divorcePlan],
          update: [
            {
              ...divorcePlan,
              meaning: "Keep the divorce hearing on the calendar.",
              context_id: "11111111-1111-4111-8111-111111111111",
              expected_version: 1,
            },
          ],
          close: [close],
        },
        coach_relationship_memory_changes: {
          add: ["The divorce hearing is next month."],
          delete: [],
        },
        durable_user_evidence: {
          exact_user_evidence: "The divorce hearing is next month.",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I hear you. I will not keep that for coaching.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMforget", "Please don't remember the divorce. The hearing is next month.")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("I hear you. I will not keep that for coaching.");
    expect(persistFutureContextChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: {
          remember: [],
          update: [],
          close: [close],
        },
      })
    );
    expect(persistSolCoachRelationshipMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: { add: [], update: [], delete: [] },
      })
    );
    expect(persistSolInboundUserEvidence).not.toHaveBeenCalled();
  });

  it("does not write an ambiguous personal-fact correction", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accomplishments: [],
        memory_clarification: true,
        coach_relationship_memory_changes: {
          add: ["Husband's name is Daniel."],
          delete: [],
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Do you mean your husband's name, or someone else?",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMamb", "His name is Daniel.")
    );
    expect(result.shouldSend).toBe(true);
    expect(persistSolCoachRelationshipMemory).not.toHaveBeenCalled();
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.packet.coach_relationship_memory_receipt).toBe(
      "ambiguous"
    );
  });

  it("Coach Relationship Memory persist throw cannot block Sol Coach send", async () => {
    persistSolCoachRelationshipMemory.mockRejectedValue(new Error("memory boom"));
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        coach_relationship_memory_changes: {
          add: ["Breck initiating time together is especially meaningful to Tyler."],
          delete: [],
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you finished before lunch.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud you finished before lunch.");
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(result.forensics.inbound_sol_coach_relationship_memory_persist_status).toBe(
      "failed"
    );
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.packet.coach_relationship_memory_receipt).toBe(
      "failed"
    );
  });

  it("NO / UNKNOWN Pat-knowledge does not retrieve and still sends", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "no" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMpressure", "What would you tell me about handling pressure?")
    );
    expect(result.shouldSend).toBe(true);
    expect(getPatEvidenceForSms).not.toHaveBeenCalled();
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.patSourceEvidence).toBeNull();
    expect(result.forensics.inbound_sol_pat_retrieval_attempted).toBe(false);

    getPatEvidenceForSms.mockClear();
    writeInboundSolBody.mockClear();
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud you finished before lunch.",
      capture: { retry_occurred: false },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "unknown" }),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMunk", "Losing?"));
    expect(getPatEvidenceForSms).not.toHaveBeenCalled();
  });

  it("YES Pat-knowledge retrieves once and passes packet to the same writer", async () => {
    const packet = {
      required: true as const,
      retrieval_status: "ok" as const,
      excerpts: [
        {
          source_id: "PAT_0457",
          book_id: "sum_it_up",
          section_title: "CHAPTER 8",
          text: "What do you think, Ty-man?",
        },
      ],
    };
    getPatEvidenceForSms.mockResolvedValue({
      packet,
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: true,
        inbound_sol_pat_source_count: 1,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "PAT_0457",
      },
    });
    const inbound = "Got the whole thing finished before lunch.";
    const need = "Were you nervous speaking in public?";
    const yesBrief = brief({
      requires_pat_personal_knowledge: "yes",
      answer_priority: "first",
      accountability_interpretation: {
        relevance: "unrelated",
        outcome: "not_applicable",
        confidence: "high",
        evidence: inbound,
      },
    });
    yesBrief.human_situation.direct_question_or_need = need;
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: yesBrief,
      capture: { retry_occurred: false },
    });

    writeInboundSolBody.mockResolvedValue(
      groundedYesWriter("You asked me that straight. I'll answer it straight.", "PAT_0457", "What do you think, Ty-man?")
    );
    const result = await runInboundSolRelationshipTurn(turnArgs("SMty", inbound));
    expect(result.shouldSend).toBe(true);
    expect(getPatEvidenceForSms).toHaveBeenCalledTimes(1);
    expect(getPatEvidenceForSms.mock.calls[0]?.[0]?.query).toContain(inbound);
    expect(getPatEvidenceForSms.mock.calls[0]?.[0]?.query).toContain(need);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.patSourceEvidence).toEqual(packet);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.brief.human_situation.direct_question_or_need).toBe(
      need
    );
    expect(result.forensics.inbound_sol_pat_global_ids).toBe("PAT_0457");
  });

  it("YES first-shot query is newest inbound when there is no prior Coach turn or Brief expansion", async () => {
    const inbound = "Were you ever nervous before big games?";
    loadedPacketLatestInboundText = inbound;
    getPatEvidenceForSms.mockResolvedValue({
      packet: { required: true, retrieval_status: "empty", excerpts: [] },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: false,
        inbound_sol_pat_source_count: 0,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMfirst", inbound));
    expect(getPatEvidenceForSms).toHaveBeenCalledTimes(1);
    expect(getPatEvidenceForSms).toHaveBeenCalledWith({ query: inbound });
  });

  it("YES follow-up query includes newest inbound, Brief need, and previous Coach Tennessee story", async () => {
    const inbound = "What happened next?";
    const need = "What happened after you coached at Tennessee?";
    const tennessee =
      "When I coached at Tennessee, I learned that standards have to belong to the whole staff, not just me.";
    loadedPacketLatestInboundText = inbound;
    loadedPacketExactThreadMessages = [
      { sender: "user", body: "Tell me about Tennessee." },
      { sender: "coach", body: tennessee },
    ];
    getPatEvidenceForSms.mockResolvedValue({
      packet: { required: true, retrieval_status: "empty", excerpts: [] },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: false,
        inbound_sol_pat_source_count: 0,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "",
      },
    });
    const yesBrief = brief({ requires_pat_personal_knowledge: "yes" });
    yesBrief.human_situation.direct_question_or_need = need;
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: yesBrief,
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMnext", inbound));
    const query = String(getPatEvidenceForSms.mock.calls[0]?.[0]?.query ?? "");
    expect(getPatEvidenceForSms).toHaveBeenCalledTimes(1);
    expect(query).toContain(inbound);
    expect(query).toContain(need);
    expect(query).toContain(tennessee);
  });

  it("YES unknown Brief need still retrieves using inbound plus last Coach outbound", async () => {
    const inbound = "What happened next?";
    const tennessee =
      "When I coached at Tennessee, I learned that standards have to belong to the whole staff, not just me.";
    loadedPacketLatestInboundText = inbound;
    loadedPacketExactThreadMessages = [{ sender: "coach", body: tennessee }];
    getPatEvidenceForSms.mockResolvedValue({
      packet: { required: true, retrieval_status: "empty", excerpts: [] },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: false,
        inbound_sol_pat_source_count: 0,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "",
      },
    });
    const yesBrief = brief({ requires_pat_personal_knowledge: "yes" });
    yesBrief.human_situation.direct_question_or_need = "unknown";
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: yesBrief,
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMunkNeed", inbound));
    const query = String(getPatEvidenceForSms.mock.calls[0]?.[0]?.query ?? "");
    expect(query).toBe(`${inbound}\n${tennessee}`);
    expect(query).not.toContain("unknown");
  });

  it("NO does not retrieve even when exact_thread has a prior Coach story", async () => {
    loadedPacketLatestInboundText = "What happened next?";
    loadedPacketExactThreadMessages = [
      {
        sender: "coach",
        body: "When I coached at Tennessee, I learned that standards have to belong to the whole staff, not just me.",
      },
    ];
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "no" }),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMnoStory", "What happened next?"));
    expect(getPatEvidenceForSms).not.toHaveBeenCalled();
  });

  it("YES + retrieval empty parks without calling the writer", async () => {
    getPatEvidenceForSms.mockResolvedValue({
      packet: { required: true, retrieval_status: "empty", excerpts: [] },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: false,
        inbound_sol_pat_source_count: 0,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMempty", "Did you set an alarm clock in the morning?")
    );
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(result.noSendReason).toBe("manual_pat_answer_needed");
    expect(result.forensics.inbound_sol_needs_manual_pat_answer).toBe(true);
    expect(result.forensics.inbound_sol_pat_retrieval_attempted).toBe(true);
  });

  it("YES + retrieval error parks without calling the writer", async () => {
    getPatEvidenceForSms.mockResolvedValue({
      packet: { required: true, retrieval_status: "error", excerpts: [] },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: false,
        inbound_sol_pat_source_count: 0,
        inbound_sol_pat_retrieval_error: "boom",
        inbound_sol_pat_global_ids: "",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfail", "Were you ever scared?")
    );
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(result.noSendReason).toBe("manual_pat_answer_needed");
    expect(result.forensics.inbound_sol_needs_manual_pat_answer).toBe(true);
    expect(result.forensics.inbound_sol_pat_retrieval_error).toBe("boom");
  });

  it("YES unsupported Pat fact: writer manual signal is distinct no-send with blank body", async () => {
    getPatEvidenceForSms.mockResolvedValue({
      packet: {
        required: true,
        retrieval_status: "ok",
        excerpts: [
          {
            source_id: "PAT_0048",
            book_id: "reach_for_the_summit",
            section_title: "CHAPTER 4",
            text: "Communication is paramount in a game or pressure situation.",
          },
        ],
      },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: true,
        inbound_sol_pat_source_count: 1,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "PAT_0048",
      },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "",
      needs_manual_pat_answer: true,
      capture: { retry_occurred: false },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMalarm", "Did you set alarms at night?")
    );
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(result.noSendReason).toBe("manual_pat_answer_needed");
    expect(result.forensics.inbound_sol_needs_manual_pat_answer).toBe(true);
    expect(result.noSendReason).not.toMatch(/^writer_/);
    expect(getPatEvidenceForSms).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.patSourceEvidence?.excerpts).toHaveLength(1);
  });

  it("YES grounded confidence/Tyler-style evidence still sends a normal body from the same writer", async () => {
    getPatEvidenceForSms.mockResolvedValue({
      packet: {
        required: true,
        retrieval_status: "ok",
        excerpts: [
          {
            source_id: "PAT_0339",
            book_id: "sum_it_up",
            section_title: "SUM IT UP CHAPTER 4",
            text: "I was an insecure young coach. I had to project confidence.",
          },
        ],
      },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: true,
        inbound_sol_pat_source_count: 1,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "PAT_0339",
      },
    });
    writeInboundSolBody.mockResolvedValue(
      groundedYesWriter("Absolutely. Early on I had to project a confidence I was still building.")
    );
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMconf", "Did you struggle with confidence early in your coaching career?")
    );
    expect(result.shouldSend).toBe(true);
    expect(result.body).toContain("Early on");
    expect(result.noSendReason).toBeNull();
    expect(result.forensics.inbound_sol_needs_manual_pat_answer).toBeUndefined();
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(getPatEvidenceForSms).toHaveBeenCalledTimes(1);
  });

  it("YES missing, unknown, invented, or mixed grounding parks instead of sending", async () => {
    const packet = {
      required: true as const,
      retrieval_status: "ok" as const,
      excerpts: [
        {
          source_id: "PAT_0339",
          book_id: "sum_it_up",
          section_title: "SUM IT UP CHAPTER 4",
          text: YES_CONFIDENCE_QUOTE,
        },
      ],
    };
    getPatEvidenceForSms.mockResolvedValue({
      packet,
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: true,
        inbound_sol_pat_source_count: 1,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "PAT_0339",
      },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "yes" }),
      capture: { retry_occurred: false },
    });

    const cases = [
      {
        body: "Early on I was still finding my footing.",
        needs_manual_pat_answer: false,
        used_pat_sources: [{ source_id: "PAT_0339", supporting_quote: YES_CONFIDENCE_QUOTE }],
      },
      {
        ...groundedYesWriter("Early on I was still finding my footing."),
        used_pat_sources: undefined,
      },
      groundedYesWriter("Early on I was still finding my footing.", "PAT_UNKNOWN", YES_CONFIDENCE_QUOTE),
      groundedYesWriter("Early on I was still finding my footing.", "PAT_0339", "I woke the team at 5:30 A.M."),
      {
        ...groundedYesWriter("Early on I was still finding my footing."),
        used_pat_sources: [
          { source_id: "PAT_0339", supporting_quote: YES_CONFIDENCE_QUOTE },
          { source_id: "PAT_UNKNOWN", supporting_quote: YES_CONFIDENCE_QUOTE },
        ],
      },
    ];

    for (const [index, written] of cases.entries()) {
      writeInboundSolBody.mockResolvedValue({
        ok: true,
        capture: { retry_occurred: false },
        ...written,
      });
      const result = await runInboundSolRelationshipTurn(
        turnArgs(`SMground${index}`, "Did you struggle with confidence early in your coaching career?")
      );
      expect(result.shouldSend).toBe(false);
      expect(result.noSendReason).toBe("manual_pat_answer_needed");
      expect(result.body).toBeNull();
    }
  });

  it("mixed authorized Goal Win plus unsupported personal question persists the win once and parks", async () => {
    getPatEvidenceForSms.mockResolvedValue({
      packet: {
        required: true,
        retrieval_status: "ok",
        excerpts: [
          {
            source_id: "PAT_0048",
            book_id: "reach_for_the_summit",
            section_title: "CHAPTER 4",
            text: "Communication is paramount in a game or pressure situation.",
          },
        ],
      },
      forensics: {
        inbound_sol_pat_retrieval_attempted: true,
        inbound_sol_pat_evidence_present: true,
        inbound_sol_pat_source_count: 1,
        inbound_sol_pat_retrieval_error: null,
        inbound_sol_pat_global_ids: "PAT_0048",
      },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Yes. Championship games brought pressure and nerves.",
      needs_manual_pat_answer: false,
      capture: { retry_occurred: false },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        requires_pat_personal_knowledge: "yes",
        accountability_interpretation: {
          relevance: "central",
          outcome: "completed",
          confidence: "high",
          evidence: "I walked 20 minutes today.",
        },
      }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMmixed", "I walked 20 minutes today. Also, did you ever get nervous before a championship game?")
    );
    expect(recordedItems().map((item) => item.kind)).toEqual(["goal_win"]);
    expect(recordAccomplishments).toHaveBeenCalledTimes(1);
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("manual_pat_answer_needed");
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
  });

  it("NO / UNKNOWN cannot produce manual_pat_answer_needed even if the writer flags it", async () => {
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "",
      needs_manual_pat_answer: true,
      capture: { retry_occurred: false },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "no" }),
      capture: { retry_occurred: false },
    });
    const noResult = await runInboundSolRelationshipTurn(
      turnArgs("SMadv", "How do I get more disciplined?")
    );
    expect(getPatEvidenceForSms).not.toHaveBeenCalled();
    expect(noResult.shouldSend).toBe(false);
    expect(noResult.body).toBeNull();
    expect(noResult.noSendReason).toBe("writer_manual_pat_flag_without_yes");
    expect(noResult.noSendReason).not.toBe("manual_pat_answer_needed");
    expect(noResult.forensics.inbound_sol_needs_manual_pat_answer).toBe(false);

    getPatEvidenceForSms.mockClear();
    writeInboundSolBody.mockClear();
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "",
      needs_manual_pat_answer: true,
      capture: { retry_occurred: false },
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ requires_pat_personal_knowledge: "unknown" }),
      capture: { retry_occurred: false },
    });
    const unk = await runInboundSolRelationshipTurn(turnArgs("SMunk2", "Losing?"));
    expect(getPatEvidenceForSms).not.toHaveBeenCalled();
    expect(unk.noSendReason).toBe("writer_manual_pat_flag_without_yes");
    expect(unk.noSendReason).not.toBe("manual_pat_answer_needed");
  });

  it("11: unauthorized binding confirmation from the writer fails closed", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Do you want 10:30 to replace 9:30 going forward?",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMbind", "I'm out of town. I need to revise to 10:30.")
    );
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(result.noSendReason).toBe(
      "blocked_unauthorized_binding_goal_change_confirmation"
    );
    expect(result.body).not.toBe(
      "Are you talking about tonight only, or changing the goal going forward?"
    );
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBe(true);
    expect(result.forensics.goal_change_binding_confirmation_block_reason).toBe(
      "unauthorized_binding_goal_change_confirmation"
    );
  });

  it("12: authorized pending may send a binding confirmation question", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Do you want 10:30 to replace 9:30 going forward?",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMbindOk", "I'm out of town. I need to revise to 10:30."),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: true,
        goal_change_apply_authorized: false,
        candidate_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        canonical_behavior_statement: "I will be in bed by 9:30 pm nightly.",
        pending_state: "awaiting_confirmation",
        previous_behavior_statement: null,
        previous_commitment_id: null,
        active_commitment_id: "c1",
        pending_cleared: false,
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Do you want 10:30 to replace 9:30 going forward?");
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBeUndefined();
  });

  it("13: authorized pending cannot claim the saved goal is already applied", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Your goal is now 10:30.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMapplied", "I'm out of town. I need to revise to 10:30."),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: true,
        goal_change_apply_authorized: false,
        candidate_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        canonical_behavior_statement: "I will be in bed by 9:30 pm nightly.",
        pending_state: "awaiting_confirmation",
        previous_behavior_statement: null,
        previous_commitment_id: null,
        active_commitment_id: "c1",
        pending_cleared: false,
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe(
      "Do you want I will be in bed by 10:30 pm nightly to replace I will be in bed by 9:30 pm nightly going forward?"
    );
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBe(true);
    expect(result.forensics.goal_change_binding_confirmation_block_reason).toBe(
      "false_applied_goal_change_claim"
    );
  });

  it("Slice 4: applied authorization allows a truthful 10:30 acknowledgment", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Got it, Angela. 10:30 is your goal going forward. Now let's make that one real.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMappliedAck", "Yes"),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: false,
        goal_change_apply_authorized: true,
        candidate_behavior_statement: null,
        canonical_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        pending_state: null,
        previous_behavior_statement: "I will be in bed by 9:30 pm nightly.",
        previous_commitment_id: "cmt_old",
        active_commitment_id: "cmt_new",
        pending_cleared: true,
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toContain("10:30");
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBeUndefined();
  });

  it("Slice 4: applied writer re-ask is replaced with truthful ack", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Do you want 10:30 to replace 9:30 going forward?",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMappliedReask", "Yes"),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: false,
        goal_change_apply_authorized: true,
        candidate_behavior_statement: null,
        canonical_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        pending_state: null,
        previous_behavior_statement: "I will be in bed by 9:30 pm nightly.",
        previous_commitment_id: "cmt_old",
        active_commitment_id: "cmt_new",
        pending_cleared: true,
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toContain("10:30");
    expect(result.body.toLowerCase()).not.toContain("do you want");
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBe(true);
    expect(result.forensics.goal_change_binding_confirmation_block_reason).toBe(
      "post_apply_goal_change_reask"
    );
  });

  it("unauthorized false-applied writer claim fails closed with no canned Goal Change question", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Your goal is now 10:30.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfalseApplied", "I finished the three gratitudes.")
    );
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(result.noSendReason).toBe("blocked_false_applied_goal_change_claim");
    expect(String(result.body ?? "")).not.toMatch(
      /tonight only|going forward|replace .*goal/i
    );
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBe(true);
    expect(result.forensics.goal_change_binding_confirmation_block_reason).toBe(
      "false_applied_goal_change_claim"
    );
  });

  it("sends a verified compound acknowledgment without singular apply authority", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Your new goal is morning meditation.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMplanAck", "Let's drop reading and meditate for ten minutes every morning."),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: false,
        goal_change_apply_authorized: false,
        candidate_behavior_statement: null,
        canonical_behavior_statement: "",
        pending_state: null,
        previous_behavior_statement: null,
        previous_commitment_id: null,
        active_commitment_id: null,
        pending_cleared: false,
        mutation_result: "applied",
        execution_observation: "verified",
        goal_plan: {
          plan_id: "11111111-1111-4111-8111-111111111111",
          outcome: "committed",
          operations: [{ type: "replace_new", op_id: "a1", outcome: "replaced" }],
        },
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Your new goal is morning meditation.");
    expect(result.noSendReason).toBeNull();
  });

  it("Julie regression: ordinary celebration with no Goal Change auth is sent unchanged", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Proud of you, Julie. Those three gifts count.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs(
        "SMjulie",
        "I got up early before the heat hit to go ride my bike. Secondly, that the weather, even though it's hot is allowing me to go ride my bike and third that I have my car to take me to the trail"
      )
    );
    expect(brief().truth_and_evidence.outcome).toBe("completed");
    expect(brief().goal_role_today.role).toBe("central");
    expect(brief().coaching_direction.primary_move).toBe("celebrate");
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("Proud of you, Julie. Those three gifts count.");
    expect(result.body).not.toMatch(/tonight only|going forward|replace .*goal/i);
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBeUndefined();
  });

  it("awaiting_candidate hallway elicitation is still sendable", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "What do you want your new goal to be?",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMhallway", "I need a change."),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: false,
        goal_change_apply_authorized: false,
        candidate_behavior_statement: null,
        canonical_behavior_statement: "I will name three specific things I am grateful for in prayer today.",
        pending_state: "awaiting_candidate",
        previous_behavior_statement: null,
        previous_commitment_id: null,
        active_commitment_id: "c1",
        pending_cleared: false,
      },
    });
    expect(result.shouldSend).toBe(true);
    expect(result.body).toBe("What do you want your new goal to be?");
    expect(result.forensics.goal_change_binding_confirmation_blocked).toBeUndefined();
  });

  it("passes fresh Goal insert proof to the writer after persist", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(result.shouldSend).toBe(true);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.goalWinFreshlyInserted).toBe(true);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.lifeWinFreshlyInserted).toBe(false);
  });

  it("passes fresh life insert proof on the life-only persist path", async () => {
    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "skipped",
      skipReason: "sol_not_applicable",
    });
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "Sat on the dock with Dad.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Sat on the dock with Dad",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMdock", "Sat on the dock with Dad."));
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.goalWinFreshlyInserted).toBe(false);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.lifeWinFreshlyInserted).toBe(true);
  });

  it("does not treat same-SID existing rows as freshly inserted", async () => {
    recordAccomplishments.mockImplementation(async (args) => {
      const result = await recordAccomplishmentsDefault(args);
      return {
        ...result,
        items: result.items.map((item) => ({ ...item, status: "replayed" as const, outcome: "replayed" as const })),
      };
    });
    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 1,
      persisted: 0,
      conflicts: 1,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "w1", status: "existing", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(turnArgs("SMfin", "Got the whole thing finished before lunch."));
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.goalWinFreshlyInserted).toBe(false);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.lifeWinFreshlyInserted).toBe(false);
  });

  it("allows a Victory Room add acknowledgment when a life Win was freshly inserted without user_yes", async () => {
    persistInboundAccountabilityOutcomeEvent.mockResolvedValue({
      status: "skipped",
      skipReason: "sol_not_applicable",
    });
    returnProudMomentWin("wlife");
    persistRecognizedWins.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [{ ordinal: 0, id: "wlife", status: "inserted", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        accountability_interpretation: {
          relevance: "unrelated",
          outcome: "not_applicable",
          confidence: "high",
          evidence: "Sat on the dock with Dad.",
        },
        meaningful_win: {
          present: true,
          grounded_action: "Sat on the dock with Dad",
          relationship: "life",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "That's one worth remembering. I added that to your Victory Room.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(turnArgs("SMdock", "Sat on the dock with Dad."));
    expect(result.shouldSend).toBe(true);
    expect(result.body).toContain("Victory Room");
  });

  it("blocks a Victory Room add claim when Goal Win inserted but life Win did not", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I added that to your Victory Room.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.goalWinFreshlyInserted).toBe(true);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.lifeWinFreshlyInserted).toBe(false);
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("blocked_victory_saved_logged_without_persist");
  });

  it("blocks a Victory Room save claim when Goal user_yes persisted but v2_win insert failed", async () => {
    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 1,
      persisted: 0,
      conflicts: 0,
      failed: 1,
      allDurable: false,
      wins: [{ ordinal: 0, id: null, status: "failed", idempotency_key: "k" }],
    });
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I saved that to your Victory Room.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("blocked_victory_saved_logged_without_persist");
  });

  const PHOTO_WIN = "cccccccc-3333-4333-8333-333333333333";

  function freshUuidWin() {
    returnProudMomentWin(PHOTO_WIN);
    recordAccomplishments.mockImplementation(async (args) => {
      const result = await recordAccomplishmentsDefault(args);
      return {
        ...result,
        items: result.items.map((item) =>
          item.winKind === "goal_win" || item.winKind === "proud_moment" ? { ...item, winId: PHOTO_WIN } : item
        ),
      };
    });
    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [
        {
          ordinal: 0,
          id: PHOTO_WIN,
          status: "inserted",
          idempotency_key: "win_v1:acc_yes:SMfin",
        },
      ],
    });
  }

  it("one fresh UUID win + none question policy allows photo request", async () => {
    freshUuidWin();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "That's a keeper. Got a picture from tonight?",
      photo_requested: true,
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "My daughter scored her first goal tonight!")
    );
    expect(result.shouldSend).toBe(true);
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.photoRequestAllowed).toBe(true);
    expect(result.photoRequested).toBe(true);
    expect(result.candidatePhotoTargetWinId).toBe(PHOTO_WIN);
  });

  it("zero/existing/two fresh wins do not allow photo request", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    const existing = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.photoRequestAllowed).toBe(false);
    expect(existing.photoRequested).toBe(false);

    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 2,
      persisted: 2,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [
        { ordinal: 0, id: PHOTO_WIN, status: "inserted", idempotency_key: "a" },
        {
          ordinal: 1,
          id: "dddddddd-4444-4444-8444-444444444444",
          status: "inserted",
          idempotency_key: "b",
        },
      ],
    });
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the lift and sat with Dad.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );

    persistInboundWinsWithAccountability.mockResolvedValue({
      attempted: 1,
      persisted: 1,
      conflicts: 0,
      failed: 0,
      allDurable: true,
      wins: [
        {
          ordinal: 0,
          id: PHOTO_WIN,
          status: "existing",
          idempotency_key: "win_v1:acc_yes:SMfin",
        },
      ],
    });
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
  });

  it("same-turn image, active pending, cooldown, lookup error, and question all deny ask without blocking send", async () => {
    freshUuidWin();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });

    hasCurrentTurnInboundMediaOccupancy.mockResolvedValueOnce(true);
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );

    hasCurrentTurnInboundMediaOccupancy.mockResolvedValue(false);
    loadPhotoRequestEligibilityState.mockResolvedValueOnce({
      pending: { winId: PHOTO_WIN, expiresAt: "2099-01-01T00:00:00.000Z" },
      lastSentAt: null,
    });
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );

    loadPhotoRequestEligibilityState.mockResolvedValueOnce({
      pending: null,
      lastSentAt: new Date().toISOString(),
    });
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );

    loadPhotoRequestEligibilityState.mockResolvedValueOnce("error");
    const errored = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
    expect(errored.shouldSend).toBe(true);

    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: (() => {
        const b = brief();
        b.coaching_direction.question_policy = "one_useful_question";
        return b;
      })(),
      capture: { retry_occurred: false },
    });
    await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "How should I recover?")
    );
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
  });

  it("fresh win + picture on sibling/coalesced SID does not allow photo request", async () => {
    freshUuidWin();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    hasCurrentTurnInboundMediaOccupancy.mockResolvedValueOnce(true);
    const receivedAt = new Date("2026-08-18T16:00:00.000Z");
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMcaption", "My daughter scored her first goal tonight!"),
      currentTurnMessageSids: ["SMphoto", "SMcaption"],
      receivedAt,
    });
    expect(hasCurrentTurnInboundMediaOccupancy).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      currentTurnMessageSids: ["SMphoto", "SMcaption"],
      turnReceivedAt: receivedAt,
    });
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
    expect(result.shouldSend).toBe(true);
    expect(result.photoRequested).toBe(false);
  });

  it("fresh win + image-only then caption within window does not allow photo request", async () => {
    freshUuidWin();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    hasCurrentTurnInboundMediaOccupancy.mockResolvedValueOnce(true);
    const receivedAt = new Date("2026-08-18T16:00:00.000Z");
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMcaption", "My daughter scored her first goal tonight!"),
      currentTurnMessageSids: ["SMcaption"],
      receivedAt,
    });
    expect(hasCurrentTurnInboundMediaOccupancy).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      currentTurnMessageSids: ["SMcaption"],
      turnReceivedAt: receivedAt,
    });
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
    expect(result.shouldSend).toBe(true);
    expect(result.photoRequested).toBe(false);
  });

  it("Goal Change confirmation authorized does not allow photo request", async () => {
    freshUuidWin();
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      ...turnArgs("SMfin", "Got the whole thing finished before lunch."),
      goalChangeConfirmationAuthorization: {
        goal_change_confirmation_authorized: true,
        goal_change_apply_authorized: false,
        candidate_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        canonical_behavior_statement: "I will be in bed by 9:30 pm nightly.",
        pending_state: "awaiting_confirmation",
        previous_behavior_statement: null,
        previous_commitment_id: null,
        active_commitment_id: "c1",
        pending_cleared: false,
      },
    });
    expect(writeInboundSolBody.mock.calls.at(-1)?.[0]?.photoRequestAllowed).toBe(
      false
    );
    expect(result.shouldSend).toBe(true);
    expect(result.photoRequested).toBe(false);
  });

  it("malformed writer photo_requested without candidate does not request", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief(),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "Got a picture?",
      photo_requested: true,
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn(
      turnArgs("SMfin", "Got the whole thing finished before lunch.")
    );
    expect(writeInboundSolBody.mock.calls[0]?.[0]?.photoRequestAllowed).toBe(false);
    expect(result.photoRequested).toBe(false);
    expect(result.candidatePhotoTargetWinId).toBeNull();
    expect(result.shouldSend).toBe(true);
  });

  it("Sol yes parks an opt-out review and does not commit goal change, wins, memory, or the writer", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ likely_all_proactive_sms_stop: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Please stop texting me.",
      messageSid: "SMyes",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: true,
      relationshipBoundaryTurn: true,
      pendingConfirmationConflict: false,
    });
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("sms_opt_out_review");
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(recordedItems().filter((item) => item.kind !== "proud_moment")).toEqual([]);
    expect(persistInboundAccountabilityOutcomeEvent).not.toHaveBeenCalled();
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
    expect(persistRecognizedWins).not.toHaveBeenCalled();
    expect(persistSolInboundUserEvidence).not.toHaveBeenCalled();
    expect(persistSolCoachRelationshipMemory).not.toHaveBeenCalled();
    expect(applySolAnsweredOpenCoachQuestion).not.toHaveBeenCalled();
  });

  it("a judged all-SMS stop parks review even when the phrase detector does not own the turn", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({ likely_all_proactive_sms_stop: "yes" }),
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "I'd like you to leave my phone alone from now on.",
      messageSid: "SMunfamiliar",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: false,
      relationshipBoundaryTurn: false,
      pendingConfirmationConflict: false,
    });
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("sms_opt_out_review");
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(persistSolCoachRelationshipMemory).not.toHaveBeenCalled();
    expect(persistInboundWinsWithAccountability).not.toHaveBeenCalled();
  });

  it("a texting phrase does not suppress coaching when the brief says it is not an opt-out", async () => {
    runInboundSolBriefInterpreter.mockResolvedValue({
      ok: true,
      brief: brief({
        likely_all_proactive_sms_stop: "no",
        accountability_interpretation: {
          relevance: "central",
          outcome: "completed",
          confidence: "high",
          evidence: "Leave me alone.",
        },
      }),
      capture: { retry_occurred: false },
    });
    writeInboundSolBody.mockResolvedValue({
      ok: true,
      body: "I hear you. Reply STOP if you want every text off.",
      capture: { retry_occurred: false },
    });
    const result = await runInboundSolRelationshipTurn({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Leave me alone.",
      messageSid: "SMboundary",
      recentEventsNewestFirst: [],
      gatedDecision: defaultGatedDecision("user_no", "test"),
      classifierEventType: "user_no",
      classifierNormalizedHint: null,
      exclusiveLaneOwnsTurn: true,
      relationshipBoundaryTurn: true,
      pendingConfirmationConflict: false,
    });
    expect(result.shouldSend).toBe(true);
    expect(writeInboundSolBody).toHaveBeenCalledTimes(1);
    const guardrails = writeInboundSolBody.mock.calls[0]?.[0]?.relationshipExitGuardrails;
    expect(guardrails == null || guardrails === "").toBe(true);
  });

  describe("structured Daily Texts through the relationship turn", () => {
    const token = "11111111-1111-4111-8111-111111111111";

    function scheduleDecision(overrides: Partial<TextScheduleDecision> = {}): TextScheduleDecision {
      return { ...EMPTY_TEXT_SCHEDULE, days: [], ...overrides };
    }

    function chicagoSnapshot() {
      return buildTextScheduleNow({
        read: {
          ok: true,
          row: {
            clerk_user_id: "user_1",
            pause_until: null,
            pause_reason_category: null,
            cadence_override: null,
            weekend_send_policy: null,
            preferred_send_window: null,
            preferred_local_hour: null,
            source_message_sid: null,
            resume_prompt_sent_at: null,
            weekly_schedule: {
              monday: 8 * 60,
              tuesday: 8 * 60,
              wednesday: null,
              thursday: 17 * 60,
              friday: null,
              saturday: null,
              sunday: null,
            },
            schedule_timezone: "America/Chicago",
            pause_indefinite: false,
            created_at: ANCHOR,
            updated_at: ANCHOR,
          },
        },
        clerkTimezone: "America/Chicago",
        audienceUnreadable: false,
        now: new Date(ANCHOR),
      });
    }

    const ANCHOR = "2026-01-15T18:00:00.000Z";

    function savedReceipt(recovered = false, commit?: Record<string, unknown>) {
      const pauseAction = commit?.pause_action;
      const pauseUntil = typeof commit?.pause_until === "string" ? commit.pause_until : null;
      return {
        inbound_receipt: true,
        recovered,
        revision: 4,
        text_schedule_result: {
          version: "text_schedule_result_v1",
          message_sid: "SMsched",
          anchored_at: ANCHOR,
          outcomes: {
            schedule: "saved",
            pause: pauseAction === "until" || pauseAction === "indefinite" || pauseAction === "resume" ? "saved" : "none",
            timezone: "none",
            cadence: "none",
          },
          saved: {
            weekly_schedule: {
              monday: null,
              tuesday: 8 * 60,
              wednesday: null,
              thursday: 17 * 60,
              friday: null,
              saturday: null,
              sunday: null,
            },
            schedule_timezone: "America/Chicago",
            pause_until: pauseAction === "until" ? pauseUntil : null,
            pause_indefinite: pauseAction === "indefinite",
            cadence_override: null,
            weekend_send_policy: null,
          },
        },
      };
    }

    function installRpc(mode: "saved" | "lost" | "uncertain") {
      const upserts: Array<Record<string, unknown>> = [];
      const saves: Array<Record<string, unknown>> = [];
      vi.mocked(supabaseServer.rpc).mockImplementation(async (name: string, params?: Record<string, unknown>) => {
        if (name === "v2_save_inbound_accepted_decision") {
          saves.push(params ?? {});
          return { data: saves.length, error: null };
        }
        if (name === "v2_upsert_sms_comms_preferences") {
          upserts.push(params ?? {});
          if (mode === "uncertain") return { data: null, error: { message: "timeout" } };
          if (mode === "lost" && upserts.length === 1) return { data: null, error: { message: "fetch failed" } };
          const commit = (params?.p_patch as { inbound_commit?: Record<string, unknown> } | undefined)?.inbound_commit;
          return { data: savedReceipt(mode === "lost", commit), error: null };
        }
        return { data: true, error: null };
      });
      return { upserts, saves };
    }

    function useChicagoSnapshot() {
      const snapshot = chicagoSnapshot();
      const impl = loadInboundRelationshipPacket.getMockImplementation();
      loadInboundRelationshipPacket.mockImplementation(async (args: unknown) => {
        const loaded = await impl!(args as never);
        if (loaded?.ok) loaded.packet.text_schedule_now = snapshot;
        return loaded;
      });
      return snapshot;
    }

    async function runSchedule(text: string, next: TextScheduleDecision, mode: "saved" | "lost" | "uncertain" = "saved") {
      useChicagoSnapshot();
      const rpc = installRpc(mode);
      runInboundSolBriefInterpreter.mockResolvedValue({
        ok: true,
        brief: brief({ text_schedule: next, accomplishments: next === scheduleDecision() ? [] : undefined }),
        capture: { retry_occurred: false },
      });
      const result = await runInboundSolRelationshipTurn({
        ...turnArgs("SMsched", text),
        memberTurnToken: token,
        clerkTimezone: "America/Chicago",
        receivedAt: new Date(ANCHOR),
      });
      return { result, ...rpc };
    }

    it("persists a structured schedule decision and gives the receipt to the writer", async () => {
      const { upserts, saves } = await runSchedule("Only Tuesday and Thursday", scheduleDecision({
        schedule: "replace",
        time_authority: "keep",
        days: [
          { weekday: "tuesday", local_minute: null },
          { weekday: "thursday", local_minute: null },
        ],
      }));
      expect(upserts).toHaveLength(1);
      const patch = (upserts[0]?.p_patch as { inbound_commit: { replacement_schedule: { tuesday: number; thursday: number } } }).inbound_commit;
      expect(patch.replacement_schedule.tuesday).toBe(8 * 60);
      expect(patch.replacement_schedule.thursday).toBe(17 * 60);
      const writerFact = writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule;
      expect(writerFact.transport).toBe("receipt");
      expect(writerFact.receipt.saved.weekly_schedule.tuesday).toBe(8 * 60);
      expect(writerFact.confirmed_schedule.days.find((day: { weekday: string }) => day.weekday === "tuesday").clock_label).toBe(
        "8 AM CST"
      );
      const withReceipt = saves.filter((save) => {
        const decision = save.p_decision as { text_schedule_result?: { message_sid?: string } };
        return decision.text_schedule_result?.message_sid === "SMsched";
      });
      expect(withReceipt.length).toBeGreaterThan(0);
      expect((saves.at(-1)?.p_decision as { text_schedule_result?: { message_sid?: string } }).text_schedule_result?.message_sid).toBe(
        "SMsched"
      );
    });

    it("recovers one lost response without a second mutation", async () => {
      const { upserts } = await runSchedule("Only Tuesday and Thursday", scheduleDecision({
        schedule: "replace",
        time_authority: "keep",
        days: [
          { weekday: "tuesday", local_minute: null },
          { weekday: "thursday", local_minute: null },
        ],
      }), "lost");
      expect(upserts).toHaveLength(2);
      expect(upserts[0]).toEqual(upserts[1]);
      expect(writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule.transport).toBe("receipt");
    });

    it("does not describe an uncertain database result as saved", async () => {
      await runSchedule("Only Tuesday and Thursday", scheduleDecision({
        schedule: "replace",
        time_authority: "keep",
        days: [
          { weekday: "tuesday", local_minute: null },
          { weekday: "thursday", local_minute: null },
        ],
      }), "uncertain");
      const fact = writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule;
      expect(fact.transport).toBe("uncertain");
      expect(fact.receipt).toBeNull();
      expect(fact.confirmed_schedule).toBeNull();
    });

    it("lets a short answer carry a schedule decision from the thread", async () => {
      loadedPacketExactThreadMessages = [
        { sender: "coach", body: "Which day should I add?" },
        { sender: "user", body: "Thursday" },
      ];
      const { upserts } = await runSchedule("Thursday", scheduleDecision({
        schedule: "add",
        time_authority: "stated",
        days: [{ weekday: "thursday", local_minute: 17 * 60 }],
      }));
      expect(upserts).toHaveLength(1);
      expect((upserts[0]?.p_patch as { inbound_commit: { day_patch: { thursday: number } } }).inbound_commit.day_patch).toEqual({
        thursday: 17 * 60,
      });
    });

    it("persists an ordinary scheduled-text pause and confirms the saved receipt", async () => {
      const { upserts } = await runSchedule("Pause my daily texts until January 20", scheduleDecision({
        pause: "until",
        pause_until_local_date: "2026-01-20",
      }));
      expect(upserts).toHaveLength(1);
      const commit = (upserts[0]?.p_patch as { inbound_commit: Record<string, unknown> }).inbound_commit;
      expect(commit.pause_action).toBe("until");
      expect(commit.pause_until).toBe("2026-01-20T06:00:00.000Z");
      expect(commit.schedule_mode).toBe("none");
      expect(commit.replacement_schedule).toBeNull();
      const fact = writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule;
      expect(fact.transport).toBe("receipt");
      expect(fact.receipt.saved.pause_until).toBe("2026-01-20T06:00:00.000Z");
      expect(fact.confirmed_schedule.resume_on).toBe("2026-01-20");
      expect(fact.confirmed_schedule.resume_on_label).toBe("January 20, 2026");
    });

    it("resumes scheduled texts without replacing the saved week", async () => {
      const { upserts } = await runSchedule("Turn my daily texts back on", scheduleDecision({
        pause: "resume",
      }));
      const commit = (upserts[0]?.p_patch as { inbound_commit: Record<string, unknown> }).inbound_commit;
      expect(commit.pause_action).toBe("resume");
      expect(commit.schedule_mode).toBe("none");
      expect(commit.replacement_schedule).toBeNull();
      expect(writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule.transport).toBe("receipt");
    });

    it("does not present an uncertain pause as saved", async () => {
      await runSchedule("Pause my daily texts", scheduleDecision({ pause: "indefinite" }), "uncertain");
      const fact = writeInboundSolBody.mock.calls.at(-1)?.[0].textSchedule;
      expect(fact.transport).toBe("uncertain");
      expect(fact.receipt).toBeNull();
      expect(fact.confirmed_schedule).toBeNull();
    });

    it("does not execute a resume or schedule change when the turn is a protective stop", async () => {
      useChicagoSnapshot();
      const rpc = installRpc("saved");
      runInboundSolBriefInterpreter.mockResolvedValue({
        ok: true,
        brief: brief({
          likely_all_proactive_sms_stop: "yes",
          text_schedule: scheduleDecision({
            pause: "resume",
            schedule: "every_day",
            time_authority: "default",
            days: [{ weekday: "monday", local_minute: 7 * 60 }],
          }),
        }),
        capture: { retry_occurred: false },
      });
      const result = await runInboundSolRelationshipTurn({
        ...turnArgs("SMstop", "Stop all messages and turn the texts back on"),
        memberTurnToken: token,
        clerkTimezone: "America/Chicago",
        receivedAt: new Date(ANCHOR),
      });
      expect(result.noSendReason).toBe("sms_opt_out_review");
      expect(result.shouldSend).toBe(false);
      expect(rpc.upserts).toHaveLength(0);
      expect(writeInboundSolBody).not.toHaveBeenCalled();
    });

    it("does not mutate preferences for ordinary coaching or a goal schedule", async () => {
      const ordinary = await runSchedule("Got the whole thing finished before lunch.", scheduleDecision());
      expect(ordinary.upserts).toHaveLength(0);

      const goalTimes = await runSchedule(
        "Tuesdays at 3 PM and Thursdays at 8 AM would work better",
        scheduleDecision()
      );
      expect(goalTimes.upserts).toHaveLength(0);
    });

    it("keeps a goal accomplishment and a preference change in the same turn", async () => {
      useChicagoSnapshot();
      const rpc = installRpc("saved");
      runInboundSolBriefInterpreter.mockResolvedValue({
        ok: true,
        brief: brief({
          text_schedule: scheduleDecision({
            schedule: "replace",
            time_authority: "keep",
            days: [
              { weekday: "tuesday", local_minute: null },
              { weekday: "thursday", local_minute: null },
            ],
          }),
        }),
        capture: { retry_occurred: false },
      });
      await runInboundSolRelationshipTurn({
        ...turnArgs("SMsched", "I finished the workout. Also only Tuesday and Thursday."),
        memberTurnToken: token,
        clerkTimezone: "America/Chicago",
        receivedAt: new Date(ANCHOR),
      });
      expect(recordAccomplishments).toHaveBeenCalled();
      expect(rpc.upserts).toHaveLength(1);
      expect((rpc.saves.at(-1)?.p_decision as { text_schedule_result?: { message_sid?: string } }).text_schedule_result?.message_sid).toBe(
        "SMsched"
      );
    });

    it("sends obstacle, accomplishment, and schedule text to one SOL turn", async () => {
      const text = "My knee hurts, but I practiced guitar today. Can you text me at 8 AM instead?";
      loadedPacketLatestInboundText = text;
      useChicagoSnapshot();
      const rpc = installRpc("saved");
      runInboundSolBriefInterpreter.mockResolvedValue({
        ok: true,
        brief: brief({
          accountability_interpretation: {
            relevance: "central",
            outcome: "completed",
            confidence: "high",
            evidence: "I practiced guitar today.",
          },
          text_schedule: scheduleDecision({
            schedule: "replace",
            time_authority: "stated",
            days: [{ weekday: "monday", local_minute: 8 * 60 }],
          }),
        }),
        capture: { retry_occurred: false },
      });
      const result = await runInboundSolRelationshipTurn({
        ...turnArgs("SMcompound", text),
        memberTurnToken: token,
        clerkTimezone: "America/Chicago",
        receivedAt: new Date(ANCHOR),
      });
      expect(result.shouldSend).toBe(true);
      expect(loadInboundRelationshipPacket).toHaveBeenCalledWith(
        expect.objectContaining({ latestInboundText: text })
      );
      expect(runInboundSolBriefInterpreter.mock.calls.at(-1)?.[0].packet.latest_inbound_text).toBe(text);
      expect(recordedItems()).toEqual([
        expect.objectContaining({ kind: "goal_win", actionFact: "I practiced guitar today." }),
      ]);
      expect(rpc.upserts).toHaveLength(1);
      expect(setBlockerCapturePending).not.toHaveBeenCalled();
    });
  });
});

describe("inboundSolFreshWinInsertProof", () => {
  const entry = (
    ordinal: 0 | 1,
    status: "inserted" | "existing" | "failed",
    id: string | null
  ) => ({ ordinal, id, status, idempotency_key: id });

  it("A: life-only inserted → life true", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: false,
        winResult: {
          attempted: 1,
          persisted: 1,
          conflicts: 0,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "inserted", "life-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: true });
  });

  it("B: life-only failed → life false", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: false,
        winResult: {
          attempted: 1,
          persisted: 0,
          conflicts: 0,
          failed: 1,
          allDurable: false,
          wins: [entry(0, "failed", null)],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("C: Goal path inserted → goal true", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 1,
          persisted: 1,
          conflicts: 0,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "inserted", "goal-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: true, lifeWinFreshlyInserted: false });
  });

  it("D: Goal path failed → goal false", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 1,
          persisted: 0,
          conflicts: 0,
          failed: 1,
          allDurable: false,
          wins: [entry(0, "failed", null)],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("E: Goal inserted + life failed → goal true / life false", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 2,
          persisted: 1,
          conflicts: 0,
          failed: 1,
          allDurable: false,
          wins: [entry(0, "inserted", "goal-1"), entry(1, "failed", null)],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: true, lifeWinFreshlyInserted: false });
  });

  it("F: Goal failed + life inserted → goal false / life true", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 2,
          persisted: 1,
          conflicts: 0,
          failed: 1,
          allDurable: false,
          wins: [entry(0, "failed", null), entry(1, "inserted", "life-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: true });
  });

  it("G: same-SID existing Goal → fresh goal false", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 1,
          persisted: 0,
          conflicts: 1,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "existing", "goal-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("H: same-SID existing life → fresh life false", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: false,
        winResult: {
          attempted: 1,
          persisted: 0,
          conflicts: 1,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "existing", "life-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("I: winResult null → both false", () => {
    expect(
      inboundSolFreshWinInsertProof({ persistedUserYes: true, winResult: null })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
    expect(
      inboundSolFreshWinInsertProof({ persistedUserYes: false, winResult: null })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("inserted without an id is not fresh proof", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 1,
          persisted: 1,
          conflicts: 0,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "inserted", null)],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: false, lifeWinFreshlyInserted: false });
  });

  it("both inserted → both true", () => {
    expect(
      inboundSolFreshWinInsertProof({
        persistedUserYes: true,
        winResult: {
          attempted: 2,
          persisted: 2,
          conflicts: 0,
          failed: 0,
          allDurable: true,
          wins: [entry(0, "inserted", "goal-1"), entry(1, "inserted", "life-1")],
        },
      })
    ).toEqual({ goalWinFreshlyInserted: true, lifeWinFreshlyInserted: true });
  });
});

describe("preservePermanentGoalExecution", () => {
  const base = {
    goal_change_confirmation_authorized: false,
    goal_change_apply_authorized: false,
    candidate_behavior_statement: null,
    canonical_behavior_statement: "",
    pending_state: null,
    previous_behavior_statement: null,
    previous_commitment_id: null,
    active_commitment_id: null,
    pending_cleared: false,
  };

  it("keeps a committed plan when a temporary confirmation is added", () => {
    const kept = preservePermanentGoalExecution(
      {
        ...base,
        mutation_result: "applied",
        execution_observation: "verified",
        persisted_revision: 4,
        applied_operation: "pause",
        objective_outcome: "applied",
        objective_goal_id: "goal-1",
        objective_text: "Sleep better",
        goal_plan: { plan_id: "plan-1", outcome: "committed", operations: [] },
      },
      {
        ...base,
        temporary_adjustment_confirmation_authorized: true,
        mutation_result: "unchanged",
        goal_plan: null,
      }
    );
    expect(kept.goal_plan).toEqual({ plan_id: "plan-1", outcome: "committed", operations: [] });
    expect(kept.mutation_result).toBe("applied");
    expect(kept.execution_observation).toBe("verified");
    expect(kept.persisted_revision).toBe(4);
    expect(kept.objective_outcome).toBe("applied");
    expect(kept.objective_text).toBe("Sleep better");
    expect(kept.temporary_adjustment_confirmation_authorized).toBe(true);
  });
});
