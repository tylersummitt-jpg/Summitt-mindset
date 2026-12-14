import { describe, expect, it } from "vitest";
import { experienceDayFromIntake } from "./experience-age";
import { customerVoiceWindow } from "./windows";

const ZONE = "America/New_York";
const START = "2026-01-01T15:00:00.000Z";

function at(iso: string): Date {
  return new Date(iso);
}

describe("experience age from identity intake", () => {
  it("does not invent a day when intake is missing", () => {
    expect(experienceDayFromIntake(null, at(START), ZONE)).toBeNull();
    expect(experienceDayFromIntake("", at(START), ZONE)).toBeNull();
    expect(experienceDayFromIntake("not-a-date", at(START), ZONE)).toBeNull();
    expect(customerVoiceWindow(null)).toBeNull();
  });

  it("counts local calendar days and does not use a future date", () => {
    expect(experienceDayFromIntake(START, at("2026-01-01T18:00:00.000Z"), ZONE)).toBe(0);
    expect(experienceDayFromIntake(START, at("2025-12-31T15:00:00.000Z"), ZONE)).toBeNull();
  });

  it("selects the current window and skips missed ones", () => {
    const day3 = experienceDayFromIntake(START, at("2026-01-04T15:00:00.000Z"), ZONE);
    const day17 = experienceDayFromIntake(START, at("2026-01-18T15:00:00.000Z"), ZONE);
    const day32 = experienceDayFromIntake(START, at("2026-02-02T15:00:00.000Z"), ZONE);
    const day95 = experienceDayFromIntake(START, at("2026-04-06T15:00:00.000Z"), ZONE);
    expect(day3).toBe(3);
    expect(day17).toBe(17);
    expect(day32).toBe(32);
    expect(day95).toBe(95);
    expect(customerVoiceWindow(day3)).toBeNull();
    expect(customerVoiceWindow(day17)).toEqual({
      milestoneKey: "early_private_feedback",
      kind: "private_feedback",
    });
    expect(customerVoiceWindow(day32)).toEqual({
      milestoneKey: "progress_story",
      kind: "member_story",
    });
    expect(customerVoiceWindow(day95)).toEqual({
      milestoneKey: "long_term_private",
      kind: "private_feedback",
    });
    expect(customerVoiceWindow(400)?.milestoneKey).toBe("alternate_story_0");
    expect(customerVoiceWindow(455)?.milestoneKey).toBe("alternate_private_1");
  });
});
