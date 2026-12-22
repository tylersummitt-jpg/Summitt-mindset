import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import GoalBuilderClient, {
  shortNameWhenStartingFromCurrentGoal,
} from "@/components/GoalBuilderClient";

const IDENTITY =
  "I am a disciplined dad, steady husband, and consistent business leader.";

const LIVE_BAR =
  "I will put my phone away for the first 30 minutes after I get home.";

const RECOMMENDED_TITLE = "Be present after work";
const RECOMMENDED_BEHAVIOR =
  "I will read one chapter of a leadership book before bed each night.";

const CUSTOM_TITLE = "Follow through today";
const CUSTOM_BEHAVIOR =
  "I will do the one commitment I already told myself I would do today.";

function renderBuilder(props: React.ComponentProps<typeof GoalBuilderClient>) {
  return renderToStaticMarkup(React.createElement(GoalBuilderClient, props));
}

describe("GoalBuilderClient app_edit", () => {
  it("shows live behavior_statement and starts with no focus area selected", () => {
    const html = renderBuilder({
      mode: "app_edit",
      identityAnchor: IDENTITY,
      initialLiveBehaviorStatement: LIVE_BAR,
      backHref: "/dashboard/victory-room",
      onGoalReady: vi.fn(),
    });
    expect(html).toContain(LIVE_BAR);
    expect(html).toContain("Current live goal");
    expect(html).toContain("What area should Coach Pat help you practice now?");
    expect(html).not.toContain('border-2 border-[var(--brand)]');
  });

  it("does not preload intake metadata in app_edit mode", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).not.toContain("v2_commitment_intake");
    expect(src).toContain('isAppEdit ? ""');
  });

  it("uses v2 generate endpoint by default in app_edit", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).toContain("/api/v2/commitment/generate-goal-options");
  });

  it("does not use browser Supabase", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).not.toContain("supabase");
    expect(src).not.toContain("createClient");
  });

  it("restores appEditDraft when remounting after chapter Back", () => {
    const html = renderBuilder({
      mode: "app_edit",
      identityAnchor: IDENTITY,
      initialLiveBehaviorStatement: LIVE_BAR,
      backHref: "/dashboard/victory-room",
      onGoalReady: vi.fn(),
      appEditDraft: {
        selectedAreaId: "parenting",
        title: CUSTOM_TITLE,
        behaviorStatement: CUSTOM_BEHAVIOR,
        showAllFocusAreas: false,
        generatedGoals: [],
        weakAccept: false,
        warnMessage: null,
      },
    });
    expect(html).toContain(CUSTOM_TITLE);
    expect(html).toContain(CUSTOM_BEHAVIOR);
    expect(html).toContain('value="' + CUSTOM_TITLE + '"');
    expect(html).toContain("border-[var(--brand)] bg-[var(--brand)]");
    expect(html).toContain("Parenting");
  });

  it("lets start-from-current continue without a new area while onboarding still requires one", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).toContain("setStartedFromCurrentGoal(true)");
    expect(src).toContain("const currentGoalKeepsItsArea = isAppEdit && startedFromCurrentGoal");
    expect(src).toContain("if (!selectedAreaId && !currentGoalKeepsItsArea)");
    expect(src).toContain("Boolean(selectedAreaId) || currentGoalKeepsItsArea");
    const refine = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/victory-room/goals/[goalId]/edit/edit-goal-client.tsx"),
      "utf8"
    );
    expect(refine).toContain('operation: "refine"');
    expect(refine).toContain("commitmentId: props.goalId");
    expect(refine).not.toContain("selected_area_id");
    expect(refine).not.toContain("/api/v2/goals/objective");
    expect(src).toContain("shortNameWhenStartingFromCurrentGoal");
    expect(src).not.toContain('setTitle("Keep current goal")');
    const editPage = fs.readFileSync(
      path.join(process.cwd(), "src/app/dashboard/victory-room/goals/[goalId]/edit/page.tsx"),
      "utf8"
    );
    expect(editPage).not.toContain("currentTitle=");
    expect(editPage).not.toContain("GoalBuilderClient");
  });

  it("keeps the stored short name and a name the member already typed", () => {
    expect(shortNameWhenStartingFromCurrentGoal("", "Be present")).toBe("Be present");
    expect(shortNameWhenStartingFromCurrentGoal("Keep current goal", "Be present")).toBe("Be present");
    expect(shortNameWhenStartingFromCurrentGoal("  ", "  Be present  ")).toBe("Be present");
    expect(shortNameWhenStartingFromCurrentGoal("My own name", "Be present")).toBe("My own name");
    expect(shortNameWhenStartingFromCurrentGoal("", "   ")).toBe("");
  });

  it("uses dark text on the white goal form", () => {
    const html = renderBuilder({
      mode: "app_edit",
      identityAnchor: IDENTITY,
      initialLiveBehaviorStatement: LIVE_BAR,
      currentTitle: "Be present",
      backHref: "/dashboard/victory-room",
      copy: { backLabel: "Cancel" },
      onGoalReady: vi.fn(),
    });
    expect(html).toContain("text-gray-900");
    expect(html).toContain("placeholder:text-gray-500");
    expect(html).toContain("bg-white");
    expect(html).toContain("goal-form-link");
    expect(html).toContain(">Cancel<");
    expect(html).toContain("aria-label=\"Short name for this goal\"");
  });

  it("asks how often on add and edit, and leaves onboarding without that choice", () => {
    const edit = renderBuilder({
      mode: "app_edit",
      identityAnchor: IDENTITY,
      currentTitle: "Read",
      currentCadence: "non_daily",
      showCadenceChoice: true,
      backHref: "/dashboard/victory-room",
      onGoalReady: vi.fn(),
    });
    expect(edit).toContain("How often did you agree to do this?");
    expect(edit).toContain("Every day");
    expect(edit).toContain("Not every day");
    expect(edit).toContain('checked=""');
    const onboard = renderBuilder({
      mode: "onboarding",
      identityAnchor: IDENTITY,
      backHref: "/onboarding/identity",
    });
    expect(onboard).not.toContain("How often did you agree to do this?");
  });

  it("syncs draft to parent before onGoalReady", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).toContain("onAppEditDraftChange?.(buildAppEditDraftSnapshot())");
    expect(src).not.toContain("v2_commitment_intake");
  });
});

