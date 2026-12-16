import { describe, expect, it } from "vitest";
import { titleFromActionGoal } from "@/lib/v2-commitment-intake-validation";
import {
  actionForSave,
  isPreservedGoalTimestamp,
  purposeWriteForSave,
  readExplicitPurpose,
  readReviewedRoster,
} from "@/lib/manage-goal-purpose";

describe("management purpose and title", () => {
  it("derives a title by collapsing whitespace and stopping at 200 characters", () => {
    expect(titleFromActionGoal("  Walk   every \n day  ")).toBe("Walk every day");
    expect(titleFromActionGoal(`${"a".repeat(199)} b`)).toBe("a".repeat(199));
    expect(titleFromActionGoal("a".repeat(250))).toBe("a".repeat(200));
  });

  it("omits an untouched or restored purpose and sends a real change as established", () => {
    expect(purposeWriteForSave({ mode: "edit", originalText: "Lose 25 pounds", entered: "Lose 25 pounds" })).toBeNull();
    expect(purposeWriteForSave({ mode: "edit", originalText: "Lose 25 pounds", entered: "Lose   25   pounds" })).toBeNull();
    expect(purposeWriteForSave({ mode: "edit", originalText: null, entered: "   " })).toBeNull();
    expect(purposeWriteForSave({ mode: "create", originalText: null, entered: "" })).toBeNull();
    expect(purposeWriteForSave({ mode: "edit", originalText: "Lose 25 pounds", entered: "" })).toEqual({
      posture: "none",
      text: null,
    });
    expect(purposeWriteForSave({ mode: "edit", originalText: "Lose 25 pounds", entered: "Lose 50 pounds" })).toEqual({
      posture: "established",
      text: "Lose 50 pounds",
    });
    expect(purposeWriteForSave({ mode: "create", originalText: null, entered: "  Grow my business  " })).toEqual({
      posture: "established",
      text: "Grow my business",
    });
  });

  it("keeps the stored Action Goal when only the spacing changed", () => {
    expect(actionForSave("Walk  every day", "Walk every day")).toBe("Walk  every day");
    expect(actionForSave("Walk every day", "Read every night")).toBe("Read every night");
    expect(actionForSave(null, "  Read every night  ")).toBe("Read every night");
  });

  it("rejects contradictory purpose pairs and malformed rosters", () => {
    expect(readExplicitPurpose({})).toEqual({ state: "omit" });
    expect(readExplicitPurpose({ objectivePosture: "none", objectiveText: "Keep this" }).state).toBe("invalid");
    expect(readExplicitPurpose({ objectivePosture: "achieved", objectiveText: "Done" }).state).toBe("invalid");
    expect(readExplicitPurpose({ objectivePosture: "established", objectiveText: "x" }).state).toBe("invalid");
    expect(readReviewedRoster({})).toEqual({ state: "omit" });
    expect(readReviewedRoster({ expectedActiveRoster: [] }).state).toBe("invalid");
    const id = "44444444-4444-4444-8444-444444444444";
    const stamp = "2026-08-01T00:00:00.123456Z";
    expect(isPreservedGoalTimestamp(stamp)).toBe(true);
    expect(
      readReviewedRoster({
        expectedActiveRoster: [
          { id, updatedAt: stamp },
          { id, updatedAt: stamp },
        ],
      }).state
    ).toBe("invalid");
    expect(readReviewedRoster({ expectedActiveRoster: [{ id, updatedAt: stamp, extra: true }] }).state).toBe("invalid");
  });
});
