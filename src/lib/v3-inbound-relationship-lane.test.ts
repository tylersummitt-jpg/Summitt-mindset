import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: vi.fn() },
}));

vi.mock("openai", () => ({
  __esModule: true,
  default: class MockOpenAI {
    chat = {
      completions: {
        create: createMock,
      },
    };
  },
}));

import {
  buildInboundMeaningFacts,
  type InboundMeaningFacts,
} from "@/lib/inbound-relationship-meaning";
import {
  OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
  reconcileTurnUnderstanding,
} from "@/lib/openai-relationship-turn-understanding-v1";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { isV3OwnedInboundReplySource } from "@/lib/v3-sms-brain";
import { isV3RelationshipVoiceReplySource } from "@/lib/north-star-coach-sms";
import { buildSmsGoalAdjustmentLaneGuardrails } from "@/lib/sms-goal-adjustment-signal";
import { buildPlannedInterruptionLaneGuardrails } from "@/lib/sms-planned-interruption";
import { buildSmsPatternSignalLaneGuardrails } from "@/lib/sms-pattern-signal";
import { buildVictoryBackgroundLaneGuardrails } from "@/lib/sms-victory-background-context";
import {
  INBOUND_PROOF_CALLOUT_LANE_INSTRUCTION,
  type InboundV3ProofCalloutHint,
} from "@/lib/v2-proof-moment";
import {
  buildConversationBrainFallbackFacts,
  buildInboundProofCalloutLaneGuardrails,
  buildInboundResolvedTruthPromptGuidance,
  buildInboundV3RelationshipFacts,
  buildSeasonTransitionRouteAux,
  deriveInboundCoachingMoveForFacts,
  deriveInboundResolvedTruth,
  detectInboundResolvedTruthZeroQuestionViolation,
  detectTurnUnderstandingStaleAskViolation,
  produceInboundV3RelationshipSms,
  type InboundV3RelationshipFacts,
} from "@/lib/v3-inbound-relationship-lane";
import {
  buildInboundNormalStrategyCardV1,
  buildStrategyCardContextFromSnapshot,
  isArcClarifyStrategyCardEligible,
  isCentralPivotStrategyCardEligible,
  isInboundNormalStrategyCardEligible,
  isOpenQuestionAnswerStrategyCardEligible,
} from "@/lib/coaching-strategy-card-v1";
import { applyInboundFinalBodyTurnUnderstandingGuard } from "@/lib/inbound-turn-understanding-context";
import { buildInterpreterFailedSafeReconciled } from "@/lib/openai-relationship-turn-understanding-v1";
import {
  OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
  reconcileTurnUnderstanding,
  type OpenAIRelationshipTurnUnderstandingV1,
} from "@/lib/openai-relationship-turn-understanding-v1";
import { RECENT_EXACT_THREAD_WINDOW_HOURS } from "@/lib/sms-recent-exact-thread-72h";
import {
  RELATIONSHIP_MEMORY_7D_WINDOW_DAYS,
  type RelationshipMemory7dResult,
} from "@/lib/sms-relationship-memory-7d";
import {
  RELATIONSHIP_MEMORY_30D_WINDOW_DAYS,
  type RelationshipMemory30dResult,
} from "@/lib/sms-relationship-memory-30d";
import type { SlimSmsRelationshipMemoryPacketForFacts } from "@/lib/sms-relationship-memory-packet";
import { buildInboundSeasonTransitionFacts } from "@/lib/v2-sms-goal-season-mutation";
import { buildThreadFreshnessPromptGuidance } from "@/lib/sms-thread-freshness";
import { buildInboundMeaningFacts } from "@/lib/inbound-relationship-meaning";
import * as relationshipPacketModule from "@/lib/sms-relationship-packet-v1";
import { buildRelationshipPacketForOpenAI, DEFAULT_RELATIONSHIP_PACKET_BUDGET, relationshipObservabilityFromLaneMetadata } from "@/lib/sms-relationship-packet-v1";
import {
  hashWriterOpenAiMessages,
} from "@/lib/inbound-writer-capture";
import {
  buildInboundReplyBriefV1,
  applyInboundBriefMaxQuestionsGuard,
  detectInboundBriefMaxQuestionsViolation,
  INBOUND_REPLY_BRIEF_VERSION,
} from "@/lib/inbound-reply-brief-v1";

const emptyThread72h = {
  messages: [],
  window_hours: RECENT_EXACT_THREAD_WINDOW_HOURS,
  message_count: 0,
  had_preview_messages: false,
  had_system_no_send: false,
} as const;

const emptyMemory7d: RelationshipMemory7dResult = {
  window_days: RELATIONSHIP_MEMORY_7D_WINDOW_DAYS,
  built_at: "2026-05-18T12:00:00.000Z",
  outcome_counts: { yes: 0, no: 0, partial: 0, blockers: 0, checks_sent: 0 },
  wins: [],
  misses: [],
  partials: [],
  comebacks: [],
  blockers: [],
  proof_moments: [],
  open_loops: [],
  direct_answer_history: [],
  context_flags: {},
  meta: { item_count: 0, sources_used: [] },
};

const emptyMemory30d: RelationshipMemory30dResult = {
  window_days: RELATIONSHIP_MEMORY_30D_WINDOW_DAYS,
  built_at: "2026-05-18T12:00:00.000Z",
  commitment_id: "cmt_test",
  season: null,
  outcome_counts_30d: {
    yes: 0,
    no: 0,
    partial: 0,
    blockers: 0,
    checks_sent: 0,
    overlay_activated: 0,
    overlay_declined: 0,
    reactivation_yes: 0,
  },
  recurring_blockers: [],
  meaningful_proof: [],
  adjustments: [],
  goal_changes: [],
  comebacks: [],
  voice_preferences: null,
  pat_read_snapshot: [],
  meta: { item_count: 0, sources_used: [] },
};

function minimalRelationshipMemoryPacket(
  overrides: Partial<SlimSmsRelationshipMemoryPacketForFacts>
): SlimSmsRelationshipMemoryPacketForFacts {
  return {
    recent_exact_thread_text: "",
    recent_exact_message_count: 0,
    recent_exact_thread_72h: emptyThread72h,
    relationship_memory_7d: emptyMemory7d,
    relationship_memory_30d: emptyMemory30d,
    last_outbound_full_body: null,
    last_inbound_full_body: null,
    last_substantive_user_message: null,
    last_substantive_coach_message: null,
    last_5_coach_questions: [],
    last_5_user_answers: [],
    latest_open_question: null,
    latest_answer_after_open_question: null,
    open_question_answered_at: null,
    open_question_pending: false,
    open_question_expected_answer_type: null,
    open_question_source: "none",
    answer_source: "none",
    projection_used: false,
    latest_open_question_guess: null,
    latest_answer_after_open_question_guess: null,
    do_not_repeat_phrases: [],
    memory_priority_rules: [],
    coaching_memory_summary: null,
    coaching_memory_is_background_only: true,
    ...overrides,
  };
}

function baseCommitment(): ActiveV2CommitmentRow {
  return {
    id: "cmt_inbound_lane",
    clerk_user_id: "user_lane",
    status: "active",
    behavior_statement: "Two hours deep work before noon",
    title: "Morning focus",
    success_criteria: null,
    blocker_capture_expires_at: null,
    blocker_capture_after_event: null,
    adaptive_ask_text: null,
    adaptive_ask_active_from: null,
    adaptive_ask_expires_at: null,
    adaptive_proposal_text: null,
    adaptive_proposal_created_at: null,
    adaptive_proposal_expires_at: null,
    accountability_phase: "active_accountability",
    reactivation_entered_at: null,
    reactivation_last_sent_at: null,
    reactivation_entry_reason_code: null,
    refresh_session: null,
    commitment_refresh_last_prompted_at: null,
    pending_resolution_kind: null,
    pending_resolution_created_at: null,
    pending_resolution_expires_at: null,
    pending_resolution_payload: null,
    updated_at: null,
    started_at: null,
  };
}

function baseGatedDecision(): V2InboundGatedDecision {
  return {
    mode: "use_deterministic",
    final_event_type: "user_yes",
    decision_reason: "test_fixture",
    confidence_used: null,
    should_write_outcome_event: true,
    should_open_blocker_capture: false,
    reply_style: "normal_outcome",
    overrode_deterministic: false,
  };
}

function baseFacts(overrides?: Partial<InboundV3RelationshipFacts>): InboundV3RelationshipFacts {
  const gated = baseGatedDecision();
  const built = buildInboundV3RelationshipFacts({
    clerkUserId: "user_lane",
    preferredName: "Alex",
    timezone: "America/Chicago",
    localTimeIso: "2026-05-12T09:00:00.000Z",
    commitment: baseCommitment(),
    effectiveAsk: "Two hours deep work before noon",
    userMessageRaw: "done",
    coalescedInboundText: "done",
    suppressedMessageSids: ["SM123"],
    transcriptLines: ["Coach: How did it go?", "User: done"],
    northStarPacket: {
      source: "sms_inbound_coach",
      latestOutboundBody: "How did it go?",
      latestOpenQuestion: "How did it go?",
      expectedReplySemantics: "proposal_yes_no",
      proofSignal: false,
      missSignal: false,
      blockerSignal: false,
      todayCompleted: false,
    },
    gatedDecision: gated,
    deterministicEventType: "user_yes",
    doNotRepeatHints: [],
    relationshipProfileSummary: null,
    conversationBrain: { enabled: false },
    centralBrain: { shadow_stored: false },
    arc: { ambiguous_short_reply: false, clarification_required: false },
    phase5a: {
      central_tether_brain_enabled: false,
      arc_clarify_brain_enabled: false,
      inbound_stitched_final_enabled: false,
    },
    forcedFutureStretchIntentActive: false,
    wave11MemoryConfirmationPending: false,
    accountabilityProofHint: null,
    rejectedTimeCandidates: [],
    unavailableWindows: [],
  });
  return { ...built, ...overrides };
}

const BRIEF_GOLDEN_DAY_KEY = "2026-06-15";

function briefGoldenFacts(
  latestInbound: string,
  overrides: Partial<InboundV3RelationshipFacts> = {}
): InboundV3RelationshipFacts {
  const { thread: threadOverrides, ...restOverrides } = overrides;
  const priorCoach =
    threadOverrides?.latest_outbound_coach_sms ??
    threadOverrides?.most_recent_coach_question ??
    null;
  return {
    route_kind: "main_active_accountability",
    route_purpose: "normal_inbound_reply",
    branch_migrated_to_lane: false,
    user: {
      clerk_user_id: "user_golden",
      preferred_name: "Test",
      timezone: "America/Chicago",
      local_time_iso: "2026-06-15T14:00:00.000Z",
      relationship_profile_summary: null,
    },
    commitment: {
      id: "cmt_golden",
      title: "Daily habit",
      behavior_statement: "Complete the daily commitment",
      effective_ask: "Complete the daily commitment",
      accountability_phase: "active_accountability",
    },
    thread: {
      latest_inbound_raw: latestInbound,
      coalesced_inbound_text: latestInbound,
      suppressed_message_sids: [],
      recent_transcript_lines: [],
      latest_outbound_coach_sms: priorCoach,
      latest_open_question: priorCoach,
      latest_answer_after_open_question: null,
      expected_reply_semantics: null,
      memory_authority: {
        open_question_source: "none",
        answer_source: "none",
        projection_used: false,
      },
      do_not_repeat_hints: [],
      rejected_time_candidates: [],
      unavailable_windows: [],
      current_inbound_is_already_told_you_correction: false,
      current_inbound_is_short_acknowledgement: false,
      most_recent_substantive_prior_user_message: null,
      most_recent_coach_question: priorCoach,
      memory_correction_should_use_prior_user_answer: false,
      short_ack_should_not_reask_question: false,
      memory_packet: minimalRelationshipMemoryPacket({
        last_outbound_full_body: priorCoach,
        last_inbound_full_body: latestInbound,
        last_substantive_user_message: latestInbound,
        last_substantive_coach_message: priorCoach,
        last_5_coach_questions: priorCoach ? [priorCoach] : [],
        latest_open_question: priorCoach,
        open_question_pending: Boolean(priorCoach),
      }),
      ...threadOverrides,
    },
    v2_accountability: {
      deterministic_classifier_event: "user_yes",
      gated_mode: "use_deterministic",
      final_event_type: "user_yes",
      should_write_outcome_event: true,
      reply_style: "normal_outcome",
      proof_signal: false,
      miss_signal: false,
      blocker_signal: false,
      today_completed: false,
      future_intent_hint: null,
      supplement_commitment_change_guidance: false,
    },
    legacy_suggestions: {
      conversation_brain: { enabled: false },
      central_brain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forced_future_stretch_intent_active: false,
      wave11_memory_confirmation_pending: false,
      accountability_proof_hint: null,
    },
    inbound_meaning: {
      relationship_meaning: "reported_completion",
      persistence_decision: "write_user_yes_today",
      temporal_scope: "today",
      sms_response_intent: "acknowledge_completion_and_next_step",
      reason: "golden_fixture",
      spoken_local_day_key: BRIEF_GOLDEN_DAY_KEY,
      reported_for_day_key: BRIEF_GOLDEN_DAY_KEY,
      user_timezone: "America/Chicago",
      evidence: [],
      disqualifiers: [],
      confidence: "high",
      ...(restOverrides.inbound_meaning ?? {}),
    },
    suggested_coaching_move: "acknowledge_completion",
    constraints: {
      max_chars: 320,
      one_sms: true,
      no_generic_motivation: true,
      no_quoted_or_truncated_echo_of_inbound: true,
      if_unsafe_return_no_send: true,
      required_verbatim_substrings: [],
      forbidden_substrings: [],
    },
    ...(() => {
      const { inbound_meaning: _im, thread: _t, ...rest } = restOverrides;
      return rest;
    })(),
  };
}

function mockInboundWriterJsonBody(body: string) {
  createMock.mockResolvedValue({
    choices: [
      {
        message: {
          content: JSON.stringify({
            should_send: true,
            body,
            no_send_reason: null,
            turn_purpose: "inbound_ack",
            voice_confidence: 0.8,
            used_facts: [],
            safety_notes: [],
            rejected_times_obeyed: true,
            split_messages_handled: true,
          }),
        },
      },
    ],
  });
}

async function runBriefGuardLaneCase(args: {
  facts: InboundV3RelationshipFacts;
  badWriterBody: string;
  telemetrySource: string;
}) {
  mockInboundWriterJsonBody(args.badWriterBody);
  const brief = buildInboundReplyBriefV1({ facts: args.facts });
  expect(brief.question_policy.max_questions).toBe(0);
  return produceInboundV3RelationshipSms({
    facts: args.facts,
    inboundReplyBriefV1: brief,
    telemetry_fact_sources: [args.telemetrySource],
  });
}

function expectZeroQuestionGuardedBody(r: Awaited<ReturnType<typeof produceInboundV3RelationshipSms>>) {
  expect(r.shouldSend).toBe(true);
  expect(r.body).not.toMatch(/\?/);
  expect(r.body).not.toMatch(/can you share/i);
  expect(r.body).not.toMatch(/tell me more/i);
  expect(r.body).not.toMatch(/what got in the way/i);
  expect(r.body).not.toMatch(/did you/i);
  expect(r.metadata.inbound_brief_max_questions_guard_applied).toBe(true);
}

