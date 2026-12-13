import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MORNING_BRIEF_INTERPRETER_SYSTEM_PROMPT } from "@/lib/morning-tto-brief-interpreter-v1";
import {
  proactiveGoalFactsFingerprint,
  type ProactiveCoachedGoal,
  type ProactiveIndependentAccomplishment,
} from "@/lib/morning-tto-relationship-packet";
import { MORNING_TTO_SYSTEM_PROMPT } from "@/lib/morning-tto-writer";
import {
  reconsiderationAppliesKeep,
  type TtoInputEvidence,
} from "@/lib/tyler-text-overview-generate";
import {
  reconsiderationInputsChanged,
  scheduledDailyBodyAuthorization,
} from "@/lib/tto-scheduled-generate";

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

function proud(id: string, grounded: string): ProactiveIndependentAccomplishment {
  return {
    win_id: id,
    occurred_on: "2026-06-20",
    grounded,
    kind: "proud_moment",
  };
}

const walking = goal({ goal_id: "goal-walk", statement: "Walk twenty minutes" });

function evidence(goalText: string): TtoInputEvidence {
  return {
    succeeded: false,
    considered_source_ids: ["SM_coach_1"],
    thread_oldest_sent_at: "2026-01-14T12:00:00.000Z",
    omitted_older_turn_count: 0,
    thread_tail: {
      source_id: "SM_coach_1",
      sender: "coach",
      sent_at_utc: "2026-01-14T18:00:00.000Z",
    },
    thread_message_count: 2,
    goal_text: goalText,
    existing_body_sha256: "saved-body",
    existing_body_source: "machine",
    edited_by_tyler: false,
    edited_at: null,
    delivery: {
      utc_instant: "2026-01-15T14:00:00.000Z",
      member_local_date: "2026-01-15",
      batch_date: "2026-01-15",
      effective_local_minute: 540,
      time_zone: "America/New_York",
      send_slot: "morning",
      preference_updated_at: "2026-01-14T12:00:00.000Z",
    },
    attempt_id: "attempt-1",
  };
}

function compare(goalText: string, consideredText: string) {
  return reconsiderationInputsChanged({
    considered: evidence(consideredText),
    failedAttempt: null,
    discovered: [],
    retrieval: "ok",
    goalText,
    goalReadOk: true,
    delivery: {
      utcInstant: "2026-01-15T14:00:00.000Z",
      effectiveLocalMinute: 540,
      timeZone: "America/New_York",
    },
    deliveryReadOk: true,
    scheduleChangedSinceSuccess: false,
    scheduleChangedSinceFailure: false,
    retryAfter: null,
    now: new Date("2026-01-15T14:00:00.000Z"),
  });
}

function authorize(args: { goal: string; stored: string; occurrenceState?: string; editedByTyler?: boolean }) {
  return scheduledDailyBodyAuthorization({
    now: new Date("2026-01-15T14:00:00.000Z"),
    live: {
      utcInstant: "2026-01-15T14:00:00.000Z",
      effectiveLocalMinute: 540,
      timeZone: "America/New_York",
      memberLocalDate: "2026-01-15",
      owner: "morning",
    },
    occurrenceState: args.occurrenceState ?? "generated",
    draft: {
      generationId: "11111111-1111-4111-8111-111111111111",
      body: "See you at the walk.",
      bodyHash: "hash-current",
      bodySource: args.editedByTyler ? "tyler_edit" : "machine",
      editedByTyler: args.editedByTyler === true,
      editedAt: args.editedByTyler ? "2026-01-15T13:00:00.000Z" : null,
    },
    machineShouldSend: true,
    machineNoSendReason: null,
    messageRequiredToday: null,
    metadata: args.editedByTyler
      ? {
          input_evidence: evidence(args.stored),
          tyler_edit_delivery_context: {
            status: "known",
            ...evidence(args.stored).delivery,
            edited_at: "2026-01-15T13:00:00.000Z",
            body_hash: "hash-current",
            edited_by_tyler: true,
            body_source: "tyler_edit",
            generation_id: "11111111-1111-4111-8111-111111111111",
          },
          reconsideration_evidence: {
            ...evidence(args.stored),
            succeeded: true,
            current_body_approval: true,
            existing_body_sha256: "hash-current",
            edited_by_tyler: true,
            existing_body_source: "tyler_edit",
          },
        }
      : {
          scheduled_generation_convention: "member_local_delivery_v1",
          input_evidence: evidence(args.stored),
        },
    currentGoal: args.goal,
    goalReadOk: true,
    conversation: "same",
    retrievalOk: true,
  });
}

