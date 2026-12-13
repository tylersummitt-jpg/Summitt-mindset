import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: vi.fn() },
}));
import { authorizedTemporaryChoice, temporaryAdjustmentReadyToApply } from "@/lib/sol-goal-change-temporary-confirm";
import {
  acceptInterpretedGoalAuthority,
  buildGoalPlanFromSemantic,
  decisionFromInterpretedAuthority,
  omitTemporaryGoalChangeBesidePlan,
} from "@/lib/goal-plan-from-semantic";
import { toInboundInterpreterRelationshipPacket } from "@/lib/inbound-sol-brief-interpreter";
import type { InboundRelationshipPacket } from "@/lib/inbound-relationship-packet";
import {
  accomplishmentSurvivesAllocation,
  allocationAllowsSchedule,
  independentScheduleSurvivesAllocation,
  allocationAllowsTemporary,
  applySolGoalChangeSemanticAuthorityLaws,
  buildSolGoalChangeSemanticInput,
  buildSolGoalChangeSemanticInputFromPacket,
  emptySolGoalChangeSemanticResult,
  hasCanonicalGoalChangeMutationAuthority,
  inboundHasMaterialGoalChangeConfirmationQualification,
  parseSolGoalChangeSemanticJson,
  parseSolGoalChangeSemanticResult,
  SOL_GOAL_CHANGE_INTENTS,
  SOL_GOAL_CHANGE_SEMANTIC_VERSION,
  SOL_GOAL_CHANGE_THREAD_BODY_MAX_CHARS,
  SOL_GOAL_CHANGE_THREAD_MAX_MESSAGES,
  SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS,
  SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS,
  type SolGoalChangeAuthoritativePending,
  type SolGoalChangeSemanticResult,
} from "@/lib/sol-goal-change-semantic";
import {
  SOL_GOAL_CHANGE_SEMANTIC_JSON_SCHEMA_NAME,
  SOL_GOAL_CHANGE_SEMANTIC_OPENAI_JSON_SCHEMA_V1,
  SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT,
  buildSolGoalChangeSemanticExactContractPromptAppendix,
} from "@/lib/sol-goal-change-semantic-json-schema";
import {
  SOL_GOAL_CHANGE_SEMANTIC_AUTHORITY_LAW,
  SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT,
  buildSolGoalChangeSemanticInterpreterUserPayload,
} from "@/lib/sol-goal-change-semantic-interpreter";

const ANGELA_CANONICAL = "I will be in bed by 9:30 pm nightly.";
const ANGELA_TURN_1 =
  "You're right. 9:30 isn't going to happen tonight because im out of town visiting family.\nAdditionally I think im so off 9:30 I need to revise to 10:30";
const PENDING_1030: SolGoalChangeAuthoritativePending = {
  actionable: true,
  kind: "commitment_replace",
  sms_state: "awaiting_confirmation",
  candidate_behavior_statement: "10:30",
};

function input(
  overrides: Partial<Parameters<typeof buildSolGoalChangeSemanticInput>[0]> &
    Pick<Parameters<typeof buildSolGoalChangeSemanticInput>[0], "latestInboundText">
) {
  return buildSolGoalChangeSemanticInput({
    canonicalSavedBehaviorStatement: ANGELA_CANONICAL,
    latestInboundText: overrides.latestInboundText,
    ...overrides,
  });
}

function modelJson(
  overrides: Partial<SolGoalChangeSemanticResult["goal_change"]> & {
    concurrent?: Partial<SolGoalChangeSemanticResult["concurrent_meaning"]>;
  }
): SolGoalChangeSemanticResult {
  const { concurrent, ...goal } = overrides;
  return {
    version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
    goal_change: {
      ...emptySolGoalChangeSemanticResult().goal_change,
      ...goal,
    },
    concurrent_meaning: {
      planned_interruption: false,
      accountability_update: false,
      ...concurrent,
    },
    disposition: "conversation",
    operations: [],
    confirms_plan_id: null,
    supersedes_plan_id: null,
    roster_scope: "named",
    answer_target: { kind: "none", plan_id: null, goal_id: null },
  };
}

describe("sol goal change semantic schema", () => {
  it("strict schema matches the typed result contract", () => {
    const schema = SOL_GOAL_CHANGE_SEMANTIC_OPENAI_JSON_SCHEMA_V1;
    expect(SOL_GOAL_CHANGE_SEMANTIC_JSON_SCHEMA_NAME).toBe("sol_goal_change_semantic_v1");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual([
      "version",
      "goal_change",
      "concurrent_meaning",
      "disposition",
      "operations",
      "confirms_plan_id",
      "supersedes_plan_id",
      "roster_scope",
      "answer_target",
    ]);
    expect(schema.properties.goal_change.properties.intent.enum).toEqual([
      ...SOL_GOAL_CHANGE_INTENTS,
    ]);
    expect(schema.properties.goal_change.required).toEqual(
      expect.arrayContaining([
        "confirms_existing_pending",
        "rejects_existing_pending",
        "modifies_existing_pending_candidate",
        "reverts_active_temporary_overlay",
        "candidate_behavior_statement",
        "temporary_duration_kind",
        "temporary_duration_days",
        "temporary_weekday",
        "temporary_end_local_date",
      ])
    );
    expect(schema.properties.goal_change.properties.temporary_duration_kind.enum).toEqual(
      [...SOL_GOAL_CHANGE_TEMPORARY_DURATION_KINDS]
    );
    expect(
      schema.properties.goal_change.properties.temporary_weekday.anyOf[0].enum
    ).toEqual([...SOL_GOAL_CHANGE_TEMPORARY_WEEKDAYS]);
    expect(
      schema.properties.goal_change.properties.temporary_duration_days.anyOf[0].minimum
    ).toBe(1);
    expect(
      schema.properties.goal_change.properties.temporary_duration_days.anyOf[0].maximum
    ).toBe(14);
    expect(schema.properties.goal_change.additionalProperties).toBe(false);
    expect(schema.properties.concurrent_meaning.required).toEqual([
      "planned_interruption",
      "accountability_update",
    ]);
    expect(SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT.type).toBe("json_schema");
    expect(SOL_GOAL_CHANGE_SEMANTIC_RESPONSE_FORMAT.json_schema.strict).toBe(true);
    expect(schema.properties.goal_change.required).toContain("cadence");
  });

  it("prompt appendix forbids SMS body keys", () => {
    const appendix = buildSolGoalChangeSemanticExactContractPromptAppendix();
    expect(appendix).toContain("Do not invent keys like body, sms_body");
    expect(appendix).toContain(`version must be "${SOL_GOAL_CHANGE_SEMANTIC_VERSION}"`);
    expect(appendix).toContain("Never output UTC timestamps");
    expect(appendix).toContain("Never output adaptive_ask_expires_at");
    expect(appendix).not.toContain("adaptive_ask_expires_at:");
    expect(appendix).toContain("goal_change.cadence: daily | non_daily | null");
  });

  it("keeps an omitted cadence absent and accepts an explicit agreement", () => {
    const omitted = parseSolGoalChangeSemanticResult(
      modelJson({ intent: "none" }),
      input({ canonicalSavedBehaviorStatement: ANGELA_CANONICAL, latestInboundText: "Yes" })
    );
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) return;
    expect(omitted.result.goal_change.cadence).toBeUndefined();
    const agreed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "add_coached",
        candidate_behavior_statement: "Lift weights three times a week",
        cadence: "non_daily",
      }),
      input({
        canonicalSavedBehaviorStatement: ANGELA_CANONICAL,
        latestInboundText: "I want to lift weights three times a week.",
      })
    );
    expect(agreed.ok).toBe(true);
    if (!agreed.ok) return;
    expect(agreed.result.goal_change.cadence).toBe("non_daily");
    const invented = parseSolGoalChangeSemanticResult(
      modelJson({ intent: "add_coached", cadence: "weekly" as "daily" }),
      input({
        canonicalSavedBehaviorStatement: ANGELA_CANONICAL,
        latestInboundText: "Three times a week",
      })
    );
    expect(invented.ok).toBe(false);
  });
});

