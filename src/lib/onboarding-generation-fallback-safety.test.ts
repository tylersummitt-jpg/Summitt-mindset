import { describe, expect, it } from "vitest";

import { lexicalSafetyPass } from "@/lib/ai-safety";
import { buildRecommendedGoalsForArea } from "@/lib/onboarding-goal-templates";
import { buildDeterministicIdentityOptions } from "@/lib/onboarding-identity-templates";

describe("deterministic generation fallbacks", () => {
  it("keeps identity and goal fallbacks inside the lexical safety check", () => {
    const identity = buildDeterministicIdentityOptions({
      preferredName: "Alex",
      ingredientIds: ["dad", "discipline"],
    });
    expect(identity.length).toBeGreaterThan(0);
    for (const line of identity) {
      expect(lexicalSafetyPass(line)).toBe(true);
    }

    const goals = buildRecommendedGoalsForArea("discipline", {
      identityAnchor: "I am becoming steadier.",
    });
    expect(goals.length).toBeGreaterThan(0);
    for (const goal of goals) {
      expect(lexicalSafetyPass(goal.title)).toBe(true);
      expect(lexicalSafetyPass(goal.behaviorStatement)).toBe(true);
    }
  });
});