describe("produceInboundV3RelationshipSms", () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
    vi.clearAllMocks();
  });

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  it("happy path: returns shouldSend true with mocked OpenAI JSON", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Nice — what made the two hours stick today?",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: ["thread", "commitment"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(r.shouldSend).toBe(true);
    expect(r.body).toContain("two hours");
    expect(r.replySource).toBe("v3_inbound_relationship_lane");
    expect(r.openAiOk).toBe(true);
    expect(r.metadata.inbound_v3_lane_used).toBe(true);
    expect(r.metadata.old_inbound_writer_used_as_voice).toBe(false);
    expect(r.metadata.relationship_packet_version).toBe("1.8");
    expect(r.metadata.relationship_packet_budget_chars).toBe(DEFAULT_RELATIONSHIP_PACKET_BUDGET);
  });

  it("writerOpenAiCapture uses packet prompt when no brief is passed", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Nice — what made the two hours stick today?",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: ["thread", "commitment"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: ["inbound_writer_capture_test"],
    });
    const openAiMessages = createMock.mock.calls.at(-1)?.[0]?.messages as
      | Array<{ role: string; content: string }>
      | undefined;
    expect(openAiMessages?.length).toBe(2);
    expect(r.writerOpenAiCapture?.messages).toEqual(openAiMessages);
    expect(r.writerOpenAiCapture?.writer_prompt_path).toBe("v3_inbound_relationship_lane/primary");
    expect(openAiMessages?.[1]?.content).toContain("RELATIONSHIP_PACKET_V1");
    expect(openAiMessages?.[1]?.content).not.toContain(INBOUND_REPLY_BRIEF_VERSION);
    expect(r.metadata.inbound_writer_prompt_mode).toBe("packet");
  });

  it("uses INBOUND_REPLY_BRIEF_V1 as OpenAI user prompt on main path with brief", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "That's it — you named each kid clearly.",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: ["brief"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = baseFacts({
      thread: {
        ...baseFacts().thread,
        coalesced_inbound_text:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        latest_inbound_raw:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        most_recent_coach_question: "What specific compliment did you give each of your kids today?",
        latest_outbound_coach_sms: "What specific compliment did you give each of your kids today?",
      },
      inbound_resolved_truth: {
        latest_user_text:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        resolved_outcome: "completed",
        temporal_scope: "today",
        plan_detected: false,
        blocker_detected: false,
        answered_recent_ask: true,
        satisfied_recent_ask: true,
        persistence_decision: "write_user_yes_today",
        required_reply_move: "close_loop_on_answered_ask",
        max_questions_override: 0,
        must_not_do: [],
      },
    });
    const brief = buildInboundReplyBriefV1({ facts });
    expect(brief.question_policy.max_questions).toBe(0);
    const r = await produceInboundV3RelationshipSms({
      facts,
      inboundReplyBriefV1: brief,
      telemetry_fact_sources: ["inbound_brief_prompt_test"],
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    const openAiMessages = createMock.mock.calls.at(-1)?.[0]?.messages as
      | Array<{ role: string; content: string }>
      | undefined;
    expect(openAiMessages?.[1]?.content).toContain("INBOUND_REPLY_BRIEF_V1");
    expect(openAiMessages?.[1]?.content).not.toContain("RELATIONSHIP_PACKET_V1");
    expect(r.writerOpenAiCapture?.writer_prompt_path).toBe(
      "v3_inbound_relationship_lane/inbound_reply_brief_v1"
    );
    expect(r.metadata.inbound_writer_prompt_mode).toBe("brief");
    expect(r.shouldSend).toBe(true);
  });

  it("repairs writer question when brief max_questions=0 (Tyler-class)", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Thanks for that — what got in the way with those compliments?",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = baseFacts({
      thread: {
        ...baseFacts().thread,
        coalesced_inbound_text:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        latest_inbound_raw:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        most_recent_coach_question: "What specific compliment did you give each of your kids today?",
        latest_outbound_coach_sms: "What specific compliment did you give each of your kids today?",
      },
      inbound_resolved_truth: {
        latest_user_text:
          "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
        resolved_outcome: "completed",
        temporal_scope: "today",
        plan_detected: false,
        blocker_detected: false,
        answered_recent_ask: true,
        satisfied_recent_ask: true,
        persistence_decision: "write_user_yes_today",
        required_reply_move: "close_loop_on_answered_ask",
        max_questions_override: 0,
        must_not_do: [],
      },
    });
    const brief = buildInboundReplyBriefV1({ facts });
    expect(brief.question_policy.max_questions).toBe(0);
    const r = await produceInboundV3RelationshipSms({
      facts,
      inboundReplyBriefV1: brief,
      telemetry_fact_sources: ["tyler_brief_guard_test"],
    });
    expect(r.shouldSend).toBe(true);
    expect(r.body).not.toMatch(/what got in the way/i);
    expect(r.body).not.toMatch(/\?/);
    expect(r.metadata.inbound_brief_max_questions_guard_applied).toBe(true);
  });

  it("uses exactly one OpenAI call with gpt-4o-mini on brief path", async () => {
    mockInboundWriterJsonBody("That's it — you named each kid clearly.");
    const facts = briefGoldenFacts(
      "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
      {
        thread: {
          latest_outbound_coach_sms: "What specific compliment did you give each of your kids today?",
          most_recent_coach_question: "What specific compliment did you give each of your kids today?",
        },
        inbound_resolved_truth: {
          latest_user_text:
            "Breck is Super Avenger Grateful Guy, Rocky is SuperHero Sweet Boy, Lakelyn is Joyful Girl.",
          resolved_outcome: "completed",
          temporal_scope: "today",
          plan_detected: false,
          blocker_detected: false,
          answered_recent_ask: true,
          satisfied_recent_ask: true,
          persistence_decision: "write_user_yes_today",
          required_reply_move: "close_loop_on_answered_ask",
          max_questions_override: 0,
          must_not_do: [],
        },
      }
    );
    const brief = buildInboundReplyBriefV1({ facts });
    await produceInboundV3RelationshipSms({
      facts,
      inboundReplyBriefV1: brief,
      telemetry_fact_sources: ["brief_single_call_test"],
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]?.[0]?.model).toBe("gpt-4o-mini");
    const userMsg = createMock.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(userMsg).toContain("INBOUND_REPLY_BRIEF_V1");
    expect(userMsg).not.toContain("RELATIONSHIP_PACKET_V1");
  });

  it("Paul-class: acknowledges already answered without re-ask", async () => {
    const latest = "Already answered that in the first reply.";
    const priorCoach = "What are three gratitudes from today?";
    const facts = briefGoldenFacts(latest, {
      thread: {
        latest_outbound_coach_sms: priorCoach,
        most_recent_coach_question: priorCoach,
      },
      inbound_resolved_truth: {
        latest_user_text: latest,
        resolved_outcome: "none",
        temporal_scope: "today",
        plan_detected: false,
        blocker_detected: false,
        answered_recent_ask: true,
        satisfied_recent_ask: true,
        persistence_decision: "no_outcome_write",
        required_reply_move: "close_loop_on_answered_ask",
        max_questions_override: 0,
        must_not_do: [],
      },
    });
    const r = await runBriefGuardLaneCase({
      facts,
      badWriterBody: "Thanks — what are three gratitudes from today?",
      telemetrySource: "paul_brief_guard_test",
    });
    expectZeroQuestionGuardedBody(r);
    expect(r.body).toMatch(/already answered|answered the work in front of you/i);
  });

  it("Mandy-class: gives direct help without clarification question", async () => {
    const latest =
      "Can you share some wisdom on relationships and balance? I could use your perspective.";
    const facts = briefGoldenFacts(latest, {
      inbound_meaning: {
        relationship_meaning: "question",
        persistence_decision: "no_outcome_write",
        temporal_scope: "unspecified",
        sms_response_intent: "clarify_gently",
        route_priority: "normal",
        spoken_local_day_key: BRIEF_GOLDEN_DAY_KEY,
        reported_for_day_key: BRIEF_GOLDEN_DAY_KEY,
        user_timezone: "America/Chicago",
      },
    });
    const r = await runBriefGuardLaneCase({
      facts,
      badWriterBody: "Can you share more about what balance means for you?",
      telemetrySource: "mandy_brief_guard_test",
    });
    expectZeroQuestionGuardedBody(r);
    expect(r.body).toMatch(/first two minutes/i);
  });

  it("Jordan-class: closes warmly without accountability interrogation", async () => {
    const latest = "Thank you I needed that!";
    const facts = briefGoldenFacts(latest, {
      inbound_meaning: {
        relationship_meaning: "reflective_share",
        persistence_decision: "ack_only",
        temporal_scope: "today",
        sms_response_intent: "acknowledge_reflection",
        route_priority: "normal",
        spoken_local_day_key: BRIEF_GOLDEN_DAY_KEY,
        reported_for_day_key: BRIEF_GOLDEN_DAY_KEY,
        user_timezone: "America/Chicago",
      },
      inbound_resolved_truth: {
        latest_user_text: latest,
        resolved_outcome: "none",
        temporal_scope: "today",
        plan_detected: false,
        blocker_detected: false,
        answered_recent_ask: false,
        satisfied_recent_ask: false,
        persistence_decision: "ack_only",
        required_reply_move: "acknowledge_reflection",
        max_questions_override: 0,
        must_not_do: [],
      },
    });
    const r = await runBriefGuardLaneCase({
      facts,
      badWriterBody: "Glad that helped — did you get your two hours in today?",
      telemetrySource: "jordan_brief_guard_test",
    });
    expectZeroQuestionGuardedBody(r);
    expect(r.body).toMatch(/keep it simple/i);
  });

  it("Sandi-class: timing context points forward without did-you-do-it", async () => {
    const latest = "Not yet. It's only 7:16 a.m. and I'm at work.";
    const facts = briefGoldenFacts(latest, {
      user: {
        clerk_user_id: "user_golden",
        preferred_name: "Sandi",
        timezone: "America/Chicago",
        local_time_iso: "2026-06-15T12:16:00.000Z",
        relationship_profile_summary: null,
      },
      inbound_meaning: {
        relationship_meaning: "miss",
        persistence_decision: "no_outcome_write",
        temporal_scope: "today",
        sms_response_intent: "tell_truth_and_recover",
        route_priority: "normal",
        spoken_local_day_key: BRIEF_GOLDEN_DAY_KEY,
        reported_for_day_key: BRIEF_GOLDEN_DAY_KEY,
        user_timezone: "America/Chicago",
      },
    });
    const r = await runBriefGuardLaneCase({
      facts,
      badWriterBody: "Did you do it yet?",
      telemetrySource: "sandi_brief_guard_test",
    });
    expectZeroQuestionGuardedBody(r);
    expect(r.body).toMatch(/fair window/i);
  });

  it("Dara-class: motivation struggle gets direct help, not no-send", async () => {
    const latest = "I am struggling with motivation to do my exercises in the morning.";
    const facts = briefGoldenFacts(latest, {
      inbound_meaning: {
        relationship_meaning: "blocker",
        persistence_decision: "no_outcome_write",
        temporal_scope: "today",
        sms_response_intent: "identify_blocker_or_next_move",
        route_priority: "normal",
        spoken_local_day_key: BRIEF_GOLDEN_DAY_KEY,
        reported_for_day_key: BRIEF_GOLDEN_DAY_KEY,
        user_timezone: "America/Chicago",
      },
    });
    const r = await runBriefGuardLaneCase({
      facts,
      badWriterBody: "What got in the way with your morning exercises?",
      telemetrySource: "dara_brief_guard_test",
    });
    expectZeroQuestionGuardedBody(r);
    expect(r.body).toMatch(/first two minutes/i);
  });

  it("falls back to packet prompt when brief build failed flag is set", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — thanks for the update.",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      inboundReplyBriefBuildFailed: true,
      telemetry_fact_sources: ["brief_fallback_test"],
    });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.[1]?.content as string;
    expect(userMsg).toContain("RELATIONSHIP_PACKET_V1");
    expect(r.metadata.inbound_writer_prompt_mode).toBe("packet_fallback");
    expect(r.metadata.inbound_writer_prompt_path).toBe("v3_inbound_relationship_lane/primary_fallback");
  });

  it("passes commitmentRow into buildRelationshipPacketForOpenAI", async () => {
    const packetSpy = vi.spyOn(relationshipPacketModule, "buildRelationshipPacketForOpenAI");
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — thanks for the update.",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const row = baseCommitment();
    row.refresh_session = { step: "identity_first" };
    await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: ["test_commitment_row"],
      commitmentRow: row,
    });
    expect(packetSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lane: "inbound", commitmentRow: row })
    );
    packetSpy.mockRestore();
  });

  it("returns shouldSend=false when OpenAI is unavailable", async () => {
    delete process.env.OPENAI_API_KEY;
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("openai_unavailable");
    expect(r.body).toBe("");
  });

  it("returns invalid_json after one strict JSON retry when both completions are non-parseable", async () => {
    createMock
      .mockResolvedValueOnce({ choices: [{ message: { content: "not-json" } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: "{bad" } }] });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("invalid_json");
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(r.metadata.lane_json_retry_attempted).toBe(true);
    expect(r.metadata.lane_json_retry_succeeded).toBe(false);
  });

  it("invalid JSON on first completion succeeds after one strict JSON retry", async () => {
    createMock
      .mockResolvedValueOnce({ choices: [{ message: { content: "not-json" } }] })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: "It sounds like you're feeling really overwhelmed right now, Angel. What is one tiny next step?",
                no_send_reason: null,
                turn_purpose: "inbound_ack",
                voice_confidence: 0.82,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(r.shouldSend).toBe(true);
    expect(r.body.toLowerCase()).toContain("overwhelmed");
    expect(r.metadata.lane_json_retry_attempted).toBe(true);
    expect(r.metadata.lane_json_retry_succeeded).toBe(true);
  });

  it("empathetic inbound body does not hit long_user_quote false positive", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "I see you're facing challenges during other exercises — what would help you stay with it for five minutes?",
              no_send_reason: null,
              turn_purpose: "inbound_ack",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("blocks forbidden coaching clichés from model output", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Say it straight — what's the next concrete move?",
              no_send_reason: null,
              turn_purpose: "bad",
              voice_confidence: null,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("lane_post_validate_blocked");
  });

  it("blocks rejected time repeat when facts list rejected times", async () => {
    const core = baseFacts();
    const facts = {
      ...core,
      thread: { ...core.thread, rejected_time_candidates: ["3pm Tuesday"] },
    };
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — let's try 3pm Tuesday again.",
              no_send_reason: null,
              turn_purpose: "bad",
              voice_confidence: null,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("rejected_time_repeated");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("repairable phrase triggers lane repair then sends", async () => {
    const wordy =
      "Great to hear you made those calls, Angel! How did you feel about the conversations? Reflecting on them can help us prepare for tomorrow's 2 PM commitment. Let me know how it went!";
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: wordy,
                no_send_reason: null,
                turn_purpose: "inbound",
                voice_confidence: 0.75,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "Love that you made the calls — what felt strongest in those conversations?",
                used_strategy: "compress",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(r.shouldSend).toBe(true);
    expect(r.metadata.lane_stage).toBe("post_validate_repaired");
    expect(r.metadata.lane_repair_succeeded).toBe(true);
    expect(r.metadata.repair_snapshot_kind).toBe("lane_post_validate");
    const repairUserMsg = createMock.mock.calls[1]?.[0]?.messages?.[1]?.content as string;
    expect(repairUserMsg).toMatch(/REPAIR_RELATIONSHIP_SNAPSHOT_V1/);
    expect(repairUserMsg).not.toMatch(/OPTIONAL_ACCOUNTABILITY_FACTS_JSON/);
  });

  it("second inbound post-validate repair succeeds when first repair swaps repairable issue", async () => {
    const wordy =
      "Great to hear you made those calls! Let me know how it went — what felt strongest?";
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: wordy,
                no_send_reason: null,
                turn_purpose: "inbound",
                voice_confidence: 0.75,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "Great job — as you continue this momentum, what felt strongest in those calls?",
                used_strategy: "bad_momentum_swap",
                safety_notes: [],
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "What felt strongest in those calls for you?",
                used_strategy: "specific_question",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(createMock).toHaveBeenCalledTimes(3);
    expect(r.shouldSend).toBe(true);
    expect(r.metadata.lane_post_validate_repair_attempt_count).toBe(2);
    expect(r.metadata.lane_post_validate_second_repair_succeeded).toBe(true);
    const secondRepairMsg = createMock.mock.calls[2]?.[0]?.messages?.[1]?.content as string;
    expect(secondRepairMsg).toMatch(/repair_pass: 2/);
  });

  it("inbound lane repair failure keeps no-send metadata", async () => {
    const wordy =
      "Great to hear you made those calls, Angel! How did you feel about the conversations? Reflecting on them can help us prepare for tomorrow's 2 PM commitment. Let me know how it went!";
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: wordy,
                no_send_reason: null,
                turn_purpose: "inbound",
                voice_confidence: 0.75,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: "not-json" } }],
      });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.metadata.lane_repair_attempted).toBe(true);
    expect(r.metadata.lane_repair_succeeded).toBe(false);
    expect(r.metadata.lane_stage).toBe("post_validate_repair_failed");
  });

  it("required_verbatim_substrings present: skips lane repair for repairable-only blocks", async () => {
    const wordy =
      "Great to hear you made those calls, Angel! How did you feel about the conversations? Reflecting on them can help us prepare for tomorrow's 2 PM commitment. Let me know how it went!";
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: wordy,
              no_send_reason: null,
              turn_purpose: "inbound",
              voice_confidence: 0.75,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const f = baseFacts();
    const r = await produceInboundV3RelationshipSms({
      facts: {
        ...f,
        constraints: { ...f.constraints, required_verbatim_substrings: ["NEEDLE_VERBATIM"] },
      },
      telemetry_fact_sources: [],
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(r.shouldSend).toBe(false);
    expect(r.metadata.lane_stage).toBe("post_validate_blocked");
    expect(r.metadata.lane_repair_attempted).toBeUndefined();
  });

  it("repairs or blocks when model re-asks after already-told-you correction (M2B-5)", async () => {
    const rbTranscript = [
      "Coach: What specific stories are you considering?",
      "User: Sunday School, farm, songs Mother sang",
      "Coach: Let's aim to dictate that story tomorrow.",
      "User: I already told you",
    ];
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: "What story will you dictate today?",
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "You're right — Sunday School, the farm, and your mother's songs. What thread feels most alive to work on next?",
                used_strategy: "outcome_check",
                safety_notes: [],
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "You're right — Sunday School, the farm, and your mother's songs. What thread feels most alive to work on next?",
                used_strategy: "fresh_angle_v2",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "R.B.",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Dictate stories daily",
      userMessageRaw: "I already told you",
      coalescedInboundText: "I already told you",
      suppressedMessageSids: [],
      transcriptLines: rbTranscript,
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOpenQuestion: "What specific stories are you considering?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        recent_exact_thread_text: rbTranscript.join("\n"),
        recent_exact_message_count: 4,
        last_outbound_full_body: "What specific stories are you considering?",
        last_inbound_full_body: "I already told you",
        last_substantive_user_message: "Sunday School, farm, songs Mother sang",
        last_substantive_coach_message: "What specific stories are you considering?",
        last_5_coach_questions: [
          "What story will you dictate today?",
          "What specific stories are you considering?",
        ],
        do_not_repeat_phrases: [
          "What story will you dictate today?",
          "What specific stories are you considering?",
        ],
        last_5_user_answers: ["Sunday School, farm, songs Mother sang"],
        latest_open_question_guess: "What specific stories are you considering?",
        latest_answer_after_open_question_guess: "Sunday School, farm, songs Mother sang",
        latest_open_question: "What specific stories are you considering?",
        latest_answer_after_open_question: "Sunday School, farm, songs Mother sang",
        open_question_pending: false,
        open_question_source: "projection",
        answer_source: "projection",
        projection_used: true,
        memory_priority_rules: [],
        coaching_memory_summary: null,
        coaching_memory_is_background_only: true,
      }),
    });
    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.body).toBe("");
    expect(r.noSendReason).toBe("inbound_resolved_truth_zero_question_violation");
    expect(r.metadata.lane_stage).toBe(
      "inbound_resolved_truth_zero_question_validation_failed"
    );
    expect(r.metadata.inbound_required_reply_move).toBe("close_loop_on_answered_ask");
    expect(createMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("includes THREAD_MEMORY_CORRECTION in system prompt for already-told-you", async () => {
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "You're right — you did: Sunday School, the farm, and your mother's songs. Let's keep that thread moving today.",
              no_send_reason: null,
              turn_purpose: "use_recent_answer",
              voice_confidence: 0.85,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "R.B.",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Dictate stories daily",
      userMessageRaw: "I already told you",
      coalescedInboundText: "I already told you",
      suppressedMessageSids: [],
      transcriptLines: [
        "Coach: What specific stories are you considering?",
        "User: Sunday School, farm, songs Mother sang",
        "User: I already told you",
      ],
      northStarPacket: { source: "sms_inbound_coach" },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
    });
    await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    const systemMsg = createMock.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    expect(systemMsg).toContain("THREAD_MEMORY_CORRECTION");
    expect(systemMsg).toContain("ALREADY_TOLD_YOU_CORRECTION");
    const userMsg = createMock.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(userMsg).toContain("RELATIONSHIP_PACKET_V1");
    expect(userMsg).toContain("Sunday School, farm, songs Mother sang");
    expect(userMsg).not.toContain("INBOUND_ACCOUNTABILITY_FACTS_JSON");
  });

  it("system prompt keeps memory/correction guidance without duplicating thread body (Phase 3B)", async () => {
    const duplicateThreadMarker = "ONLY_IN_PACKET_THREAD_BODY_XYZ98765";
    const longThreadBody = `${duplicateThreadMarker} ${"Coach: line ".repeat(400)}User: done`;
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — you already covered that thread. What is the next small move today?",
              no_send_reason: null,
              turn_purpose: "use_recent_answer",
              voice_confidence: 0.85,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Morning focus block",
      userMessageRaw: "done",
      coalescedInboundText: "done",
      suppressedMessageSids: [],
      transcriptLines: ["Coach: How did it go?", "User: done"],
      northStarPacket: { source: "sms_inbound_coach" },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        recent_exact_thread_text: longThreadBody,
        recent_exact_message_count: 2,
        latest_open_question: "How did it go?",
        latest_answer_after_open_question: "done",
        open_question_pending: false,
        open_question_source: "projection",
        answer_source: "projection",
        projection_used: true,
        last_5_coach_questions: ["How did it go?"],
        do_not_repeat_phrases: ["How did it go?"],
      }),
    });
    await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    const systemMsg = createMock.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    const userMsg = createMock.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(systemMsg).toContain("MEMORY_PACKET");
    expect(systemMsg).toContain("RELATIONSHIP_PACKET_V1.recent_exact_thread_72h");
    expect(systemMsg).toMatch(/do not rely on duplicated thread blobs/i);
    expect(systemMsg).toMatch(/do NOT ask again/i);
    expect(systemMsg).not.toContain("Recent exact thread (bounded):");
    expect(systemMsg).not.toContain(duplicateThreadMarker);
    expect(userMsg).toContain("RELATIONSHIP_PACKET_V1");
    expect(userMsg).toContain("recent_exact_thread_72h");
    expect(userMsg).toContain(duplicateThreadMarker);
  });
});