describe("sol goal change semantic prompt laws", () => {
  it("states authority law: conversation cannot manufacture server pending", () => {
    expect(SOL_GOAL_CHANGE_SEMANTIC_AUTHORITY_LAW).toContain(
      "Conversation context can explain what the member means. It cannot manufacture server state."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      SOL_GOAL_CHANGE_SEMANTIC_AUTHORITY_LAW
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Do you want 10:30 to replace 9:30 every night going forward?"
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "confirms_existing_pending = true REQUIRES that supplied pending operation"
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Exact thread alone may never create that authority"
    );
  });

  it("allows dual meaning: interruption plus saved replace", () => {
    const prompt = SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT;
    expect(prompt).toContain("NOT mutually exclusive");
    expect(prompt).toContain("revise the goal to 10:30");
    expect(prompt).toContain("Do not drop a goal instruction because travel is present");
    expect(prompt).toContain("I think I need to revise it to 10:30");
    expect(prompt).toContain("Keep my normal goal, but this week let's do 10:30");
    expect(prompt).toContain("Never output UTC timestamps");
    expect(prompt).toContain("Just tonight, hold me to 10:30.");
    expect(prompt).toContain("Make it harder this week.");
    expect(prompt).toContain("Going forward, make it 10:30");
  });

  it("awaiting_candidate hallway is not a yes/no confirmation question", () => {
    const prompt = SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT;
    expect(prompt).toContain("awaiting_candidate with no candidate");
    expect(prompt).toContain("NOT a yes/no confirmation");
    expect(prompt).toContain("Never mind");
    expect(prompt).toContain("Keep the old goal");
  });

  it("user payload repeats authority flags and does not send a full relationship packet", () => {
    const payload = buildSolGoalChangeSemanticInterpreterUserPayload(
      input({ latestInboundText: ANGELA_TURN_1, plannedInterruptionKnown: true })
    );
    expect(payload).not.toHaveProperty("personal_context");
    expect(payload).not.toHaveProperty("historical_evidence");
    expect(payload.authority).toEqual({
      conversation_cannot_manufacture_server_state: true,
      confirms_existing_pending_requires_authoritative_pending: true,
      reverts_active_temporary_overlay_requires_active_overlay: true,
      prior_coach_confirmation_question_is_not_pending: true,
    });
    expect(payload.authoritative_active_overlay).toBeNull();
    expect(payload.planned_interruption_known).toBe(true);
    expect(payload.latest_inbound_text).toBe(ANGELA_TURN_1);
  });
});

describe("sol goal change semantic cases", () => {
  it("1 Angela Turn 1: travel + revise to 10:30 can be interruption AND saved replace", () => {
    const ctx = input({
      latestInboundText: ANGELA_TURN_1,
      plannedInterruptionKnown: true,
    });
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        requires_confirmation: true,
        member_meaning_summary:
          "Out of town tonight so 9:30 will miss; also wants saved bedtime revised to 10:30.",
        concurrent: { planned_interruption: true, accountability_update: true },
      }),
      ctx
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.concurrent_meaning.planned_interruption).toBe(true);
    expect(parsed.result.goal_change.intent).toBe("saved_replace");
    expect(parsed.result.goal_change.candidate_behavior_statement).toContain("10:30");
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("2 I need to revise my goal to 10:30 → saved replace", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        requires_confirmation: true,
        member_meaning_summary: "Wants saved goal revised to 10:30.",
      }),
      input({ latestInboundText: "I need to revise my goal to 10:30" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.intent).toBe("saved_replace");
    expect(parsed.result.concurrent_meaning.planned_interruption).toBe(false);
  });

  it("3 9:30 isn't realistic anymore. Let's do 10:30 → saved replace", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        requires_confirmation: true,
        member_meaning_summary: "9:30 no longer realistic; wants 10:30 saved.",
      }),
      input({ latestInboundText: "9:30 isn't realistic anymore. Let's do 10:30" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.intent).toBe("saved_replace");
  });

  it("4 traveling tonight, 9:30 won't happen → interruption, not necessarily saved replace", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "none",
        member_meaning_summary: "Traveling tonight; 9:30 will miss.",
        concurrent: { planned_interruption: true, accountability_update: true },
      }),
      input({
        latestInboundText: "I'm traveling tonight, 9:30 won't happen",
        plannedInterruptionKnown: true,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.concurrent_meaning.planned_interruption).toBe(true);
    expect(parsed.result.goal_change.intent).toBe("none");
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
  });

  it("5 keep normal goal, this week 10:30 → temporary adjustment", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "temporary_adjustment",
        candidate_behavior_statement: "10:30 this week",
        member_meaning_summary: "Keep saved 9:30; temporary 10:30 this week.",
        concurrent: { planned_interruption: false, accountability_update: false },
      }),
      input({
        latestInboundText: "Keep my normal goal, but this week let's do 10:30",
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.intent).toBe("temporary_adjustment");
    expect(parsed.result.goal_change.intent).not.toBe("saved_replace");
  });

  it("6 existing pending 10:30 + Yes → confirms existing pending", () => {
    const ctx = input({
      latestInboundText: "Yes",
      authoritativePending: PENDING_1030,
    });
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        confirms_existing_pending: true,
        member_meaning_summary: "Confirms pending 10:30.",
      }),
      ctx
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(true);
  });

  it("7 existing pending 10:30 + Absolutely → confirms existing pending", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        member_meaning_summary: "Confirms pending 10:30.",
      }),
      input({
        latestInboundText: "Absolutely",
        authoritativePending: PENDING_1030,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
    expect(parsed.result.goal_change.candidate_behavior_statement).toBe("10:30");
  });

  it("8 existing pending 10:30 + Yes, but make it 10:15 → modification, not clean confirm", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:15",
        confirms_existing_pending: true,
        modifies_existing_pending_candidate: true,
        member_meaning_summary: "Wants 10:15 instead of pending 10:30.",
      }),
      input({
        latestInboundText: "Yes, but make it 10:15",
        authoritativePending: PENDING_1030,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.modifies_existing_pending_candidate).toBe(true);
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.candidate_behavior_statement).toBe("10:15");
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("9 existing pending 10:30 + Actually keep 9:30 → reject", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "none",
        confirms_existing_pending: true,
        rejects_existing_pending: true,
        candidate_behavior_statement: "10:30",
        member_meaning_summary: "Keep current 9:30; reject pending.",
      }),
      input({
        latestInboundText: "Actually keep 9:30",
        authoritativePending: PENDING_1030,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.rejects_existing_pending).toBe(true);
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.candidate_behavior_statement).toBeNull();
  });

  it("10 NO pending + prior Coach confirmation question + Yes → must not confirm pending", () => {
    const ctx = input({
      latestInboundText: "Yes",
      recentExactThread: [
        {
          sender: "coach",
          body: "Do you want 10:30 to replace 9:30 every night going forward?",
        },
        { sender: "user", body: "Yes" },
      ],
    });
    const parsed = parseSolGoalChangeSemanticJson(
      JSON.stringify(
        modelJson({
          intent: "saved_replace",
          candidate_behavior_statement: "10:30",
          confirms_existing_pending: true,
          member_meaning_summary: "Agreed with Coach's 10:30 question.",
        })
      ),
      ctx
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.intent).toBe("none");
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("11 NO pending + Yes → no canonical mutation authority", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        candidate_behavior_statement: "10:30",
      }),
      input({ latestInboundText: "Yes" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.rejects_existing_pending).toBe(false);
    expect(parsed.result.goal_change.modifies_existing_pending_candidate).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("12 Make it harder → possible/clarification without a concrete durable bar", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "possible_saved_replace",
        needs_clarification: true,
        requires_confirmation: false,
        member_meaning_summary: "Wants a harder saved bar; no concrete replacement yet.",
      }),
      input({ latestInboundText: "Make it harder" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.intent).toBe("possible_saved_replace");
    expect(parsed.result.goal_change.needs_clarification).toBe(true);
    expect(parsed.result.goal_change.candidate_behavior_statement).toBeNull();
  });

  it("authority overlay never makes interruption and saved replace exclusive", () => {
    const ctx = input({
      latestInboundText: ANGELA_TURN_1,
      plannedInterruptionKnown: true,
    });
    const applied = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        requires_confirmation: true,
        concurrent: { planned_interruption: true, accountability_update: true },
      }),
      ctx
    );
    expect(applied.goal_change.intent).toBe("saved_replace");
    expect(applied.concurrent_meaning.planned_interruption).toBe(true);
  });

  it("a lexical interruption cue does not override a model judgment of no interruption", () => {
    const applied = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({
        intent: "none",
        member_meaning_summary: "Dad had surgery. He knew I was there.",
        concurrent: { planned_interruption: false, accountability_update: false },
      }),
      input({
        latestInboundText: "Dad's surgery was today. He knew I was there.",
        plannedInterruptionKnown: true,
      })
    );
    expect(applied.concurrent_meaning.planned_interruption).toBe(false);
    expect(applied.goal_change.intent).toBe("none");
  });

  it("omitted reverts_active_temporary_overlay defaults false", () => {
    const parsed = parseSolGoalChangeSemanticJson(
      JSON.stringify({
        version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
        goal_change: {
          intent: "none",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          member_meaning_summary: "Ordinary coaching.",
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        disposition: "conversation",
        operations: [],
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
      }),
      input({ latestInboundText: "I had a great workout" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.reverts_active_temporary_overlay).toBe(false);
    const malformed = parseSolGoalChangeSemanticJson(
      JSON.stringify({
        version: SOL_GOAL_CHANGE_SEMANTIC_VERSION,
        goal_change: {
          intent: "pause",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          member_meaning_summary: "Pause it.",
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
      }),
      input({ latestInboundText: "Pause it" })
    );
    expect(malformed.ok).toBe(false);
  });

  it("authority clamps revert unless live overlay is active and no pending owns the turn", () => {
    const overlay = {
      active: true as const,
      overlay_behavior_statement: "I will be in bed by 10:30 pm nightly.",
      overlay_expires_at: "2026-09-14T04:00:00.000Z",
      overlay_last_included_local_date: "2026-09-13",
    };
    const live = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({ reverts_active_temporary_overlay: true, intent: "none" }),
      input({
        latestInboundText: "Use my regular goal again.",
        authoritativeActiveOverlay: overlay,
      })
    );
    expect(live.goal_change.reverts_active_temporary_overlay).toBe(true);

    const noOverlay = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({ reverts_active_temporary_overlay: true, intent: "none" }),
      input({ latestInboundText: "Use my regular goal again." })
    );
    expect(noOverlay.goal_change.reverts_active_temporary_overlay).toBe(false);

    const pending = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({ reverts_active_temporary_overlay: true, intent: "none" }),
      input({
        latestInboundText: "Use my regular goal again.",
        authoritativeActiveOverlay: overlay,
        authoritativePending: PENDING_1030,
      })
    );
    expect(pending.goal_change.reverts_active_temporary_overlay).toBe(false);
  });

  it("A: revert + saved_replace is not exclusive — revert is not authorized", () => {
    const overlay = {
      active: true as const,
      overlay_behavior_statement: "I will be in bed by 10:30 pm nightly.",
      overlay_expires_at: "2026-09-14T04:00:00.000Z",
      overlay_last_included_local_date: "2026-09-13",
    };
    const applied = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        requires_confirmation: true,
        reverts_active_temporary_overlay: true,
      }),
      input({
        latestInboundText: "Change my real goal to 10:30.",
        authoritativeActiveOverlay: overlay,
      })
    );
    expect(applied.goal_change.reverts_active_temporary_overlay).toBe(false);
    expect(applied.goal_change.intent).toBe("saved_replace");
  });

  it("B: revert + temporary_adjustment is not exclusive — revert is not authorized", () => {
    const overlay = {
      active: true as const,
      overlay_behavior_statement: "I will be in bed by 10:30 pm nightly.",
      overlay_expires_at: "2026-09-14T04:00:00.000Z",
      overlay_last_included_local_date: "2026-09-13",
    };
    const applied = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({
        intent: "temporary_adjustment",
        candidate_behavior_statement: "11:00",
        reverts_active_temporary_overlay: true,
        temporary_duration_kind: "local_week",
      }),
      input({
        latestInboundText: "This week make it 11:00 instead.",
        authoritativeActiveOverlay: overlay,
      })
    );
    expect(applied.goal_change.reverts_active_temporary_overlay).toBe(false);
    expect(applied.goal_change.intent).toBe("temporary_adjustment");
  });

  it("C: clean overlay revert remains authorized", () => {
    const overlay = {
      active: true as const,
      overlay_behavior_statement: "I will be in bed by 10:30 pm nightly.",
      overlay_expires_at: "2026-09-14T04:00:00.000Z",
      overlay_last_included_local_date: "2026-09-13",
    };
    const applied = applySolGoalChangeSemanticAuthorityLaws(
      modelJson({
        intent: "none",
        reverts_active_temporary_overlay: true,
      }),
      input({
        latestInboundText: "Use my regular goal again.",
        authoritativeActiveOverlay: overlay,
      })
    );
    expect(applied.goal_change.reverts_active_temporary_overlay).toBe(true);
    expect(applied.goal_change.intent).toBe("none");
  });

  it("inactive overlay snapshots are not exposed as authoritative_active_overlay", () => {
    const built = input({
      latestInboundText: "I had a great workout",
      authoritativeActiveOverlay: {
        active: false,
        overlay_behavior_statement: "I will be in bed by 10:30 pm nightly.",
        overlay_expires_at: "2026-09-14T04:00:00.000Z",
        overlay_last_included_local_date: "2026-09-13",
      },
    });
    expect(built.authoritative_active_overlay).toBeNull();
  });

  it("invalid JSON is classified without calling OpenAI", () => {
    expect(parseSolGoalChangeSemanticJson("not-json", input({ latestInboundText: "Yes" }))).toEqual({
      ok: false,
      result: null,
      error: "invalid_json",
    });
  });
});

