import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildGoalPlanFromSemantic } from "@/lib/goal-plan-from-semantic";
import type { SolGoalSemanticOperation } from "@/lib/sol-goal-change-semantic";
import { applyAcceptedGoalChange } from "@/lib/inbound-sol-goal-apply";
import { ACCEPTED_COACHING_DECISION_VERSION } from "@/lib/inbound-sol-accepted-decision";
import {
  GOAL_PLAN_OPERATION_CEILING,
  applyAuthoritativeDecisionKeys,
  buildGoalPlanAuthorization,
  validateGoalPlanAuthorization,
} from "@/lib/goal-plan-contract";

const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261209200000_v2_execute_goal_plan.sql"),
  "utf8"
);

describe("goal plan contract", () => {
  it("accepts a three-goal plan and rejects structural failures", () => {
    const plan = buildGoalPlanAuthorization({
      planId: "11111111-1111-4111-8111-111111111111",
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [
        { op_id: "a", type: "create_active", alias: "new:1", action: "Run", title: "Run", cadence: "daily" },
        { op_id: "b", type: "create_active", alias: "new:2", action: "Read", title: "Read", cadence: "daily" },
        { op_id: "c", type: "create_saved", alias: "new:3", action: "Stretch", title: "Stretch", cadence: "non_daily" },
      ],
    });
    expect(validateGoalPlanAuthorization(plan)).toEqual({ ok: true });
    expect(plan.plan_id).toBe(plan.canonical.plan_id);

    const huge = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: Array.from({ length: GOAL_PLAN_OPERATION_CEILING + 1 }, (_, index) => ({
        op_id: `o${index.toString(36)}`,
        type: "create_saved" as const,
        alias: `new:${index + 1}`,
        action: "Stretch",
        title: "Stretch",
      })),
    });
    expect(validateGoalPlanAuthorization(huge).ok).toBe(false);
    if (!validateGoalPlanAuthorization(huge).ok) {
      expect(validateGoalPlanAuthorization(huge)).toEqual({ ok: false, reason: "resource_ceiling" });
    }

    const cyclic = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [
        { op_id: "a", type: "pause", target_goal_id: plan.plan_id, expected_updated_at: "2026-12-09T00:00:00.000Z", depends_on: ["b"] },
        { op_id: "b", type: "pause", target_goal_id: plan.plan_id, expected_updated_at: "2026-12-09T00:00:00.000Z", depends_on: ["a"] },
      ],
    });
    expect(validateGoalPlanAuthorization(cyclic)).toEqual({ ok: false, reason: "cyclic" });

    const missingState = { ...plan, state: undefined };
    expect(validateGoalPlanAuthorization(missingState)).toEqual({ ok: false, reason: "incomplete" });
    const cadenceOnly = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [{
        op_id: "r1",
        type: "refine",
        target_goal_id: plan.plan_id,
        expected_updated_at: "2026-12-09T00:00:00.000Z",
        cadence: "non_daily",
      }],
    });
    expect(validateGoalPlanAuthorization(cadenceOnly)).toEqual({ ok: true });
    expect(cadenceOnly.canonical.operations[0]?.action).toBeNull();

    const shared = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [
        { op_id: "r1", type: "refine", target_goal_id: plan.plan_id, expected_updated_at: "2026-12-09T00:00:00.000Z", action: "Read", depends_on: ["c1"] },
        { op_id: "p1", type: "pause", target_goal_id: plan.plan_id, expected_updated_at: "2026-12-09T00:00:00.000Z" },
        { op_id: "c1", type: "create_active", alias: "new:1", action: "Walk", title: "Walk", cadence: "daily" },
      ],
    });
    expect(shared.canonical.operations.find((operation) => operation.op_id === "p1")?.depends_on).toContain("r1");
    expect(validateGoalPlanAuthorization(shared)).toEqual({ ok: true });
    const stripped = {
      ...shared,
      canonical: {
        ...shared.canonical,
        operations: shared.canonical.operations.map((operation) =>
          operation.op_id === "p1" ? { ...operation, depends_on: [] } : operation
        ),
      },
    };
    expect(validateGoalPlanAuthorization(stripped)).toEqual({ ok: false, reason: "order_conflict" });

    const blank = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [{ op_id: "c1", type: "create_active", alias: "new:1", action: "   ", title: "Walk", cadence: "daily" }],
    });
    expect(validateGoalPlanAuthorization(blank)).toEqual({ ok: false, reason: "incomplete" });

    const laterProducer = buildGoalPlanAuthorization({
      planId: plan.plan_id,
      originatingMessageSid: "SMorigin",
      state: "authorized",
      operations: [
        { op_id: "p1", type: "pause", target_alias: "new:1", depends_on: ["c1"] },
        { op_id: "c1", type: "create_active", alias: "new:1", action: "Walk", title: "Walk", cadence: "daily" },
      ],
    });
    expect(validateGoalPlanAuthorization(laterProducer)).toEqual({ ok: true });
  });

  it("keeps stored receipts and strips fabricated ones", () => {
    const merged = applyAuthoritativeDecisionKeys(
      {
        revision: 2,
        text_schedule_result: { version: "fake" },
        text_schedule_plan: { version: "text_schedule_plan_v1" },
        goal_plan_receipt: { plan_id: "fake" },
        goal_plan_resolution: { status: "consumed" },
      },
      {
        text_schedule_result: { version: "text_schedule_result_v1", message_sid: "SM1" },
        goal_plan_receipt: { plan_id: "real" },
      }
    );
    expect(merged.text_schedule_result).toEqual({ version: "text_schedule_result_v1", message_sid: "SM1" });
    expect(merged.goal_plan_receipt).toEqual({ plan_id: "real" });
    expect(merged.text_schedule_plan).toEqual({ version: "text_schedule_plan_v1" });
    expect("goal_plan_resolution" in merged).toBe(false);
  });

  it("does not execute a compound decision through the singular goal path", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "clerk_plan",
      messageSid: "SMplan",
      inboundText: "pause all of them and add three",
      onboardingCompleted: true,
      decision: {
        version: ACCEPTED_COACHING_DECISION_VERSION,
        goal_change: { goal_change: { intent: "add_coached" } } as never,
        goal_request_id: "req",
        brief: null,
        accomplishment_ids: [],
        goal_plan_authorization: buildGoalPlanAuthorization({
          planId: "22222222-2222-4222-8222-222222222222",
          originatingMessageSid: "SMplan",
          state: "authorized",
          operations: [{ op_id: "a", type: "create_active", alias: "new:1", action: "Run", title: "Run" }],
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.mutation_result).toBe("unknown");
    expect(result.goal_plan?.outcome).toBe("unknown");
  });
});