describe("Phase 3F-3 adaptive_proposal_consent_clarification facts", () => {
  const refineOnlyGated: V2InboundGatedDecision = {
    mode: "clarify",
    final_event_type: null,
    decision_reason: "v3_refine_visible_only",
    confidence_used: null,
    should_write_outcome_event: false,
    should_open_blocker_capture: false,
    reply_style: "normal_outcome",
    overrode_deterministic: false,
  };

  it("merges adaptive_consent_clarification_facts and required_meaning_summary into constraints", () => {
    const commitment = baseCommitment();
    commitment.adaptive_proposal_text = "Walk 20 min";

    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: null,
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T12:00:00.000Z",
      commitment,
      effectiveAsk: "Walk daily",
      userMessageRaw: "maybe",
      coalescedInboundText: "maybe",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "proposal?",
        latestOpenQuestion: null,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: refineOnlyGated,
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "adaptive_proposal_consent_clarification",
      branchName: "adaptive_proposal_consent_clarification",
      branchMigratedToLane: true,
      adaptiveConsentClarificationFacts: {
        latest_outbound_was_proposal: true,
        pending_proposal_valid: true,
        proposal_kind: "shrink",
        proposal_text_digest: "Walk 20 min",
        inbound_parse: "ambiguous",
        server_action_taken: "none",
        state_remains_pending: true,
        required_meaning_summary:
          "Ask whether they want the adjusted ask or to keep their current bar. Make clear the current bar has not changed yet.",
        legacy_clarification_preview: "stub",
        inbound_message_sid: "SMxxx",
      },
    });

    expect(facts.route_purpose).toBe("adaptive_proposal_consent_clarification");
    expect(facts.adaptive_consent_clarification_facts?.server_action_taken).toBe("none");
    expect(facts.constraints.required_meaning_summary).toContain("current bar");
    expect(facts.constraints.required_meaning_summary).not.toMatch(/reply with a clear yes/i);
    expect(facts.constraints.required_meaning_summary).not.toMatch(/reply yes/i);
    expect(facts.suggested_coaching_move).toBe("ask_clear_yes_or_no_for_pending_adaptive_proposal");
  });
});

describe("v3_inbound_relationship_lane reply source classification", () => {
  it("is a V3 relationship voice source (North Star OpenAI full finalizer off)", () => {
    expect(isV3RelationshipVoiceReplySource("v3_inbound_relationship_lane")).toBe(true);
  });

  it("is a V3-owned inbound reply source", () => {
    expect(isV3OwnedInboundReplySource("v3_inbound_relationship_lane")).toBe(true);
  });
});

describe("inbound V3 victory_background", () => {
  it("buildInboundV3RelationshipFacts includes victory_background when passed", () => {
    const facts = baseFacts({
      victory_background: {
        active_season_label: "Chapter 1",
        active_season_started_at: null,
        pat_read_strength: null,
        pat_read_pattern: "Evening drift",
        pat_read_next_move: null,
      },
    });
    expect(facts.victory_background?.active_season_label).toBe("Chapter 1");
    expect(facts.victory_background?.pat_read_pattern).toBe("Evening drift");
  });

  it("buildInboundV3RelationshipFacts includes goal_adjustment fields when goalAdjustmentSignal passed", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "I'm on vacation",
      coalescedInboundText: "I'm on vacation",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: null,
        latestOpenQuestion: null,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      goalAdjustmentSignal: {
        move: "pause_cadence",
        confidence: "high",
        mentionAllowed: true,
        internalHint: "planned_interruption",
        requiresUserConfirmation: true,
        compatibleFlow: "none",
        doNotRepeatKey: "goal_adjustment_pause_cadence_prompt",
      },
    });
    expect(facts.v2_accountability.goal_adjustment_move).toBe("pause_cadence");
    expect(facts.v2_accountability.goal_adjustment_requires_confirmation).toBe(true);
  });

  it("buildInboundV3RelationshipFacts includes pattern_signal fields when patternSignal passed", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "done",
      coalescedInboundText: "done",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: null,
        latestOpenQuestion: null,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      patternSignal: {
        canonical: "phone_pull",
        count14d: 2,
        count21d: 2,
        confidence: "medium",
        mentionAllowed: true,
        internalHint: "medium pattern signal: phone_pull appeared 2 times in 14d",
        gentleUserLine: "The phone has pulled you off track more than once.",
        doNotRepeatKey: "repeated_phone_pull_prompt",
        source: "events",
      },
    });
    expect(facts.v2_accountability.pattern_signal_confidence).toBe("medium");
    expect(facts.v2_accountability.pattern_canonical).toBe("phone_pull");
    expect(facts.v2_accountability.pattern_mention_allowed).toBe(true);
    expect(facts.v2_accountability.pattern_internal_hint).toContain("phone_pull");
  });

  it("buildInboundV3RelationshipFacts includes planned interruption on commitment when passed", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "I'm on vacation",
      coalescedInboundText: "I'm on vacation",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: null,
        latestOpenQuestion: null,
        expectedReplySemantics: null,
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
        futureIntentHint: null,
      },
      gatedDecision: {
        ...baseGatedDecision(),
        should_write_outcome_event: false,
        final_event_type: null,
      },
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      plannedInterruption: {
        active: true,
        reasonCategory: "vacation",
        resumeHint: "next week",
      },
    });
    expect(facts.commitment.planned_interruption_active).toBe(true);
    expect(facts.commitment.planned_interruption_reason_category).toBe("vacation");
    expect(facts.commitment.planned_interruption_resume_hint).toBe("next week");
  });

  it("buildInboundV3RelationshipFacts includes pat_principles when passed", () => {
    const facts = baseFacts({
      victory_background: {
        active_season_label: null,
        active_season_started_at: null,
        pat_read_strength: null,
        pat_read_pattern: null,
        pat_read_next_move: null,
        pat_principles: {
          focus_next_title: "Take Full Responsibility",
          focus_next_text: "Tell the truth about the miss.",
          living_well_title: "Be a Competitor",
          living_well_text: "Your proof shows you compete with the standard.",
        },
      },
    });
    expect(facts.victory_background?.pat_principles?.focus_next_title).toBe(
      "Take Full Responsibility"
    );
    expect(facts.victory_background?.pat_principles?.living_well_title).toBe("Be a Competitor");
  });

  it("produceInboundV3RelationshipSms system prompt includes victory guardrails", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — what tripped the morning block?",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });

    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        victory_background: {
          active_season_label: null,
          active_season_started_at: null,
          pat_read_strength: "Steady",
          pat_read_pattern: null,
          pat_read_next_move: null,
        },
      }),
      telemetry_fact_sources: [],
    });

    const systemMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    expect(systemMsg).toContain("VICTORY_BACKGROUND");
    expect(systemMsg).toMatch(/Pat Principles/i);
    expect(systemMsg).toMatch(/do not invent principle/i);
    expect(systemMsg).toMatch(/primary anchor/i);
    expect(systemMsg).not.toMatch(/Pat Summitt.*quote/i);
    expect(systemMsg).toContain(buildVictoryBackgroundLaneGuardrails().trim().slice(0, 30));
    expect(systemMsg).toContain(buildSmsPatternSignalLaneGuardrails().trim().slice(0, 20));
    expect(systemMsg).toContain(buildSmsGoalAdjustmentLaneGuardrails().trim().slice(0, 20));
    expect(systemMsg).toContain(buildPlannedInterruptionLaneGuardrails().trim().slice(0, 24));
    expect(systemMsg).toMatch(/not a diagnosis/i);
    expect(systemMsg).toMatch(/pattern_mention_allowed/i);
    expect(systemMsg).toMatch(/not permission to mutate/i);
    expect(systemMsg).toMatch(/pause_cadence/i);
    expect(systemMsg).toMatch(/raise_bar/i);
    expect(systemMsg).toMatch(/invitation/i);
  });

  it("produceInboundV3RelationshipSms includes structured 30d pat_read_snapshot when memory packet present", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it — what tripped the morning block?",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });

    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        thread: {
          ...baseFacts().thread,
          memory_packet: {
            ...minimalRelationshipMemoryPacket({}),
            recent_exact_thread_text: "Coach: How did it go?\nUser: done",
            relationship_memory_30d: {
              ...emptyMemory30d,
              pat_read_snapshot: [
                {
                  field: "pattern",
                  text: "Work Smart pattern",
                  source: "v2_victory_pat_read_snapshot",
                  is_ai_snapshot: true,
                  commitment_id: "cmt_inbound_lane",
                },
              ],
            },
          },
        },
        victory_background: {
          active_season_label: null,
          active_season_started_at: null,
          pat_read_strength: null,
          pat_read_pattern: "Work Smart",
          pat_read_next_move: null,
          pat_principles: {
            focus_next_title: "Work Smart",
            focus_next_text: "Adjust the plan once, then execute.",
            living_well_title: null,
            living_well_text: null,
          },
        },
      }),
      telemetry_fact_sources: [],
    });

    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toContain("relationship_memory_30d_or_season");
    expect(userMsg).toContain("pat_read_snapshot");
    expect(userMsg).toContain("Work Smart pattern");
    expect(userMsg).not.toContain("pat_principles");
  });
});

describe("inbound V3 proof_callout_hint (Slice 2)", () => {
  const proofHint: InboundV3ProofCalloutHint = {
    eligible: true,
    surface: "victory_room",
    reason: "first_completion",
    instruction: INBOUND_PROOF_CALLOUT_LANE_INSTRUCTION,
    proof_insert_will_attempt: true,
    proof_callout_claim_saved_allowed: false,
  };

  it("buildInboundProofCalloutLaneGuardrails requires optional natural mention", () => {
    const g = buildInboundProofCalloutLaneGuardrails();
    expect(g).toMatch(/optional/i);
    expect(g).toMatch(/Do not force/i);
    expect(g).toMatch(/proof_callout_claim_saved_allowed/i);
    expect(g).toMatch(/second paragraph/i);
    expect(g).toMatch(/soft Victory Room/i);
    expect(g).toMatch(/concrete detail/i);
    expect(g).toMatch(/Victory Room material|belongs in your Victory Room/i);
    expect(g).not.toMatch(/append.*Victory Room|post-send|deterministic append/i);
  });

  it("Kathy-style multi-activity proof encourages soft VR + concrete detail, not hard save claim", () => {
    const g = buildInboundProofCalloutLaneGuardrails();
    const instruction = INBOUND_PROOF_CALLOUT_LANE_INSTRUCTION;
    expect(g).toMatch(/30-minute walks|resistance bands/i);
    expect(instruction).toMatch(/soft Victory Room/i);
    expect(instruction).toMatch(/Do not claim proof was already saved|logged|added|recorded/i);
    expect(instruction).toMatch(/omit on tiny acknowledgments/i);
  });

  it("buildInboundV3RelationshipFacts attaches proof_callout_hint on v2_accountability", () => {
    const built = buildInboundV3RelationshipFacts({
      ...({
        clerkUserId: "user_lane",
        preferredName: "Alex",
        timezone: "America/Chicago",
        localTimeIso: "2026-05-12T09:00:00.000Z",
        commitment: baseCommitment(),
        effectiveAsk: "Two hours deep work",
        userMessageRaw: "yes",
        coalescedInboundText: "yes",
        suppressedMessageSids: [],
        transcriptLines: [],
        northStarPacket: {
          source: "sms_inbound_coach",
          proofSignal: true,
          missSignal: false,
          blockerSignal: false,
          todayCompleted: false,
        },
        gatedDecision: baseGatedDecision(),
        deterministicEventType: "user_yes",
        doNotRepeatHints: [],
        relationshipProfileSummary: null,
        conversationBrain: { enabled: false },
        centralBrain: { shadow_stored: false },
        arc: { ambiguous_short_reply: false, clarification_required: false },
        phase5a: {
          central_tether_brain_enabled: false,
          arc_clarify_brain_enabled: false,
          inbound_stitched_final_enabled: false,
        },
        forcedFutureStretchIntentActive: false,
        wave11MemoryConfirmationPending: false,
        accountabilityProofHint: null,
        rejectedTimeCandidates: [],
        unavailableWindows: [],
        proofCalloutHint: proofHint,
      } as Parameters<typeof buildInboundV3RelationshipFacts>[0]),
    });
    expect(built.v2_accountability.proof_callout_hint?.eligible).toBe(true);
    expect(built.v2_accountability.proof_callout_hint?.proof_callout_claim_saved_allowed).toBe(false);
  });

  it("produceInboundV3RelationshipSms includes proof_callout_hint in facts JSON when present", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Good — that counts.",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });

    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        v2_accountability: {
          ...baseFacts().v2_accountability,
          proof_callout_hint: proofHint,
        },
      }),
      telemetry_fact_sources: ["buildInboundProofCalloutHint"],
    });

    const systemMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    expect(systemMsg).toContain("PROOF_CALLOUT");
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toContain("proof_callout_hint");
    expect(userMsg).toContain("proof_callout_claim_saved_allowed");
    expect(userMsg).toContain("RELATIONSHIP_PACKET_V1");
  });

  it("builds when proof_callout_hint is absent", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it.",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const r = await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    expect(r.shouldSend).toBe(true);
  });
});