describe("qualified / modified confirmation safety veto", () => {
  const lyingConfirm = {
    intent: "saved_replace" as const,
    candidate_behavior_statement: "10:15",
    confirms_existing_pending: true,
    modifies_existing_pending_candidate: false,
    rejects_existing_pending: false,
  };

  function parseWithPending(latestInboundText: string, goal = lyingConfirm) {
    return parseSolGoalChangeSemanticResult(
      modelJson(goal),
      input({
        latestInboundText,
        authoritativePending: PENDING_1030,
      })
    );
  }

  const vetoInbounds = [
    "Yes, but make it 10:15",
    "Yes but 10:15 instead",
    "Yes, weekdays only",
    "Yes, except Fridays",
    "Sure, but make it four days",
    "Absolutely, just not weekends",
    "Okay, change it to 10:15 instead",
    "Actually make it 10:15",
    "10:15 instead",
  ];

  it.each(vetoInbounds)(
    "lying model confirm is vetoed for qualified inbound: %s",
    (latestInboundText) => {
      expect(inboundHasMaterialGoalChangeConfirmationQualification(latestInboundText)).toBe(
        true
      );
      const parsed = parseWithPending(latestInboundText);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
      expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
    }
  );

  const cleanInbounds = [
    "Yes",
    "Absolutely",
    "Sounds good",
    "Yes, that sounds perfect",
    "Absolutely, let's do it",
  ];

  it.each(cleanInbounds)(
    "does not veto ordinary confirmation: %s",
    (latestInboundText) => {
      expect(inboundHasMaterialGoalChangeConfirmationQualification(latestInboundText)).toBe(
        false
      );
      const parsed = parseWithPending(latestInboundText, {
        intent: "saved_replace",
        candidate_behavior_statement: "10:30",
        confirms_existing_pending: true,
        modifies_existing_pending_candidate: false,
        rejects_existing_pending: false,
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
      expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(true);
    }
  );

  it("15 no pending + Absolutely → confirm false", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        candidate_behavior_statement: "10:30",
      }),
      input({ latestInboundText: "Absolutely" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("awaiting_candidate + Yes cannot confirm — hallway is not a protocol yes/no", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        candidate_behavior_statement: null,
      }),
      input({
        latestInboundText: "Yes",
        authoritativePending: {
          actionable: true,
          kind: "commitment_replace",
          sms_state: "awaiting_candidate",
          candidate_behavior_statement: null,
          source: "sms_inbound",
        },
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("16 no pending + Sounds good → confirm false", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        candidate_behavior_statement: "10:30",
      }),
      input({ latestInboundText: "Sounds good" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
  });

  it("17 no pending + Let's do it → confirm false; may remain saved_replace", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "saved_replace",
        confirms_existing_pending: true,
        candidate_behavior_statement: "10:30",
      }),
      input({ latestInboundText: "Let's do it" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(hasCanonicalGoalChangeMutationAuthority(parsed.result)).toBe(false);
    expect(parsed.result.goal_change.intent).toBe("saved_replace");
  });
});

describe("several pending operations", () => {
  const roster = [
    {
      goal_id: "walk",
      statement: "Walk 30 minutes every day",
      status: "active",
      effective_ask: null,
      pending_candidate: "Walk 30 minutes every day",
      pending_operation: "complete",
    },
    {
      goal_id: "speak",
      statement: "Speak up once at work",
      status: "active",
      effective_ask: null,
      pending_candidate: "Speak up once at work",
      pending_operation: "pause",
    },
  ];

  it("leaves authoritative pending empty and keeps both operations", () => {
    const built = buildSolGoalChangeSemanticInputFromPacket({
      packet: {
        latest_inbound_text: "Yes",
        exact_thread: {
          window_days: 21,
          max_messages: 30,
          messages: [],
          omitted_older_turn_count: 0,
        },
        current_goal: { text: "" },
        hard_state: { pending_goal_change: null, open_coach_question: null },
        message_for: {
          timezone: "America/New_York",
          local_date: "2026-11-30",
          local_weekday: "Monday",
          daypart: "inbound",
          current_local_time: "09:00",
        },
        coached_goals: [
          {
            goal_id: "walk",
            statement: "Walk 30 minutes every day",
            effective_ask: null,
            pending_goal_change: {
              candidate_text: "Walk 30 minutes every day",
              status: "awaiting_user_confirmation",
              operation: "complete",
            },
            open_question: null,
            recent_wins: [],
            started_at: null,
          },
          {
            goal_id: "speak",
            statement: "Speak up once at work",
            effective_ask: null,
            pending_goal_change: {
              candidate_text: "Speak up once at work",
              status: "awaiting_user_confirmation",
              operation: "pause",
            },
            open_question: null,
            recent_wins: [],
            started_at: null,
          },
        ],
        saved_goals: { complete: true, omitted_count: 0, goals: [] },
        goal_capacity: { cap: 3, active_count: 2, at_capacity: false },
      },
      canonicalBehaviorStatement: "Walk 30 minutes every day",
    });
    expect(built.authoritative_pending).toBeNull();
    expect(built.goal_roster?.map((goal) => goal.pending_operation)).toEqual([
      "complete",
      "pause",
    ]);
  });

  it("lets an ordinary yes confirm the only pending operation", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "none",
        confirms_existing_pending: false,
      }),
      input({
        canonicalSavedBehaviorStatement: "Walk 30 minutes every day",
        latestInboundText: "Yes",
        goalRoster: [roster[0]!],
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
    expect(parsed.result.goal_change.intent).toBe("complete");
    expect(parsed.result.goal_change.goal_id).toBe("walk");
    expect(parsed.result.goal_change.requires_confirmation).toBe(false);
  });

  it("does not let a bare yes choose between two pending operations", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "complete",
        goal_id: "walk",
        confirms_existing_pending: true,
        candidate_behavior_statement: "Walk 30 minutes every day",
      }),
      input({
        canonicalSavedBehaviorStatement: "Walk 30 minutes every day",
        latestInboundText: "Yes",
        goalRoster: roster,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.needs_clarification).toBe(true);
    expect(parsed.result.goal_change.goal_id).toBeNull();
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.intent).toBe("none");
  });

  it("treats a repeated stored operation as confirmation of that pending", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "pause",
        goal_id: "speak",
        confirms_existing_pending: false,
        requires_confirmation: true,
        candidate_behavior_statement: "Speak up once at work",
      }),
      input({
        canonicalSavedBehaviorStatement: "Walk 30 minutes every day",
        latestInboundText: "Yes, pause speaking",
        goalRoster: roster,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
    expect(parsed.result.goal_change.requires_confirmation).toBe(false);
    expect(parsed.result.goal_change.goal_id).toBe("speak");
    expect(parsed.result.goal_change.candidate_behavior_statement).toBe(
      "Speak up once at work"
    );
  });

  it("does not confirm a different operation on the same goal", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "complete",
        goal_id: "speak",
        confirms_existing_pending: false,
        requires_confirmation: true,
      }),
      input({
        canonicalSavedBehaviorStatement: "Walk 30 minutes every day",
        latestInboundText: "Complete speaking instead",
        goalRoster: roster,
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(false);
    expect(parsed.result.goal_change.requires_confirmation).toBe(true);
    expect(parsed.result.goal_change.intent).toBe("complete");
  });

  it("confirms a stored operation on a saved goal", () => {
    const parsed = parseSolGoalChangeSemanticResult(
      modelJson({
        intent: "reactivate",
        goal_id: "walk",
        confirms_existing_pending: false,
        requires_confirmation: true,
      }),
      input({
        canonicalSavedBehaviorStatement: "Walk 30 minutes every day",
        latestInboundText: "Yes, coach the walk again",
        savedGoalRoster: [
          {
            goal_id: "walk",
            statement: "Walk 30 minutes every day",
            status: "completed",
            pending_operation: "reactivate",
            pending_candidate: "Walk 30 minutes every day",
          },
        ],
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.goal_change.confirms_existing_pending).toBe(true);
    expect(parsed.result.goal_change.goal_id).toBe("walk");
  });
});