describe("independent accomplishment fingerprint", () => {
  it("preserves the previous fingerprint when no independent accomplishment exists", () => {
    const withKind = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday", kind: "goal_win" },
        {
          win_id: "win-2",
          occurred_on: "2026-06-19",
          grounded: "Finished the first month",
          kind: "proud_moment",
        },
      ],
    });
    const withoutKind = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday" },
        { win_id: "win-2", occurred_on: "2026-06-19", grounded: "Finished the first month" },
      ],
    });
    const goalWinOnly = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday", kind: "goal_win" },
      ],
    });
    const goalWinUntyped = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday" },
      ],
    });
    expect(proactiveGoalFactsFingerprint([goalWinOnly])).toBe(proactiveGoalFactsFingerprint([goalWinUntyped]));
    expect(proactiveGoalFactsFingerprint([withKind])).not.toBe(proactiveGoalFactsFingerprint([withoutKind]));
    expect(proactiveGoalFactsFingerprint([withKind])).toContain(
      "win-2@2026-06-19@Finished the first month@proud_moment"
    );
    expect(proactiveGoalFactsFingerprint([withKind])).not.toContain("@goal_win");
    expect(proactiveGoalFactsFingerprint([withKind], [])).not.toContain("independent:v1");
    expect(proactiveGoalFactsFingerprint([], [proud("proud-1", "Helped my sister move")])).toContain(
      "goals:v1 || independent:v1 proud-1@2026-06-20@Helped my sister move@proud_moment"
    );
    expect(proactiveGoalFactsFingerprint([])).toBe("goals:v1");
    const hidden = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday", kind: "goal_win" },
      ],
    });
    const edited = goal({
      goal_id: "goal-walk",
      statement: "Walk twenty minutes",
      recent_accomplishments: [
        { win_id: "win-1", occurred_on: "2026-06-18", grounded: "Walked Monday", kind: "goal_win" },
        {
          win_id: "win-2",
          occurred_on: "2026-06-19",
          grounded: "Finished the first quarter",
          kind: "proud_moment",
        },
      ],
    });
    expect(proactiveGoalFactsFingerprint([hidden])).not.toBe(proactiveGoalFactsFingerprint([withKind]));
    expect(proactiveGoalFactsFingerprint([edited])).not.toBe(proactiveGoalFactsFingerprint([withKind]));
  });

  it("changes the fingerprint when an independent Proud Moment is recorded, edited, or hidden", () => {
    const before = proactiveGoalFactsFingerprint([walking]);
    const recorded = proactiveGoalFactsFingerprint([walking], [proud("proud-1", "Helped my sister move")]);
    const edited = proactiveGoalFactsFingerprint([walking], [proud("proud-1", "Helped my sister move apartments")]);
    const redated = proactiveGoalFactsFingerprint([walking], [
      { ...proud("proud-1", "Helped my sister move"), occurred_on: "2026-06-21" },
    ]);
    const relabeled = proactiveGoalFactsFingerprint([walking], [
      { ...proud("proud-1", "Helped my sister move"), kind: "goal_win" },
    ]);
    const hidden = proactiveGoalFactsFingerprint([walking], []);
    expect(recorded).not.toBe(before);
    expect(recorded).toContain("proud-1@2026-06-20@Helped my sister move@proud_moment");
    expect(edited).not.toBe(recorded);
    expect(redated).not.toBe(recorded);
    expect(relabeled).not.toBe(recorded);
    expect(hidden).toBe(before);
  });

  it("does not change the fingerprint for a replay or the same accomplishment", () => {
    const once = proactiveGoalFactsFingerprint([walking], [proud("proud-1", "Helped my sister move")]);
    const replay = proactiveGoalFactsFingerprint([walking], [proud("proud-1", "Helped my sister move")]);
    expect(replay).toBe(once);
    expect(compare(once, once)).toBe("unchanged");
  });

  it("consolidates several Proud Moments into one reconsideration", () => {
    const before = proactiveGoalFactsFingerprint([walking]);
    const both = proactiveGoalFactsFingerprint(
      [walking],
      [proud("proud-b", "Called my dad"), proud("proud-a", "Helped my sister move")]
    );
    expect(both.match(/independent:v1/g)).toHaveLength(1);
    expect(both.indexOf("proud-a@")).toBeLessThan(both.indexOf("proud-b@"));
    expect(compare(both, before)).toBe("changed");
    expect(compare(both, both)).toBe("unchanged");
  });

  it("keeps Goal Win, outcome, goal, and objective changes on the same fingerprint", () => {
    const base = proactiveGoalFactsFingerprint([walking]);
    const withWin = proactiveGoalFactsFingerprint([
      goal({
        goal_id: "goal-walk",
        statement: "Walk twenty minutes",
        recent_accomplishments: [{ win_id: "win-1", occurred_on: "2026-06-20", grounded: "Walked" }],
      }),
    ]);
    const withOutcome = proactiveGoalFactsFingerprint([
      goal({
        goal_id: "goal-walk",
        statement: "Walk twenty minutes",
        recent_outcomes: [{ id: "evt-1", event_type: "user_yes", occurred_at: "2026-06-20T15:00:00.000Z" }],
      }),
    ]);
    const replaced = proactiveGoalFactsFingerprint([
      goal({ goal_id: "goal-walk", statement: "Walk thirty minutes" }),
    ]);
    const objective = proactiveGoalFactsFingerprint([
      goal({
        goal_id: "goal-walk",
        statement: "Walk twenty minutes",
        objective_posture: "established",
        overarching_objective: "Finish a 5K",
      }),
    ]);
    expect(withWin).not.toBe(base);
    expect(withOutcome).not.toBe(base);
    expect(replaced).not.toBe(base);
    expect(objective).not.toBe(base);
    expect(withWin).not.toContain("independent:v1");
  });
});