describe("buildSeasonTransitionRouteAux", () => {
  it("includes do-not-expose-internal-labels guidance when season facts are present", () => {
    const aux = buildSeasonTransitionRouteAux({
      ...baseFacts(),
      season_transition_facts: {
        chapter_changed: false,
        user_facing_transition: "none",
        bar_raised_in_same_chapter: false,
        old_season_name: "Morning Focus",
        new_season_name: "Morning Focus",
      },
    });
    expect(aux).toContain("SEASON_TRANSITION");
    expect(aux).toContain("Do NOT expose internal labels");
    expect(aux).toMatch(/Never say:.*same_season_sync/);
    expect(aux).toMatch(/Never say:.*snapshot/);
    expect(aux).toContain("do not claim the goal changed");
    expect(aux).not.toContain("new season");
    expect(aux).not.toContain("You may reference old_season_name");
  });

  it("acknowledges a committed goal change without Season or Chapter product language", () => {
    const aux = buildSeasonTransitionRouteAux({
      ...baseFacts(),
      season_transition_facts: {
        chapter_changed: true,
        user_facing_transition: "new_chapter",
        bar_raised_in_same_chapter: false,
        old_season_name: "Phone Discipline",
        new_season_name: "Walking",
      },
    });
    expect(aux).toContain("a goal change was committed");
    expect(aux).toContain("Do not speak old_season_name or new_season_name");
    expect(aux).toContain("Do not describe the change as a Season or a Chapter");
    expect(aux).not.toContain("new season");
    expect(aux).not.toContain("new chapter");
    expect(aux).not.toContain("You may reference old_season_name");
  });

  it("does not grant a goal-change claim when the same-chapter flag is only legacy context", () => {
    const aux = buildSeasonTransitionRouteAux({
      ...baseFacts(),
      season_transition_facts: {
        chapter_changed: false,
        user_facing_transition: "same_chapter",
        bar_raised_in_same_chapter: true,
        old_season_name: "Season 1",
        new_season_name: "Season 1",
      },
    });
    expect(aux).toContain("Do not claim the goal changed");
    expect(aux).not.toContain("a goal change was committed");
    expect(aux).not.toContain("You may reference old_season_name");
  });

  it("returns empty string when season facts are absent", () => {
    expect(buildSeasonTransitionRouteAux(baseFacts())).toBe("");
  });
});

describe("season_transition_facts in V3 facts JSON", () => {
  it("sanitized season facts omit internal labels from model-facing JSON", () => {
    const mutationFacts = buildInboundSeasonTransitionFacts({
      ok: true,
      rpcResult: "applied",
      seasonMode: "new_chapter",
      commitmentReplaceApplied: true,
      oldCommitmentId: "cmt-uuid",
      newCommitmentId: "cmt-new",
      seasonTransitionApplied: true,
      seasonTransitionAction: "new_chapter",
      oldSeasonId: "season-uuid",
      newSeasonId: "season-new",
      oldSeasonName: "Focus",
      newSeasonName: "Stronger Focus",
      sameSeasonGoalSnapshotSynced: false,
      idempotentReplay: false,
      warningCode: null,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Tyler",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "yes",
      coalescedInboundText: "yes",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        latestInboundRaw: "yes",
        latestOutboundBody: null,
        latestOpenQuestion: null,
        behaviorStatement: "Two hours deep work before noon",
        effectiveAskText: "Two hours deep work before noon",
        expectedReplySemantics: null,
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
        futureIntentHint: null,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "pending_resolution",
      branchName: "sms_pending_resolution_complete",
      branchMigratedToLane: true,
      seasonTransitionFacts: mutationFacts,
    });
    const json = JSON.stringify(facts);
    expect(json).toContain("user_facing_transition");
    expect(json).not.toMatch(/same_season_sync|same_season_goal_snapshot|season_transition_applied|season_mode/);
    expect(json).not.toMatch(/season-uuid|cmt-uuid/);
  });
});

describe("inbound_meaning authority on V3 facts", () => {
  it("yesterday ack_only does not expose today_completed or user_yes final_event_type", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-01T12:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Take at least 10,000 steps daily",
      userMessageRaw: "I did my 10,000 steps yesterday!",
      coalescedInboundText: "I did my 10,000 steps yesterday!",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        todayCompleted: true,
        proofSignal: true,
      },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: "user_yes",
        should_write_outcome_event: true,
      },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
    });
    expect(facts.inbound_meaning.persistence_decision).toBe("ack_only");
    expect(facts.inbound_meaning.temporal_scope).toBe("yesterday");
    expect(facts.v2_accountability.today_completed).toBe(false);
    expect(facts.v2_accountability.proof_signal).toBe(false);
    expect(facts.v2_accountability.final_event_type).not.toBe("user_yes");
    expect(facts.suggested_coaching_move).toBe("acknowledge_completion");
  });
});

describe("thread_freshness in V3 inbound lane", () => {
  const lunchTranscript = [
    "Coach: How do you feel about prioritizing your five minutes of stretching at lunch?",
    "User: Good suggestion so did that at lunch.",
  ];

  it("buildInboundV3RelationshipFacts includes thread_freshness for completed lunch stretch", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T12:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Five minutes stretching at lunch",
      userMessageRaw: "Good suggestion so did that at lunch.",
      coalescedInboundText: "Good suggestion so did that at lunch.",
      suppressedMessageSids: [],
      transcriptLines: lunchTranscript,
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOpenQuestion:
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        recent_exact_thread_text: lunchTranscript.join("\n"),
        last_5_user_answers: ["Good suggestion so did that at lunch."],
        last_5_coach_questions: [
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
        ],
        do_not_repeat_phrases: [],
        latest_open_question:
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
      }),
    });

    expect(facts.thread_freshness).toBeDefined();
    expect(facts.thread_freshness?.completed_actions.length).toBeGreaterThanOrEqual(1);
    expect(facts.thread_freshness?.do_not_reask_topics.some((t) => /lunch|stretch/i.test(t))).toBe(
      true
    );
    const json = JSON.stringify(facts);
    expect(json).toContain("thread_freshness");
    expect(json).toContain("do_not_reask_topics");
  });

  it("produceInboundV3RelationshipSms system prompt includes THREAD_FRESHNESS authority", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Nice work — what's the next small win today?",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });

    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        thread: {
          ...baseFacts().thread,
          recent_transcript_lines: lunchTranscript,
          coalesced_inbound_text: "Good suggestion so did that at lunch.",
        },
        thread_freshness: {
          completed_actions: [
            {
              text: "five-minute stretch at lunch",
              evidence: "Good suggestion so did that at lunch.",
            },
          ],
          do_not_reask_topics: ["lunch stretch", "five-minute stretch at lunch"],
          active_temporal_frame: "today",
          temporal_anchors: ["lunch", "stretch"],
          recent_user_plan_or_schedule: null,
          recent_user_completion: "Good suggestion so did that at lunch.",
        },
      }),
      telemetry_fact_sources: [],
    });

    const firstCall = createMock.mock.calls[0]?.[0];
    const systemMsg = firstCall?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    expect(systemMsg).toContain("THREAD_FRESHNESS");
    expect(systemMsg).toContain("RELATIONSHIP_PACKET_AUTHORITY");
    expect(systemMsg).toContain(buildThreadFreshnessPromptGuidance().trim().slice(0, 40));
    const userMsg = firstCall?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toContain("thread_freshness");
    expect(userMsg).toContain("RELATIONSHIP_PACKET_V1");
  });

  it("repairs stale lunch-stretch re-ask via thread freshness guard", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: "How do you feel about prioritizing your five minutes of stretching at lunch?",
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "Nice — you got the lunch stretch in. What feels like the next small win?",
                safety_notes: [],
              }),
            },
          },
        ],
      });

    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T12:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Five minutes stretching at lunch",
      userMessageRaw: "Good suggestion so did that at lunch.",
      coalescedInboundText: "Good suggestion so did that at lunch.",
      suppressedMessageSids: [],
      transcriptLines: lunchTranscript,
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOpenQuestion:
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        recent_exact_thread_text: lunchTranscript.join("\n"),
        last_5_user_answers: ["Good suggestion so did that at lunch."],
        last_5_coach_questions: [
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
        ],
        do_not_repeat_phrases: [],
        latest_open_question:
          "How do you feel about prioritizing your five minutes of stretching at lunch?",
      }),
    });

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(true);
    expect(r.body.toLowerCase()).not.toMatch(/how do you feel about prioritizing.*stretch.*lunch/);
    expect(r.metadata.thread_freshness_repair_succeeded).toBe(true);
    expect(r.metadata.thread_freshness_used).toBe(true);
  });
});

function turnProposal(
  overrides: Partial<OpenAIRelationshipTurnUnderstandingV1> = {}
): OpenAIRelationshipTurnUnderstandingV1 {
  return {
    version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
    user_turn_summary: "User satisfied prior ask.",
    evidence_quotes: ["Yes already on"],
    relationship_meaning: "prior_ask_satisfied",
    answered_last_coach_ask: "yes",
    last_ask_satisfied: "yes",
    satisfaction_kind: "already_scheduled",
    do_not_repeat_asks: ["put one family connection on the calendar for tomorrow"],
    stale_ask_risk: true,
    commitment_outcome_recommendation: "no_outcome_write",
    persistence_safety: "defer_to_server",
    response_intent: "acknowledge_prior_ask_satisfied",
    temporal_scope: "today",
    reported_for_day_key: null,
    confidence: 0.9,
    uncertainty_flags: [],
    route_priority_recommendation: "none",
    safety_or_support_flags: [],
    ...overrides,
  };
}