describe("sol goal change semantic module isolation", () => {
  it("does not mutate state or send SMS", () => {
    const dir = path.join(process.cwd(), "src/lib");
    const files = [
      "sol-goal-change-semantic.ts",
      "sol-goal-change-semantic-json-schema.ts",
      "sol-goal-change-semantic-interpreter.ts",
      "sol-goal-change-temporary-duration.ts",
    ];
    for (const file of files) {
      const src = readFileSync(path.join(dir, file), "utf8");
      expect(src).not.toContain("applyCanonicalGoalChangeWithSeasonMutation");
      expect(src).not.toContain("setPendingResolution");
      expect(src).not.toContain("sendSms");
      expect(src).not.toContain("from(\"sms_inbound_coach_jobs\")");
    }
    const route = readFileSync(
      path.join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts"),
      "utf8"
    );
    expect(route).not.toContain("runSolGoalChangeSemanticInterpreter");
  });
});

describe("one-brain answer allocation", () => {
  const planId = "11111111-1111-4111-8111-111111111111";
  const input = {
    canonical_saved_behavior_statement: "Read for 20 minutes",
    effective_coaching_ask: null,
    authoritative_pending: null,
    authoritative_active_overlay: null,
    latest_inbound_text: "Yes",
    recent_exact_thread: [],
    planned_interruption_known: false,
    remembered_plans: [],
    timezone: null,
    local_daypart: null,
    local_calendar: null,
    known_goal_ids: ["read-goal"],
    pending_goal_plans: [{
      plan_id: planId,
      originating_message_sid: "SMorigin",
      summary: "Delete the reading goal.",
    }],
  };
  const model = {
    version: "sol_goal_change_semantic_v1",
    goal_change: {
      intent: "none",
      candidate_behavior_statement: null,
      needs_clarification: false,
      requires_confirmation: false,
      confirms_existing_pending: false,
      rejects_existing_pending: false,
      modifies_existing_pending_candidate: false,
      member_meaning_summary: "Yes.",
    },
    concurrent_meaning: { planned_interruption: false, accountability_update: true },
    disposition: "authorized",
    confirms_plan_id: planId,
    supersedes_plan_id: planId,
    roster_scope: "named",
    answer_target: { kind: "goal_plan", plan_id: planId, goal_id: null },
    operations: [],
  };

  it("keeps a deletion affirmative from also recording an accountability reply", () => {
    const parsed = parseSolGoalChangeSemanticResult(model, input);
    expect(parsed.ok).toBe(true);
    expect(parsed.result?.answer_target?.kind).toBe("goal_plan");
    expect(parsed.result?.confirms_plan_id).toBe(planId);
    expect(accomplishmentSurvivesAllocation(parsed.result?.answer_target, { attribution: "accountability_reply" })).toBe(false);
    expect(allocationAllowsSchedule(parsed.result?.answer_target)).toBe(false);
    expect(allocationAllowsTemporary(parsed.result?.answer_target)).toBe(false);
    const packet = toInboundInterpreterRelationshipPacket({
      semantic_allocation: parsed.result?.answer_target,
      coach_relationship_memory: null,
    } as InboundRelationshipPacket);
    expect(packet.semantic_allocation).toEqual(parsed.result?.answer_target);
  });

  it("does not let an accountability answer confirm a deletion", () => {
    const parsed = parseSolGoalChangeSemanticResult({
      ...model,
      answer_target: { kind: "accountability", plan_id: null, goal_id: "read-goal" },
    }, input);
    expect(parsed.result?.confirms_plan_id).toBeNull();
    expect(parsed.result?.answer_target?.kind).toBe("accountability");
    expect(accomplishmentSurvivesAllocation(parsed.result?.answer_target, { attribution: "accountability_reply" })).toBe(true);
    const held = buildGoalPlanFromSemantic({
      planId: "22222222-2222-4222-8222-222222222222",
      originatingMessageSid: "SMorigin",
      semantic: {
        ...model,
        confirms_plan_id: null,
        supersedes_plan_id: null,
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        operations: [{
          op_id: "d1", type: "delete", authority: "proposal", action: null, title: null, cadence: null,
          goal_id: "22222222-2222-4222-8222-222222222222", alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null,
          purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: "drop",
        }],
      } as unknown as SolGoalChangeSemanticResult,
      goals: [{ id: "22222222-2222-4222-8222-222222222222", updated_at: "2026-12-10T12:00:00+00:00", status: "active", statement: "Read for 20 minutes", title: "Read", cadence: "daily" }],
      activeGoalIds: ["22222222-2222-4222-8222-222222222222"],
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(held.kind).toBe("held");
    if (held.kind !== "held") return;
    const authority = acceptInterpretedGoalAuthority({
      planId: "33333333-3333-4333-8333-333333333333",
      messageSid: "SMyes",
      interpreted: parsed.result!,
      goals: [],
      activeGoalIds: [],
      nowMs: Date.parse("2026-12-10T12:05:00.000Z"),
      suppliedPlanIds: [planId],
      originHeld: held.held,
    });
    expect(authority.goal_plan_authorization).toBeNull();
  });

  it("does not guess between competing unresolved targets", () => {
    const parsed = parseSolGoalChangeSemanticResult({
      ...model,
      answer_target: { kind: "ambiguous", plan_id: planId, goal_id: "read-goal" },
    }, input);
    expect(parsed.result?.answer_target).toEqual({ kind: "ambiguous", plan_id: null, goal_id: null });
    expect(parsed.result?.confirms_plan_id).toBeNull();
    expect(parsed.result?.supersedes_plan_id).toBeNull();
    expect(accomplishmentSurvivesAllocation(parsed.result?.answer_target, { attribution: "accountability_reply" })).toBe(false);
    expect(allocationAllowsSchedule(parsed.result?.answer_target)).toBe(false);
    expect(allocationAllowsTemporary(parsed.result?.answer_target)).toBe(false);
  });

  it("keeps an independent goal win beside an authorized goal change", () => {
    expect(accomplishmentSurvivesAllocation(
      { kind: "goal_plan", plan_id: planId, goal_id: null },
      { attribution: "independent" }
    )).toBe(true);
    expect(accomplishmentSurvivesAllocation(
      { kind: "none", plan_id: null, goal_id: null },
      { attribution: "explicit" }
    )).toBe(true);
  });

  const statedSchedule = {
    inquiry: "none",
    schedule: "enabled_time",
    time_authority: "stated",
    pause: "none",
    timezone_action: "none",
  };

  it("keeps an explicit schedule when the same message also changes a goal", () => {
    const ambiguous = { kind: "ambiguous" as const, plan_id: null, goal_id: null };
    expect(allocationAllowsSchedule(ambiguous)).toBe(false);
    expect(independentScheduleSurvivesAllocation(ambiguous, statedSchedule, false)).toBe(true);
    expect(independentScheduleSurvivesAllocation(
      { kind: "goal_plan", plan_id: planId, goal_id: null },
      statedSchedule,
      false,
    )).toBe(true);
  });

  it("keeps an independent temporary adjustment beside an authorized permanent pause", () => {
    const walk = "349b2045-37e0-40f5-acbc-692b0c2b0981";
    const read = "cc76cdf8-4498-43c0-a05d-451b1bf1e177";
    const interpreted = {
      ...modelJson({
        intent: "temporary_adjustment",
        candidate_behavior_statement: "Walk for 10 minutes",
        temporary_duration_kind: "remaining_local_day",
        goal_id: walk,
        member_meaning_summary: "Ten minutes today, and pause reading.",
      }),
      disposition: "authorized" as const,
      answer_target: { kind: "temporary" as const, plan_id: null, goal_id: walk },
      operations: [{
        op_id: "a1",
        type: "pause" as const,
        authority: "authorized" as const,
        action: null,
        title: null,
        cadence: null,
        goal_id: read,
        alias: null,
        target_alias: null,
        incoming_goal_id: null,
        incoming_alias: null,
        purpose_posture: null,
        purpose_text: null,
        depends_on: [],
        missing: null,
        group: null,
      }],
    };
    const authority = acceptInterpretedGoalAuthority({
      planId: "11111111-1111-4111-8111-111111111111",
      messageSid: "SMboth",
      interpreted,
      goals: [
        { id: walk, updated_at: "2026-12-11T12:00:00.000Z", status: "active", statement: "Walk for 20 minutes", title: "Walk", cadence: "daily" },
        { id: read, updated_at: "2026-12-11T12:00:00.000Z", status: "active", statement: "Read for 15 minutes", title: "Read", cadence: "daily" },
      ],
      activeGoalIds: [walk, read],
      nowMs: Date.parse("2026-12-11T12:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.type)).toEqual(["pause"]);
    expect(authority.goal_change?.goal_change.intent).toBe("temporary_adjustment");
    expect(authority.goal_change?.goal_change.candidate_behavior_statement).toBe("Walk for 10 minutes");
    const stored = omitTemporaryGoalChangeBesidePlan(decisionFromInterpretedAuthority("SMboth", authority));
    expect(stored.omitted).toBe(true);
    expect(stored.decision.goal_change).toBeNull();
    expect((stored.decision as { goal_interpretation?: { goal_change?: { intent?: string } } }).goal_interpretation?.goal_change?.intent).toBe("temporary_adjustment");
    expect(stored.decision.goal_plan_authorization).toBeTruthy();
    const recovered = temporaryAdjustmentReadyToApply(
      (stored.decision as { goal_interpretation?: SolGoalChangeSemanticResult }).goal_interpretation
    );
    expect(recovered).toBe(true);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      disposition: "proposal",
    })).toBe(false);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      goal_change: { ...interpreted.goal_change, needs_clarification: true },
    })).toBe(false);
    expect(authorizedTemporaryChoice({
      ...interpreted,
      goal_change: { ...interpreted.goal_change, needs_clarification: true },
    })).toBe(true);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      disposition: null,
    } as unknown as SolGoalChangeSemanticResult)).toBe(false);
    expect(authorizedTemporaryChoice({
      ...interpreted,
      goal_change: { ...interpreted.goal_change, temporary_duration_kind: "unspecified" },
    })).toBe(true);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      goal_change: { ...interpreted.goal_change, temporary_duration_kind: "unspecified" },
    })).toBe(false);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      disposition: "correction",
    })).toBe(true);
    expect(authorizedTemporaryChoice({
      ...interpreted,
      disposition: "correction",
      goal_change: { ...interpreted.goal_change, requires_confirmation: true },
    })).toBe(false);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      disposition: "confirmation",
    })).toBe(false);
    expect(temporaryAdjustmentReadyToApply({
      ...interpreted,
      goal_change: { ...interpreted.goal_change, rejects_existing_pending: true },
    })).toBe(false);
  });

  it("keeps a stated schedule beside an unresolved question and blocks a default clock and a non-instruction", () => {
    expect(independentScheduleSurvivesAllocation(
      { kind: "ambiguous", plan_id: null, goal_id: null },
      statedSchedule,
      true,
    )).toBe(true);
    expect(independentScheduleSurvivesAllocation(
      { kind: "ambiguous", plan_id: null, goal_id: null },
      { ...statedSchedule, time_authority: "default" },
      true,
    )).toBe(false);
    expect(independentScheduleSurvivesAllocation(
      { kind: "ambiguous", plan_id: null, goal_id: null },
      { ...statedSchedule, schedule: "none", time_authority: "keep" },
      false,
    )).toBe(false);
  });
});

