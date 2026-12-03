import { describe, expect, it } from "vitest";
import { coachedGoalIdsCompletedOnDay, dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";

const RUN = "11111111-1111-4111-8111-111111111111";
const READ = "22222222-2222-4222-8222-222222222222";

describe("daily Goal Win completion", () => {
  it("uses one stable accomplishment id for the same goal and local day", () => {
    const first = dailyGoalCompletionId(RUN, "2026-12-02");
    const second = dailyGoalCompletionId(RUN, "2026-12-02");
    expect(first).toBe(second);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(dailyGoalCompletionId(RUN, "2026-12-03")).not.toBe(first);
    expect(dailyGoalCompletionId(READ, "2026-12-02")).not.toBe(first);
  });

  it("counts each coached goal once and ignores partials, proud moments, and other goals", () => {
    const ids = coachedGoalIdsCompletedOnDay(
      [RUN, READ],
      [
        { commitmentId: RUN, winKind: "goal_win" },
        { commitmentId: RUN, winKind: "goal_win" },
        { commitmentId: RUN, winKind: "partial" },
        { commitmentId: READ, winKind: "proud_moment" },
        { commitmentId: "33333333-3333-4333-8333-333333333333", winKind: "goal_win" },
        { commitmentId: null, winKind: "goal_win" },
      ]
    );
    expect(ids).toEqual([RUN]);
  });
});
