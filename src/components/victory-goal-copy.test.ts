import { describe, expect, it } from "vitest";
import { savedGoalPresentation } from "@/components/victory-goal-copy";

describe("savedGoalPresentation", () => {
  it("calls a paused goal that was coached Paused", () => {
    expect(
      savedGoalPresentation({
        status: "paused",
        endedAt: "2026-08-01T00:00:00.000Z",
        goalWinCount: 0,
      })
    ).toEqual({ label: "Paused", action: "Resume Coaching" });
    expect(
      savedGoalPresentation({
        status: "paused",
        endedAt: null,
        goalWinCount: 2,
      })
    ).toEqual({ label: "Paused", action: "Resume Coaching" });
  });

  it("calls a never-coached saved goal Saved for Later", () => {
    expect(
      savedGoalPresentation({ status: "paused", endedAt: null, goalWinCount: 0 })
    ).toEqual({ label: "Saved for Later", action: "Start Coaching" });
  });

  it("does not invent history when the win count is unknown", () => {
    expect(
      savedGoalPresentation({ status: "paused", endedAt: null, goalWinCount: null })
    ).toEqual({ label: "Saved", action: "Coach this again" });
  });

  it("keeps completed and earlier history distinct", () => {
    expect(
      savedGoalPresentation({
        status: "completed",
        endedAt: "2026-08-01T00:00:00.000Z",
        goalWinCount: 4,
      })
    ).toEqual({ label: "Completed", action: "Coach this again" });
    expect(
      savedGoalPresentation({ status: "superseded", endedAt: null, goalWinCount: 0 })
    ).toEqual({ label: "Earlier", action: "Coach this again" });
    expect(
      savedGoalPresentation({ status: "proposed", endedAt: null, goalWinCount: 0 })
    ).toEqual({ label: "Earlier", action: "Coach this again" });
  });
});