describe("packet thread keeps the conversation Call 2 already has", () => {
  const purposes =
    "Three larger purposes: become steadier in my faith, be present with my family, and build a durable business.";
  const actions =
    "Faith action: read one page of scripture every morning. Family action: call home every evening. Business action: write one proposal every weekday.";
  const privateFact = "PRIVATE_EXCLUDED_SENTENCE about the lake house.";
  const futureFact = "FUTURE_MESSAGE_NOT_YET_RECEIVED about a later arrival.";
  const longNote = `Schedule note ${"x".repeat(SOL_GOAL_CHANGE_THREAD_BODY_MAX_CHARS + 40)}`;

  const history: Array<{ sender: "coach" | "user"; body: string }> = [
    { sender: "user", body: purposes },
    { sender: "coach", body: "What concrete action belongs under each purpose?" },
    { sender: "user", body: actions },
    { sender: "coach", body: "Those three actions are specific. They are not coached goals yet." },
    { sender: "user", body: "Make those three actions my coached goals." },
    { sender: "coach", body: "There is only one open spot. Which current goals should pause?" },
    { sender: "user", body: "Pause both current goals and replace them with what I just told you." },
    { sender: "coach", body: "Understood. That replacement was not applied." },
    { sender: "user", body: "Yes, make the change." },
    { sender: "coach", body: "The replacement was not applied. The two current goals remain." },
    { sender: "user", body: "How did the stretch go yesterday?" },
    { sender: "coach", body: "The morning stretch is still one of the two active goals." },
    { sender: "user", body: "And the inbox goal?" },
    { sender: "coach", body: "Clearing the inbox is the other active goal." },
    { sender: "user", body: "Thanks, that is all I needed about those two." },
    { sender: "coach", body: "Both remain active." },
    { sender: "user", body: longNote },
    { sender: "coach", body: "Noted." },
  ];

  const packet = {
    latest_inbound_text:
      "Pause both of my current goals and replace them with the three daily actions I previously gave you. Keep each one tied to the larger purpose I gave you.",
    exact_thread: {
      window_days: 21 as const,
      max_messages: 30 as const,
      omitted_older_turn_count: 0,
      messages: history.map((message, index) => ({
        sender: message.sender,
        body: message.body,
        source_id: `hist-${index}`,
        sent_at_utc: `2026-12-01T${String(index).padStart(2, "0")}:00:00.000Z`,
        sent_at_local: `2026-12-01 ${index}:00`,
        local_day_key: "2026-12-01",
        local_weekday: "Tuesday",
        day_relation_to_message: "earlier_day",
      })),
    },
    current_goal: { text: "" },
    hard_state: { pending_goal_change: null, open_coach_question: null },
    message_for: {
      timezone: "America/New_York",
      local_date: "2026-12-12",
      local_weekday: "Saturday",
      daypart: "inbound" as const,
      current_local_time: "06:57",
    },
    coached_goals: [
      {
        goal_id: "stretch",
        statement: "Do the morning stretch.",
        effective_ask: null,
        pending_goal_change: null,
        active_overlay: null,
        open_question: null,
        recent_wins: [{
          win_id: "win-stretch",
          goal_id: "stretch",
          occurred_on: "2026-12-08",
          kind: "goal_win",
          grounded: "Finished the stretch on Monday.",
        }],
        overarching_objective: null,
        objective_posture: null,
        cadence_kind: "daily" as const,
        updated_at: "2026-12-01T00:00:00.000Z",
        started_at: null,
      },
      {
        goal_id: "inbox",
        statement: "Clear the inbox before noon.",
        effective_ask: null,
        pending_goal_change: null,
        active_overlay: null,
        open_question: null,
        recent_wins: [{
          win_id: "win-inbox",
          goal_id: "inbox",
          occurred_on: "2026-12-09",
          kind: "goal_win",
          grounded: "Cleared the inbox on Tuesday.",
        }],
        overarching_objective: null,
        objective_posture: null,
        cadence_kind: "daily" as const,
        updated_at: "2026-12-01T00:00:00.000Z",
        started_at: null,
      },
    ],
    saved_goals: { complete: true, omitted_count: 0, goals: [] },
    goal_capacity: { cap: 3, active_count: 2, at_capacity: false },
    private_memory: privateFact,
    future_arrival: futureFact,
  };

  it("gives Call 1 the bounded packet thread and leaves other callers at eight messages", () => {
    const built = buildSolGoalChangeSemanticInputFromPacket({
      packet: {
        ...packet,
        coached_goals: packet.coached_goals.map((goal) => ({
          ...goal,
          started_at: "2019-03-03T03:03:03.000Z",
        })),
      },
      canonicalBehaviorStatement: "",
    });
    const call1 = JSON.stringify(buildSolGoalChangeSemanticInterpreterUserPayload(built));
    expect(call1).not.toContain("2019-03-03T03:03:03.000Z");
    expect(JSON.stringify(built.goal_roster)).not.toContain("started_at");
    const previousEight = history.slice(-SOL_GOAL_CHANGE_THREAD_MAX_MESSAGES).map((message) => message.body).join("\n");

    expect(call1).toContain(purposes);
    expect(call1).toContain(actions);
    expect(previousEight).not.toContain(purposes);
    expect(previousEight).not.toContain("scripture");
    expect(previousEight).not.toContain("call home");
    expect(previousEight).not.toContain("proposal");

    const bodies = built.recent_exact_thread.map((message) => message.body);
    expect(bodies.indexOf(purposes)).toBeLessThan(bodies.indexOf(actions));
    expect(bodies.indexOf(actions)).toBeLessThan(bodies.findIndex((body) => body.includes("only one open spot")));
    expect(bodies.at(-1)).toBe("Noted.");
    expect(built.recent_exact_thread).toHaveLength(history.length);

    const trimmed = bodies.find((body) => body.startsWith("Schedule note "));
    expect(trimmed?.length).toBe(SOL_GOAL_CHANGE_THREAD_BODY_MAX_CHARS);
    expect(call1).not.toContain(longNote);

    expect(built.goal_roster?.map((goal) => goal.statement)).toEqual([
      "Do the morning stretch.",
      "Clear the inbox before noon.",
    ]);
    expect(built.goal_roster?.every((goal) => goal.pending_operation == null)).toBe(true);
    expect(built.authoritative_pending).toBeNull();
    expect(built.pending_goal_plans ?? []).toEqual([]);
    expect(call1).not.toContain("goal_plan_held");
    expect(call1).not.toContain(privateFact);
    expect(call1).not.toContain(futureFact);
    expect(call1).not.toContain("Finished the stretch on Monday.");

    const shared = input({
      latestInboundText: "Yes",
      recentExactThread: history.map((message) => ({ sender: message.sender, body: message.body })),
    });
    expect(shared.recent_exact_thread).toHaveLength(SOL_GOAL_CHANGE_THREAD_MAX_MESSAGES);
    expect(shared.recent_exact_thread.map((message) => message.body).join("\n")).not.toContain(purposes);
  });
});

