import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import type { AcceptedCoachingDecision, AcceptedPendingBinding } from "@/lib/inbound-sol-accepted-decision";
import { ACCEPTED_COACHING_DECISION_VERSION } from "@/lib/inbound-sol-accepted-decision";
import {
  emptySolGoalChangeSemanticResult,
  type SolGoalChangeSemanticGoalChange,
  type SolGoalChangeSemanticResult,
} from "@/lib/sol-goal-change-semantic";
import { SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT } from "@/lib/sol-goal-change-semantic-interpreter";
import { tryBuildAuthorizedGoalChangeWriterFailureFallback } from "@/lib/sol-goal-change-confirmation-guard";
import type { AppliedGoalOutcome, GoalOperationResult, MemberGoalRecord } from "@/lib/v2-goal-operations";

const rpc = vi.hoisted(() => vi.fn());
const readActiveGoals = vi.hoisted(() => vi.fn());
const readAllNonDeletedGoals = vi.hoisted(() => vi.fn());
const readCoachedGoalCap = vi.hoisted(() => vi.fn());
const readGoalForMember = vi.hoisted(() => vi.fn());
const runGoalOperation = vi.hoisted(() => vi.fn());
const loadCommitmentById = vi.hoisted(() => vi.fn());
const releaseObsoleteBlockerWindowForRefine = vi.hoisted(() => vi.fn());
const refreshDrafts = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    rpc,
    from: () => {
      throw new Error("unexpected_table_access");
    },
  },
}));

vi.mock("@/lib/sol-goal-change-tto-draft-refresh", () => ({
  refreshUnsentTtoDraftsAfterRelationshipChange: refreshDrafts,
}));

vi.mock("@/lib/v2-goal-operations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-goal-operations")>();
  return {
    ...actual,
    readActiveGoals,
    readAllNonDeletedGoals,
    readCoachedGoalCap,
    readGoalForMember,
    runGoalOperation,
  };
});

vi.mock("@/lib/v2-commitment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment")>();
  return {
    ...actual,
    loadCommitmentById,
    releaseObsoleteBlockerWindowForRefine,
  };
});

import { applyAcceptedGoalChange } from "@/lib/inbound-sol-goal-apply";

const TURN = { messageSid: "SMturn", token: "token-1" };
const CANDIDATE = "Walk twenty minutes three days a week";

function memberGoal(
  id: string,
  statement: string,
  status: MemberGoalRecord["status"] = "active",
  cadenceKind: MemberGoalRecord["cadenceKind"] = "unspecified"
): MemberGoalRecord {
  return {
    id,
    clerkUserId: "user-1",
    status,
    title: statement,
    behaviorStatement: statement,
    cadenceKind,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "T1",
    startedAt: "2026-12-01T00:00:00.000Z",
    endedAt: null,
  };
}

function applied(args: {
  outcome: AppliedGoalOutcome;
  operation: string;
  commitmentId: string;
  incomingCommitmentId?: string | null;
  statement: string;
}): GoalOperationResult {
  return {
    status: "applied",
    outcome: args.outcome,
    operation: args.operation,
    original: {
      commitmentId: args.commitmentId,
      behaviorStatement: args.statement,
      previousBehaviorStatement: null,
      goalStatus: "active",
      updatedAt: "T2",
      incomingCommitmentId: args.incomingCommitmentId ?? null,
      incomingBehaviorStatement: args.incomingCommitmentId ? args.statement : null,
      incomingGoalStatus: args.incomingCommitmentId ? "active" : null,
      incomingUpdatedAt: args.incomingCommitmentId ? "T2" : null,
      appliedAt: "T2",
    },
    current: {
      behaviorStatement: args.statement,
      goalStatus: "active",
      updatedAt: "T2",
      deleted: false,
      incomingBehaviorStatement: null,
      incomingGoalStatus: null,
      incomingUpdatedAt: null,
      incomingDeleted: false,
      activeCount: 2,
    },
  };
}

function commitment(args: {
  id: string;
  updatedAt?: string;
  statement?: string;
  objective?: string | null;
  posture?: string | null;
  pending?: { intent: string; candidate: string; cadence?: "daily" | "non_daily" } | null;
}): ActiveV2CommitmentRow {
  const pending = args.pending;
  return {
    id: args.id,
    clerk_user_id: "user-1",
    status: "active",
    behavior_statement: args.statement ?? "Run three times a week",
    title: "Run",
    updated_at: args.updatedAt ?? "T1",
    overarching_objective: args.objective ?? null,
    objective_posture: args.posture ?? null,
    pending_resolution_kind: pending ? "commitment_tighten" : null,
    pending_resolution_created_at: pending ? "2026-12-01T00:00:00.000Z" : null,
    pending_resolution_expires_at: pending ? "2099-01-01T00:00:00.000Z" : null,
    pending_resolution_payload: pending
      ? {
          source: "sms_inbound",
          detected_intent: "sms_tighten_request",
          raw_user_text: "yes",
          inbound_message_sid: "SMpending",
          sms_state: "awaiting_confirmation",
          sol_goal_intent: pending.intent,
          candidate_behavior_statement: pending.candidate,
          ...(pending.cadence ? { cadence_kind: pending.cadence } : {}),
        }
      : null,
  } as ActiveV2CommitmentRow;
}

