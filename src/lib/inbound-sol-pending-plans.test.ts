import { describe, expect, it } from "vitest";
import { projectCausalPendingPlans } from "@/lib/inbound-sol-relationship-turn";

const NOW = Date.parse("2026-12-11T18:00:00.000Z");
const CURRENT = "2026-12-11T18:00:00.000Z";

function row(
  sid: string,
  receivedAt: string,
  decision: Record<string, unknown> | null
) {
  return { message_sid: sid, received_at: receivedAt, accepted_coaching_decision: decision };
}

function pending(planId: string, expiresAt: string) {
  return {
    goal_plan_authorization: { state: "pending", plan_id: planId },
    goal_plan_pending: { plan_id: planId, expires_at: expiresAt },
  };
}

describe("causal pending goal plans", () => {
  it("keeps the current unresolved plan and drops the others", () => {
    const projected = projectCausalPendingPlans({
      currentSid: "SMcurrent",
      currentReceivedAt: CURRENT,
      nowMs: NOW,
      rows: [
        row("SMfuture", "2026-12-11T18:05:00.000Z", pending("future", "2026-12-18T00:00:00.000Z")),
        row("SMcurrent", CURRENT, pending("self", "2026-12-18T00:00:00.000Z")),
        row("SMopen", "2026-12-11T17:00:00.000Z", pending("open", "2026-12-18T00:00:00.000Z")),
        row("SMexpired", "2026-12-11T16:00:00.000Z", pending("expired", "2026-12-11T17:00:00.000Z")),
        row("SMconsumed", "2026-12-11T15:00:00.000Z", {
          ...pending("consumed", "2026-12-18T00:00:00.000Z"),
          goal_plan_resolution: { status: "consumed", plan_id: "consumed" },
        }),
        row("SMheld", "2026-12-11T14:00:00.000Z", {
          goal_plan_receipt: { plan_id: "committed", operations: [{ op_id: "pause" }] },
          goal_plan_resolution: { status: "consumed", plan_id: "committed" },
          goal_plan_held: {
            plan_id: "held-delete",
            confirmation_text: "Delete the old goal?",
            expires_at: "2026-12-18T00:00:00.000Z",
          },
        }),
        row("SMwithdraw", "2026-12-11T13:00:00.000Z", pending("withdrawn", "2026-12-18T00:00:00.000Z")),
        row("SMlaterclose", "2026-12-11T17:30:00.000Z", {
          goal_plan_predecessors: { withdrawn: { status: "withdrawn", plan_id: "withdrawn" } },
        }),
        row("SMsuper", "2026-12-11T12:00:00.000Z", pending("superseded", "2026-12-18T00:00:00.000Z")),
        row("SMsuperclose", "2026-12-11T12:30:00.000Z", {
          goal_plan_predecessors: { superseded: { status: "superseded", plan_id: "superseded" } },
        }),
      ],
    });
    expect(projected.plans.map((plan) => plan.plan_id)).toEqual(["held-delete", "open"]);
    expect(projected.plans.find((plan) => plan.plan_id === "held-delete")?.summary).toBe("Delete the old goal?");
    expect(projected.plans.find((plan) => plan.plan_id === "open")?.summary).toBe("pending goal change");
  });

  it("still finds the open plan when it is older than a thousand newer rows", () => {
    const older = Array.from({ length: 1001 }, (_, index) =>
      row(
        `SMold${String(index).padStart(4, "0")}`,
        "2026-12-10T12:00:00.000Z",
        pending(`old-${index}`, "2020-01-01T00:00:00.000Z")
      )
    );
    older[0] = row("SMopen", "2026-12-10T11:00:00.000Z", pending("open", "2026-12-18T00:00:00.000Z"));
    const projected = projectCausalPendingPlans({
      currentSid: "SMcurrent",
      currentReceivedAt: CURRENT,
      nowMs: NOW,
      rows: older,
    });
    expect(projected.plans.map((plan) => plan.plan_id)).toEqual(["open"]);
  });

  it("does not treat a same-time later sid as already available", () => {
    const projected = projectCausalPendingPlans({
      currentSid: "SMb",
      currentReceivedAt: CURRENT,
      nowMs: NOW,
      rows: [
        row("SMa", CURRENT, pending("earlier-tie", "2026-12-18T00:00:00.000Z")),
        row("SMc", CURRENT, pending("later-tie", "2026-12-18T00:00:00.000Z")),
      ],
    });
    expect(projected.plans.map((plan) => plan.plan_id)).toEqual(["earlier-tie"]);
  });
});
