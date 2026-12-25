import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: vi.fn() },
}));

import { presentMainGoalDayRead } from "@/lib/v2-main-goal-day";
import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";

const GOAL = "11111111-1111-4111-8111-111111111111";
const GOAL_B = "44444444-4444-4444-8444-444444444444";
const WIN = "22222222-2222-4222-8222-222222222222";
const WIN_B = "33333333-3333-4333-8333-333333333333";
const DAY = "2026-12-14";
const STAMP = "2026-12-14T17:00:00.123456Z";
const FINGERPRINT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261222062000_v2_main_goal_day_read.sql"),
  "utf8"
);
const WRITER = readFileSync(
  join(process.cwd(), "supabase/migrations/20261215210000_v2_universal_goal_day_completion.sql"),
  "utf8"
);
const DAY_COMPLETION_ROUTE = readFileSync(
  join(process.cwd(), "src/app/api/v2/goals/day-completion/route.ts"),
  "utf8"
);
const SHARED_PARSER = readFileSync(
  join(process.cwd(), "src/lib/v2-goal-day-completion.ts"),
  "utf8"
);

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: FINGERPRINT,
    checked: false,
    qualifying_count: 0,
    active_goal_win_count: 4,
    active: [],
    restore: null,
    goal: {
      id: GOAL,
      behavior_statement: "Walk",
      title: "Walk",
      overarching_objective: "A stronger body",
      objective_posture: "established",
      cadence_kind: "daily",
      status: "active",
      updated_at: STAMP,
      eligible: true,
    },
    ...overrides,
  };
}

function read(goals: unknown[], dayKey = DAY) {
  return presentMainGoalDayRead({ ok: true, day_key: dayKey, goals }, DAY);
}