function change(patch: Partial<SolGoalChangeSemanticGoalChange>): SolGoalChangeSemanticResult {
  const base = emptySolGoalChangeSemanticResult();
  return { ...base, goal_change: { ...base.goal_change, ...patch } };
}

function decision(args: {
  goalChange: Partial<SolGoalChangeSemanticGoalChange>;
  binding?: AcceptedPendingBinding | null;
  objectiveBinding?: AcceptedCoachingDecision["objective_binding"];
}): AcceptedCoachingDecision {
  return {
    version: ACCEPTED_COACHING_DECISION_VERSION,
    goal_change: change(args.goalChange),
    goal_request_id: "req-1",
    brief: null,
    accomplishment_ids: [],
    pending_binding: args.binding ?? null,
    objective_binding: args.objectiveBinding,
  };
}

function pendingBinding(args: {
  commitmentId: string;
  intent: string;
  candidate?: string;
  outgoingId?: string | null;
}): AcceptedPendingBinding {
  return {
    commitment_id: args.commitmentId,
    inbound_message_sid: "SMpending",
    candidate: args.candidate ?? "",
    expected_updated_at: "T1",
    intent: args.intent,
    outgoing_commitment_id: args.outgoingId ?? null,
    outgoing_expected_updated_at: args.outgoingId ? "T1" : null,
  };
}

beforeEach(() => {
  rpc.mockReset();
  readActiveGoals.mockReset();
  readAllNonDeletedGoals.mockReset();
  readCoachedGoalCap.mockReset();
  readGoalForMember.mockReset();
  runGoalOperation.mockReset();
  loadCommitmentById.mockReset();
  releaseObsoleteBlockerWindowForRefine.mockReset();
  refreshDrafts.mockClear();
  rpc.mockResolvedValue({ data: [{ outcome: "applied", current_updated_at: "T3" }], error: null });
  readCoachedGoalCap.mockResolvedValue({ ok: true, cap: 3 });
  readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [] });
  readActiveGoals.mockResolvedValue({ ok: true, goals: [] });
  readGoalForMember.mockResolvedValue({ ok: true, goal: null });
  loadCommitmentById.mockResolvedValue({ ok: true, commitment: null });
});

