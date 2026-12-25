import fs from "fs";
import path from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {},
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
}));

import { VictoryRoomTopCard } from "@/components/VictoryRoomTopCard";
import {
  resolveWidgetInstallGuideAudience,
  shouldShowFirstWinWidgetReminder,
  SUMMITT_MINDSET_APP_STORE_URL,
  SUMMITT_MINDSET_PLAY_STORE_URL,
  VictoryRoomFirstWinWidgetReminder,
  VictoryRoomWidgetInstallGuide,
} from "@/components/VictoryRoomWidgetInstallGuide";
import { vrAccentLink, vrFoundationBtn } from "@/components/victory-room-visual";

const TOP_CARD_SRC = fs.readFileSync(
  path.join(process.cwd(), "src/components/VictoryRoomTopCard.tsx"),
  "utf8"
);

const baseGoal = {
  id: "11111111-1111-4111-8111-111111111111",
  behaviorStatement: "Ten minutes of planning before email.",
  overarchingObjective: "Run my first marathon",
  objectivePosture: "established" as const,
  goalWinCount: 2,
  completedToday: true,
  cadenceKind: "daily",
  completionEligible: true,
  renderedLocalDay: "2026-12-14",
  fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  activeWins: [],
  restore: null,
};

const baseProps = {
  profile: { preferred_name: null, identity_anchor_text: "I keep my word." },
  goals: [baseGoal],
  progressKnown: true,
};

const LONG_IDENTITY =
  "I am becoming a steady, present leader who keeps her word at home and at work even when the day gets loud and crowded.";
const LONG_GOAL =
  "Lift weights for fifteen minutes every weekday before opening email, then write one sentence about what mattered, and protect that bar even when travel, meetings, or tired evenings make it tempting to skip, postpone, or quietly lower the standard I asked Pat to hold me to.";

describe("VictoryRoomTopCard", () => {
  it("is a server component with no page H1", () => {
    expect(TOP_CARD_SRC).not.toContain('"use client"');
    expect(TOP_CARD_SRC).not.toContain("<h1");
    expect(TOP_CARD_SRC).not.toContain(">Victory Room<");
    expect(TOP_CARD_SRC).not.toContain("Part of it");
    expect(TOP_CARD_SRC).not.toContain("Health");
  });

  it("renders Main Goals and a collapsed Other Goals section", () => {
    const html = renderToStaticMarkup(React.createElement(VictoryRoomTopCard, baseProps));
    expect(html).toContain("Who I");
    expect(html).toContain("My Personal Identity");
    expect(html).toContain("I keep my word.");
    expect(html).toContain("Today");
    expect(html).toContain("My Main Goals");
    expect(html).toContain("My Other Goals");
    expect(html).toContain("Run my first marathon");
    expect(html).toContain("Ten minutes of planning before email.");
    expect(html).toContain("2 Goal Wins");
    expect(html).toContain("Completed Today");
    expect(html).toContain("Manage My Goals");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("1 of 1");
    expect(html).not.toContain("You won the day!");
    expect(html).not.toContain("Today&#x27;s Progress");
    expect(html).not.toContain("Saved &amp; Paused Goals");
    expect(html).not.toContain("Cook dinner at home.");
    expect(html).not.toContain("0 Goal Wins");
    expect(html).not.toContain("Part of it");
    expect(html).not.toContain("Larger objective");
    expect(html).not.toContain("Coached goal");
    expect(html).not.toContain("Current season");
    expect(html).not.toContain(vrFoundationBtn);
  });

  it("shows the empty Main Goals state and keeps Other Goals collapsed", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [],
        showAddGoal: true,
      })
    );
    expect(html).toContain("No goals are being coached right now.");
    expect(html).not.toContain("0 of 0");
    expect(html).toContain("+ Add Goal");
    expect(html).toContain('href="/dashboard/victory-room/goals/new"');
    expect(html).toContain("My Other Goals");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('id="other-goals-panel"');
  });

  it("omits an empty purpose and shows an achieved purpose", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [
          { ...baseGoal, overarchingObjective: null, objectivePosture: null, goalWinCount: null, completedToday: false },
          {
            ...baseGoal,
            id: "33333333-3333-4333-8333-333333333333",
            behaviorStatement: "Finish the certification by June.",
            overarchingObjective: "A credential I can use",
            objectivePosture: "achieved",
            completedToday: false,
            cadenceKind: "non_daily",
            goalWinCount: 4,
          },
        ],
      })
    );
    expect(html).toContain("Achieved");
    expect(html).toContain("A credential I can use");
    expect(html).toContain("4 Goal Wins");
    expect(html).toContain("Finish the certification by June.");
    expect(html).not.toContain("1 of 2");
    const checks = html.match(/role="checkbox"/g) ?? [];
    expect(checks).toHaveLength(2);
  });

  it("shows Edit Identity through the existing edit path", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, { ...baseProps, showEditIdentityLink: true })
    );
    expect(html).toContain("Edit Identity");
    expect(html).toContain('href="/dashboard/edit-identity"');
    expect(html).not.toContain(vrFoundationBtn);
  });

  it("hides Edit Identity when the link is off", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, { ...baseProps, showEditIdentityLink: false })
    );
    expect(html).not.toContain("Edit Identity");
    expect(html).not.toContain("/dashboard/edit-identity");
  });

  it("wraps long identity and goal text without clamping", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        profile: { preferred_name: null, identity_anchor_text: LONG_IDENTITY },
        goals: [{ ...baseGoal, behaviorStatement: LONG_GOAL, overarchingObjective: null }],
      })
    );
    expect(html).toContain(LONG_IDENTITY);
    expect(html).toContain(LONG_GOAL);
    expect(html).not.toMatch(/line-clamp/);
    expect(html).not.toMatch(/truncate/);
    expect(TOP_CARD_SRC).toContain("break-words");
  });

  it("keeps the manage link and accent treatment", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, { ...baseProps, showAddGoal: true })
    );
    expect(html).toContain('href="/dashboard/victory-room/goals"');
    expect(html).not.toContain("/dashboard/update-goal");
    expect(html).toContain("min-h-11");
    expect(vrAccentLink).toContain("text-[#FF892E]");
  });

  it("places the expandable widget guide immediately beneath My Main Goals", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        widgetInstallAudience: "native-ios",
      })
    );
    const main = html.indexOf("My Main Goals");
    const guide = html.indexOf("Your goals. Right on your Home Screen.");
    const other = html.indexOf("My Other Goals");
    expect(main).toBeGreaterThan(-1);
    expect(guide).toBeGreaterThan(main);
    expect(other).toBeGreaterThan(guide);
    expect(html).toContain("Add the Summitt Mindset widget.");
    expect(html).toContain("Touch and hold the Home Screen.");
    expect(html).toContain("Tap Edit, then Add Widget.");
    expect(html).toContain("Choose medium or large and add it.");
    expect(html).toContain('id="widget-install-guide"');
    expect(html).toContain("Completed Today");
    expect(html).toContain("2 Goal Wins");
  });
});