describe("semantic plan authority", () => {
  it("executes a clear pause and create, and holds a deletion for confirmation", () => {
    const goals = [{
      id: "11111111-1111-4111-8111-111111111111",
      updated_at: "2026-12-10T12:00:00.123456+00:00",
      status: "active",
      statement: "Read for 20 minutes",
      title: "Read",
      cadence: "daily" as const,
    }];
    const authorized = buildGoalPlanFromSemantic({
      planId: "22222222-2222-4222-8222-222222222222",
      originatingMessageSid: "SMorigin",
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      activeGoalIds: [goals[0]!.id],
      suppliedPlanIds: [],
      goals,
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        goal_change: {
          intent: "none",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          reverts_active_temporary_overlay: false,
          member_meaning_summary: null,
          temporary_duration_kind: "unspecified",
          temporary_duration_days: null,
          temporary_weekday: null,
          temporary_end_local_date: null,
          goal_id: null,
          pause_goal_id: null,
          cadence: null,
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [
          {
            op_id: "p1",
            type: "pause",
            authority: "authorized",
            action: null,
            title: null,
            cadence: null,
            goal_id: goals[0]!.id,
            alias: null,
            target_alias: null,
            incoming_goal_id: null,
            incoming_alias: null,
            purpose_posture: null,
            purpose_text: null,
            depends_on: [],
            missing: null,
            group: null,
          },
          {
            op_id: "c1",
            type: "create_active",
            authority: "authorized",
            action: "Walk for 30 minutes",
            title: "Walk",
            cadence: "daily",
            goal_id: null,
            alias: "new:1",
            target_alias: null,
            incoming_goal_id: null,
            incoming_alias: null,
            purpose_posture: null,
            purpose_text: null,
            depends_on: [],
            missing: null,
            group: null,
          },
        ],
      },
    });
    expect(authorized.kind).toBe("authorized");
    if (authorized.kind !== "authorized") return;
    expect(authorized.authorization.state).toBe("authorized");
    expect(authorized.authorization.canonical.operations.map((operation) => operation.op_id)).toEqual(["p1", "c1"]);
    expect(authorized.authorization.canonical.operations[0]?.expected_updated_at).toBe("2026-12-10T12:00:00.123456+00:00");

    const deletion = buildGoalPlanFromSemantic({
      planId: "33333333-3333-4333-8333-333333333333",
      originatingMessageSid: "SMorigin",
      nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      activeGoalIds: [goals[0]!.id],
      suppliedPlanIds: [],
      goals,
      semantic: {
        ...authorized.authorization,
        version: "sol_goal_change_semantic_v1",
        disposition: "proposal",
        goal_change: {
          intent: "delete",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: true,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          reverts_active_temporary_overlay: false,
          member_meaning_summary: null,
          temporary_duration_kind: "unspecified",
          temporary_duration_days: null,
          temporary_weekday: null,
          temporary_end_local_date: null,
          goal_id: goals[0]!.id,
          pause_goal_id: null,
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [{
          op_id: "d1",
          type: "delete",
          authority: "proposal",
          action: null,
          title: null,
          cadence: null,
          goal_id: goals[0]!.id,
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
      },
    });
    expect(deletion.kind).toBe("held");
  });

  it("gives a named replacement an internal alias without inventing a relationship", () => {
    const reading = "8cf8be4b-908d-4bc8-8f23-0619a6ad6833";
    const goals = [{
      id: reading,
      updated_at: "2026-12-11T00:02:08.990Z",
      status: "active",
      statement: "Read for 15 minutes",
      title: "Read",
      cadence: "daily" as const,
    }];
    const goalChange = {
      intent: "saved_replace" as const,
      candidate_behavior_statement: "Meditate for ten minutes every morning",
      needs_clarification: false,
      requires_confirmation: false,
      confirms_existing_pending: false,
      rejects_existing_pending: false,
      modifies_existing_pending_candidate: false,
      reverts_active_temporary_overlay: false,
      member_meaning_summary: null,
      temporary_duration_kind: "unspecified" as const,
      temporary_duration_days: null,
      temporary_weekday: null,
      temporary_end_local_date: null,
      goal_id: reading,
      pause_goal_id: reading,
      cadence: "daily" as const,
    };
    const base = {
      planId: "22222222-2222-4222-8222-222222222222",
      originatingMessageSid: "SM32fba58307d7421c80ac60a70e7f949f",
      nowMs: Date.parse("2026-12-10T19:00:00.000Z"),
      activeGoalIds: [reading],
      suppliedPlanIds: [] as string[],
      goals,
    };
    const operation = {
      op_id: "a1",
      type: "replace_new" as const,
      authority: "authorized" as const,
      action: "Meditate for ten minutes every morning",
      title: "Morning meditation",
      cadence: "daily" as const,
      goal_id: reading,
      alias: null,
      target_alias: null,
      incoming_goal_id: null,
      incoming_alias: "new:1",
      purpose_posture: null,
      purpose_text: null,
      depends_on: [] as string[],
      missing: null,
      group: null,
    };
    const saved = buildGoalPlanFromSemantic({
      ...base,
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: goalChange,
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [operation],
      },
    });
    expect(saved.kind).toBe("authorized");
    if (saved.kind !== "authorized") return;
    const planned = saved.authorization.canonical.operations[0];
    expect(planned?.alias).toBe("new:1");
    expect(planned?.incoming_alias).toBeNull();
    expect(planned?.target_goal_id).toBe(reading);
    expect(planned?.action).toBe("Meditate for ten minutes every morning");
    expect(planned?.cadence).toBe("daily");
    expect(validateGoalPlanAuthorization(saved.authorization)).toEqual({ ok: true });

    const minted = buildGoalPlanFromSemantic({
      ...base,
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: goalChange,
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [{ ...operation, incoming_alias: null }],
      },
    });
    expect(minted.kind).toBe("authorized");
    if (minted.kind === "authorized") expect(minted.authorization.canonical.operations[0]?.alias).toBe("new:1");

    const owned = buildGoalPlanFromSemantic({
      ...base,
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: goalChange,
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [
          { ...operation, op_id: "c1", type: "create_active", goal_id: null, alias: "new:1", incoming_alias: null, action: "Walk", title: "Walk" },
          operation,
        ],
      },
    });
    expect(owned.kind).toBe("clarification");

    const malformed = buildGoalPlanFromSemantic({
      ...base,
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: goalChange,
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations: [{ ...operation, incoming_alias: "meditation" }],
      },
    });
    expect(malformed.kind).toBe("clarification");
  });

  it("rewrites a unique new-goal alias dependency to its producer operation id", () => {
    const semantic = (operations: SolGoalSemanticOperation[]) => buildGoalPlanFromSemantic({
      planId: "33333333-3333-4333-8333-333333333333",
      originatingMessageSid: "SMwedding",
      nowMs: Date.parse("2026-12-10T19:00:00.000Z"),
      activeGoalIds: [],
      suppliedPlanIds: [],
      goals: [],
      semantic: {
        version: "sol_goal_change_semantic_v1",
        disposition: "authorized",
        confirms_plan_id: null,
        supersedes_plan_id: null,
        roster_scope: "named",
        answer_target: { kind: "none", plan_id: null, goal_id: null },
        goal_change: {
          intent: "add_coached",
          candidate_behavior_statement: null,
          needs_clarification: false,
          requires_confirmation: false,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          reverts_active_temporary_overlay: false,
          member_meaning_summary: null,
          temporary_duration_kind: "unspecified",
          temporary_duration_days: null,
          temporary_weekday: null,
          temporary_end_local_date: null,
          goal_id: null,
          pause_goal_id: null,
          cadence: null,
        },
        concurrent_meaning: { planned_interruption: false, accountability_update: false },
        operations,
      },
    });
    const purpose = "Be ready for my sister's wedding in June";
    const wedding = semantic([
      { op_id: "a1", type: "create_active", authority: "authorized", action: "Lift weights when I can", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "a2", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: purpose, depends_on: ["new:1"], missing: null, group: null },
      { op_id: "a3", type: "create_active", authority: "authorized", action: "Walk the dog after dinner", title: "Dog walk", cadence: "non_daily", goal_id: null, alias: "new:2", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "a4", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:2", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: purpose, depends_on: ["new:2"], missing: null, group: null },
    ]);
    expect(wedding.kind).toBe("authorized");
    if (wedding.kind !== "authorized") return;
    const ops = wedding.authorization.canonical.operations;
    expect(ops.find((operation) => operation.op_id === "a2")?.depends_on).toEqual(["a1"]);
    expect(ops.find((operation) => operation.op_id === "a4")?.depends_on).toEqual(["a3"]);
    expect(ops.filter((operation) => operation.type === "create_active").map((operation) => operation.cadence)).toEqual(["non_daily", "non_daily"]);
    expect(ops.filter((operation) => operation.type === "purpose").map((operation) => operation.purpose_text)).toEqual([purpose, purpose]);
    expect(validateGoalPlanAuthorization(wedding.authorization)).toEqual({ ok: true });

    const later = semantic([
      { op_id: "p1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Strength", depends_on: ["new:1"], missing: null, group: null },
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
    ]);
    expect(later.kind).toBe("authorized");
    if (later.kind === "authorized") {
      expect(later.authorization.canonical.operations.find((operation) => operation.op_id === "p1")?.depends_on).toEqual(["c1"]);
    }

    const alreadyId = semantic([
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "p1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Strength", depends_on: ["c1", "new:1"], missing: null, group: null },
    ]);
    expect(alreadyId.kind).toBe("authorized");
    if (alreadyId.kind === "authorized") {
      expect(alreadyId.authorization.canonical.operations.find((operation) => operation.op_id === "p1")?.depends_on).toEqual(["c1"]);
    }

    const ambiguous = semantic([
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "c2", type: "create_active", authority: "authorized", action: "Walk", title: "Walk", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "p1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Strength", depends_on: ["new:1"], missing: null, group: null },
    ]);
    expect(ambiguous.kind).toBe("clarification");

    const unknown = semantic([
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "p1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:9", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Strength", depends_on: ["new:9"], missing: null, group: null },
    ]);
    expect(unknown.kind).toBe("clarification");

    const self = semantic([
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: "new:1", target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: ["new:1"], missing: null, group: null },
    ]);
    expect(self.kind).toBe("clarification");

    const captured = semantic([
      { op_id: "c1", type: "create_active", authority: "authorized", action: "Lift", title: "Lift", cadence: "non_daily", goal_id: null, alias: null, target_alias: null, incoming_goal_id: null, incoming_alias: null, purpose_posture: null, purpose_text: null, depends_on: [], missing: null, group: null },
      { op_id: "p1", type: "purpose", authority: "authorized", action: null, title: null, cadence: null, goal_id: null, alias: null, target_alias: "new:1", incoming_goal_id: null, incoming_alias: null, purpose_posture: "established", purpose_text: "Strength", depends_on: ["new:1"], missing: null, group: null },
    ]);
    expect(captured.kind).toBe("clarification");
  });
});