describe("GoalBuilderClient onboarding", () => {
  const CONTINUE_DISABLED = /disabled=""[^>]*>Continue to Daily Texts/;

  it("posts to onboarding commitment route", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/components/GoalBuilderClient.tsx"),
      "utf8"
    );
    expect(src).toContain("/api/onboarding/commitment");
    expect(src).toContain("selected_template_id");
    expect(src).toContain("selectedTemplateId");
    expect(src).toContain('router.push("/onboarding/sms")');
    expect(src).not.toContain('router.push("/onboarding/review")');
    expect(src.indexOf('router.push("/onboarding/sms")')).toBeGreaterThan(src.indexOf("if (!res.ok)"));
  });

  it("disables Continue initially", () => {
    const html = renderBuilder({
      mode: "onboarding",
      identityAnchor: IDENTITY,
      backHref: "/onboarding/identity",
    });
    expect(html).toMatch(CONTINUE_DISABLED);
    expect(html).toContain("Choose a focus area before continuing.");
    expect(html).toContain("Make it your own");
  });

  it("enables Continue after selecting a recommended goal", () => {
    const html = renderBuilder({
      mode: "onboarding",
      identityAnchor: IDENTITY,
      initialSelectedAreaId: "parenting",
      initialTitle: RECOMMENDED_TITLE,
      initialBehaviorStatement: RECOMMENDED_BEHAVIOR,
      backHref: "/onboarding/identity",
    });
    expect(html).toContain("Continue to Daily Texts →");
    expect(html).not.toMatch(CONTINUE_DISABLED);
  });
});