describe("OpenAI turn understanding — inbound facts integration", () => {
  const calendarAsk = "let me know if you're ready to put one family connection on the calendar for tomorrow";

  it("open_question_facts yields to TU when last_ask_satisfied yes", () => {
    const body = "Yes already on";
    const det = buildInboundMeaningFacts({
      rawInbound: body,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: calendarAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "Already on calendar.",
        last_ask_satisfied: "yes",
        satisfaction_kind: "already_scheduled",
        response_intent: "acknowledge_prior_ask_satisfied",
        do_not_repeat_asks: [calendarAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_oq"],
      transcriptLines: [`Coach: ${calendarAsk}`, `User: ${body}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      openQuestionFacts: {
        latest_open_question: calendarAsk,
        expected_reply_semantics: "proposal_yes_no",
        resolution_subkind: "proposal_yes_no",
        extracted_answer: "yes",
        answer_kind: "yes_no",
        old_open_question_reply_preview: "LEGACY",
        deterministic_fallback_used: false,
        deterministic_fallback_reason: null,
        legacy_open_question_reply_source: "deterministic_fallback",
        latest_outbound_preview: calendarAsk,
      },
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: calendarAsk,
        open_question_pending: true,
        last_outbound_full_body: calendarAsk,
      }),
    });
    expect(facts.suggested_coaching_move).toBe("acknowledge_prior_ask_satisfied");
    expect(facts.suggested_coaching_move).not.toBe("respond_to_open_question_answer_natural");
  });

  it("A family visiting: satisfied ask, no stale calendar push", () => {
    const body =
      "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.";
    const det = buildInboundMeaningFacts({ rawInbound: body, classifierEventType: "user_yes" });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "Visiting family; plans tomorrow.",
        evidence_quotes: ["visiting with family in Ohio"],
      }),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_family"],
      transcriptLines: [`Coach: ${calendarAsk}`, `User: ${body}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: calendarAsk,
        open_question_pending: true,
        last_outbound_full_body: calendarAsk,
      }),
    });
    expect(facts.suggested_coaching_move).toBe("acknowledge_prior_ask_satisfied");
    expect(facts.v2_accountability.should_write_outcome_event).toBe(false);
    const forbidden = facts.constraints.forbidden_substrings ?? [];
    expect(forbidden.some((s) => /family connection|calendar/i.test(s))).toBe(true);
  });

  it("B/C yes already on then all good: close loop coaching move", () => {
    const det = buildInboundMeaningFacts({ rawInbound: "All good for now", classifierEventType: "user_yes" });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "All good; prior calendar ask satisfied.",
        response_intent: "close_loop_no_new_action",
        last_ask_satisfied: "yes",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: "All good for now",
      coalescedInboundText: "All good for now",
      suppressedMessageSids: ["SM_ok"],
      transcriptLines: [`Coach: ${calendarAsk}`, "User: Yes already on", "User: All good for now"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
    });
    expect(facts.suggested_coaching_move).toBe("close_loop_no_new_action");
  });

  it("D sleep metric: acknowledge_result_and_next_standard", () => {
    const body =
      "I slept 7 hrs 18 minutes. I feel pretty good. Id like to have 2 nights in a row of more than 7 hrs of sleep";
    const bedtimeAsk =
      "How did your bedtime routine go last night — protected, partial, or missed?";
    const det = buildInboundMeaningFacts({ rawInbound: body, classifierEventType: "user_yes" });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        relationship_meaning: "reported_metric_or_result",
        response_intent: "acknowledge_result_and_next_standard",
        user_turn_summary: "Reported sleep duration and goal for two nights over 7h.",
        evidence_quotes: ["slept 7 hrs 18 minutes"],
        do_not_repeat_asks: [bedtimeAsk],
      }),
      deterministicMeaning: det,
      latestCoachQuestion: bedtimeAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Protect bedtime routine",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_sleep"],
      transcriptLines: [`Coach: ${bedtimeAsk}`, `User: ${body}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: bedtimeAsk,
        latestOpenQuestion: bedtimeAsk,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
    });
    expect(facts.suggested_coaching_move).toBe("acknowledge_result_and_next_standard");
    expect(facts.v2_accountability.should_write_outcome_event).toBe(false);
  });

  it("J relationship packet includes turn_understanding in structured_recent_truth", () => {
    const body = "Yes already on";
    const det = buildInboundMeaningFacts({ rawInbound: body, classifierEventType: "user_yes" });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal(),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_on"],
      transcriptLines: [`Coach: ${calendarAsk}`, `User: ${body}`],
      northStarPacket: { source: "sms_inbound_coach", latestOpenQuestion: calendarAsk },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
    });
    const { packet } = buildRelationshipPacketForOpenAI({ lane: "inbound", sourceFacts: facts });
    expect(packet.structured_recent_truth.data.turn_understanding?.authority).toBe(
      "authoritative_current"
    );
    expect(packet.structured_recent_truth.data.turn_understanding?.last_ask_satisfied).toBe("yes");
  });
});

describe("turn understanding — writer stale-ask guard (E2E lane)", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    createMock.mockReset();
  });

  const calendarAsk =
    "let me know if you're ready to put one family connection on the calendar for tomorrow";

  function familyFactsWithTurnUnderstanding() {
    const body =
      "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.";
    const det = buildInboundMeaningFacts({ rawInbound: body, classifierEventType: "user_yes" });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal(),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_family_writer"],
      transcriptLines: [`Coach: ${calendarAsk}`, `User: ${body}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: calendarAsk,
        open_question_pending: true,
        last_outbound_full_body: calendarAsk,
      }),
    });
  }

  it("detectTurnUnderstandingStaleAskViolation flags calendar re-ask", () => {
    const facts = familyFactsWithTurnUnderstanding();
    const bad =
      "When you get a chance, let me know if you're ready to put one family connection on the calendar for tomorrow.";
    const v = detectTurnUnderstandingStaleAskViolation(bad, facts);
    expect(v.violation).toBe(true);
  });

  it("N/O/P: paraphrase calendar re-asks blocked", () => {
    const facts = familyFactsWithTurnUnderstanding();
    const paraphrases = [
      "Let me know when you put family time on your calendar.",
      "Are you ready to schedule that family connection?",
      "When will you put it on the calendar?",
    ];
    for (const bad of paraphrases) {
      const v = detectTurnUnderstandingStaleAskViolation(bad, facts);
      expect(v.violation).toBe(true);
    }
  });

  it("A: close-loop repairs writer stale calendar re-ask when prior ask satisfied", async () => {
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: "When you get a chance, let me know if you're ready to put one family connection on the calendar for tomorrow.",
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: ["turn_understanding"],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "Enjoy your time with family in Ohio — sounds like tomorrow is set.",
                used_strategy: "close_loop",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const facts = familyFactsWithTurnUnderstanding();
    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(r.shouldSend).toBe(true);
    expect(r.noSendReason).not.toBe("turn_understanding_stale_ask_blocked");
    expect(r.body.toLowerCase()).not.toMatch(/put one family connection on the calendar/);
    expect(r.metadata.answered_prior_ask_close_loop_repair_eligible).toBe(true);
    expect(r.metadata.answered_prior_ask_close_loop_repair_succeeded).toBe(true);
    expect(r.metadata.turn_understanding_stale_ask_repair_succeeded).toBe(true);
  });

  it("A2: still blocks stale calendar re-ask when prior ask not answered", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "When you get a chance, let me know if you're ready to put one family connection on the calendar for tomorrow.",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: ["turn_understanding"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const body = "Maybe later";
    const det = buildInboundMeaningFacts({
      rawInbound: body,
      classifierEventType: "user_partial",
      openQuestionPending: true,
      latestOpenQuestion: calendarAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "User deferred.",
        relationship_meaning: "unclear",
        last_ask_satisfied: "no",
        answered_last_coach_ask: "no",
        stale_ask_risk: true,
        do_not_repeat_asks: [calendarAsk],
        response_intent: "unclear_clarify",
        commitment_outcome_recommendation: "no_outcome_write",
        confidence: 0.9,
      }),
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_unanswered"],
      transcriptLines: [`Coach: ${calendarAsk}`, `User: ${body}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: calendarAsk,
        open_question_pending: true,
        last_outbound_full_body: calendarAsk,
      }),
    });
    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("turn_understanding_stale_ask_blocked");
    expect(r.metadata.answered_prior_ask_close_loop_repair_eligible).toBe(false);
  });

  it("A: allows writer output that acknowledges without calendar re-ask", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "You're with family in Ohio today — enjoy tomorrow with them.",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.85,
              used_facts: ["turn_understanding"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = familyFactsWithTurnUnderstanding();
    facts.thread.memory_packet = {
      ...minimalRelationshipMemoryPacket({
        latest_open_question: calendarAsk,
        open_question_pending: true,
        last_outbound_full_body: calendarAsk,
      }),
      last_5_coach_questions: [],
      last_5_user_answers: [],
    };
    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });
    expect(r.noSendReason).not.toBe("turn_understanding_stale_ask_blocked");
    expect(r.shouldSend).toBe(true);
    expect(r.body.toLowerCase()).not.toMatch(/put one family connection on the calendar/);
  });
});

describe("answered-prior-ask stale-ask close-loop repair (E2E lane)", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    createMock.mockReset();
  });

  function mockWriterThenRepair(writerBody: string, repairBody: string) {
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: writerBody,
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: ["turn_understanding"],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: repairBody,
                used_strategy: "close_loop",
                safety_notes: [],
              }),
            },
          },
        ],
      });
  }

  it("scheduling 3pm: repairs stale time re-ask into close-loop acknowledgement", async () => {
    const schedulingAsk = "What time will you schedule the family connection tomorrow?";
    const inbound = "3pm";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: schedulingAsk,
      latestOutboundBody: schedulingAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "User gave scheduling time.",
        last_ask_satisfied: "yes",
        answered_last_coach_ask: "yes",
        satisfaction_kind: "plan_exists",
        response_intent: "close_loop_no_new_action",
        do_not_repeat_asks: [schedulingAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: schedulingAsk,
    });
    mockWriterThenRepair(
      "What time will you schedule the family connection tomorrow?",
      "Afternoon works — thanks for locking that in."
    );
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-11T15:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_3pm"],
      transcriptLines: [`Coach: ${schedulingAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: schedulingAsk,
        latestOpenQuestion: schedulingAsk,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: schedulingAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: schedulingAsk,
      }),
    });
    facts.suggested_coaching_move = "close_loop_no_new_action";

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(true);
    expect(r.noSendReason).not.toBe("turn_understanding_stale_ask_blocked");
    expect(r.body.toLowerCase()).not.toMatch(/what time will you schedule/);
    expect(r.metadata.answered_prior_ask_close_loop_repair_succeeded).toBe(true);
  });

  it("long plan detail: repairs stale planning re-ask", async () => {
    const planAsk = "What is your plan for getting the steps in this week?";
    const inbound =
      "I'll walk after dinner Mon through Thu, do a longer hike Saturday, and keep mornings light on travel days.";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: planAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "User shared detailed step plan.",
        relationship_meaning: "plan_made",
        last_ask_satisfied: "yes",
        satisfaction_kind: "plan_exists",
        response_intent: "close_loop_no_new_action",
        do_not_repeat_asks: [planAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: planAsk,
    });
    mockWriterThenRepair(
      "What is your plan for getting the steps in this week?",
      "That week plan is clear — dinner walks plus Saturday hike should carry you."
    );
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-11T10:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "10,000 steps daily",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_plan"],
      transcriptLines: [`Coach: ${planAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: planAsk,
        latestOpenQuestion: planAsk,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: planAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: planAsk,
      }),
    });
    facts.inbound_meaning = det;
    facts.suggested_coaching_move = "close_loop_no_new_action";

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(true);
    expect(r.noSendReason).not.toBe("turn_understanding_stale_ask_blocked");
    expect(r.body.toLowerCase()).not.toMatch(/what is your plan for getting the steps/);
  });

  it("Yes I will after proposal ask: close-loop repair without completion claims", async () => {
    const proposalAsk = "Would you like to recommit to 10,000 steps next week?";
    const inbound = "Yes I will";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: proposalAsk,
      latestOutboundBody: proposalAsk,
    });
    expect(det.persistence_decision).toBe("no_outcome_write");
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        user_turn_summary: "User accepted proposal.",
        relationship_meaning: "plan_made",
        last_ask_satisfied: "yes",
        satisfaction_kind: "plan_exists",
        response_intent: "close_loop_no_new_action",
        do_not_repeat_asks: [proposalAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: proposalAsk,
    });
    mockWriterThenRepair(
      "Would you like to recommit to 10,000 steps next week?",
      "Good — recommitting next week makes sense."
    );
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-11T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "10,000 steps daily",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_yes_i_will"],
      transcriptLines: [`Coach: ${proposalAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: proposalAsk,
        latestOpenQuestion: proposalAsk,
        expectedReplySemantics: "proposal_yes_no",
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false, final_event_type: null },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: proposalAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: proposalAsk,
      }),
    });
    facts.inbound_meaning = det;
    facts.suggested_coaching_move = "close_loop_no_new_action";
    facts.v2_accountability.should_write_outcome_event = false;

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(true);
    expect(r.noSendReason).not.toBe("turn_understanding_stale_ask_blocked");
    expect(facts.inbound_meaning.persistence_decision).toBe("no_outcome_write");
    expect(r.body.toLowerCase()).not.toMatch(/logged|completed|proof|victory|saved/);
    expect(r.body.toLowerCase()).not.toMatch(/would you like to recommit/);
  });

  it("repair that still re-asks satisfied question still no-sends", async () => {
    const schedulingAsk = "What time will you schedule the family connection tomorrow?";
    const inbound = "3pm";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: schedulingAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: turnProposal({
        last_ask_satisfied: "yes",
        do_not_repeat_asks: [schedulingAsk],
        stale_ask_risk: true,
        response_intent: "close_loop_no_new_action",
      }),
      deterministicMeaning: det,
      latestCoachQuestion: schedulingAsk,
    });
    mockWriterThenRepair(
      "What time will you schedule the family connection tomorrow?",
      "What time will you schedule the family connection tomorrow?"
    );
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-11T15:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_reask_fail"],
      transcriptLines: [`Coach: ${schedulingAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: schedulingAsk,
        latestOpenQuestion: schedulingAsk,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: schedulingAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: schedulingAsk,
      }),
    });

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(false);
    expect(r.noSendReason).toBe("turn_understanding_stale_ask_blocked");
    expect(r.metadata.answered_prior_ask_close_loop_repair_eligible).toBe(true);
    expect(r.metadata.answered_prior_ask_close_loop_repair_succeeded).toBe(false);
  });

  it("June 13 recommit + Yes 8pm call California: post-validate close-loop repair sends without extra calls", async () => {
    const recommitAsk =
      "Would you like to recommit to putting one family connection on the calendar before the day ends?";
    const inbound = "Yes 8pm call California";
    const momentumBody =
      "Great, you confirmed the 8pm call with California! Let's keep that momentum going. If it fits, you might also consider scheduling the Chattanooga cousins for tomorrow at 3pm and Amber at 4pm Friday. How does that sound?";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: recommitAsk,
      latestOutboundBody: recommitAsk,
    });
    expect(det.relationship_meaning).toBe("answer_to_prior_question");
    expect(det.persistence_decision).toBe("no_outcome_write");
    const tu = buildInterpreterFailedSafeReconciled({
      interpreterFailedReason: "openai_request_failed",
      proposal: null,
      deterministicMeaning: det,
      latestCoachQuestion: recommitAsk,
      openQuestionPending: true,
      rawInbound: inbound,
      classifierEventType: "user_yes",
    });
    tu.reconciled_do_not_repeat_asks = [recommitAsk];
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: momentumBody,
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: "Good — 8pm with California is the plan for tonight.",
                used_strategy: "close_loop_protect_plan",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-13T19:43:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "One family connection on the calendar",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_june13"],
      transcriptLines: [`Coach: ${recommitAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: recommitAsk,
        latestOpenQuestion: recommitAsk,
        expectedReplySemantics: "proposal_yes_no",
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false, final_event_type: null },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: recommitAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: recommitAsk,
      }),
    });
    facts.inbound_meaning = det;
    facts.suggested_coaching_move = "respond_to_open_question_answer_natural";
    facts.v2_accountability.should_write_outcome_event = false;

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(true);
    expect(r.body.toLowerCase()).not.toMatch(/momentum/);
    expect(r.body.toLowerCase()).not.toMatch(/chattanooga|amber/);
    expect(r.body.toLowerCase()).not.toMatch(/how does that sound/);
    expect(r.body.toLowerCase()).not.toMatch(/would you like to recommit/);
    expect(r.metadata.lane_stage).toBe("post_validate_repaired");
    expect(r.metadata.answered_prior_ask_close_loop_post_validate_proactive).toBe(true);
  });

  it("June 13 class: fallback close-loop still no-sends when repair keeps extra scheduling", async () => {
    const recommitAsk =
      "Would you like to recommit to putting one family connection on the calendar before the day ends?";
    const inbound = "Yes 8pm call California";
    const momentumBody =
      "Great, you confirmed the 8pm call with California! Let's keep that momentum going. How does that sound?";
    const badRepair =
      "You confirmed the 8pm call with California! You might also consider scheduling the Chattanooga cousins for tomorrow.";
    const det = buildInboundMeaningFacts({
      rawInbound: inbound,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: recommitAsk,
      latestOutboundBody: recommitAsk,
    });
    const tu = buildInterpreterFailedSafeReconciled({
      interpreterFailedReason: "openai_request_failed",
      proposal: null,
      deterministicMeaning: det,
      latestCoachQuestion: recommitAsk,
      openQuestionPending: true,
      rawInbound: inbound,
      classifierEventType: "user_yes",
    });
    tu.reconciled_do_not_repeat_asks = [recommitAsk];
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                should_send: true,
                body: momentumBody,
                no_send_reason: null,
                turn_purpose: "inbound_turn",
                voice_confidence: 0.8,
                used_facts: [],
                safety_notes: [],
                rejected_times_obeyed: true,
                split_messages_handled: true,
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: badRepair,
                used_strategy: "bad_extra_scheduling",
                safety_notes: [],
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: badRepair,
                used_strategy: "bad_extra_scheduling_fallback",
                safety_notes: [],
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                body: badRepair,
                used_strategy: "bad_extra_scheduling_fallback_pass2",
                safety_notes: [],
              }),
            },
          },
        ],
      });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-13T19:43:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "One family connection on the calendar",
      userMessageRaw: inbound,
      coalescedInboundText: inbound,
      suppressedMessageSids: ["SM_june13_fail"],
      transcriptLines: [`Coach: ${recommitAsk}`, `User: ${inbound}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: recommitAsk,
        latestOpenQuestion: recommitAsk,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false, final_event_type: null },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      turnUnderstandingReconciled: tu,
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: recommitAsk,
        latest_answer_after_open_question: inbound,
        open_question_pending: true,
        last_outbound_full_body: recommitAsk,
      }),
    });
    facts.inbound_meaning = det;
    facts.suggested_coaching_move = "respond_to_open_question_answer_natural";
    facts.v2_accountability.should_write_outcome_event = false;
    facts.thread_freshness = {
      completed_actions: [],
      do_not_reask_topics: [],
      active_temporal_frame: "today",
      temporal_anchors: ["calls"],
      recent_user_plan_or_schedule: inbound,
      recent_user_completion: null,
    };

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(r.shouldSend).toBe(false);
    expect(r.metadata.lane_stage).toBe("post_validate_repair_failed");
    expect(r.metadata.answered_prior_ask_close_loop_post_validate_fallback).toBe(true);
    expect(r.metadata.answered_prior_ask_close_loop_post_validate_succeeded).toBe(false);
  });
});

describe("coaching move — authoritative TU vs conversation_brain_fallback", () => {
  const calendarAsk =
    "let me know if you're ready to put one family connection on the calendar for tomorrow";

  function legacyFallbackAskAccountability() {
    return buildConversationBrainFallbackFacts({
      legacyFallbackReason: "conversation_brain_legacy_fallback_disabled",
      deterministicTemplateBody: "Legacy template",
      classifierResult: "user_yes",
      gatedEventType: "user_yes",
      shouldWriteOutcomeEvent: true,
      gatedMode: "use_deterministic",
      commitment: baseCommitment(),
      effectiveAsk: "Family connection",
      inboundMessageSid: "SM_cb",
    });
  }

  function baseFactsWithCbAndTu(
    tu: ReturnType<typeof reconcileTurnUnderstanding>,
    overrides?: Partial<Parameters<typeof buildInboundV3RelationshipFacts>[0]>
  ): InboundV3RelationshipFacts {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Weekly family connection",
      userMessageRaw: "Yes already on",
      coalescedInboundText: "Yes already on",
      suppressedMessageSids: ["SM_cb"],
      transcriptLines: [`Coach: ${calendarAsk}`, "User: Yes already on"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: calendarAsk,
        latestOpenQuestion: calendarAsk,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "conversation_brain_unavailable",
      conversationBrainFallbackFacts: legacyFallbackAskAccountability(),
      turnUnderstandingReconciled: tu,
      ...overrides,
    });
  }

  it("A: authoritative TU beats conversation_brain_fallback_facts", () => {
    const det = buildInboundMeaningFacts({
      rawInbound: "Yes already on",
      classifierEventType: "user_yes",
      latestOpenQuestion: calendarAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: {
        version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
        user_turn_summary: "Already scheduled.",
        evidence_quotes: ["Yes already on"],
        relationship_meaning: "already_scheduled_or_happening",
        answered_last_coach_ask: "yes",
        last_ask_satisfied: "yes",
        satisfaction_kind: "already_scheduled",
        do_not_repeat_asks: [calendarAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
        response_intent: "acknowledge_prior_ask_satisfied",
        temporal_scope: "today",
        reported_for_day_key: null,
        confidence: 0.9,
        uncertainty_flags: [],
        route_priority_recommendation: "none",
        safety_or_support_flags: [],
      },
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = baseFactsWithCbAndTu(tu);
    expect(facts.suggested_coaching_move).toBe("acknowledge_prior_ask_satisfied");
    expect(facts.coaching_move_source).toBe("turn_understanding");
    expect(facts.conversation_brain_fallback_suppressed_by_turn_understanding).toBe(true);
    expect(legacyFallbackAskAccountability().suggested_coaching_move).toBe("acknowledge_completion");
  });

  it("B: failed-safe authoritative TU beats conversation_brain_fallback_facts", () => {
    const body =
      "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.";
    const det = buildInboundMeaningFacts({
      rawInbound: body,
      classifierEventType: "user_yes",
      openQuestionPending: true,
      latestOpenQuestion: calendarAsk,
    });
    const tu = buildInterpreterFailedSafeReconciled({
      interpreterFailedReason: "timeout",
      proposal: null,
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
      openQuestionPending: true,
      rawInbound: body,
      classifierEventType: "user_yes",
    });
    const facts = baseFactsWithCbAndTu(tu, {
      userMessageRaw: body,
      coalescedInboundText: body,
    });
    expect(facts.suggested_coaching_move).toBe("clarify_intent");
    expect(facts.coaching_move_source).toBe("turn_understanding");
    expect(facts.conversation_brain_fallback_suppressed_by_turn_understanding).toBe(true);
  });

  it("C: conversation_brain_fallback_facts used when TU is absent", () => {
    const cb = buildConversationBrainFallbackFacts({
      legacyFallbackReason: "conversation_brain_legacy_fallback_disabled",
      deterministicTemplateBody: "Legacy",
      classifierResult: "user_no",
      gatedEventType: "user_no",
      shouldWriteOutcomeEvent: true,
      gatedMode: "use_deterministic",
      commitment: baseCommitment(),
      effectiveAsk: "Did you show up?",
      inboundMessageSid: "SM_no_tu",
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Did you show up?",
      userMessageRaw: "no",
      coalescedInboundText: "no",
      suppressedMessageSids: [],
      transcriptLines: [],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "prev",
        latestOpenQuestion: null,
        expectedReplySemantics: "yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_no" },
      deterministicEventType: "user_no",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "conversation_brain_unavailable",
      conversationBrainFallbackFacts: cb,
    });
    expect(facts.suggested_coaching_move).toBe("name_blocker");
    expect(facts.coaching_move_source).toBe("conversation_brain_fallback");
    expect(facts.conversation_brain_fallback_suppressed_by_turn_understanding).toBeUndefined();
  });

  it("D: hard route blocker_facts wins over authoritative TU", () => {
    const det = buildInboundMeaningFacts({
      rawInbound: "traffic jam",
      classifierEventType: "user_no",
    });
    const tu = reconcileTurnUnderstanding({
      proposal: {
        version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
        user_turn_summary: "Blocker detail.",
        evidence_quotes: ["traffic"],
        relationship_meaning: "blocker_detail",
        answered_last_coach_ask: "no",
        last_ask_satisfied: "no",
        satisfaction_kind: "unclear",
        do_not_repeat_asks: [],
        stale_ask_risk: false,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "safe_to_write",
        response_intent: "identify_blocker",
        temporal_scope: "today",
        reported_for_day_key: null,
        confidence: 0.8,
        uncertainty_flags: [],
        route_priority_recommendation: "none",
        safety_or_support_flags: [],
      },
      deterministicMeaning: det,
    });
    const facts = baseFacts();
    facts.turn_understanding = tu;
    facts.blocker_facts = {
      blocker_text: "traffic jam",
      blocker_category: null,
      following_event_type: "user_no",
      repeated_blocker_signal: false,
      blocker_pending_age_minutes_remaining: 30,
      suggested_next_move: "acknowledge_blocker_capture",
      legacy_blocker_ack_preview: "LEGACY_PREVIEW",
    };
    const derived = deriveInboundCoachingMoveForFacts(facts);
    expect(derived.move).toBe("acknowledge_blocker_capture");
    expect(derived.coaching_move_source).toBe("hard_route");
  });

  it("E: family stale ask — TU move + final guard blocks calendar re-ask", () => {
    const det = buildInboundMeaningFacts({
      rawInbound:
        "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.",
      classifierEventType: "user_yes",
      latestOpenQuestion: calendarAsk,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: {
        version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
        user_turn_summary: "Family visiting.",
        evidence_quotes: ["visiting with family"],
        relationship_meaning: "already_scheduled_or_happening",
        answered_last_coach_ask: "yes",
        last_ask_satisfied: "yes",
        satisfaction_kind: "plan_exists",
        do_not_repeat_asks: [calendarAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
        response_intent: "acknowledge_prior_ask_satisfied",
        temporal_scope: "today",
        reported_for_day_key: null,
        confidence: 0.88,
        uncertainty_flags: [],
        route_priority_recommendation: "none",
        safety_or_support_flags: [],
      },
      deterministicMeaning: det,
      latestCoachQuestion: calendarAsk,
    });
    const facts = baseFactsWithCbAndTu(tu, {
      userMessageRaw:
        "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.",
      coalescedInboundText:
        "Yes. Yesterday & today am actually visiting with family in Ohio. Also have family plans tomorrow.",
    });
    expect(facts.suggested_coaching_move).toBe("acknowledge_prior_ask_satisfied");
    expect(facts.conversation_brain_fallback_suppressed_by_turn_understanding).toBe(true);
    const guard = applyInboundFinalBodyTurnUnderstandingGuard({
      body: "Do you still want to put that family connection on the calendar?",
      context: {
        didRun: true,
        reconciled: tu,
        proposal: tu.proposal,
        skippedReason: null,
        failedReason: null,
      },
      latestOpenQuestion: calendarAsk,
      stage: "test_family_regression",
    });
    expect(guard.shouldSend).toBe(false);
  });

  it("F: sleep metric — acknowledge_result_and_next_standard beats fallback triad move", () => {
    const sleepBody = "I slept 7 hrs 18 minutes last night. I want 2 nights in a row.";
    const det = buildInboundMeaningFacts({
      rawInbound: sleepBody,
      classifierEventType: "user_yes",
    });
    const tu = reconcileTurnUnderstanding({
      proposal: {
        version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
        user_turn_summary: "Reported sleep; wants streak.",
        evidence_quotes: ["slept 7 hrs"],
        relationship_meaning: "reported_metric_or_result",
        answered_last_coach_ask: "yes",
        last_ask_satisfied: "yes",
        satisfaction_kind: "unclear",
        do_not_repeat_asks: ["protected, partial, or missed?"],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
        response_intent: "acknowledge_result_and_next_standard",
        temporal_scope: "today",
        reported_for_day_key: null,
        confidence: 0.85,
        uncertainty_flags: [],
        route_priority_recommendation: "none",
        safety_or_support_flags: [],
      },
      deterministicMeaning: det,
    });
    const cb = buildConversationBrainFallbackFacts({
      legacyFallbackReason: "test",
      deterministicTemplateBody: "Was it protected, partial, or missed?",
      classifierResult: "user_yes",
      gatedEventType: "user_yes",
      shouldWriteOutcomeEvent: false,
      gatedMode: "use_deterministic",
      commitment: baseCommitment(),
      effectiveAsk: "Sleep",
      inboundMessageSid: "SM_sleep",
    });
    expect(cb.suggested_coaching_move).toBe("acknowledge_completion");
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-04T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Sleep standard",
      userMessageRaw: sleepBody,
      coalescedInboundText: sleepBody,
      suppressedMessageSids: ["SM_sleep"],
      transcriptLines: ["Coach: protected, partial, or missed?", `User: ${sleepBody}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "protected, partial, or missed?",
        latestOpenQuestion: null,
        expectedReplySemantics: "yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), mode: "clarify", should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      conversationBrainFallbackFacts: cb,
      turnUnderstandingReconciled: tu,
    });
    expect(facts.suggested_coaching_move).toBe("acknowledge_result_and_next_standard");
    expect(facts.coaching_move_source).toBe("turn_understanding");
    expect(facts.conversation_brain_fallback_suppressed_by_turn_understanding).toBe(true);
  });
});

