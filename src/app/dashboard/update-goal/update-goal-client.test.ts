import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import UpdateGoalClient from "@/app/dashboard/update-goal/update-goal-client";

const IDENTITY = "I am a steady leader and present dad.";
const LIVE_BAR = "I will walk ten minutes before starting work each weekday.";

function renderUpdateGoal(
  props: Partial<React.ComponentProps<typeof UpdateGoalClient>> = {}
) {
  return renderToStaticMarkup(
    React.createElement(UpdateGoalClient, {
      identityAnchor: IDENTITY,
      personalizationContext: { ingredientIds: ["dad"], identityAnchor: IDENTITY },
      goals: [
        {
          id: "goal-1",
          title: "Present start",
          behaviorStatement: LIVE_BAR,
          updatedAt: "2026-08-01T00:00:00.000Z",
          cadence: "daily",
        },
      ],
      effectiveCoachingAsk: null,
      ...props,
    })
  );
}

describe("UpdateGoalClient", () => {
  it("shows current identity and live behavior_statement", () => {
    const html = renderUpdateGoal();
    expect(html).toContain("My Identity");
    expect(html).toContain(IDENTITY);
    expect(html).toContain(LIVE_BAR);
    expect(html).toContain("Same goal, clearer wording");
  });

  it("does not load v2_commitment_intake on page", () => {
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/update-goal/page.tsx"),
      "utf8"
    );
    expect(pageSrc).not.toContain("v2_commitment_intake");
    expect(pageSrc).toContain("loadIdentityEditDraft");
    expect(pageSrc).toContain("readActiveGoals");
    expect(pageSrc).toContain("behaviorStatement");
    expect(pageSrc).not.toContain("hasActiveAccountabilitySeasonForCommitment");
    expect(pageSrc).not.toContain("requiresNewChapter");
    expect(pageSrc).not.toContain("deriveSeasonModeForSmsGoalChange");
  });

  it("saves the same goal through the goal operation", () => {
    const clientSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/update-goal/update-goal-client.tsx"),
      "utf8"
    );
    expect(clientSrc).toContain("/api/v2/goals/operate");
    expect(clientSrc).toContain('operation: "refine"');
    expect(clientSrc).toContain("commitmentId");
    expect(clientSrc).toContain("expectedUpdatedAt");
    expect(clientSrc).not.toContain("/api/onboarding/commitment");
    expect(clientSrc).not.toContain("supabase");
  });

  it("shows behavior_statement as canonical goal label not stale title", () => {
    const html = renderUpdateGoal();
    expect(html).toContain(LIVE_BAR);
    expect(html).not.toContain("Morning focus");
  });

  it("removes Same chapter / New chapter decision step", () => {
    const clientSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/update-goal/update-goal-client.tsx"),
      "utf8"
    );
    expect(clientSrc).not.toContain("same_season_sync");
    expect(clientSrc).not.toContain("Chapter choice");
    expect(clientSrc).not.toContain("same chapter with a sharper drill");
    expect(clientSrc).not.toContain("Keep this season");
    expect(clientSrc).not.toContain("Close this season");
    expect(clientSrc).not.toContain('step === "chapter"');
    expect(clientSrc).not.toContain("deriveSeasonModeForSmsGoalChange");
    expect(clientSrc).toContain('setStep("confirm")');
  });

  it("preserves builderDraft in parent for Back remount", () => {
    const clientSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/update-goal/update-goal-client.tsx"),
      "utf8"
    );
    expect(clientSrc).toContain("builderDraft");
    expect(clientSrc).toContain("appEditDraft={builderDraft}");
    expect(clientSrc).toContain("onAppEditDraftChange={handleBuilderDraftChange}");
    expect(clientSrc).not.toContain("v2_commitment_intake");
  });
});
