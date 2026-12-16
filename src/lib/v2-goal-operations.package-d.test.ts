import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc },
}));

import { runGoalOperation } from "@/lib/v2-goal-operations";

const rejected = { data: [{ outcome: "invalid_input", operation: "create_active" }], error: null };

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue(rejected);
});

describe("runGoalOperation purpose and roster", () => {
  it("omits purpose and roster unless the caller supplied them", async () => {
    await runGoalOperation({
      kind: "create_active",
      clerkUserId: "user_1",
      requestId: "11111111-1111-4111-8111-111111111111",
      behaviorStatement: "Walk 10,000 steps every day.",
      title: "Walk",
      cadenceKind: "daily",
    });
    const args = rpc.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(rpc.mock.calls[0]?.[0]).toBe("v2_apply_goal_operation");
    expect(args.p_objective_posture).toBeUndefined();
    expect(args.p_objective_text).toBeUndefined();
    expect(args.p_expected_active_roster).toBeUndefined();
  });

  it("passes an explicit clear and a reviewed roster to the canonical function", async () => {
    rpc.mockResolvedValue({ data: [{ outcome: "invalid_input", operation: "replace" }], error: null });
    await runGoalOperation({
      kind: "replace_with_new",
      clerkUserId: "user_1",
      requestId: "11111111-1111-4111-8111-111111111111",
      behaviorStatement: "Walk 10,000 steps every day.",
      title: "Walk",
      outgoingCommitmentId: "22222222-2222-4222-8222-222222222222",
      expectedUpdatedAt: "2026-12-16T12:38:23.730829Z",
      purpose: { posture: "none", text: null },
      expectedActiveRoster: [
        { id: "22222222-2222-4222-8222-222222222222", updatedAt: "2026-12-16T12:38:23.730829Z" },
      ],
    });
    const args = rpc.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.p_objective_posture).toBe("none");
    expect(args.p_objective_text).toBeNull();
    expect(args.p_expected_active_roster).toEqual([
      { id: "22222222-2222-4222-8222-222222222222", updated_at: "2026-12-16T12:38:23.730829Z" },
    ]);
  });

  it("does not pass purpose arguments to the SMS wrapper", async () => {
    await runGoalOperation(
      {
        kind: "refine",
        clerkUserId: "user_1",
        requestId: "11111111-1111-4111-8111-111111111111",
        commitmentId: "22222222-2222-4222-8222-222222222222",
        expectedUpdatedAt: "2026-12-16T12:38:23.730829Z",
        behaviorStatement: "Walk 10,000 steps every day.",
        purpose: { posture: "established", text: "Feel stronger" },
      },
      { messageSid: "SM123", token: null }
    );
    const args = rpc.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(rpc.mock.calls[0]?.[0]).toBe("v2_refine_sms_goal");
    expect(args.p_objective_posture).toBeUndefined();
    expect(args.p_objective_text).toBeUndefined();
    expect(args.p_title).toBeUndefined();
  });
});