describe("Step C single-miss adjustment policy facts", () => {
  it("L: single miss facts include recovery policy and blocker-first guardrails", () => {
    const missBody = "I did not hit my goal yesterday";
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "One hour distribution per day",
      userMessageRaw: missBody,
      coalescedInboundText: missBody,
      suppressedMessageSids: ["SM_miss"],
      transcriptLines: [`User: ${missBody}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "How did distribution go yesterday?",
        latestOpenQuestion: null,
        expectedReplySemantics: "yes_no",
        proofSignal: false,
        missSignal: true,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: "user_partial",
        mode: "use_deterministic",
      },
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      eventsNewestFirst: [],
      goalAdjustmentSignal: {
        move: "keep",
        confidence: "low",
        mentionAllowed: false,
        internalHint: null,
        requiresUserConfirmation: false,
        compatibleFlow: "none",
        doNotRepeatKey: null,
      },
    });

    expect(facts.miss_adjustment_policy?.adjustment_proposal_allowed_by_evidence).toBe(false);
    expect(facts.miss_adjustment_policy?.single_miss_recovery_required).toBe(true);
    expect(facts.v2_accountability.adjustment_proposal_allowed_by_evidence).toBe(false);
    expect(facts.v2_accountability.single_miss_recovery_required).toBe(true);
    expect(facts.constraints.required_meaning_summary).toMatch(/what got in the way/i);

    const { packet } = buildRelationshipPacketForOpenAI({ lane: "inbound", sourceFacts: facts });
    expect(packet.current_turn.data.single_miss_recovery_required).toBe(true);
    expect(packet.current_turn.data.adjustment_proposal_allowed_by_evidence).toBe(false);
    expect(packet.current_turn.data.goal_adjustment_mention_allowed).toBe(false);
  });

  it("M: normal inbound single miss uses Strategy Card instead of duplicate guardrails", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    createMock.mockReset();
    const missBody = "I did not hit my goal yesterday";
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "One hour distribution per day",
      userMessageRaw: missBody,
      coalescedInboundText: missBody,
      suppressedMessageSids: ["SM_miss2"],
      transcriptLines: [`User: ${missBody}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "How did distribution go?",
        latestOpenQuestion: null,
        expectedReplySemantics: "yes_no",
        proofSignal: false,
        missSignal: true,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_partial" },
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      eventsNewestFirst: [],
    });

    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "What got in the way yesterday?",
              split_messages_handled: true,
            }),
          },
        },
      ],
    });

    const r = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_fixture"],
    });

    expect(isInboundNormalStrategyCardEligible(facts)).toBe(true);
    const systemPrompt = createMock.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    const userPrompt = createMock.mock.calls[0]?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(systemPrompt).toMatch(/STRATEGY_CARD_V1.*primary coaching move/i);
    expect(systemPrompt).not.toMatch(/SINGLE_MISS_RECOVERY/i);
    expect(userPrompt).toContain("STRATEGY_CARD_V1");
    expect(userPrompt).toMatch(/ask_blocker|recover_today/);
    expect(userPrompt).not.toMatch(/propose_adjustment/);
    expect(r.metadata.strategy_card_version).toBe("1.0");
    expect(r.metadata.strategy_card_route_kind).toBe("normal_inbound_reply");
    expect(["ask_blocker", "recover_today"]).toContain(r.metadata.strategy_card_move_type);
  });
});

describe("Phase 4.1 Strategy Card v1 inbound normal wiring", () => {
  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockReset();
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it.",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
  });

  it("normal inbound writer prompt includes strategy_card_v1 as primary move", async () => {
    await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    const systemMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(systemMsg).toMatch(/primary coaching move/i);
    expect(systemMsg).toMatch(/RELATIONSHIP_SNAPSHOT_V2/i);
    expect(systemMsg).toMatch(/final guard still validates/i);
    expect(userMsg).toContain("STRATEGY_CARD_V1");
    expect(userMsg).toContain('"route_kind":"normal_inbound_reply"');
  });

  it("transactional blocker_capture_ack does not receive Strategy Card", async () => {
    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        route_purpose: "blocker_capture_ack",
        blocker_facts: {
          blocker_text: "traffic jam",
          blocker_category: null,
          following_event_type: "user_no",
          repeated_blocker_signal: false,
          blocker_pending_age_minutes_remaining: 30,
          suggested_next_move: "acknowledge_blocker_capture",
          legacy_blocker_ack_preview: "",
        },
      }),
      telemetry_fact_sources: [],
    });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).not.toContain("STRATEGY_CARD_V1");
    expect(isInboundNormalStrategyCardEligible(baseFacts({ route_purpose: "blocker_capture_ack" }))).toBe(
      false
    );
  });

  it("plan ack fixture card tells protect plan / close loop", async () => {
    const facts = baseFacts({
      thread: {
        ...baseFacts().thread,
        coalesced_inbound_text: "yes sounds good",
        current_inbound_is_short_acknowledgement: true,
      },
      turn_understanding: {
        reconciled_relationship_meaning: "direct_answer",
        reconciled_response_intent: "reinforce_plan_without_proof",
        reconciled_persistence_decision: "no_outcome_write",
        reconciled_do_not_repeat_asks: [],
        last_ask_satisfied: "no",
        satisfaction_kind: null,
        stale_ask_risk: false,
        confidence: 0.85,
        disagreement_flags: [],
        interpreter_failed_reason: null,
        stale_ask_avoided: false,
        persistence_note: "plan ack",
        proposal: null,
      },
    });
    await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toMatch(/protect_existing_plan|close_loop/);
    expect(userMsg).not.toMatch(/ask_blocker/);
  });

  it("proof forbidden fixture card forbids proof and Victory Room claims", async () => {
    await produceInboundV3RelationshipSms({
      facts: baseFacts({
        v2_accountability: {
          ...baseFacts().v2_accountability,
          proof_signal: false,
        },
      }),
      telemetry_fact_sources: [],
    });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toMatch(/"proof":false/);
    expect(userMsg).toMatch(/"victory_room":false/);
  });

  it("active pending fixture forbids claiming resolved in must_not_do", async () => {
    const commitment = {
      ...baseCommitment(),
      adaptive_proposal_text: "Try a smaller rep?",
      adaptive_proposal_created_at: "2026-06-01T00:00:00.000Z",
      adaptive_proposal_expires_at: "2026-06-15T00:00:00.000Z",
    };
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment,
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "done",
      coalescedInboundText: "done",
      suppressedMessageSids: ["SM123"],
      transcriptLines: ["Coach: How did it go?", "User: done"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "How did it go?",
        latestOpenQuestion: "How did it go?",
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
    });
    await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toMatch(/must_not_do/);
    expect(userMsg).toMatch(/pending|resolved|applied/i);
  });

  it("SACA-only plan ack writer card is protect/close not blocker or completion", async () => {
    const planQ =
      "How does two hours deep work before noon this week feel? Let me know if that works or if you'd like to adjust!";
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-08T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "Good",
      coalescedInboundText: "Good",
      suppressedMessageSids: ["SM_good"],
      transcriptLines: [`Coach: ${planQ}`, "User: Good"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: planQ,
        latestOpenQuestion: planQ,
        expectedReplySemantics: "proposal_yes_no",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes", should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: planQ,
        open_question_pending: true,
        last_outbound_full_body: planQ,
        last_substantive_coach_message: planQ,
      }),
    });

    const r = await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    expect(r.metadata.strategy_card_move_type).toMatch(/protect_existing_plan|close_loop/);
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toMatch(/protect_existing_plan|close_loop/);
    expect(userMsg).not.toMatch(/"type":"ask_blocker"/);
    expect(userMsg).not.toMatch(/"type":"ack_completion"/);
  });

  it("prompt conflict invariant: Strategy Card primary, legacy hints demoted", async () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: "no",
      coalescedInboundText: "no",
      suppressedMessageSids: ["SM_miss_conflict"],
      transcriptLines: ["Coach: How did it go?", "User: no"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "How did it go?",
        latestOpenQuestion: "How did it go?",
        expectedReplySemantics: "yes_no",
        proofSignal: false,
        missSignal: true,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_no" },
      deterministicEventType: "user_no",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
    });
    facts.suggested_coaching_move = "propose_adjustment";
    facts.coaching_move_source = "deterministic";

    const r = await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const systemMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;

    expect(systemMsg).toMatch(/primary coaching move/i);
    expect(systemMsg).toMatch(/do not invent a different move/i);
    expect(systemMsg).not.toMatch(/SINGLE_MISS_RECOVERY/i);
    expect(systemMsg).not.toMatch(/TURN_UNDERSTANDING \(structured_recent_truth/);
    expect(userMsg).toContain("STRATEGY_CARD_V1");
    expect(userMsg).toMatch(/"type":"ask_blocker"|"type":"recover_today"/);
    expect(userMsg).not.toMatch(/"type":"propose_adjustment"/);
    expect(userMsg).not.toMatch(/"suggested_coaching_move":/);
    expect(r.metadata.strategy_card_packet_writer_hints_stripped).toBe(true);
    expect(r.metadata.strategy_card_legacy_suggested_coaching_move).toBeTruthy();
    expect(userMsg).toContain('"legacy_hint_replaced":true');
    expect(["ask_blocker", "recover_today"]).toContain(r.metadata.strategy_card_move_type);

    const obs = relationshipObservabilityFromLaneMetadata(r.metadata);
    expect(obs.strategy_card_version).toBe("1.0");
    expect(obs.strategy_card_move_type).toBe(r.metadata.strategy_card_move_type);
    expect(JSON.stringify(obs)).not.toMatch(/Nice — what made/i);
  });
});