describe("larger aspirations", () => {
  it("saves an objective without changing the actionable behavior", async () => {
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({ id: "goal-run", updatedAt: "T1" }),
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "The aim is to lose 30 pounds",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: "goal-run",
        },
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.objective_outcome).toBe("applied");
    expect(result.objective_goal_id).toBe("goal-run");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({
        p_commitment_id: "goal-run",
        p_posture: "established",
        p_objective_text: "Lose 30 pounds",
        p_expected_updated_at: "T1",
      })
    );
    const args = rpc.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.p_behavior_statement).toBeUndefined();
  });

  it("confirms the pending goal at its original version, then saves the aim at the later version", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        pending: !operated && commitmentId === "goal-run" ? { intent: "pause", candidate: "" } : null,
        objective: operated && commitmentId === "goal-run" ? null : null,
      }),
    }));
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: memberGoal("goal-run", "Run three times a week", "paused"),
    });
    runGoalOperation.mockImplementation(async (input: { expectedUpdatedAt?: string; commitmentId?: string }) => {
      expect(input.expectedUpdatedAt).toBe("T1");
      expect(input.commitmentId).toBe("goal-run");
      operated = true;
      return applied({
        outcome: "paused",
        operation: "pause",
        commitmentId: "goal-run",
        statement: "Run three times a week",
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes, and the aim is to finish a 5K",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "pause",
          goal_id: "goal-run",
          confirms_existing_pending: true,
          objective_posture: "established",
          objective_text: "Finish a 5K",
          objective_goal_id: "goal-run",
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "pause" }),
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("pause");
    expect(result.objective_outcome).toBe("applied");
    expect(result.objective_goal_id).toBe("goal-run");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({
        p_commitment_id: "goal-run",
        p_expected_updated_at: "T2",
      })
    );
  });

  it("does not attach an unnamed aim to another goal when creation fails", async () => {
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({ id: commitmentId, statement: "Practice guitar" }),
    }));
    runGoalOperation.mockResolvedValue({
      status: "rejected",
      outcome: "conflict_stale",
      operation: "create_active",
      current: {
        behaviorStatement: null,
        goalStatus: null,
        updatedAt: null,
        deleted: false,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        incomingDeleted: null,
        activeCount: 1,
      },
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lose 30 pounds, so I will walk",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: CANDIDATE,
          cadence: "daily",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: null,
        },
      }),
      turn: TURN,
    });
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.objective_outcome).toBe("skipped");
    expect(result.objective_goal_id).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("attaches an unnamed aim only to the goal created on this turn", async () => {
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({ id: commitmentId, statement: commitmentId === "goal-new" ? CANDIDATE : "Practice guitar" }),
    }));
    readGoalForMember.mockImplementation(async (_clerk: string, id: string) => ({
      ok: true as const,
      goal: memberGoal(id, id === "goal-new" ? CANDIDATE : "Practice guitar", "active", id === "goal-new" ? "daily" : "unspecified"),
    }));
    runGoalOperation.mockResolvedValue(
      applied({ outcome: "created", operation: "create_active", commitmentId: "goal-new", statement: CANDIDATE })
    );
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lose 30 pounds, so I will walk",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: CANDIDATE,
          cadence: "daily",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: null,
        },
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("create_active");
    expect(result.objective_goal_id).toBe("goal-new");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({ p_commitment_id: "goal-new", p_objective_text: "Lose 30 pounds" })
    );
  });

  it("keeps a named aim on that goal when a different goal is created", async () => {
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-guitar", "Practice guitar")] });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({ id: commitmentId }),
    }));
    readGoalForMember.mockImplementation(async (_clerk: string, id: string) => ({
      ok: true as const,
      goal: memberGoal(id, id === "goal-new" ? CANDIDATE : "Practice guitar", "active", id === "goal-new" ? "daily" : "unspecified"),
    }));
    runGoalOperation.mockResolvedValue(
      applied({ outcome: "created", operation: "create_active", commitmentId: "goal-new", statement: CANDIDATE })
    );
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Add walking, and guitar is so I can play a song",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: CANDIDATE,
          cadence: "daily",
          objective_posture: "established",
          objective_text: "Play a song I wrote",
          objective_goal_id: "goal-guitar",
        },
        objectiveBinding: { goal_id: "goal-guitar", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.active_commitment_id).toBe("goal-new");
    expect(result.objective_goal_id).toBe("goal-guitar");
    expect(rpc.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ p_commitment_id: "goal-guitar" }));
  });

  it("attaches an unnamed aim to the replacement, not the goal left active", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        statement: commitmentId === "goal-read" ? CANDIDATE : "Run three times a week",
        pending: !operated && commitmentId === "goal-run"
          ? { intent: "saved_replace", candidate: CANDIDATE, cadence: "daily" as const }
          : null,
      }),
    }));
    readGoalForMember.mockImplementation(async (_clerk: string, id: string) => ({
      ok: true as const,
      goal: memberGoal(
        id,
        id === "goal-read" ? CANDIDATE : "Run three times a week",
        "active",
        id === "goal-read" ? "daily" : "unspecified"
      ),
    }));
    runGoalOperation.mockImplementation(async () => {
      operated = true;
      return applied({
        outcome: "replaced",
        operation: "replace_with_new",
        commitmentId: "goal-run",
        incomingCommitmentId: "goal-read",
        statement: CANDIDATE,
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes, replace running",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "saved_replace",
          goal_id: "goal-run",
          pause_goal_id: "goal-run",
          confirms_existing_pending: true,
          candidate_behavior_statement: CANDIDATE,
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: null,
        },
        binding: pendingBinding({
          commitmentId: "goal-run",
          intent: "saved_replace",
          candidate: CANDIDATE,
          outgoingId: "goal-run",
        }),
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("replace");
    expect(result.objective_goal_id).toBe("goal-read");
    expect(rpc.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ p_commitment_id: "goal-read", p_expected_updated_at: "T2" })
    );
  });

  it("does not move a named aim onto the replacement", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week")],
    });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week")],
    });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        pending: !operated && commitmentId === "goal-run"
          ? { intent: "saved_replace", candidate: CANDIDATE, cadence: "daily" as const }
          : null,
      }),
    }));
    readGoalForMember.mockImplementation(async (_clerk: string, id: string) => ({
      ok: true as const,
      goal: memberGoal(
        id,
        id === "goal-read" ? CANDIDATE : "Run three times a week",
        "active",
        id === "goal-read" ? "daily" : "unspecified"
      ),
    }));
    runGoalOperation.mockImplementation(async () => {
      operated = true;
      return applied({
        outcome: "replaced",
        operation: "replace_with_new",
        commitmentId: "goal-run",
        incomingCommitmentId: "goal-read",
        statement: CANDIDATE,
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "saved_replace",
          goal_id: "goal-run",
          pause_goal_id: "goal-run",
          confirms_existing_pending: true,
          candidate_behavior_statement: CANDIDATE,
          objective_posture: "established",
          objective_text: "Finish a 5K",
          objective_goal_id: "goal-run",
        },
        binding: pendingBinding({
          commitmentId: "goal-run",
          intent: "saved_replace",
          candidate: CANDIDATE,
          outgoingId: "goal-run",
        }),
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.active_commitment_id).toBe("goal-read");
    expect(result.objective_goal_id).toBe("goal-run");
  });

  it("reports a stale aim and does not write it", async () => {
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({
        id: "goal-run",
        objective: "Finish a 5K",
        posture: "established",
      }),
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Actually I want to lose 30 pounds",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: "goal-run",
        },
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.objective_outcome).toBe("stale");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("reports an unsuccessful aim write from the database receipt", async () => {
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({ id: "goal-run" }),
    });
    rpc.mockResolvedValue({ data: [{ outcome: "turn_lost", current_updated_at: null }], error: null });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Lose 30 pounds",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: "goal-run",
        },
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.objective_outcome).toBe("unsuccessful");
  });

  it("reports a replay when the aim is already stored", async () => {
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({
        id: "goal-run",
        objective: "Lose 30 pounds",
        posture: "established",
      }),
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Lose 30 pounds",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: "goal-run",
        },
        objectiveBinding: {
          goal_id: "goal-run",
          seen_posture: "established",
          seen_text: "Lose 30 pounds",
        },
      }),
      turn: TURN,
    });
    expect(result.objective_outcome).toBe("replayed");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("leaves an ambiguous aim unwritten", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I have some bigger reason",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          needs_clarification: false,
          objective_posture: null,
          objective_text: null,
          objective_goal_id: null,
        },
      }),
      turn: TURN,
    });
    expect(result.objective_outcome).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
    expect(runGoalOperation).not.toHaveBeenCalled();
  });

  it("skips an aim that is not bound to the named goal", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Lose 30 pounds",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: "goal-guitar",
        },
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.objective_outcome).toBe("skipped");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not save an aim before onboarding is complete", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lose 30 pounds",
      onboardingCompleted: false,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: CANDIDATE,
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: null,
        },
      }),
      turn: TURN,
    });
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.objective_outcome).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
    expect(runGoalOperation).not.toHaveBeenCalled();
  });

  it("refines the action and leaves the stored aim untouched", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-run", "Run three times a week")] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-run", "Run three times a week")] });
    releaseObsoleteBlockerWindowForRefine.mockResolvedValue("T1");
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        objective: "Finish a 5K",
        posture: "established",
        pending: !operated ? { intent: "refine", candidate: "Run twice a week" } : null,
      }),
    }));
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: memberGoal("goal-run", "Run twice a week"),
    });
    runGoalOperation.mockImplementation(async (input: { kind: string; commitmentId: string; behaviorStatement: string }) => {
      expect(input.kind).toBe("refine");
      expect(input.commitmentId).toBe("goal-run");
      expect(input.behaviorStatement).toBe("Run twice a week");
      operated = true;
      return applied({
        outcome: "refined",
        operation: "refine",
        commitmentId: "goal-run",
        statement: "Run twice a week",
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes, twice a week",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "refine",
          goal_id: "goal-run",
          confirms_existing_pending: true,
          candidate_behavior_statement: "Run twice a week",
          objective_posture: null,
          objective_goal_id: null,
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "refine", candidate: "Run twice a week" }),
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("refine");
    expect(result.objective_outcome).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refines the action and writes the named aim onto that same goal", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-run", "Run three times a week")] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-run", "Run three times a week")] });
    releaseObsoleteBlockerWindowForRefine.mockResolvedValue("T1");
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        pending: !operated ? { intent: "refine", candidate: "Run twice a week" } : null,
      }),
    }));
    readGoalForMember.mockResolvedValue({ ok: true, goal: memberGoal("goal-run", "Run twice a week") });
    runGoalOperation.mockImplementation(async () => {
      operated = true;
      return applied({
        outcome: "refined",
        operation: "refine",
        commitmentId: "goal-run",
        statement: "Run twice a week",
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes, twice a week, so I can finish a 5K",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "refine",
          goal_id: "goal-run",
          confirms_existing_pending: true,
          candidate_behavior_statement: "Run twice a week",
          objective_posture: "established",
          objective_text: "Finish a 5K",
          objective_goal_id: "goal-run",
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "refine", candidate: "Run twice a week" }),
        objectiveBinding: { goal_id: "goal-run", seen_posture: null, seen_text: null },
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("refine");
    expect(result.objective_outcome).toBe("applied");
    expect(result.objective_goal_id).toBe("goal-run");
    expect(rpc.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ p_commitment_id: "goal-run", p_expected_updated_at: "T2" })
    );
  });
});