describe("goal plan migration source", () => {
  it("protects the saver and does not open execution to client roles", () => {
    expect(MIGRATION).toContain("CREATE OR REPLACE FUNCTION public.v2_execute_goal_plan(");
    expect(MIGRATION).toContain("CREATE OR REPLACE FUNCTION public.v2_save_inbound_accepted_decision(");
    expect(MIGRATION).toContain("clock_timestamp()");
    expect(MIGRATION).toContain("gp2:");
    expect(MIGRATION).toContain("compound_plan_singular_blocked");
    expect(MIGRATION).toContain("v2_save_tokenless_accepted_decision");
    expect(MIGRATION).toContain("goal_plan_receipt");
    expect(MIGRATION).toContain("text_schedule_result");
    expect(MIGRATION).toContain("text_schedule_plan");
    expect(MIGRATION).toContain("SECURITY INVOKER");
    expect(MIGRATION).toContain("SET search_path = public");
    expect(MIGRATION).toContain("REVOKE ALL ON FUNCTION public.v2_execute_goal_plan(text, text, uuid, integer)");
    expect(MIGRATION).toContain("FROM PUBLIC, anon, authenticated");
    expect(MIGRATION).toContain("GRANT EXECUTE ON FUNCTION public.v2_execute_goal_plan(text, text, uuid, integer)");
    expect(MIGRATION).toContain("TO service_role");
    expect(MIGRATION).not.toMatch(/GRANT\s+EXECUTE[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/i);
    expect(MIGRATION).toContain("v2_claim_inbound_member_turn");
    expect(MIGRATION).toContain("earlier_eligible");
    expect(MIGRATION).toContain("sms_consent_boundary");
    expect(MIGRATION).not.toMatch(/CREATE\s+TABLE/i);
    expect(MIGRATION).not.toMatch(/^\s*COMMIT\s*;/m);
  });
});