describe("Phase 4.3 Strategy Card v1 open_question_answer wiring", () => {
  const openQuestion =
    "Still on for a strength session after Brooke's workout?";

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockReset();
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Got it.",
              no_send_reason: null,
              turn_purpose: "answer_open_question",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
  });

  function openQuestionFacts() {
    return {
      latest_open_question: openQuestion,
      expected_reply_semantics: "open_reflection",
      resolution_subkind: "open_reflection",
      extracted_answer: "After Brooke's workout",
      answer_kind: "open_reflection",
      old_open_question_reply_preview: "LEGACY_PREVIEW",
      deterministic_fallback_used: false,
      deterministic_fallback_reason: null,
      legacy_open_question_reply_source: "deterministic_fallback" as const,
      latest_outbound_preview: openQuestion,
    };
  }

  function openQuestionBaseFacts() {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Brooke",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Strength session after Brooke's workout",
      userMessageRaw: "After Brooke's workout",
      coalescedInboundText: "After Brooke's workout",
      suppressedMessageSids: ["SM_oq"],
      transcriptLines: [`Coach: ${openQuestion}`, "User: After Brooke's workout"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: openQuestion,
        latestOpenQuestion: openQuestion,
        expectedReplySemantics: "open_reflection",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: null, should_write_outcome_event: false },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "open_question_answer",
      branchMigratedToLane: true,
      branchName: "open_question_answer",
      openQuestionFacts: openQuestionFacts(),
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: openQuestion,
        latest_answer_after_open_question: "After Brooke's workout",
        open_question_pending: false,
        open_question_source: "projection",
        last_outbound_full_body: openQuestion,
      }),
    });
  }

  it("open_question_answer writer prompt includes STRATEGY_CARD_V1 as primary move", async () => {
    const facts = openQuestionBaseFacts();
    expect(isOpenQuestionAnswerStrategyCardEligible(facts)).toBe(true);
    await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const systemMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(systemMsg).toMatch(/primary coaching move/i);
    expect(systemMsg).toMatch(/final guard still validates/i);
    expect(systemMsg).not.toMatch(/TURN_UNDERSTANDING \(structured_recent_truth/);
    expect(systemMsg).not.toMatch(/ROUTE \(open_question_answer\)/);
    expect(userMsg).toContain("STRATEGY_CARD_V1");
    expect(userMsg).toContain('"route_kind":"open_question_answer"');
    expect(userMsg).toMatch(/"type":"close_loop"|"type":"clarify"|"type":"protect_existing_plan"/);
  });

  it("normal inbound still receives normal route_kind card unchanged", async () => {
    await produceInboundV3RelationshipSms({
      facts: baseFacts(),
      telemetry_fact_sources: [],
    });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    expect(userMsg).toContain('"route_kind":"normal_inbound_reply"');
    expect(isInboundNormalStrategyCardEligible(baseFacts())).toBe(true);
  });
});

describe("Phase 4.4a Strategy Card v1 arc clarify wiring", () => {
  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockReset();
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Quick read — did you mean yes to the bar, or something else?",
              no_send_reason: null,
              turn_purpose: "arc_clarify",
              voice_confidence: 0.75,
              used_facts: ["arc_clarification_facts"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
  });

  function arcBaseFacts(): InboundV3RelationshipFacts {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours of deep work before noon",
      userMessageRaw: "k",
      coalescedInboundText: "k",
      suppressedMessageSids: ["SM_arc"],
      transcriptLines: ["Coach: Did you hit two hours?", "User: k"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Did you hit two hours?",
        latestOpenQuestion: "Did you hit two hours?",
        expectedReplySemantics: "completion_check",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: "user_yes",
        should_write_outcome_event: true,
      },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: true, clarification_required: true },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "arc_clarify_ambiguous_short",
      branchMigratedToLane: true,
      branchName: "arc_ambiguous_short_clarify",
      arcClarificationFacts: {
        ambiguous_short_reply: true,
        tentative_outcome: "user_yes",
        clarification_reason: "ambiguous_short_reply",
        context_age: {
          accountability_prompt_age_minutes: 180,
          accountability_prompt_sent_at: "2026-06-04T13:00:00.000Z",
          latest_outcome_at: null,
        },
        latest_question: "Did you hit two hours?",
        legacy_clarification_text_preview: "LEGACY_ARC_CLARIFICATION_TEMPLATE_STUB",
      },
    });
  }

  it("arc clarify writer prompt includes STRATEGY_CARD_V1 as primary move", async () => {
    const facts = arcBaseFacts();
    expect(isArcClarifyStrategyCardEligible(facts)).toBe(true);
    await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    const systemPrompt = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    expect(systemPrompt).toMatch(/primary coaching move/i);
    expect(systemPrompt).not.toMatch(/ROUTE \(arc_clarify_ambiguous_short\)/);
    expect(userMsg).toContain("STRATEGY_CARD_V1");
    expect(userMsg).toContain('"route_kind":"arc_clarify_ambiguous_short"');
    expect(userMsg).toContain('"type":"clarify"');
  });
});

describe("Phase 4.5 Strategy Card v1 central pivot wiring", () => {
  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
    createMock.mockReset();
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "That sounds rough — hope things settle. We'll pick up the two-hour block when you're ready.",
              no_send_reason: null,
              turn_purpose: "pivot_human",
              voice_confidence: 0.75,
              used_facts: ["central_brain_pivot_facts"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
  });

  function pivotBaseFacts(): InboundV3RelationshipFacts {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-06-07T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours of deep work before noon",
      userMessageRaw: "Hey — rough morning",
      coalescedInboundText: "Hey — rough morning",
      suppressedMessageSids: ["SM_pivot"],
      transcriptLines: ["Coach: Did you hit two hours?", "User: Hey — rough morning"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Did you hit two hours?",
        latestOpenQuestion: "Did you hit two hours?",
        expectedReplySemantics: "completion_check",
        proofSignal: false,
        missSignal: false,
        blockerSignal: false,
        todayCompleted: false,
      },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: "user_yes",
        should_write_outcome_event: false,
      },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "central_brain_pivot",
      branchMigratedToLane: true,
      branchName: "central_brain_outcome_blocking_pivot",
      centralBrainPivotFacts: {
        blocked_outcome_scoring: true,
        central_turn_purpose: "human_conversation",
        confidence: 0.9,
        reason: "central_brain_human_or_meta",
        suggested_move: "close_loop_no_new_action",
        legacy_tether_text_preview: "LEGACY_TETHER_PREVIEW_STUB",
      },
    });
  }

  it("central pivot writer prompt includes STRATEGY_CARD_V1 as primary move", async () => {
    const facts = pivotBaseFacts();
    expect(isCentralPivotStrategyCardEligible(facts)).toBe(true);
    await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    const userMsg = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "user"
    )?.content as string;
    const systemPrompt = createMock.mock.calls.at(-1)?.[0]?.messages?.find(
      (m: { role: string }) => m.role === "system"
    )?.content as string;
    expect(systemPrompt).toMatch(/primary coaching move/i);
    expect(systemPrompt).not.toMatch(/ROUTE \(central_brain_pivot\)/);
    expect(userMsg).toContain("STRATEGY_CARD_V1");
    expect(userMsg).toContain('"route_kind":"central_brain_pivot"');
    expect(isInboundNormalStrategyCardEligible(facts)).toBe(false);
    expect(isOpenQuestionAnswerStrategyCardEligible(facts)).toBe(false);
    expect(isArcClarifyStrategyCardEligible(facts)).toBe(false);
  });
});

describe("inbound resolved truth dominance", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  afterEach(() => {
    process.env = { ...env };
    vi.clearAllMocks();
  });

  it("completion I did it — acknowledge_completion, zero questions, anti-plan guidance", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_rt",
      preferredName: "Alex",
      timezone: "America/New_York",
      localTimeIso: "2026-06-18T14:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Daily workout",
      userMessageRaw: "I did it",
      coalescedInboundText: "I did it",
      suppressedMessageSids: [],
      transcriptLines: [
        "Coach: What tasks will you outline for tomorrow?",
        "User: I did it",
      ],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "What tasks will you outline for tomorrow?",
        latestOpenQuestion: "What tasks will you outline for tomorrow?",
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes" },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
    const rt = facts.inbound_resolved_truth!;
    expect(rt.required_reply_move).toBe("acknowledge_completion");
    expect(rt.max_questions_override).toBe(0);
    expect(rt.must_not_do.some((m) => /plan/i.test(m))).toBe(true);
    expect(rt.must_not_do.some((m) => /already happened/i.test(m))).toBe(true);
    expect(facts.constraints.required_meaning_summary).toMatch(/Latest inbound resolved truth wins/i);
    expect(buildInboundResolvedTruthPromptGuidance()).toMatch(/LATEST RESOLVED INBOUND TRUTH WINS/i);
  });

  it("future plan Will do more cardio later — protect_future_plan, no user_yes", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_rt",
      preferredName: "Alex",
      timezone: "America/New_York",
      localTimeIso: "2026-06-18T14:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Cardio daily",
      userMessageRaw: "Will do more cardio later",
      coalescedInboundText: "Will do more cardio later",
      suppressedMessageSids: [],
      transcriptLines: ["Coach: Did you get your cardio in?", "User: Will do more cardio later"],
      northStarPacket: { source: "sms_inbound_coach", latestOutboundBody: "Did you get your cardio in?" },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: null,
        should_write_outcome_event: false,
        mode: "clarify",
      },
      deterministicEventType: "other",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
    expect(facts.inbound_meaning.relationship_meaning).toBe("plan_made");
    expect(facts.inbound_meaning.persistence_decision).toBe("no_outcome_write");
    const rt = facts.inbound_resolved_truth!;
    expect(rt.required_reply_move).toBe("protect_future_plan");
    expect(rt.max_questions_override).toBe(0);
    expect(rt.plan_detected).toBe(true);
    expect(rt.must_not_do.some((m) => /already happened/i.test(m))).toBe(true);
  });

  it("answered evidence — close_loop_on_answered_ask, zero questions", () => {
    const evidence =
      "They seem to be working well with each other throughout the shift and communicating better.";
    const priorAsk = "What evidence do you see of improved team communication?";
    const tu = reconcileTurnUnderstanding({
      proposal: {
        user_turn_summary: "User gave team interaction evidence.",
        relationship_meaning: "answer_to_prior_question",
        temporal_scope: "today",
        last_ask_satisfied: "yes",
        satisfaction_kind: "evidence_provided",
        response_intent: "close_loop_no_new_action",
        do_not_repeat_asks: [priorAsk],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "no_outcome_write",
        confidence: 0.9,
        uncertainty_flags: [],
        evidence_quotes: [evidence.slice(0, 40)],
        persistence_note: "answered",
      },
      deterministicMeaning: buildInboundMeaningFacts({
        rawInbound: evidence,
        classifierEventType: "other",
        latestOpenQuestion: priorAsk,
        openQuestionPending: true,
      }),
      latestCoachQuestion: priorAsk,
    });
    const rt = deriveInboundResolvedTruth({
      latestUserText: evidence,
      inboundMeaning: buildInboundMeaningFacts({
        rawInbound: evidence,
        classifierEventType: "other",
        latestOpenQuestion: priorAsk,
        openQuestionPending: true,
      }),
      finalEventType: null,
      turnUnderstanding: tu,
      thread: {
        short_ack_should_not_reask_question: false,
        memory_correction_should_use_prior_user_answer: false,
        current_inbound_is_short_acknowledgement: false,
      },
    });
    expect(rt.required_reply_move).toBe("close_loop_on_answered_ask");
    expect(rt.max_questions_override).toBe(0);
    expect(rt.satisfied_recent_ask).toBe(true);
    expect(rt.must_not_do.some((m) => /evidence/i.test(m))).toBe(true);
  });

  it("unclear inbound — no max_questions_override zero", () => {
    const rt = deriveInboundResolvedTruth({
      latestUserText: "Hmm not sure",
      inboundMeaning: buildInboundMeaningFacts({
        rawInbound: "Hmm not sure",
        classifierEventType: "other",
      }),
      finalEventType: null,
      thread: {
        short_ack_should_not_reask_question: false,
        memory_correction_should_use_prior_user_answer: false,
        current_inbound_is_short_acknowledgement: false,
      },
    });
    expect(rt.required_reply_move).toBe("clarify_once");
    expect(rt.max_questions_override).toBeUndefined();
  });

  it("reflective team-unity share — acknowledge_reflection with zero questions", () => {
    const reflective =
      "I spent time today encouraging others on the team and building unity. It reminded me why leadership matters to me.";
    const inboundMeaning = buildInboundMeaningFacts({
      rawInbound: reflective,
      classifierEventType: "other",
    });
    expect(inboundMeaning.relationship_meaning).toBe("reflective_share");
    expect(inboundMeaning.sms_response_intent).toBe("acknowledge_reflection");
    const rt = deriveInboundResolvedTruth({
      latestUserText: reflective,
      inboundMeaning,
      finalEventType: null,
      thread: {
        short_ack_should_not_reask_question: false,
        memory_correction_should_use_prior_user_answer: false,
        current_inbound_is_short_acknowledgement: false,
      },
    });
    expect(rt.required_reply_move).toBe("acknowledge_reflection");
    expect(rt.max_questions_override).toBe(0);
    expect(rt.must_not_do.some((m) => /Did you do it/i.test(m))).toBe(true);
    expect(detectInboundResolvedTruthZeroQuestionViolation("Did you do it?", rt).violation).toBe(
      true
    );
  });

  it("true miss — acknowledge_miss_without_shame preserved", () => {
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_rt",
      preferredName: "Alex",
      timezone: "America/New_York",
      localTimeIso: "2026-06-18T14:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Daily workout",
      userMessageRaw: "I missed it today",
      coalescedInboundText: "I missed it today",
      suppressedMessageSids: [],
      transcriptLines: ["Coach: How did it go?", "User: I missed it today"],
      northStarPacket: { source: "sms_inbound_coach", latestOutboundBody: "How did it go?" },
      gatedDecision: {
        ...baseGatedDecision(),
        final_event_type: "user_no",
        should_write_outcome_event: true,
      },
      deterministicEventType: "user_no",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
    expect(facts.inbound_resolved_truth?.required_reply_move).toBe("acknowledge_miss_without_shame");
    expect(facts.inbound_resolved_truth?.resolved_outcome).toBe("missed");
    expect(facts.inbound_resolved_truth?.max_questions_override).toBeUndefined();
  });

  it("Strategy Card keeps TU guardrails and applies max_questions 0 for completion", async () => {
    createMock.mockClear();
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Good work getting it done today.",
              no_send_reason: null,
              turn_purpose: "ack_completion",
              voice_confidence: 0.9,
              used_facts: ["inbound_resolved_truth"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_rt",
      preferredName: "Alex",
      timezone: "America/New_York",
      localTimeIso: "2026-06-18T14:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Daily workout",
      userMessageRaw: "I did it",
      coalescedInboundText: "I did it",
      suppressedMessageSids: [],
      transcriptLines: ["Coach: Plan for tomorrow?", "User: I did it"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Plan for tomorrow?",
        latestOpenQuestion: "Plan for tomorrow?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
    expect(isInboundNormalStrategyCardEligible(facts)).toBe(true);
    const ctx = buildStrategyCardContextFromSnapshot({
      facts,
      snapshot: {
        proof_and_praise_permission: {
          data: {
            can_claim_proof: false,
            can_reference_victory_room: false,
            can_claim_completion: true,
            can_claim_miss: true,
            can_claim_partial: true,
            can_praise_consistency: true,
          },
        },
        open_loops_and_do_not_repeat: {
          data: { satisfied_asks: [], do_not_repeat_asks: [], do_not_repeat_phrases: [] },
        },
        active_pending_state: { items: [], source: "none" },
      },
    });
    const card = buildInboundNormalStrategyCardV1({ ctx });
    expect(card.writer_constraints.max_questions).toBe(0);
    expect(card.move.type).toBe("ack_completion");
    const lane = await produceInboundV3RelationshipSms({ facts, telemetry_fact_sources: [] });
    expect(createMock).toHaveBeenCalled();
    expect(lane.metadata.inbound_resolved_truth_emitted).toBe(true);
    expect(lane.metadata.inbound_required_reply_move).toBe("acknowledge_completion");
    const systemPrompts = createMock.mock.calls
      .map(
        (call) =>
          call[0]?.messages?.find((m: { role: string }) => m.role === "system")?.content as
            | string
            | undefined
      )
      .filter(Boolean);
    expect(systemPrompts.some((p) => /LATEST RESOLVED INBOUND TRUTH WINS/i.test(p!))).toBe(true);
    expect(systemPrompts.some((p) => /TURN_UNDERSTANDING/i.test(p!))).toBe(true);
    expect(systemPrompts.some((p) => /last_ask_satisfied/i.test(p!))).toBe(true);
  });
});

