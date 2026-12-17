/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const replaceMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: replaceMock,
    refresh: vi.fn(),
    push: vi.fn(),
  }),
}));

import { VictoryCalendarGrid } from "@/components/VictoryCalendarGrid";
import { resolveVictoryCalendarPageState } from "@/lib/v2-victory-calendar";

const GRID_SRC = readFileSync(join(process.cwd(), "src/components/VictoryCalendarGrid.tsx"), "utf8");

type DayMarker = {
  count: number;
  hasGoalWin: boolean;
  hasProudMoment: boolean;
};

function dayMarkers(
  entries: Record<string, { count: number; hasGoalWin?: boolean; hasProudMoment?: boolean }>
): Record<string, DayMarker> {
  return Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key,
      {
        count: value.count,
        hasGoalWin: value.hasGoalWin ?? false,
        hasProudMoment: value.hasProudMoment ?? false,
      },
    ])
  );
}

const gridBase = {
  monthKey: "2026-09",
  currentMonthKey: "2026-09",
  todayKey: "2026-09-15",
  selectedDay: null as string | null,
};

function resolvedNavigation(href: string, todayKey: string) {
  const url = new URL(href, "https://summitt.test");
  return resolveVictoryCalendarPageState({
    requestedMonth: url.searchParams.get("month"),
    requestedDay: url.searchParams.get("day"),
    requestedGoalsDay: url.searchParams.get("goalsDay"),
    todayKey,
  });
}