describe("Victory Room widget installation guide", () => {
  it("selects native and phone-browser audiences without guessing desktop", () => {
    expect(resolveWidgetInstallGuideAudience("ios", "Mozilla/5.0")).toBe("native-ios");
    expect(resolveWidgetInstallGuideAudience("android", "Mozilla/5.0")).toBe("native-android");
    expect(
      resolveWidgetInstallGuideAudience(
        "none",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15"
      )
    ).toBe("browser-iphone");
    expect(
      resolveWidgetInstallGuideAudience(
        "none",
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36"
      )
    ).toBe("browser-android");
    expect(
      resolveWidgetInstallGuideAudience(
        "none",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
      )
    ).toBeNull();
    expect(resolveWidgetInstallGuideAudience("none", null)).toBeNull();
  });

  it("uses the approved store links and keeps browser shortcuts distinct from the widget", () => {
    const iphone = renderToStaticMarkup(
      React.createElement(VictoryRoomWidgetInstallGuide, { audience: "browser-iphone" })
    );
    const android = renderToStaticMarkup(
      React.createElement(VictoryRoomWidgetInstallGuide, { audience: "browser-android" })
    );
    expect(SUMMITT_MINDSET_APP_STORE_URL).toBe(
      "https://apps.apple.com/us/app/summitt-mindset/id6795223891"
    );
    expect(SUMMITT_MINDSET_PLAY_STORE_URL).toBe(
      "https://play.google.com/store/apps/details?id=com.summittmindset.app"
    );
    expect(iphone).toContain(SUMMITT_MINDSET_APP_STORE_URL);
    expect(android).toContain(SUMMITT_MINDSET_PLAY_STORE_URL);
    expect(iphone).toContain("Open the Summitt Mindset app, sign in, then add the widget");
    expect(iphone).toContain("A Home Screen shortcut to the website is not the Summitt Mindset widget.");
    expect(iphone).not.toContain("Add to Home Screen");
    expect(renderToStaticMarkup(React.createElement(VictoryRoomWidgetInstallGuide, { audience: null }))).toBe(
      ""
    );
  });

  it("shows the first-win reminder only for exactly one retained and one active Goal Win", () => {
    expect(
      shouldShowFirstWinWidgetReminder({ retainedGoalWins: "one", activeGoalWins: 1 })
    ).toBe(true);
    expect(
      shouldShowFirstWinWidgetReminder({ retainedGoalWins: "none", activeGoalWins: 0 })
    ).toBe(false);
    expect(
      shouldShowFirstWinWidgetReminder({ retainedGoalWins: "multiple", activeGoalWins: 1 })
    ).toBe(false);
    expect(
      shouldShowFirstWinWidgetReminder({ retainedGoalWins: "one", activeGoalWins: 0 })
    ).toBe(false);
    expect(
      shouldShowFirstWinWidgetReminder({ retainedGoalWins: null, activeGoalWins: 1 })
    ).toBe(false);
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomFirstWinWidgetReminder, { audience: "native-android" })
    );
    expect(html).toContain("Nice work! Keep that momentum going with your Home Screen widget.");
    expect(html).toContain("How to add the widget");
    expect(html).toContain('href="#widget-install-guide"');
    expect(html).not.toContain("Touch and hold an empty area of the Home Screen.");
  });
});