describe("inbound resolved truth zero-question guard", () => {
  it("blocks ask-shaped body when max_questions_override is 0 for acknowledge_completion", () => {
    const rt = {
      latest_user_text: "I did it",
      resolved_outcome: "completed" as const,
      temporal_scope: "today" as const,
      plan_detected: false,
      blocker_detected: false,
      answered_recent_ask: false,
      satisfied_recent_ask: false,
      persistence_decision: "write_user_yes_today",
      required_reply_move: "acknowledge_completion" as const,
      max_questions_override: 0 as const,
      must_not_do: ["Do not ask whether it already happened."],
    };
    const bad = detectInboundResolvedTruthZeroQuestionViolation(
      "Nice work today. Did you hit your goal?",
      rt
    );
    expect(bad.violation).toBe(true);
    const ok = detectInboundResolvedTruthZeroQuestionViolation(
      "Nice work getting that done today.",
      rt
    );
    expect(ok.violation).toBe(false);
  });

  it("prompt guidance forbids proof re-ask and tomorrow planning on completion", () => {
    const guidance = buildInboundResolvedTruthPromptGuidance();
    expect(guidance).toMatch(/acknowledge_completion/i);
    expect(guidance).toMatch(/never ask whether it already happened/i);
    expect(guidance).toMatch(/close_loop_on_answered_ask/i);
    expect(guidance).toMatch(/protect_future_plan/i);
    expect(guidance).toMatch(/goal_change_bridge/i);
  });
});

describe("goal-change Turn Understanding facts wiring", () => {
  it("buildInboundV3RelationshipFacts wires goal_change bridge for amend/restate", () => {
    const body = "Yes we need to amend or re-state old goals";
    const det = buildInboundMeaningFacts({
      rawInbound: body,
      classifierEventType: "user_yes",
      classifierNormalizedHint: null,
    });
    const tu = reconcileTurnUnderstanding({
      proposal: {
        version: OPENAI_RELATIONSHIP_TURN_UNDERSTANDING_VERSION,
        user_turn_summary: "User wants to amend or re-state old goals.",
        evidence_quotes: ["amend or re-state old goals"],
        relationship_meaning: "goal_adjustment_request",
        answered_last_coach_ask: "yes",
        last_ask_satisfied: "yes",
        satisfaction_kind: "answered_no",
        do_not_repeat_asks: ["what specific changes or adjustments are you considering"],
        stale_ask_risk: true,
        commitment_outcome_recommendation: "no_outcome_write",
        persistence_safety: "do_not_write_but_acknowledge",
        response_intent: "clarify_goal_change",
        temporal_scope: "today",
        reported_for_day_key: null,
        confidence: 0.84,
        uncertainty_flags: [],
        route_priority_recommendation: "commitment_change",
        safety_or_support_flags: [],
        goal_change_intent: {
          detected: true,
          adjustment_type: "amend",
          source: "user_requested",
          requires_confirmation: true,
          proposed_new_goal_text: null,
          evidence_quote: "amend or re-state old goals",
          confidence: "high",
        },
      },
      deterministicMeaning: det,
      latestCoachQuestion: "What specific changes or adjustments are you considering?",
    });

    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "Alex",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Two hours deep work before noon",
      userMessageRaw: body,
      coalescedInboundText: body,
      suppressedMessageSids: ["SM_GOAL_CHANGE"],
      transcriptLines: [
        "Coach: What specific changes or adjustments are you considering?",
        `User: ${body}`,
      ],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "What specific changes or adjustments are you considering?",
        latestOpenQuestion: "What specific changes or adjustments are you considering?",
        expectedReplySemantics: "proposal_yes_no",
        latestOutboundWasDailyCheck: false,
        missSignal: false,
        blockerSignal: false,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes" },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false, suggested_move: null, confidence: null },
      centralBrain: { enabled: false, suggested_move: null },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        latest_open_question: "What specific changes or adjustments are you considering?",
        open_question_pending: true,
      }),
      turnUnderstandingReconciled: tu,
    });

    expect(facts.goal_change_facts?.goal_change_intent_detected).toBe(true);
    expect(facts.route_purpose).toBe("commitment_change_context");
    expect(facts.suggested_coaching_move).toBe(
      "respond_commitment_change_context_without_pending_resolution"
    );
    expect(facts.inbound_resolved_truth?.required_reply_move).toBe("goal_change_bridge");
    expect(facts.inbound_resolved_truth?.max_questions_override).toBe(0);
    expect(facts.inbound_meaning.persistence_decision).toBe("no_outcome_write");
    expect(facts.constraints.forbidden_substrings?.some((s) => /specific changes/i.test(s))).toBe(
      true
    );
  });

  it("deriveInboundResolvedTruth uses goal_change_bridge for authoritative goal-change", () => {
    const body = "Yes we need to amend or re-state old goals";
    const inboundMeaning = buildInboundMeaningFacts({
      rawInbound: body,
      classifierEventType: "user_yes",
      classifierNormalizedHint: null,
    });
    const rt = deriveInboundResolvedTruth({
      latestUserText: body,
      inboundMeaning,
      finalEventType: null,
      turnUnderstanding: {
        proposal: null,
        reconciled_relationship_meaning: "goal_adjustment_request",
        reconciled_response_intent: "clarify_goal_change",
        reconciled_persistence_decision: "no_outcome_write",
        reconciled_do_not_repeat_asks: ["what specific changes"],
        last_ask_satisfied: "yes",
        satisfaction_kind: "unclear",
        stale_ask_risk: true,
        confidence: 0.8,
        disagreement_flags: [],
        interpreter_failed_reason: null,
        stale_ask_avoided: true,
        persistence_note: "test",
        reconciled_goal_change_intent: {
          authoritative: true,
          detected: true,
          adjustment_type: "amend",
          source: "user_requested",
          requires_confirmation: true,
          proposed_new_goal_text: null,
          evidence_quote: "amend or re-state old goals",
          confidence: "high",
          goal_change_not_outcome_write: true,
          goal_change_no_state_mutation_without_confirmation: true,
        },
      },
      thread: {
        short_ack_should_not_reask_question: false,
        memory_correction_should_use_prior_user_answer: false,
        current_inbound_is_short_acknowledgement: false,
      },
    });
    expect(rt.required_reply_move).toBe("goal_change_bridge");
    expect(rt.max_questions_override).toBe(0);
    expect(rt.must_not_do.some((m) => /user_yes/i.test(m))).toBe(true);
  });
});

describe("acknowledge_completion zero-question recovery after proof persist", () => {
  const BROOKE_STEPS = "I got my 10,000 steps today";

  function stepsCommitment(): ActiveV2CommitmentRow {
    return {
      ...baseCommitment(),
      behavior_statement: "Walk 10,000 steps every day",
      title: "10,000 steps",
    };
  }

  function brookeStepsFacts() {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_brooke",
      preferredName: "Brooke",
      timezone: "America/New_York",
      localTimeIso: "2026-06-22T20:06:00.000Z",
      commitment: stepsCommitment(),
      effectiveAsk: "Did you get your 10,000 steps today?",
      userMessageRaw: BROOKE_STEPS,
      coalescedInboundText: BROOKE_STEPS,
      suppressedMessageSids: ["SM_brooke"],
      transcriptLines: ["Coach: Did you get your steps today?", `User: ${BROOKE_STEPS}`],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Did you get your steps today?",
        latestOpenQuestion: "Did you get your steps today?",
        proofSignal: true,
        todayCompleted: true,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes" },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
  }

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  it("repair path sends statement-only ack when writer adds ask after factual completion line", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "10,000 steps logged for today. How did it feel?",
              no_send_reason: null,
              turn_purpose: "acknowledge_completion",
              voice_confidence: 0.85,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = brookeStepsFacts();
    expect(facts.inbound_resolved_truth?.required_reply_move).toBe("acknowledge_completion");
    expect(facts.inbound_resolved_truth?.max_questions_override).toBe(0);

    const lane = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_brooke_steps_repair"],
      proof_persisted_before_writer: true,
      proof_persisted_event_type: "user_yes",
    });
    expect(lane.shouldSend).toBe(true);
    expect(lane.body).not.toMatch(/\?/);
    expect(lane.body).toMatch(/10,000 steps/i);
    expect(lane.body).not.toMatch(/how did it feel/i);
    expect(lane.metadata.zero_question_repair_attempted).toBe(true);
    expect(lane.metadata.final_reply_source).toBe("zero_question_repair");
    expect(lane.metadata.zero_question_completion_fallback_used).toBe(false);
  });

  it("uses fallback when repair cannot salvage writer body", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "How did it feel getting those steps in?",
              no_send_reason: null,
              turn_purpose: "acknowledge_completion",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const lane = await produceInboundV3RelationshipSms({
      facts: brookeStepsFacts(),
      telemetry_fact_sources: ["test_fallback"],
      proof_persisted_before_writer: true,
      proof_persisted_event_type: "user_yes",
    });
    expect(lane.shouldSend).toBe(true);
    expect(lane.body).toBe("That counts — 10,000 steps today.");
    expect(lane.metadata.zero_question_completion_fallback_used).toBe(true);
    expect(lane.metadata.final_reply_source).toBe("zero_question_completion_fallback");
  });

  it("still no-sends M2B-5 already-told-you without proof persist context", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "What story will you dictate today?",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const rbTranscript = [
      "Coach: What specific stories are you considering?",
      "User: Sunday School, farm, songs Mother sang",
      "Coach: Let's aim to dictate that story tomorrow.",
      "User: I already told you",
    ];
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "R.B.",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Dictate stories daily",
      userMessageRaw: "I already told you",
      coalescedInboundText: "I already told you",
      suppressedMessageSids: [],
      transcriptLines: rbTranscript,
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "What specific stories are you considering?",
        latestOpenQuestion: "What specific stories are you considering?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      relationshipMemoryPacket: minimalRelationshipMemoryPacket({
        recent_exact_thread_text: rbTranscript.join("\n"),
        last_outbound_full_body: "What specific stories are you considering?",
        last_inbound_full_body: "I already told you",
        latest_open_question: "What specific stories are you considering?",
        open_question_pending: false,
      }),
    });
    const lane = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_m2b5"],
    });
    expect(lane.shouldSend).toBe(false);
    expect(lane.metadata.zero_question_completion_fallback_used).not.toBe(true);
    expect(lane.metadata.final_reply_source).not.toBe("zero_question_completion_fallback");
    expect(lane.metadata.proof_persisted_before_zero_question_fallback).not.toBe(true);
  });

  it("does not use zero-question fallback without proof_persisted_before_writer", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Nice work. How did it feel?",
              no_send_reason: null,
              turn_purpose: "acknowledge_completion",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const lane = await produceInboundV3RelationshipSms({
      facts: brookeStepsFacts(),
      telemetry_fact_sources: ["test_no_proof"],
      proof_persisted_before_writer: false,
    });
    expect(lane.metadata.zero_question_completion_fallback_used).not.toBe(true);
    expect(lane.metadata.proof_persisted_before_zero_question_fallback).not.toBe(true);
    expect(lane.metadata.final_reply_source).not.toBe("zero_question_completion_fallback");
    if (lane.shouldSend) {
      expect(lane.body).not.toMatch(/\?/);
    }
  });

  it("does not use fallback for close_loop_on_answered_ask even with proof context", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "What story will you dictate today?",
              no_send_reason: null,
              turn_purpose: "inbound_turn",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_lane",
      preferredName: "R.B.",
      timezone: "America/Chicago",
      localTimeIso: "2026-05-12T09:00:00.000Z",
      commitment: baseCommitment(),
      effectiveAsk: "Dictate stories daily",
      userMessageRaw: "I already told you",
      coalescedInboundText: "I already told you",
      suppressedMessageSids: [],
      transcriptLines: [
        "Coach: What specific stories are you considering?",
        "User: Sunday School, farm, songs Mother sang",
        "User: I already told you",
      ],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOpenQuestion: "What specific stories are you considering?",
      },
      gatedDecision: baseGatedDecision(),
      deterministicEventType: "user_partial",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
    });
    const lane = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_close_loop_no_fallback"],
      proof_persisted_before_writer: true,
      proof_persisted_event_type: "user_yes",
    });
    expect(lane.shouldSend).toBe(false);
    expect(lane.metadata.zero_question_completion_fallback_used).not.toBe(true);
    expect(lane.metadata.final_reply_source).not.toBe("zero_question_completion_fallback");
  });

  it("does not use fallback without proof_persisted_before_writer on off-goal brushing claim", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Nice — teeth brushed. How did that feel?",
              no_send_reason: null,
              turn_purpose: "acknowledge_completion",
              voice_confidence: 0.8,
              used_facts: [],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const brushingCommitment = {
      ...stepsCommitment(),
      behavior_statement: "Brush teeth twice daily",
      title: "Brush teeth",
    };
    const facts = buildInboundV3RelationshipFacts({
      clerkUserId: "user_brush",
      preferredName: "Sam",
      timezone: "America/New_York",
      localTimeIso: "2026-06-22T20:06:00.000Z",
      commitment: brushingCommitment,
      effectiveAsk: "Did you brush your teeth today?",
      userMessageRaw: "I brushed my teeth",
      coalescedInboundText: "I brushed my teeth",
      suppressedMessageSids: [],
      transcriptLines: ["Coach: Did you brush?", "User: I brushed my teeth"],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Did you brush?",
        latestOpenQuestion: "Did you brush?",
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes" },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
    const lane = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_brushing_no_proof"],
      proof_persisted_before_writer: false,
    });
    expect(lane.metadata.zero_question_completion_fallback_used).not.toBe(true);
    expect(lane.metadata.proof_persisted_before_zero_question_fallback).not.toBe(true);
  });
});

describe("Brooke coalesced completion contradiction guard", () => {
  const BROOKE_COALESCED =
    "I got my goal this morning while walking the dogs\nI hit 10000 steps already";

  function brookeCoalescedFacts() {
    return buildInboundV3RelationshipFacts({
      clerkUserId: "user_brooke",
      preferredName: "Brooke",
      timezone: "America/New_York",
      localTimeIso: "2026-06-26T16:00:00.000Z",
      commitment: {
        ...baseCommitment(),
        behavior_statement: "Walk 10,000 steps every day",
        title: "10,000 steps",
      },
      effectiveAsk: "Did you get your 10,000 steps today?",
      userMessageRaw: BROOKE_COALESCED,
      coalescedInboundText: BROOKE_COALESCED,
      suppressedMessageSids: ["SM5df156d868b91beac22a85ef00537e8a"],
      transcriptLines: [
        "Coach: Did you get your steps today?",
        `User: ${BROOKE_COALESCED}`,
      ],
      northStarPacket: {
        source: "sms_inbound_coach",
        latestOutboundBody: "Did you get your steps today?",
        latestOpenQuestion: "Did you get your steps today?",
        proofSignal: true,
        todayCompleted: true,
      },
      gatedDecision: { ...baseGatedDecision(), final_event_type: "user_yes" },
      deterministicEventType: "user_yes",
      doNotRepeatHints: [],
      relationshipProfileSummary: null,
      conversationBrain: { enabled: false },
      centralBrain: { shadow_stored: false },
      arc: { ambiguous_short_reply: false, clarification_required: false },
      phase5a: {
        central_tether_brain_enabled: false,
        arc_clarify_brain_enabled: false,
        inbound_stitched_final_enabled: false,
      },
      forcedFutureStretchIntentActive: false,
      wave11MemoryConfirmationPending: false,
      accountabilityProofHint: null,
      rejectedTimeCandidates: [],
      unavailableWindows: [],
      routePurpose: "normal_inbound_reply",
    });
  }

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  it("repairs contradictory writer body for coalesced Brooke step completion", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              should_send: true,
              body: "Good hitting 10,000 steps this morning while walking the dogs! What do you think kept you from reaching your full goal today?",
              no_send_reason: null,
              turn_purpose: "acknowledge_completion",
              voice_confidence: 0.85,
              used_facts: ["thread"],
              safety_notes: [],
              rejected_times_obeyed: true,
              split_messages_handled: true,
            }),
          },
        },
      ],
    });
    const facts = brookeCoalescedFacts();
    expect(facts.inbound_resolved_truth?.required_reply_move).toBe("acknowledge_completion");
    const lane = await produceInboundV3RelationshipSms({
      facts,
      telemetry_fact_sources: ["test_brooke_coalesced_contradiction"],
      proof_persisted_before_writer: true,
      proof_persisted_event_type: "user_yes",
    });
    expect(lane.shouldSend).toBe(true);
    expect(lane.body).not.toMatch(/kept you from reaching your full goal/i);
    expect(lane.body).not.toMatch(/\?/);
    expect(lane.metadata.explicit_aligned_completion_detected).toBe(true);
    expect(
      lane.metadata.completion_contradiction_guard_applied === true ||
        lane.metadata.zero_question_repair_succeeded === true ||
        lane.metadata.zero_question_completion_fallback_used === true
    ).toBe(true);
  });
});