describe("scheduled delivery stays on the existing reconsideration rules", () => {
  const before = proactiveGoalFactsFingerprint([walking]);
  const after = proactiveGoalFactsFingerprint([walking], [proud("proud-1", "Helped my sister move")]);

  it("holds a stale body and an already-accepted occurrence, and sends the matching body", () => {
    expect(authorize({ goal: after, stored: before })).toMatchObject({
      action: "hold",
      reason: "body_not_authorized",
    });
    expect(authorize({ goal: after, stored: after }).action).toBe("send");
    expect(authorize({ goal: after, stored: after, occurrenceState: "sent" })).toMatchObject({
      action: "hold",
      reason: "occurrence_sent",
    });
  });

  it("keeps a manually edited body when the fingerprint still matches", () => {
    expect(reconsiderationAppliesKeep({ decision: "replace", preserveTylerEdit: true })).toBe(true);
    expect(reconsiderationAppliesKeep({ decision: "replace", preserveTylerEdit: false })).toBe(false);
    expect(authorize({ goal: after, stored: after, editedByTyler: true }).action).toBe("send");
    expect(authorize({ goal: after, stored: before, editedByTyler: true })).toMatchObject({
      action: "hold",
      reason: "body_not_authorized",
    });
  });
});

describe("proactive prompts and victory routes", () => {
  it("tells Coach Pat that independent accomplishments are context, not extra goals", () => {
    expect(MORNING_TTO_SYSTEM_PROMPT).toContain("independent_accomplishments");
    expect(MORNING_TTO_SYSTEM_PROMPT).toContain("not a Goal Win");
    expect(MORNING_TTO_SYSTEM_PROMPT).toContain("Do not mention one in every text");
    expect(MORNING_BRIEF_INTERPRETER_SYSTEM_PROMPT).toContain("not additional coached goals");
    expect(MORNING_BRIEF_INTERPRETER_SYSTEM_PROMPT).toContain("Do not force one into the plan");
  });

  it("does not send SMS or regenerate from a Victory Room or goal route", () => {
    const routes = [
      "src/app/api/v2/goals/report/route.ts",
      "src/app/api/v2/goals/operate/route.ts",
      "src/app/api/v2/goals/objective/route.ts",
      "src/app/api/v2/wins/manual/route.ts",
      "src/app/api/v2/wins/[winId]/route.ts",
    ];
    for (const route of routes) {
      const source = readFileSync(join(process.cwd(), route), "utf8");
      expect(source).not.toMatch(/twilio|generateTylerTextOverview|runScheduledReconsideration|messages\.create/i);
    }
    const scheduler = readFileSync(join(process.cwd(), "src/lib/tto-scheduled-generate.ts"), "utf8");
    const automatic = scheduler.indexOf("export async function runAutomaticScheduledGeneration");
    expect(automatic).toBeGreaterThan(0);
    expect(scheduler.slice(automatic, automatic + 800)).toContain("runScheduledReconsideration");
  });
});