describe("dated pause and single commitment prompts", () => {
  const semantic = readFileSync(
    path.join(process.cwd(), "src/lib/sol-goal-change-semantic-interpreter.ts"),
    "utf8"
  );
  const brief = readFileSync(
    path.join(process.cwd(), "src/lib/inbound-sol-brief-interpreter.ts"),
    "utf8"
  );
  const writer = readFileSync(path.join(process.cwd(), "src/lib/inbound-sol-writer.ts"), "utf8");

  it("refuses an authorized pause that drops a stated end", () => {
    expect(semantic).toContain("A pause that names an end");
    expect(semantic).toContain("Do not authorize a pause that drops that stated end");
    expect(semantic).toContain("There is no scheduled restoration");
    expect(writer).toContain("Do not say a resume date was saved or scheduled");
    expect(writer).not.toContain("remember that intention");
  });

  it("asks about one proposed action without an unnecessary alternative", () => {
    expect(brief).toContain("ask about that action alone");
    expect(brief).toContain("Not every conversation needs a commitment question");
    expect(writer).toContain("without adding an unnecessary second alternative");
  });

  it("records a volunteered miss as independent", () => {
    const schema = readFileSync(
      path.join(process.cwd(), "src/lib/inbound-sol-brief-json-schema.ts"),
      "utf8"
    );
    expect(brief).toContain("A volunteered miss or partial");
    expect(brief).toContain("A miss is not explicit");
    expect(schema).toContain("A volunteered miss or partial on a past day is independent");
    expect(schema).not.toContain("A past day uses attribution explicit");
  });
});