describe("VictoryCalendarGrid import / timezone guards", () => {
  it("does not import public-read, Sol, D2, or use browser Date for today/future", () => {
    expect(GRID_SRC).toContain("VrIconGoal");
    expect(GRID_SRC).toContain("VrIconStar");
    expect(GRID_SRC).not.toContain("VrIconTrophy");
    expect(GRID_SRC).not.toContain("🏆");
    expect(GRID_SRC).not.toContain("v2-win-public-read");
    expect(GRID_SRC).not.toContain("sms_audience");
    expect(GRID_SRC).not.toContain("inbound-sol");
    expect(GRID_SRC).not.toContain("inbound-mms-d2");
    expect(GRID_SRC).not.toContain("add-win");
    expect(GRID_SRC).not.toContain("Add a Win");
    expect(GRID_SRC).not.toContain("Add a Proud Moment");
    expect(GRID_SRC).toContain("scroll: false");
    expect(GRID_SRC).not.toMatch(/new Date\(/);
  });
});

describe("VictoryCalendarGrid", () => {
  afterEach(() => {
    cleanup();
    replaceMock.mockClear();
  });

  it("renders 42 slots, no marker on empty days, and number-only for unknown multi", () => {
    const { container } = render(
      React.createElement(VictoryCalendarGrid, {
        ...gridBase,
        markers: dayMarkers({ "2026-09-14": { count: 1 }, "2026-09-12": { count: 2 } }),
      })
    );
    expect(container.querySelector("[role='group']")?.children).toHaveLength(7 + 42);
    expect(container.textContent).not.toContain("Add a Win");
    expect(container.textContent).not.toContain("Add a Proud Moment");
    expect(container.textContent).not.toContain("🏆");
    const one = screen.getByRole("button", { name: "September 14, 2026, 1 Victory" });
    expect(one.querySelector("svg")).toBeNull();
    const many = screen.getByRole("button", { name: "September 12, 2026, 2 Victories" });
    expect(many.querySelector("svg")).toBeNull();
    expect(many.textContent).toMatch(/2/);
    expect(screen.getByRole("button", { name: "September 13, 2026, no Victories" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "September 13, 2026, no Victories" }).textContent
    ).not.toContain("🏆");
  });

  it("renders Goal icon for a single goal_win and Star for a single proud_moment", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        ...gridBase,
        markers: dayMarkers({
          "2026-09-14": { count: 1, hasGoalWin: true },
          "2026-09-12": { count: 1, hasProudMoment: true },
        }),
      })
    );
    const goal = screen.getByRole("button", { name: "September 14, 2026, 1 Goal Win" });
    expect(goal.querySelectorAll("circle").length).toBe(3);
    expect(goal.textContent).not.toContain("🏆");
    const proud = screen.getByRole("button", { name: "September 12, 2026, 1 Proud Moment" });
    expect(proud.querySelector("path")).toBeTruthy();
    expect(proud.querySelectorAll("circle").length).toBe(0);
    expect(proud.textContent).not.toContain("🏆");
  });

  it("renders Goal plus count for two goals, Star plus count for two proud, Goal plus count for mixed", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        ...gridBase,
        markers: dayMarkers({
          "2026-09-10": { count: 2, hasGoalWin: true },
          "2026-09-11": { count: 2, hasProudMoment: true },
          "2026-09-12": { count: 2, hasGoalWin: true, hasProudMoment: true },
        }),
      })
    );
    const twoGoal = screen.getByRole("button", { name: "September 10, 2026, 2 Victories" });
    expect(twoGoal.querySelectorAll("circle").length).toBe(3);
    expect(twoGoal.textContent).toMatch(/2/);
    expect(twoGoal.textContent).not.toContain("🏆");
    const twoProud = screen.getByRole("button", { name: "September 11, 2026, 2 Victories" });
    expect(twoProud.querySelector("path")).toBeTruthy();
    expect(twoProud.querySelectorAll("circle").length).toBe(0);
    expect(twoProud.textContent).toMatch(/2/);
    const mixed = screen.getByRole("button", { name: "September 12, 2026, 2 Victories" });
    expect(mixed.querySelectorAll("circle").length).toBe(3);
    expect(mixed.textContent).toMatch(/2/);
    expect(screen.queryByRole("button", { name: /1 Goal Win/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /1 Proud Moment/ })).toBeNull();
  });

  it("renders Goal plus total count when a Goal Win is mixed with several Proud Moments", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        ...gridBase,
        markers: dayMarkers({
          "2026-09-14": { count: 5, hasGoalWin: true, hasProudMoment: true },
        }),
      })
    );
    const cell = screen.getByRole("button", { name: "September 14, 2026, 5 Victories" });
    expect(cell.querySelectorAll("circle").length).toBe(3);
    expect(cell.textContent).toMatch(/5/);
    expect(cell.textContent).not.toContain("🏆");
  });

  it("marks today, selected, and keeps future days out of tab order", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-09",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-01",
        selectedDay: "2026-09-01",
        markers: dayMarkers({ "2026-09-01": { count: 1 } }),
      })
    );
    const today = screen.getByRole("button", { name: "Today, September 1, 2026, 1 Victory" });
    expect(today.getAttribute("aria-pressed")).toBe("true");
    expect(today.textContent).not.toContain("🏆");
    expect(today.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("button", { name: /September 15, 2026/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /September 30, 2026/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Next month" }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(screen.queryByText("Back to This Month")).toBeNull();
  });

  it("shows Back to This Month only on historical months and enables next", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-08",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-01",
        selectedDay: "2026-08-12",
        markers: dayMarkers({ "2026-08-12": { count: 2 } }),
      })
    );
    const historical = screen.getByRole("button", { name: "August 12, 2026, 2 Victories" });
    expect(historical.textContent).toMatch(/2/);
    expect(historical.textContent).not.toContain("🏆");
    expect(historical.querySelector("svg")).toBeNull();
    expect(screen.getByText("Back to This Month")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next month" }) as HTMLButtonElement).disabled).toBe(
      false
    );
  });

  it("writes month+day on select and uses scroll:false", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-09",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-15",
        selectedDay: null,
        markers: {},
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "September 14, 2026, no Victories" }));
    const href = "/dashboard/victory-room?month=2026-09&day=2026-09-14";
    expect(replaceMock).toHaveBeenCalledWith(href, { scroll: false });
    expect(resolvedNavigation(href, "2026-09-15")).toEqual({
      monthKey: "2026-09",
      selectedDay: "2026-09-14",
    });
  });

  it("previous month keeps the selected day, including today from the default month", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-09",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-15",
        selectedDay: "2026-09-14",
        markers: {},
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    const href = "/dashboard/victory-room?month=2026-08&day=2026-09-14";
    expect(replaceMock).toHaveBeenCalledWith(href, { scroll: false });
    expect(resolvedNavigation(href, "2026-09-15")).toEqual({
      monthKey: "2026-08",
      selectedDay: "2026-09-14",
    });
    expect(screen.queryByRole("button", { name: /August 14/ })).toBeNull();
  });

  it("next month and Back to This Month keep a historical selected day", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-08",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-01",
        selectedDay: "2026-08-12",
        markers: {},
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    const nextHref = "/dashboard/victory-room?month=2026-09&day=2026-08-12";
    expect(replaceMock).toHaveBeenCalledWith(nextHref, { scroll: false });
    expect(resolvedNavigation(nextHref, "2026-09-01")).toEqual({
      monthKey: "2026-09",
      selectedDay: "2026-08-12",
    });
    fireEvent.click(screen.getByRole("button", { name: "Back to This Month" }));
    const backHref = "/dashboard/victory-room?month=2026-09&day=2026-08-12";
    expect(replaceMock).toHaveBeenLastCalledWith(backHref, { scroll: false });
    expect(backHref).not.toContain("goalsDay");
  });

  it("shows the same Goal Win, Proud Moment, mixed, and absent markers in the compact calendar", () => {
    const markers = dayMarkers({
      "2026-09-10": { count: 1, hasGoalWin: true },
      "2026-09-11": { count: 1, hasProudMoment: true },
      "2026-09-12": { count: 2, hasGoalWin: true, hasProudMoment: true },
    });
    const { unmount } = render(
      React.createElement(VictoryCalendarGrid, { ...gridBase, markers })
    );
    const names = ["September 10, 2026, 1 Goal Win", "September 11, 2026, 1 Proud Moment", "September 12, 2026, 2 Victories"]
      .map((name) => screen.getByRole("button", { name }).getAttribute("aria-label"));
    unmount();
    render(React.createElement(VictoryCalendarGrid, { ...gridBase, compact: true, markers }));
    for (const name of names) {
      expect(screen.getByRole("button", { name: name ?? "" })).toBeTruthy();
    }
    const mixed = screen.getByRole("button", { name: "September 12, 2026, 2 Victories" });
    expect(mixed.querySelectorAll("circle").length).toBe(3);
    expect(mixed.textContent).toMatch(/2/);
    expect(screen.getByRole("button", { name: "September 13, 2026, no Victories" }).querySelector("svg")).toBeNull();
    expect(screen.getByRole("button", { name: "September 10, 2026, 1 Goal Win" }).className).toContain("min-h-11");
  });

  it("keeps the Victory Room href when no navigation config is supplied", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-08",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-01",
        selectedDay: "2026-08-12",
        markers: {},
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to This Month" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room?month=2026-09&day=2026-08-12", { scroll: false });
  });

  it("changes only the individual calendar parameters and preserves the originating day", () => {
    const navigation = {
      path: "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001",
      monthParam: "winsMonth",
      dayParam: "winsDay",
      preserve: { month: "2026-07", day: "2026-07-04" },
    };
    render(
      React.createElement(VictoryCalendarGrid, {
        monthKey: "2026-08",
        currentMonthKey: "2026-09",
        todayKey: "2026-09-01",
        selectedDay: "2026-08-12",
        markers: {},
        navigation,
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "August 11, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith(
      "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001?month=2026-07&day=2026-07-04&winsMonth=2026-08&winsDay=2026-08-11",
      { scroll: false }
    );
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001?month=2026-07&day=2026-07-04&winsMonth=2026-09&winsDay=2026-08-12",
      { scroll: false }
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to This Month" }));
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001?month=2026-07&day=2026-07-04&winsMonth=2026-09&winsDay=2026-08-12",
      { scroll: false }
    );
  });

  it("does not navigate to an external calendar path", () => {
    render(
      React.createElement(VictoryCalendarGrid, {
        ...gridBase,
        markers: {},
        navigation: {
          path: "https://example.test/phish",
          monthParam: "winsMonth",
          dayParam: "winsDay",
        },
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "September 14, 2026, no Victories" }));
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("drops a goal indicator when that day's marker is removed and restores it without a second source", () => {
    const props = {
      ...gridBase,
      selectedDay: "2026-09-10",
      markers: dayMarkers({
        "2026-09-10": { count: 2, hasGoalWin: true },
        "2026-09-11": { count: 1, hasGoalWin: true, hasProudMoment: true },
      }),
    };
    const { rerender } = render(React.createElement(VictoryCalendarGrid, props));
    expect(screen.getByRole("button", { name: "September 10, 2026, 2 Victories" }).querySelectorAll("circle").length).toBe(3);
    rerender(
      React.createElement(VictoryCalendarGrid, {
        ...props,
        markers: dayMarkers({
          "2026-09-11": { count: 1, hasProudMoment: true },
        }),
      })
    );
    expect(screen.getByRole("button", { name: "September 10, 2026, no Victories" }).querySelector("svg")).toBeNull();
    expect(screen.getByRole("button", { name: "September 11, 2026, 1 Proud Moment" }).querySelector("path")).toBeTruthy();
    rerender(
      React.createElement(VictoryCalendarGrid, {
        ...props,
        markers: dayMarkers({
          "2026-09-10": { count: 1, hasGoalWin: true },
          "2026-09-11": { count: 1, hasProudMoment: true },
        }),
      })
    );
    expect(screen.getByRole("button", { name: "September 10, 2026, 1 Goal Win" }).querySelectorAll("circle").length).toBe(3);
  });
});
