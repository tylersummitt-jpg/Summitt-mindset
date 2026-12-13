import { describe, expect, it } from "vitest";
import {
  OBJECTIVE_INQUIRY_BODY_SHA256_KEY,
  OBJECTIVE_INQUIRY_GOAL_ID_KEY,
  objectiveInquiryGoalIdForAcceptedBody,
  proactiveGoalFactsFingerprint,
  type ProactiveCoachedGoal,
} from "@/lib/morning-tto-relationship-packet";
import { hashSmsSnippet } from "@/lib/v2-human-visible-sms/validate-human-visible-sms";
import {
  applySolGoalChangeSemanticAuthorityLaws,
  buildSolGoalChangeSemanticInput,
  emptySolGoalChangeSemanticResult,
} from "@/lib/sol-goal-change-semantic";
import { normalizeObjectiveRequest, objectiveWriteDecision, readStoredObjective } from "@/lib/v2-goal-objective";

function goal(partial: Partial<ProactiveCoachedGoal> & Pick<ProactiveCoachedGoal, "goal_id" | "statement">): ProactiveCoachedGoal {
  return {
    effective_ask: partial.statement,
    temporary_adjustment: null,
    pending_change: null,
    outstanding_question: null,
    recent_accomplishments: [],
    recent_outcomes: [],
    started_at: null,
    ...partial,
  };
}

describe("overarching objective", () => {
  it("keeps an absent objective out of the draft fingerprint", () => {
    const bare = goal({ goal_id: "g1", statement: "Walk daily" });
    const unknown = goal({
      goal_id: "g1",
      statement: "Walk daily",
      objective_posture: null,
      overarching_objective: null,
    });
    expect(proactiveGoalFactsFingerprint([unknown])).toBe(proactiveGoalFactsFingerprint([bare]));
  });

  it("changes the fingerprint when an objective is established", () => {
    const before = goal({ goal_id: "g1", statement: "Walk daily" });
    const after = goal({
      goal_id: "g1",
      statement: "Walk daily",
      objective_posture: "established",
      overarching_objective: "Run a marathon",
    });
    expect(proactiveGoalFactsFingerprint([after])).not.toBe(proactiveGoalFactsFingerprint([before]));
  });

  it("does not present obsolete text for a cleared posture", () => {
    expect(
      readStoredObjective({ objective_posture: "none", overarching_objective: "Run a marathon" })
    ).toEqual({ objectivePosture: "none", overarchingObjective: null });
    expect(
      readStoredObjective({ objective_posture: "achieved", overarching_objective: "Run a marathon" })
    ).toEqual({ objectivePosture: "achieved", overarchingObjective: "Run a marathon" });
  });

  it("rejects an established objective without meaningful text", () => {
    expect(normalizeObjectiveRequest("established", " ")).toBeNull();
    expect(normalizeObjectiveRequest("none", "Run a marathon")?.text).toBeNull();
  });

  it("refuses a stale objective and still accepts an answer after a deferred question", () => {
    expect(
      objectiveWriteDecision({
        seenPosture: null,
        seenText: null,
        livePosture: "established",
        liveText: "Lose twenty pounds",
        requestedPosture: "established",
        requestedText: "Run a marathon",
      })
    ).toBe("refuse");
    expect(
      objectiveWriteDecision({
        seenPosture: null,
        seenText: null,
        livePosture: "deferred",
        liveText: null,
        requestedPosture: "established",
        requestedText: "Run a marathon",
      })
    ).toBe("apply");
  });

  it("drops an objective when the goal is ambiguous", () => {
    const input = buildSolGoalChangeSemanticInput({
      canonicalSavedBehaviorStatement: "Walk daily",
      latestInboundText: "A marathon",
      goalRoster: [
        { goal_id: "run", statement: "Run two miles", status: "active", effective_ask: null },
        { goal_id: "read", statement: "Read five pages", status: "active", effective_ask: null },
      ],
    });
    const parsed = emptySolGoalChangeSemanticResult();
    parsed.goal_change.objective_posture = "established";
    parsed.goal_change.objective_text = "Run a marathon";
    parsed.goal_change.objective_goal_id = null;
    const clamped = applySolGoalChangeSemanticAuthorityLaws(parsed, input);
    expect(clamped.goal_change.objective_posture).toBeNull();
    expect(clamped.goal_change.objective_text).toBeNull();
    expect(clamped.goal_change.objective_goal_id).toBeNull();
  });

  it("does not treat an edited or unsent question body as accepted", () => {
    const asked = "What do you ultimately hope the running is for?";
    const metadata = {
      [OBJECTIVE_INQUIRY_GOAL_ID_KEY]: "run",
      [OBJECTIVE_INQUIRY_BODY_SHA256_KEY]: hashSmsSnippet(asked),
    };
    expect(
      objectiveInquiryGoalIdForAcceptedBody({
        metadata,
        acceptedBody: asked,
        knownGoalIds: ["run"],
      })
    ).toBe("run");
    expect(
      objectiveInquiryGoalIdForAcceptedBody({
        metadata,
        acceptedBody: "Have a good day.",
        knownGoalIds: ["run"],
      })
    ).toBeNull();
    expect(objectiveInquiryGoalIdForAcceptedBody({ metadata: {}, acceptedBody: asked, knownGoalIds: ["run"] })).toBeNull();
  });

  it("keeps a named objective on the existing goal", () => {
    const input = buildSolGoalChangeSemanticInput({
      canonicalSavedBehaviorStatement: "Run two miles",
      latestInboundText: "I want to run a marathon",
      goalRoster: [
        { goal_id: "run", statement: "Run two miles", status: "active", effective_ask: null },
      ],
    });
    const parsed = emptySolGoalChangeSemanticResult();
    parsed.goal_change.objective_posture = "established";
    parsed.goal_change.objective_text = "Run a marathon";
    parsed.goal_change.objective_goal_id = "run";
    const clamped = applySolGoalChangeSemanticAuthorityLaws(parsed, input);
    expect(clamped.goal_change.intent).toBe("none");
    expect(clamped.goal_change.objective_goal_id).toBe("run");
    expect(clamped.goal_change.objective_text).toBe("Run a marathon");
  });
});