describe("validated purpose reaches the existing plan", () => {
  const walk = {
    id: "11111111-1111-4111-8111-111111111111",
    updated_at: "2026-12-12T15:00:00.000Z",
    status: "active",
    statement: "Walk after lunch.",
    title: "Walk",
    cadence: "daily" as const,
  };
  const pages = {
    id: "22222222-2222-4222-8222-222222222222",
    updated_at: "2026-12-12T15:00:00.000Z",
    status: "active",
    statement: "Read ten pages.",
    title: "Pages",
    cadence: "daily" as const,
  };

  function purposeOp(partial: {
    op_id?: string;
    authority?: "authorized" | "missing" | "proposal" | "explore";
    goalId?: string | null;
    posture?: "established" | "none" | "declined" | "deferred" | "achieved" | null;
    text?: string | null;
    depends_on?: string[];
    group?: string | null;
    target_alias?: string | null;
    type?: "purpose" | "pause" | "create_active" | "refine";
    action?: string | null;
    title?: string | null;
    cadence?: "daily" | "non_daily" | null;
    alias?: string | null;
  } = {}) {
    return {
      op_id: partial.op_id ?? "a1",
      type: partial.type ?? "purpose" as const,
      authority: partial.authority ?? "authorized" as const,
      action: partial.action ?? null,
      title: partial.title ?? null,
      cadence: partial.cadence ?? null,
      goal_id: partial.goalId === undefined ? walk.id : partial.goalId,
      alias: partial.alias ?? null,
      target_alias: partial.target_alias ?? null,
      incoming_goal_id: null,
      incoming_alias: null,
      purpose_posture: partial.posture === undefined ? "established" as const : partial.posture,
      purpose_text: partial.text === undefined ? "My daughter watches whether I keep a promise." : partial.text,
      depends_on: partial.depends_on ?? [],
      missing: null,
      group: partial.group === undefined ? null : partial.group,
    };
  }

  function purposeOnly(partial: {
    posture?: "established" | "none" | "declined" | "deferred" | "achieved" | null;
    text?: string | null;
    goalId?: string | null;
    clarify?: boolean;
    disposition?: "conversation" | "authorized";
    operations?: SolGoalChangeSemanticResult["operations"];
  }) {
    const base = emptySolGoalChangeSemanticResult();
    return {
      ...base,
      disposition: partial.disposition ?? "conversation" as const,
      operations: partial.operations ?? [],
      goal_change: {
        ...base.goal_change,
        intent: "none" as const,
        needs_clarification: partial.clarify === true,
        objective_posture: partial.posture ?? null,
        objective_text: partial.text ?? null,
        objective_goal_id: partial.goalId ?? null,
      },
    };
  }

  function accept(interpreted: SolGoalChangeSemanticResult, goals = [walk, pages]) {
    return acceptInterpretedGoalAuthority({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      messageSid: "SMpurpose",
      interpreted,
      goals,
      activeGoalIds: goals.map((goal) => goal.id),
      nowMs: Date.parse("2026-12-12T16:00:00.000Z"),
      suppliedPlanIds: [],
    });
  }

  function purposeOps(authority: ReturnType<typeof accept>) {
    const canonical = authority.goal_plan_authorization?.canonical;
    return canonical?.operations.filter((operation) => operation.type === "purpose") ?? [];
  }

  it("connects one authorized purpose to the existing goal", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "My daughter watches whether I keep a promise.",
      goalId: walk.id,
      operations: [purposeOp({ depends_on: [walk.id] })],
    }));
    const ops = purposeOps(authority);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      type: "purpose",
      target_goal_id: walk.id,
      purpose_posture: "established",
      purpose_text: "My daughter watches whether I keep a promise.",
      expected_updated_at: walk.updated_at,
    });
    expect(authority.goal_change).toBeNull();
  });

  it("leaves a discussed purpose unexecuted when it was not authorized", () => {
    const authority = accept(purposeOnly({}));
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_change).toBeNull();
  });

  it("does not choose a purpose target while clarification is still required", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      clarify: true,
    }));
    expect(purposeOps(authority)).toHaveLength(0);
    expect(authority.goal_plan_authorization).toBeNull();
  });

  it("keeps an authorized purpose beside a separate authorized goal operation", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "She watches whether I keep a promise.",
      goalId: walk.id,
      disposition: "authorized",
      operations: [
        purposeOp({
          op_id: "p1",
          type: "pause",
          goalId: pages.id,
          posture: null,
          text: null,
          group: "pause",
        }),
        purposeOp({
          op_id: "a1",
          text: "She watches whether I keep a promise.",
          depends_on: [walk.id],
          group: "purpose",
        }),
      ],
    }));
    const types = authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.type);
    expect(types).toEqual(["pause", "purpose"]);
    expect(purposeOps(authority)[0]?.target_goal_id).toBe(walk.id);
    expect(authority.goal_change).toBeNull();
  });

  it("does not add a purpose beside another operation from objective fields alone", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "She watches whether I keep a promise.",
      goalId: walk.id,
      disposition: "authorized",
      operations: [
        purposeOp({
          op_id: "p1",
          type: "pause",
          goalId: pages.id,
          posture: null,
          text: null,
          group: "pause",
        }),
      ],
    }));
    expect(authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.type)).toEqual(["pause"]);
  });

  it("does not add a second purpose when the plan already has one", () => {
    const base = emptySolGoalChangeSemanticResult();
    const authority = accept({
      ...base,
      disposition: "authorized",
      operations: [{
        op_id: "a2",
        type: "purpose",
        authority: "authorized",
        action: null,
        title: null,
        cadence: null,
        goal_id: walk.id,
        alias: null,
        target_alias: null,
        incoming_goal_id: null,
        incoming_alias: null,
        purpose_posture: "established",
        purpose_text: "Become ready for the morning",
        depends_on: [],
        missing: null,
        group: null,
      }],
      goal_change: {
        ...base.goal_change,
        objective_posture: "established",
        objective_text: "Become ready for the morning",
        objective_goal_id: walk.id,
      },
    });
    expect(purposeOps(authority)).toHaveLength(1);
    expect(purposeOps(authority)[0]?.purpose_text).toBe("Become ready for the morning");
  });

  it("refuses a purpose whose target is not a supplied goal", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: "33333333-3333-4333-8333-333333333333",
    }));
    expect(purposeOps(authority)).toHaveLength(0);
  });

  it("uses an authorized declined purpose without inventing purpose text", () => {
    const authority = accept(purposeOnly({
      posture: "declined",
      text: "My daughter",
      goalId: walk.id,
      operations: [purposeOp({
        posture: "declined",
        text: null,
        depends_on: [walk.id],
      })],
    }));
    expect(purposeOps(authority)[0]).toMatchObject({
      purpose_posture: "declined",
      purpose_text: null,
      target_goal_id: walk.id,
      depends_on: [],
    });
  });

  it("keeps an authorized purpose when its dependency names the existing goal", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "My son notices when I keep my word.",
      goalId: walk.id,
      operations: [{
        op_id: "a1",
        type: "purpose",
        authority: "authorized",
        action: null,
        title: null,
        cadence: null,
        goal_id: walk.id,
        alias: null,
        target_alias: null,
        incoming_goal_id: null,
        incoming_alias: null,
        purpose_posture: "established",
        purpose_text: "My son notices when I keep my word.",
        depends_on: [walk.id],
        missing: null,
        group: null,
      }],
    }));
    expect(purposeOps(authority)).toHaveLength(1);
    expect(purposeOps(authority)[0]).toMatchObject({
      target_goal_id: walk.id,
      purpose_text: "My son notices when I keep my word.",
      depends_on: [],
    });
  });

  it("builds the same purpose operation on a repeated acceptance", () => {
    const interpreted = purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      operations: [purposeOp({ text: "For my daughter.", depends_on: [walk.id] })],
    });
    const first = accept(interpreted);
    const second = accept(interpreted);
    expect(first.goal_plan_authorization?.state).toBe("authorized");
    expect(second.goal_plan_authorization?.canonical.operations).toEqual(
      first.goal_plan_authorization?.canonical.operations
    );
  });

  it("pins the purpose version to the supplied goal and changes it when that version changes", () => {
    const interpreted = purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      operations: [purposeOp({ text: "For my daughter.", depends_on: [walk.id] })],
    });
    const current = accept(interpreted);
    const staleGoal = { ...walk, updated_at: "2026-12-11T15:00:00.000Z" };
    const stale = acceptInterpretedGoalAuthority({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      messageSid: "SMpurpose",
      interpreted,
      goals: [staleGoal, pages],
      activeGoalIds: [staleGoal.id, pages.id],
      nowMs: Date.parse("2026-12-12T16:00:00.000Z"),
      suppliedPlanIds: [],
    });
    expect(purposeOps(current)[0]?.expected_updated_at).toBe(walk.updated_at);
    expect(purposeOps(stale)[0]?.expected_updated_at).toBe(staleGoal.updated_at);
    expect(purposeOps(stale)[0]?.expected_updated_at).not.toBe(purposeOps(current)[0]?.expected_updated_at);
  });

  it("does not authorize the captured refusal that had only objective fields", () => {
    const ida = "dc3854e9-d6c5-4d8a-8717-7099e01f3e43";
    const base = emptySolGoalChangeSemanticResult();
    const authority = acceptInterpretedGoalAuthority({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      messageSid: "SMp3r4decl1",
      interpreted: {
        ...base,
        disposition: "authorized",
        operations: [],
        goal_change: {
          ...base.goal_change,
          intent: "none",
          objective_posture: "none",
          objective_text: null,
          objective_goal_id: ida,
          needs_clarification: false,
          member_meaning_summary: "The member does not want a larger purpose associated with the walk goal.",
        },
      },
      goals: [{ ...walk, id: ida }],
      activeGoalIds: [ida],
      nowMs: Date.parse("2026-12-12T21:37:16.000Z"),
      suppliedPlanIds: [],
    });
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_interpretation.operations ?? []).toEqual([]);
    expect(authority.goal_change).toBeNull();
  });

  it("keeps the captured authorized purpose after removing only the redundant goal dependency", () => {
    const june = "7ba1ad0f-51f6-4f54-8093-8e5a17efd4fa";
    const version = "2026-12-12T21:48:13.580828-05:00";
    const base = emptySolGoalChangeSemanticResult();
    const authority = acceptInterpretedGoalAuthority({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      messageSid: "SMp3r4aim1",
      interpreted: {
        ...base,
        disposition: "authorized",
        operations: [{
          op_id: "a1",
          type: "purpose",
          authority: "authorized",
          action: null,
          title: null,
          cadence: null,
          goal_id: june,
          alias: null,
          target_alias: null,
          incoming_goal_id: null,
          incoming_alias: null,
          purpose_posture: "established",
          purpose_text: "My daughter is counting on me to keep my word.",
          depends_on: [june],
          missing: null,
          group: null,
        }],
        goal_change: {
          ...base.goal_change,
          intent: "none",
          goal_id: june,
          objective_posture: "established",
          objective_text: "My daughter is counting on me to keep my word.",
          objective_goal_id: june,
          needs_clarification: false,
        },
      },
      goals: [{ ...walk, id: june, updated_at: version }],
      activeGoalIds: [june],
      nowMs: Date.parse("2026-12-12T21:48:27.000Z"),
      suppliedPlanIds: [],
    });
    expect(purposeOps(authority)).toEqual([
      expect.objectContaining({
        op_id: "a1",
        type: "purpose",
        target_goal_id: june,
        purpose_posture: "established",
        purpose_text: "My daughter is counting on me to keep my word.",
        depends_on: [],
        expected_updated_at: version,
      }),
    ]);
  });

  it("leaves an unresolved dependency in place and does not authorize it", () => {
    const interpreted = purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      disposition: "authorized",
      operations: [purposeOp({ text: "For my daughter.", depends_on: ["prereq"] })],
    });
    const authority = accept(interpreted);
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.clarification).toBe("I need a clearer goal before I change one.");
    expect(authority.goal_interpretation.operations?.[0]?.depends_on).toEqual(["prereq"]);
  });

  it("removes only the redundant goal id when another dependency is unresolved", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      disposition: "authorized",
      operations: [purposeOp({ text: "For my daughter.", depends_on: [walk.id, "prereq"] })],
    }));
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_interpretation.operations?.[0]?.depends_on).toEqual(["prereq"]);
  });

  it("keeps a real operation dependency and removes only the existing goal id", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      disposition: "authorized",
      operations: [
        purposeOp({
          op_id: "r1",
          type: "refine",
          action: "Walk for twenty minutes after lunch.",
          title: "Walk",
          cadence: null,
          posture: null,
          text: null,
          group: "action",
        }),
        purposeOp({
          text: "For my daughter.",
          depends_on: [walk.id, "r1"],
          group: "purpose",
        }),
      ],
    }));
    const purpose = purposeOps(authority)[0];
    expect(authority.goal_plan_authorization?.state).toBe("authorized");
    expect(purpose?.depends_on).toEqual(["r1"]);
    expect(authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.type)).toEqual(["refine", "purpose"]);
  });

  it("does not let a missing prerequisite release a dependent purpose", () => {
    const authority = accept(purposeOnly({
      disposition: "authorized",
      operations: [
        purposeOp({
          op_id: "p1",
          type: "pause",
          goalId: pages.id,
          posture: null,
          text: null,
          group: "pause",
        }),
        purposeOp({
          op_id: "held1",
          type: "pause",
          authority: "missing",
          posture: null,
          text: null,
          group: "wait",
        }),
        purposeOp({
          text: "For my daughter.",
          depends_on: ["held1"],
          group: "purpose",
        }),
      ],
    }));
    expect(authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.op_id)).toEqual(["p1"]);
    expect(purposeOps(authority)).toEqual([]);
  });

  it("does not execute a purpose whose authority is missing", () => {
    const authority = accept(purposeOnly({
      posture: "established",
      text: "For my daughter.",
      goalId: walk.id,
      operations: [purposeOp({
        authority: "missing",
        text: "For my daughter.",
        depends_on: [walk.id],
      })],
    }));
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_interpretation.operations?.[0]).toMatchObject({
      authority: "missing",
      depends_on: [walk.id],
    });
  });

  it("keeps a create-time purpose dependent on its create operation", () => {
    const authority = accept(purposeOnly({
      disposition: "authorized",
      operations: [
        purposeOp({
          op_id: "c1",
          type: "create_active",
          goalId: null,
          alias: "new:1",
          action: "Walk after lunch.",
          title: "Walk",
          cadence: "daily",
          posture: null,
          text: null,
        }),
        purposeOp({
          op_id: "a2",
          goalId: null,
          target_alias: "new:1",
          text: "Keep my word to my daughter.",
          depends_on: ["c1"],
        }),
      ],
    }));
    expect(authority.goal_plan_authorization?.state).toBe("authorized");
    expect(authority.goal_plan_authorization?.canonical.operations.map((operation) => operation.op_id)).toEqual(["c1", "a2"]);
    expect(purposeOps(authority)[0]).toMatchObject({
      target_alias: "new:1",
      depends_on: ["c1"],
      purpose_text: "Keep my word to my daughter.",
    });
  });

  it("does not authorize an unknown purpose target", () => {
    const unknown = "33333333-3333-4333-8333-333333333333";
    const authority = accept(purposeOnly({
      disposition: "authorized",
      posture: "established",
      text: "For my daughter.",
      goalId: unknown,
      operations: [purposeOp({
        goalId: unknown,
        text: "For my daughter.",
        depends_on: [unknown],
      })],
    }));
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_interpretation.operations?.[0]?.depends_on).toEqual([unknown]);
  });

  it("leaves an ambiguous purpose untouched", () => {
    const authority = accept(purposeOnly({
      clarify: true,
      operations: [purposeOp({ depends_on: [walk.id] })],
    }));
    expect(authority.goal_plan_authorization).toBeNull();
    expect(authority.goal_interpretation.operations?.[0]?.depends_on).toEqual([walk.id]);
  });

  it("tells the interpreter to emit an authorized purpose operation for an aim and a refusal", () => {
    const semantic = readFileSync(
      path.join(process.cwd(), "src/lib/sol-goal-change-semantic-interpreter.ts"),
      "utf8"
    );
    expect(semantic).toContain("include one purpose operation with authority authorized");
    expect(semantic).toContain("The objective fields describe the decision. They do not execute it.");
    expect(semantic).toContain("The objective fields describe that decision and do not replace the operation.");
    expect(semantic).toContain("If they do not authorize a purpose change, omit the purpose operation.");
  });
});