describe("one goal operation", () => {
  it("asks which of two goal operations to handle and applies neither", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Pause running and change guitar to fifteen minutes",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "none",
          needs_clarification: true,
          candidate_behavior_statement: null,
          goal_id: null,
          pause_goal_id: null,
          confirms_existing_pending: false,
          rejects_existing_pending: false,
          modifies_existing_pending_candidate: false,
          member_meaning_summary: "Pause running and change guitar to fifteen minutes",
        },
      }),
      turn: TURN,
    });
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.goal_change_confirmation_authorized).toBe(false);
    expect(result.mutation_result).toBe("unchanged");
    expect(result.goal_change_clarification_summary).toBe(
      "Pause running and change guitar to fifteen minutes"
    );
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(tryBuildAuthorizedGoalChangeWriterFailureFallback(result)).toBeNull();
  });

  it("does not confirm one operation after the interpreter asked for clarification", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Pause running and change guitar",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "pause",
          goal_id: "goal-run",
          needs_clarification: true,
          confirms_existing_pending: true,
          member_meaning_summary: "Pause running and change guitar to fifteen minutes",
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "pause" }),
      }),
      turn: TURN,
    });
    expect(result.goal_change_clarification_summary).toContain("Pause running");
    expect(result.applied_operation).toBeUndefined();
    expect(runGoalOperation).not.toHaveBeenCalled();
  });

  it("pauses one goal while leaving the other goal unchanged", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week"), memberGoal("goal-guitar", "Practice guitar")],
    });
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        pending: !operated && commitmentId === "goal-run" ? { intent: "pause", candidate: "" } : null,
      }),
    }));
    readGoalForMember.mockImplementation(async (_clerk: string, id: string) => ({
      ok: true as const,
      goal: memberGoal(id, id === "goal-run" ? "Run three times a week" : "Practice guitar", id === "goal-run" ? "paused" : "active"),
    }));
    runGoalOperation.mockImplementation(async (input: { kind: string; commitmentId: string }) => {
      operated = true;
      return applied({
        outcome: "paused",
        operation: input.kind,
        commitmentId: input.commitmentId,
        statement: "Run three times a week",
      });
    });
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Pause running but keep guitar",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "pause",
          goal_id: "goal-run",
          confirms_existing_pending: true,
          needs_clarification: false,
          member_meaning_summary: "Pause running and keep guitar as it is",
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "pause" }),
      }),
      turn: TURN,
    });
    expect(result.applied_operation).toBe("pause");
    expect(result.active_commitment_id).toBe("goal-run");
    expect(runGoalOperation).toHaveBeenCalledTimes(1);
    expect(runGoalOperation.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ kind: "pause", commitmentId: "goal-run" })
    );
    expect(result.goal_change_clarification_summary).toBeUndefined();
  });

  it("writes the agreed non-daily frequency and does not invent one when frequency is unclear", async () => {
    readActiveGoals.mockResolvedValue({ ok: true, goals: [] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [] });
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: { ...memberGoal("goal-new", "Lift weights three times a week"), cadenceKind: "non_daily" },
    });
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({ id: "goal-new", statement: "Lift weights three times a week" }),
    });
    runGoalOperation.mockResolvedValue(
      applied({
        outcome: "created",
        operation: "create_active",
        commitmentId: "goal-new",
        statement: "Lift weights three times a week",
      })
    );
    const created = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lift weights three times a week.",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: "Lift weights three times a week",
          cadence: "non_daily",
          needs_clarification: false,
        },
      }),
      turn: TURN,
    });
    expect(created.applied_operation).toBe("create_active");
    expect(runGoalOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "create_active", cadenceKind: "non_daily" }),
      TURN
    );

    runGoalOperation.mockClear();
    const unclear = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to get in better shape.",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: "Get in better shape",
          cadence: null,
          needs_clarification: true,
        },
      }),
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(unclear.goal_change_apply_authorized).toBe(false);

    const acceptedWithoutCadence = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want a new goal.",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: "Get in better shape",
          cadence: null,
          needs_clarification: false,
          member_meaning_summary: "A new goal without an agreed frequency",
        },
      }),
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(acceptedWithoutCadence.goal_change_apply_authorized).toBe(false);
    expect(acceptedWithoutCadence.goal_change_clarification_summary).toBe(
      "A new goal without an agreed frequency"
    );
  });

  it("binds a confirmed cadence to the pending candidate, not the later reply", async () => {
    let operated = false;
    readActiveGoals.mockResolvedValue({ ok: true, goals: [memberGoal("goal-run", "Run three times a week")] });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [memberGoal("goal-run", "Run three times a week")],
    });
    releaseObsoleteBlockerWindowForRefine.mockResolvedValue("T1");
    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        updatedAt: operated ? "T2" : "T1",
        pending: !operated
          ? { intent: "refine", candidate: "Run twice a week", cadence: "non_daily" }
          : null,
      }),
    }));
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: { ...memberGoal("goal-run", "Run twice a week"), cadenceKind: "non_daily" },
    });
    runGoalOperation.mockImplementation(async () => {
      operated = true;
      return applied({
        outcome: "refined",
        operation: "refine",
        commitmentId: "goal-run",
        statement: "Run twice a week",
      });
    });
    await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes, every day",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "refine",
          goal_id: "goal-run",
          confirms_existing_pending: true,
          candidate_behavior_statement: "Run twice a week",
          cadence: "daily",
        },
        binding: pendingBinding({ commitmentId: "goal-run", intent: "refine", candidate: "Run twice a week" }),
      }),
      turn: TURN,
    });
    expect(runGoalOperation.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ kind: "refine", cadenceKind: "non_daily" })
    );
  });

  it("does not create a goal from a pending candidate that has no agreed cadence", async () => {
    readActiveGoals.mockResolvedValue({
      ok: true,
      goals: [
        memberGoal("goal-a", "Read"),
        memberGoal("goal-b", "Walk"),
        memberGoal("goal-c", "Lift"),
      ],
    });
    readAllNonDeletedGoals.mockResolvedValue({
      ok: true,
      goals: [
        memberGoal("goal-a", "Read"),
        memberGoal("goal-b", "Walk"),
        memberGoal("goal-c", "Lift"),
      ],
    });
    const atCapacity = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I also want to meditate.",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: "Meditate",
          cadence: null,
          needs_clarification: false,
          pause_goal_id: "goal-a",
        },
      }),
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(atCapacity.goal_change_apply_authorized).toBe(false);

    loadCommitmentById.mockImplementation(async ({ commitmentId }: { commitmentId: string }) => ({
      ok: true as const,
      commitment: commitment({
        id: commitmentId,
        pending: commitmentId === "goal-a" ? { intent: "saved_replace", candidate: "Meditate" } : null,
      }),
    }));
    const confirmed = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Yes",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "saved_replace",
          goal_id: "goal-a",
          confirms_existing_pending: true,
          candidate_behavior_statement: "Meditate",
          cadence: "daily",
        },
        binding: pendingBinding({
          commitmentId: "goal-a",
          intent: "saved_replace",
          candidate: "Meditate",
          outgoingId: "goal-a",
        }),
      }),
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(confirmed.goal_change_apply_authorized).toBe(false);
  });

  it("tells the interpreter that one pause is not two operations", () => {
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Pausing one goal and leaving another as it is, is one pause operation"
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Put every material permanent goal instruction in operations"
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain("Do not invent which goal");
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "I want to read for 10 minutes every day."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "I want to lift weights three times a week."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "I want to finish my certification by June."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain("Do not guess daily");
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Make lifting for 20 minutes my goal."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "A missing frequency is not a missing essential fact."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "An expression of interest does not establish an Action Goal."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain("I want to exercise.");
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "Let's make walking my goal."
    );
    expect(SOL_GOAL_CHANGE_SEMANTIC_INTERPRETER_SYSTEM_PROMPT).toContain(
      "I want to floss my teeth every night."
    );
  });

  it("hands a compound clarification to the writer without authorizing it", async () => {
    const result = await applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "Start another one.",
      onboardingCompleted: true,
      decision: {
        version: ACCEPTED_COACHING_DECISION_VERSION,
        goal_change: null,
        goal_request_id: "req-1",
        brief: null,
        accomplishment_ids: [],
        goal_interpretation: {
          ...emptySolGoalChangeSemanticResult(),
          goal_change: {
            ...emptySolGoalChangeSemanticResult().goal_change,
            needs_clarification: true,
            member_meaning_summary: "I still need which goal should pause.",
          },
        },
      },
      turn: TURN,
    });
    expect(runGoalOperation).not.toHaveBeenCalled();
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.goal_change_clarification_summary).toBe("I still need which goal should pause.");
  });
});