describe("main goal day presentation", () => {
  it("returns a bounded check action, lifetime count, and exact microsecond stamp", () => {
    const presented = read([{ commitment_id: GOAL, snapshot: snapshot() }]);
    expect(presented).toEqual({
      ok: true,
      goals: [
        {
          id: GOAL,
          behaviorStatement: "Walk",
          displayTitle: "Walk",
          overarchingObjective: "A stronger body",
          objectivePosture: "established",
          cadenceKind: "daily",
          checked: false,
          fingerprint: FINGERPRINT,
          goalUpdatedAt: STAMP,
          goalWinCount: 4,
          action: "check",
          target: null,
        },
      ],
    });
  });

  it("accepts legitimate checked false, restore, uncheck, and multiple-win states", () => {
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ checked: false }) }]).ok).toBe(true);
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ restore: null }) }]).ok).toBe(true);

    const restored = read([
      {
        commitment_id: GOAL,
        snapshot: snapshot({
          restore: { id: WIN, updated_at: STAMP },
        }),
      },
    ]);
    expect(restored.ok && restored.goals[0]?.action).toBe("restore");
    expect(restored.ok && restored.goals[0]?.target).toEqual({ id: WIN, updatedAt: STAMP });

    const afterRestore = read([
      {
        commitment_id: GOAL,
        snapshot: snapshot({
          checked: true,
          qualifying_count: 1,
          active: [{ id: WIN, updated_at: STAMP, display_title: "Walk" }],
          restore: null,
        }),
      },
    ]);
    expect(afterRestore.ok && afterRestore.goals[0]?.action).toBe("uncheck");
    expect(afterRestore.ok && afterRestore.goals[0]?.target).toEqual({ id: WIN, updatedAt: STAMP });

    const one = read([
      {
        commitment_id: GOAL,
        snapshot: snapshot({
          checked: true,
          qualifying_count: 1,
          active: [{ id: WIN, updated_at: STAMP, display_title: "Walk" }],
        }),
      },
    ]);
    expect(one.ok && one.goals[0]?.action).toBe("uncheck");
    expect(one.ok && one.goals[0]?.target).toEqual({ id: WIN, updatedAt: STAMP });

    const many = read([
      {
        commitment_id: GOAL,
        snapshot: snapshot({
          checked: true,
          qualifying_count: 2,
          active_goal_win_count: 5,
          active: [
            { id: WIN, updated_at: STAMP, display_title: "Walk" },
            { id: WIN_B, updated_at: STAMP, display_title: "Walked again" },
          ],
        }),
      },
    ]);
    expect(many.ok && many.goals[0]?.action).toBe("choose_win");
    expect(many.ok && many.goals[0]?.target).toBeNull();
    expect(JSON.stringify(many)).not.toContain(WIN);
    expect(JSON.stringify(many)).not.toContain(WIN_B);
  });

  it("fails closed on missing, null, or nonboolean checked and missing or malformed goal stamps", () => {
    const missingChecked = snapshot();
    delete missingChecked.checked;
    expect(read([{ commitment_id: GOAL, snapshot: missingChecked }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ checked: null }) }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ checked: "false" }) }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ checked: 0 }) }])).toEqual({
      ok: false,
      reason: "unavailable",
    });

    const omittedRestore = snapshot();
    delete omittedRestore.restore;
    expect(read([{ commitment_id: GOAL, snapshot: omittedRestore }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ restore: undefined }) }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(read([{ commitment_id: GOAL, snapshot: snapshot({ restore: false }) }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(
      read([{ commitment_id: GOAL, snapshot: snapshot({ restore: { id: WIN, updated_at: "2026-12-14T17:00:00.123Z" } }) }])
    ).toEqual({
      ok: false,
      reason: "unavailable",
    });

    const missingStamp = snapshot();
    missingStamp.goal = { ...missingStamp.goal, updated_at: "" };
    expect(read([{ commitment_id: GOAL, snapshot: missingStamp }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    const millisStamp = snapshot();
    millisStamp.goal = { ...millisStamp.goal, updated_at: "2026-12-14T17:00:00.123Z" };
    expect(read([{ commitment_id: GOAL, snapshot: millisStamp }])).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("fails closed on invalid mutation-target stamps, day mismatch, duplicates, and count contradictions", () => {
    expect(
      read([
        {
          commitment_id: GOAL,
          snapshot: snapshot({
            checked: true,
            qualifying_count: 1,
            active: [{ id: WIN, updated_at: "2026-12-14T17:00:00.123Z", display_title: "Walk" }],
          }),
        },
      ])
    ).toEqual({ ok: false, reason: "unavailable" });

    expect(
      presentMainGoalDayRead(
        { ok: true, day_key: "2026-12-13", goals: [{ commitment_id: GOAL, snapshot: snapshot() }] },
        DAY
      )
    ).toEqual({ ok: false, reason: "unavailable" });

    expect(
      read([
        { commitment_id: GOAL, snapshot: snapshot() },
        { commitment_id: GOAL, snapshot: snapshot({ goal: { ...snapshot().goal, id: GOAL } }) },
      ])
    ).toEqual({ ok: false, reason: "unavailable" });

    expect(
      read([
        {
          commitment_id: GOAL,
          snapshot: snapshot({
            checked: true,
            qualifying_count: 1,
            active_goal_win_count: 0,
            active: [{ id: WIN, updated_at: STAMP, display_title: "Walk" }],
          }),
        },
      ])
    ).toEqual({ ok: false, reason: "unavailable" });

    expect(presentMainGoalDayRead({ ok: true, day_key: DAY, goals: [] }, DAY)).toEqual({
      ok: true,
      goals: [],
    });
    expect(
      read([{ commitment_id: GOAL, snapshot: null }])
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      read([
        {
          commitment_id: GOAL,
          snapshot: snapshot({
            goal: {
              id: GOAL,
              behavior_statement: "Walk",
              title: "Walk",
              overarching_objective: null,
              objective_posture: null,
              cadence_kind: "daily",
              status: "paused",
              updated_at: STAMP,
              eligible: true,
            },
          }),
        },
      ])
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(presentMainGoalDayRead({ ok: false, reason: "roster_exceeds_bound" }, DAY)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(GOAL_B).not.toBe(GOAL);
  });

  it("keeps the TypeScript daily identity, shared parser, and unchanged writer", () => {
    expect(dailyGoalCompletionId(GOAL, "2026-12-02")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(SHARED_PARSER).toContain("checked: row.checked === true");
    expect(SHARED_PARSER).toContain('if (updatedAt !== "" && !STAMP_RE.test(updatedAt)) return null;');
    expect(MIGRATION).toContain("CREATE FUNCTION public.v2_daily_goal_completion_id(");
    expect(MIGRATION).toContain("CREATE FUNCTION public.v2_main_goal_day_read(");
    expect(WRITER).toContain("CREATE OR REPLACE FUNCTION public.v2_set_goal_day_completion(");
    expect(DAY_COMPLETION_ROUTE).toContain("setGoalDayCompletion");
    expect(DAY_COMPLETION_ROUTE).not.toContain("v2_main_goal_day_read");
  });
});
