import { describe, expect, it } from "vitest";
import { customerVoiceWindow } from "./windows";

describe("customer voice windows", () => {
  it("does not invent a window for an unknown or early day", () => {
    expect(customerVoiceWindow(null)).toBeNull();
    expect(customerVoiceWindow(undefined)).toBeNull();
    expect(customerVoiceWindow(0)).toBeNull();
    expect(customerVoiceWindow(4)).toBeNull();
  });

  it("uses only the current window and does not backfill an earlier one", () => {
    expect(customerVoiceWindow(5)).toEqual({
      milestoneKey: "early_private_feedback",
      kind: "private_feedback",
    });
    expect(customerVoiceWindow(17)?.milestoneKey).toBe("early_private_feedback");
    expect(customerVoiceWindow(32)?.milestoneKey).toBe("progress_story");
    expect(customerVoiceWindow(95)?.milestoneKey).toBe("long_term_private");
    expect(customerVoiceWindow(210)?.milestoneKey).toBe("success_story");
    expect(customerVoiceWindow(300)?.milestoneKey).toBe("improvement_private");
  });

  it("alternates story and private feedback every 90 days after day 365", () => {
    expect(customerVoiceWindow(365)).toEqual({
      milestoneKey: "alternate_story_0",
      kind: "member_story",
    });
    expect(customerVoiceWindow(454)?.milestoneKey).toBe("alternate_story_0");
    expect(customerVoiceWindow(455)).toEqual({
      milestoneKey: "alternate_private_1",
      kind: "private_feedback",
    });
  });
});