describe("execution result is not collapsed into unchanged", () => {
  function proveMatch(statement = "Lift weights three times a week") {
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: { ...memberGoal("goal-new", statement), cadenceKind: "non_daily" },
    });
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({ id: "goal-new", statement }),
    });
  }

  function createDecision(extra: Partial<SolGoalChangeSemanticGoalChange> = {}) {
    return decision({
      goalChange: {
        intent: "add_coached",
        candidate_behavior_statement: "Lift weights three times a week",
        cadence: "non_daily",
        needs_clarification: false,
        ...extra,
      },
    });
  }

  async function create(extra: Partial<SolGoalChangeSemanticGoalChange> = {}) {
    return applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lift weights three times a week.",
      onboardingCompleted: true,
      decision: createDecision(extra),
      turn: TURN,
    });
  }

  it("keeps a newly committed goal authorized when the reread matches", async () => {
    proveMatch();
    runGoalOperation.mockResolvedValue(
      applied({
        outcome: "created",
        operation: "create_active",
        commitmentId: "goal-new",
        statement: "Lift weights three times a week",
      })
    );
    const result = await create();
    expect(result.goal_change_apply_authorized).toBe(true);
    expect(result.mutation_result).toBe("applied");
    expect(result.execution_observation).toBe("verified");
    expect(result.canonical_behavior_statement).toBe("Lift weights three times a week");
    expect(refreshDrafts).toHaveBeenCalledTimes(1);
    expect(runGoalOperation).toHaveBeenCalledTimes(1);
    expect(runGoalOperation.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ requestId: "req-1" })
    );
  });

  it("records a committed create when the current goal cannot be reread, and does not attach an aim", async () => {
    readGoalForMember.mockResolvedValue({ ok: false, goal: null });
    runGoalOperation.mockResolvedValue(
      applied({
        outcome: "created",
        operation: "create_active",
        commitmentId: "goal-new",
        statement: "Lift weights three times a week",
      })
    );
    const result = await create({
      objective_posture: "established",
      objective_text: "Get stronger",
      objective_goal_id: null,
    });
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.mutation_result).toBe("recorded");
    expect(result.execution_observation).toBe("unavailable");
    expect(result.canonical_behavior_statement).toBe("");
    expect(result.objective_outcome).toBe("skipped");
    expect(rpc).not.toHaveBeenCalled();
    expect(refreshDrafts).toHaveBeenCalledTimes(1);
    expect(runGoalOperation).toHaveBeenCalledTimes(1);
  });

  it("records a committed create when the reread shows a different goal", async () => {
    proveMatch("A different goal");
    runGoalOperation.mockResolvedValue(
      applied({
        outcome: "created",
        operation: "create_active",
        commitmentId: "goal-new",
        statement: "Lift weights three times a week",
      })
    );
    const result = await create();
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.mutation_result).toBe("recorded");
    expect(result.execution_observation).toBe("differs");
    expect(result.canonical_behavior_statement).toBe("");
    expect(refreshDrafts).toHaveBeenCalledTimes(1);
  });

  it("treats a verified replay as already committed, and does not refresh an unverified replay", async () => {
    proveMatch();
    runGoalOperation.mockResolvedValue({
      status: "replayed",
      outcome: "replayed",
      operation: "create_active",
      original: {
        commitmentId: "goal-new",
        behaviorStatement: "Lift weights three times a week",
        previousBehaviorStatement: null,
        goalStatus: "active",
        updatedAt: "T2",
        incomingCommitmentId: null,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        appliedAt: "T2",
      },
      current: {
        behaviorStatement: "Lift weights three times a week",
        goalStatus: "active",
        updatedAt: "T2",
        deleted: false,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        incomingDeleted: false,
        activeCount: 1,
      },
    });
    const verified = await create();
    expect(verified.goal_change_apply_authorized).toBe(true);
    expect(verified.mutation_result).toBe("replayed");
    expect(verified.execution_observation).toBe("verified");
    expect(refreshDrafts).toHaveBeenCalledTimes(1);

    refreshDrafts.mockClear();
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: { ...memberGoal("goal-new", "Something else"), cadenceKind: "non_daily" },
    });
    const moved = await create();
    expect(moved.goal_change_apply_authorized).toBe(false);
    expect(moved.mutation_result).toBe("recorded");
    expect(moved.execution_observation).toBe("differs");
    expect(moved.canonical_behavior_statement).toBe("");
    expect(refreshDrafts).not.toHaveBeenCalled();
  });

  it("does not announce an unchanged receipt as a new commit", async () => {
    proveMatch();
    runGoalOperation.mockResolvedValue({
      status: "unchanged",
      outcome: "unchanged",
      operation: "create_active",
      original: {
        commitmentId: "goal-new",
        behaviorStatement: "Lift weights three times a week",
        previousBehaviorStatement: null,
        goalStatus: "active",
        updatedAt: "T2",
        incomingCommitmentId: null,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        appliedAt: null,
      },
      current: {
        behaviorStatement: "Lift weights three times a week",
        goalStatus: "active",
        updatedAt: "T2",
        deleted: false,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        incomingDeleted: false,
        activeCount: 1,
      },
    });
    const same = await create();
    expect(same.goal_change_apply_authorized).toBe(false);
    expect(same.mutation_result).toBe("unchanged");
    expect(same.execution_observation).toBe("verified");
    expect(refreshDrafts).not.toHaveBeenCalled();

    refreshDrafts.mockClear();
    readGoalForMember.mockResolvedValue({ ok: false, goal: null });
    const unread = await create();
    expect(unread.mutation_result).toBe("unchanged");
    expect(unread.execution_observation).toBe("unavailable");
    expect(unread.canonical_behavior_statement).toBe("");
    expect(unread.goal_change_apply_authorized).toBe(false);
    expect(refreshDrafts).not.toHaveBeenCalled();
  });

  it("keeps a lost database response unknown and does not mint another attempt", async () => {
    runGoalOperation.mockResolvedValue({ status: "failed", error: "database_failure" });
    const lost = await create();
    expect(lost.goal_change_apply_authorized).toBe(false);
    expect(lost.mutation_result).toBe("unknown");
    expect(lost.execution_observation).toBe("unknown");
    expect(lost.canonical_behavior_statement).toBe("");
    expect(refreshDrafts).not.toHaveBeenCalled();
    expect(runGoalOperation).toHaveBeenCalledTimes(1);

    runGoalOperation.mockResolvedValue({ status: "invalid_response", error: "invalid_database_response" });
    const missing = await create();
    expect(missing.mutation_result).toBe("unknown");
    expect(refreshDrafts).not.toHaveBeenCalled();
  });

  it("keeps a definitive rejection and a lost processing turn distinct from a save", async () => {
    runGoalOperation.mockResolvedValue({
      status: "rejected",
      outcome: "conflict_stale",
      operation: "create_active",
      current: {
        behaviorStatement: null,
        goalStatus: null,
        updatedAt: null,
        deleted: null,
        incomingBehaviorStatement: null,
        incomingGoalStatus: null,
        incomingUpdatedAt: null,
        incomingDeleted: null,
        activeCount: null,
      },
    });
    const stale = await create();
    expect(stale.goal_change_apply_authorized).toBe(false);
    expect(stale.mutation_result).toBe("unchanged");
    expect(stale.execution_observation).toBeUndefined();
    expect(refreshDrafts).not.toHaveBeenCalled();

    runGoalOperation.mockRejectedValue(new Error("inbound_turn_lost"));
    await expect(create()).rejects.toThrow("inbound_turn_lost");
  });
});

