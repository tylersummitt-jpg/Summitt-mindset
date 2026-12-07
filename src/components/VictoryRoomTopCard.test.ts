import fs from "fs";
import path from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {},
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));

import { VictoryRoomTopCard } from "@/components/VictoryRoomTopCard";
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
  completionId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
};

const baseProps = {
  profile: { preferred_name: null, identity_anchor_text: "I keep my word." },
  goals: [baseGoal],
  progressKnown: true,
  completedCount: 1,
  futureGoals: [
    {
      id: "22222222-2222-4222-8222-222222222222",
      behaviorStatement: "Cook dinner at home.",
      overarchingObjective: null,
      objectivePosture: null,
      goalWinCount: 0,
      status: "paused",
      endedAt: null,
    },
  ],
  futureTotal: 1,
  futureHasMore: false,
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

  it("renders the new room sections without category labels", () => {
    const html = renderToStaticMarkup(React.createElement(VictoryRoomTopCard, baseProps));
    expect(html).toContain("Who I");
    expect(html).toContain("My Personal Identity");
    expect(html).toContain("I keep my word.");
    expect(html).toContain("Today");
    expect(html).toContain("1 of 1");
    expect(html).toContain("You won the day!");
    expect(html).toContain("My Goals");
    expect(html).toContain("Run my first marathon");
    expect(html).toContain("Ten minutes of planning before email.");
    expect(html).toContain("2 Goal Wins");
    expect(html).toContain("Completed Today");
    expect(html).toContain("Manage My Goals");
    expect(html).toContain("Saved &amp; Paused Goals");
    expect(html).toContain("1 goal saved for later");
    expect(html).toContain("Saved for Later");
    expect(html).toContain("Cook dinner at home.");
    expect(html).not.toContain("0 Goal Wins");
    expect(html).not.toContain("Part of it");
    expect(html).not.toContain("Larger objective");
    expect(html).not.toContain("Coached goal");
    expect(html).not.toContain("Current season");
    expect(html).not.toContain(vrFoundationBtn);
  });

  it("shows an encouraging empty state instead of 0 of 0", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [],
        completedCount: 0,
        showAddGoal: true,
        futureGoals: [],
        futureTotal: 0,
      })
    );
    expect(html).toContain("Add a goal to coach, and today can start counting.");
    expect(html).not.toContain("0 of 0");
    expect(html).toContain("+ Add Goal");
    expect(html).toContain('href="/dashboard/victory-room/goals/new"');
    expect(html).toContain("None yet");
    expect(html).toContain("Goals you pause or save for later will show up here.");
  });

  it("labels a previously coached paused goal as Paused and keeps its Goal Wins", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        futureGoals: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            behaviorStatement: "Train for the half marathon.",
            overarchingObjective: null,
            objectivePosture: null,
            goalWinCount: 3,
            status: "paused",
            endedAt: "2026-08-01T00:00:00.000Z",
          },
        ],
        futureTotal: 1,
      })
    );
    expect(html).toContain("Saved &amp; Paused Goals");
    expect(html).toContain("1 paused goal");
    expect(html).toContain(">Paused</p>");
    expect(html).toContain("Train for the half marathon.");
    expect(html).toContain("3 Goal Wins");
    expect(html).not.toContain("saved for later");
  });

  it("keeps a never-coached goal as saved for later", () => {
    const html = renderToStaticMarkup(React.createElement(VictoryRoomTopCard, baseProps));
    expect(html).toContain("1 goal saved for later");
    expect(html).toContain(">Saved for Later</p>");
    expect(html).not.toContain(">Paused</p>");
  });

  it("names both paused and saved goals when the section is mixed", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        futureGoals: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            behaviorStatement: "Train for the half marathon.",
            overarchingObjective: null,
            objectivePosture: null,
            goalWinCount: 2,
            status: "paused",
            endedAt: null,
          },
          {
            id: "33333333-3333-4333-8333-333333333333",
            behaviorStatement: "Cook dinner at home.",
            overarchingObjective: null,
            objectivePosture: null,
            goalWinCount: 0,
            status: "paused",
            endedAt: null,
          },
        ],
        futureTotal: 2,
      })
    );
    expect(html).toContain("1 paused, 1 saved for later");
    expect(html).toContain(">Paused</p>");
    expect(html).toContain(">Saved for Later</p>");
    expect(html).toContain("2 Goal Wins");
    expect(html).toContain("Cook dinner at home.");
  });

  it("uses the neutral saved label when coaching history cannot be determined", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        futureGoals: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            behaviorStatement: "Cook dinner at home.",
            overarchingObjective: null,
            objectivePosture: null,
            goalWinCount: null,
            status: "paused",
            endedAt: null,
          },
        ],
        futureTotal: 1,
      })
    );
    expect(html).toContain(">Saved</p>");
    expect(html).toContain("1 goal");
    expect(html).not.toContain(">Paused</p>");
    expect(html).not.toContain("Saved for Later");
    expect(html).not.toContain("0 Goal Wins");
  });

  it("does not classify a partial list as entirely paused or saved", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        futureTotal: 5,
        futureHasMore: true,
      })
    );
    expect(html).toContain("5 saved and paused goals");
    expect(html).toContain(">Saved for Later</p>");
    expect(html).toContain("Manage My Goals");
  });

  it("marks an achieved objective instead of leaving it as an open aspiration", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [{ ...baseGoal, objectivePosture: "achieved", completedToday: false, goalWinCount: null }],
        completedCount: 0,
      })
    );
    expect(html).toContain("Achieved");
    expect(html).toContain("0 of 1");
    expect(html).not.toContain("Goal Win");
  });

  it("counts only every-day goals and does not show a daily checkbox for the others", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [
          { ...baseGoal, completedToday: true, cadenceKind: "daily" },
          {
            ...baseGoal,
            id: "33333333-3333-4333-8333-333333333333",
            behaviorStatement: "Finish the certification by June.",
            completedToday: false,
            cadenceKind: "non_daily",
          },
        ],
        completedCount: 1,
      })
    );
    expect(html).toContain("1 of 1");
    expect(html).not.toContain("1 of 2");
    expect(html).not.toContain("0 of 0");
    expect(html).toContain("Finish the certification by June.");
    expect(html).not.toContain("Not completed today");
  });

  it("does not show a zero daily count when every coached goal is not every day", () => {
    const html = renderToStaticMarkup(
      React.createElement(VictoryRoomTopCard, {
        ...baseProps,
        goals: [
          {
            ...baseGoal,
            completedToday: false,
            cadenceKind: "non_daily",
            behaviorStatement: "Lift three times a week.",
          },
        ],
        completedCount: 0,
      })
    );
    expect(html).toContain("count follows goals you agreed to do every day.");
    expect(html).not.toContain("0 of 0");
    expect(html).not.toContain("Not completed today");
    expect(html).toContain("Lift three times a week.");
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
});