describe("historical create replay purpose", () => {
  function armRoster() {
    readActiveGoals.mockResolvedValue({ ok: true, goals: [] });
    readAllNonDeletedGoals.mockResolvedValue({ ok: true, goals: [] });
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: memberGoal("goal-new", CANDIDATE, "active", "daily"),
    });
  }

  function liveRow(posture: string | null, objective: string | null, updatedAt = "T9") {
    loadCommitmentById.mockResolvedValue({
      ok: true,
      commitment: commitment({
        id: "goal-new",
        statement: CANDIDATE,
        posture,
        objective,
        updatedAt,
      }),
    });
  }

  function createdReceipt(status: "applied" | "replayed") {
    const receipt = applied({
      outcome: "created",
      operation: "create_active",
      commitmentId: "goal-new",
      statement: CANDIDATE,
    });
    if (status === "applied") return receipt;
    return { ...receipt, status: "replayed" as const, outcome: "replayed" as const };
  }

  async function createWithAim() {
    return applyAcceptedGoalChange({
      clerkUserId: "user-1",
      messageSid: "SMturn",
      inboundText: "I want to lose 30 pounds, so I will walk",
      onboardingCompleted: true,
      decision: decision({
        goalChange: {
          intent: "add_coached",
          candidate_behavior_statement: CANDIDATE,
          cadence: "daily",
          needs_clarification: false,
          objective_posture: "established",
          objective_text: "Lose 30 pounds",
          objective_goal_id: null,
        },
      }),
      turn: TURN,
    });
  }

  it("still associates a purpose on a newly authorized create when the live posture is deferred", async () => {
    armRoster();
    liveRow("deferred", null);
    runGoalOperation.mockResolvedValue(createdReceipt("applied"));
    const result = await createWithAim();
    expect(result.mutation_result).toBe("applied");
    expect(result.goal_change_apply_authorized).toBe(true);
    expect(result.objective_outcome).toBe("applied");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({
        p_clerk_user_id: "user-1",
        p_commitment_id: "goal-new",
        p_posture: "established",
        p_objective_text: "Lose 30 pounds",
        p_expected_updated_at: "T9",
      })
    );
  });

  it("recovers a missing purpose on a verified create replay and keeps the live version", async () => {
    armRoster();
    liveRow(null, null, "T9");
    runGoalOperation.mockResolvedValue(createdReceipt("replayed"));
    const result = await createWithAim();
    expect(result.mutation_result).toBe("replayed");
    expect(result.goal_change_apply_authorized).toBe(true);
    expect(result.objective_outcome).toBe("applied");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({
        p_clerk_user_id: "user-1",
        p_commitment_id: "goal-new",
        p_expected_updated_at: "T9",
      })
    );
  });

  it("does not overwrite a newer recorded purpose during a verified create replay", async () => {
    const recorded: Array<{ posture: string; objective: string | null }> = [
      { posture: "deferred", objective: null },
      { posture: "established", objective: "Run a marathon" },
      { posture: "achieved", objective: "Finish a race" },
      { posture: "declined", objective: null },
      { posture: "none", objective: null },
    ];
    for (const item of recorded) {
      rpc.mockClear();
      armRoster();
      liveRow(item.posture, item.objective);
      runGoalOperation.mockResolvedValue(createdReceipt("replayed"));
      const result = await createWithAim();
      expect(result.objective_outcome, item.posture).toBe("stale");
      expect(rpc, item.posture).not.toHaveBeenCalled();
    }
  });

  it("recognizes an identical purpose without another write", async () => {
    armRoster();
    liveRow("established", "Lose 30 pounds");
    runGoalOperation.mockResolvedValue(createdReceipt("replayed"));
    const result = await createWithAim();
    expect(result.objective_outcome).toBe("replayed");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not associate a purpose when the create replay is unverified", async () => {
    armRoster();
    readGoalForMember.mockResolvedValue({
      ok: true,
      goal: memberGoal("goal-new", "A different goal", "active", "daily"),
    });
    liveRow("deferred", null);
    runGoalOperation.mockResolvedValue(createdReceipt("replayed"));
    const result = await createWithAim();
    expect(result.goal_change_apply_authorized).toBe(false);
    expect(result.mutation_result).toBe("recorded");
    expect(result.objective_outcome).toBe("skipped");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("leaves a concurrent purpose change stale instead of applying it", async () => {
    armRoster();
    liveRow(null, null, "T9");
    runGoalOperation.mockResolvedValue(createdReceipt("replayed"));
    rpc.mockResolvedValue({ data: [{ outcome: "stale", current_updated_at: "T10" }], error: null });
    const result = await createWithAim();
    expect(result.objective_outcome).toBe("stale");
    expect(rpc).toHaveBeenCalledWith(
      "v2_apply_sms_goal_objective",
      expect.objectContaining({ p_expected_updated_at: "T9" })
    );
  });
});
