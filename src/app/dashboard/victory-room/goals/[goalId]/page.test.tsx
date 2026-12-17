/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const replaceMock = vi.fn();
const currentUserMock = vi.fn();
const authMock = vi.fn();
const entitlementMock = vi.fn();
const readGoalMock = vi.fn();
const markersMock = vi.fn();
const dayMock = vi.fn();
const countMock = vi.fn();
const fetchMock = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ replace: replaceMock, push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
  currentUser: () => currentUserMock(),
}));

vi.mock("@/lib/member-entitlement-gate", () => ({
  readSessionMembershipEntitlement: (...args: unknown[]) => entitlementMock(...args),
}));

vi.mock("@/lib/v2-goal-operations", () => ({
  readGoalForMember: (...args: unknown[]) => readGoalMock(...args),
}));

vi.mock("@/lib/v2-win-public-read", () => ({
  PUBLIC_WINS_PAGE_LIMIT: 50,
  countActiveGoalWinsForCommitments: (...args: unknown[]) => countMock(...args),
  loadGoalWinMonthMarkersForCommitment: (...args: unknown[]) => markersMock(...args),
  loadPublicGoalWinsForCommitmentLocalDay: (...args: unknown[]) => dayMock(...args),
  victoryCardDateInstant: (win: { occurredAt: string }) => win.occurredAt,
}));

import GoalWinsPage from "./page";

const GOAL = "00000000-0000-4000-8000-000000000001";
const ACTION = "Walk 10,000 steps every day before breakfast and keep the full wording visible.";
const PURPOSE = "Feel strong enough to hike with my family.";

function memberGoal(overrides: Record<string, unknown> = {}) {
  return {
    id: GOAL,
    clerkUserId: "user_1",
    status: "active",
    title: "Internal title must not show",
    behaviorStatement: ACTION,
    cadenceKind: "daily",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    overarchingObjective: PURPOSE,
    objectivePosture: "established",
    ...overrides,
  };
}

function win(id = "win-1") {
  return {
    id,
    occurredAt: "2026-03-02T15:00:00.000Z",
    displayTitle: "Walked the long route",
    displayBody: "Kept going",
    supportingQuote: null,
    celebrationAppropriate: true,
    commitmentId: GOAL,
    updatedAt: "2026-03-02T15:00:00.000000Z",
    occurredOn: "2026-03-02",
    sourceType: "manual",
    userEditedAt: null,
    winKind: "goal_win",
    media: null,
  };
}

function renderPage(search: Record<string, string> = {}, goalId = GOAL) {
  return GoalWinsPage({
    params: Promise.resolve({ goalId }),
    searchParams: Promise.resolve(search),
  });
}

beforeEach(() => {
  cleanup();
  replaceMock.mockReset();
  fetchMock.mockReset();
  readGoalMock.mockReset();
  markersMock.mockReset();
  dayMock.mockReset();
  countMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { timezone: "America/Chicago" } });
  authMock.mockResolvedValue({ userId: "user_1" });
  entitlementMock.mockResolvedValue({ status: "entitled" });
  readGoalMock.mockResolvedValue({ ok: true, goal: memberGoal() });
  markersMock.mockResolvedValue({ markers: {} });
  dayMock.mockResolvedValue([]);
  countMock.mockResolvedValue(new Map([[GOAL, 0]]));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("individual Goal Wins page", () => {
  it("shows a Main Goal, its purpose, a zero count, and no completion or add action", async () => {
    render(await renderPage({ month: "2026-07", day: "2026-07-04" }));
    expect(screen.getByRole("heading", { name: "Goal Wins" })).toBeTruthy();
    expect(screen.getByText(PURPOSE)).toBeTruthy();
    expect(screen.getByText(ACTION)).toBeTruthy();
    expect(screen.queryByText("Internal title must not show")).toBeNull();
    expect(screen.getByText("0 Goal Wins")).toBeTruthy();
    expect(screen.getByText("This calendar shows the days you've accomplished this goal.")).toBeTruthy();
    expect(screen.getByText("No Goal Wins recorded for this day.")).toBeTruthy();
    const back = screen.getByRole("link", { name: "Back to Manage My Goals" });
    expect(back.getAttribute("href")).toBe("/dashboard/victory-room/goals?month=2026-07&day=2026-07-04");
    expect(back.className).toContain("text-[#FF892E]");
    expect(screen.queryByRole("link", { name: "Add a Victory" })).toBeNull();
    expect(screen.queryByRole("link", { name: "View all Victories" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I did this" })).toBeNull();
    expect(markersMock).toHaveBeenCalledWith(
      expect.objectContaining({ clerkUserId: "user_1", commitmentId: GOAL })
    );
  });

  it("shows an Other Goal with a plural count and hides a declined purpose", async () => {
    readGoalMock.mockResolvedValue({
      ok: true,
      goal: memberGoal({
        status: "paused",
        cadenceKind: "non_daily",
        objectivePosture: "declined",
        overarchingObjective: null,
        behaviorStatement: "Call one friend this week and leave the sentence intact.",
      }),
    });
    countMock.mockResolvedValue(new Map([[GOAL, 2]]));
    render(await renderPage());
    expect(screen.getByText("Call one friend this week and leave the sentence intact.")).toBeTruthy();
    expect(screen.queryByText("declined")).toBeNull();
    expect(screen.getByText("2 Goal Wins")).toBeTruthy();
  });

  it("shows one Goal Win and leaves an unknown count blank", async () => {
    countMock.mockResolvedValue(new Map([[GOAL, 1]]));
    const { unmount } = render(await renderPage());
    expect(screen.getByText("1 Goal Win")).toBeTruthy();
    unmount();
    countMock.mockResolvedValue(new Map([[GOAL, null]]));
    render(await renderPage());
    expect(screen.queryByText("0 Goal Wins")).toBeNull();
    expect(screen.queryByText("1 Goal Win")).toBeNull();
    expect(screen.queryByText(/\d+ Goal Wins/)).toBeNull();
  });

  it("keeps a long Action Goal intact", async () => {
    const longAction = `${"Keep the whole sentence. ".repeat(12)}End.`;
    readGoalMock.mockResolvedValue({ ok: true, goal: memberGoal({ behaviorStatement: longAction }) });
    render(await renderPage());
    expect(screen.getByText(longAction)).toBeTruthy();
  });

  it("shows the selected goal's edit link and does not mutate when a day is selected", async () => {
    markersMock.mockResolvedValue({
      markers: { "2026-03-02": { count: 2, hasGoalWin: true, hasProudMoment: false } },
    });
    countMock.mockResolvedValue(new Map([[GOAL, 5]]));
    dayMock.mockResolvedValue([win()]);
    render(await renderPage({ month: "2026-07", day: "2026-07-04", winsMonth: "2026-03", winsDay: "2026-03-02" }));
    expect(screen.getByText("5 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("button", { name: /March 2, 2026, 2 Victories/ })).toBeTruthy();
    const edit = screen.getByRole("link", { name: "Edit" });
    expect(edit.getAttribute("href")).toBe("/dashboard/victory-room/wins/win-1/edit?from=victory-room");
    fireEvent.click(screen.getByRole("button", { name: /March 1, 2026/ }));
    expect(replaceMock).toHaveBeenCalledWith(
      expect.stringContaining("month=2026-07&day=2026-07-04&winsMonth=2026-03&winsDay=2026-03-01"),
      { scroll: false }
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says when a day list is only the latest 50 cards", async () => {
    dayMock.mockResolvedValue(Array.from({ length: 50 }, (_, index) => win(`win-${index}`)));
    render(await renderPage());
    expect(screen.getByText("Showing the latest 50 Goal Wins for this day.")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Edit" })).toHaveLength(50);
  });

  it("does not present a failed month or a failed day as empty history", async () => {
    markersMock.mockResolvedValue(null);
    countMock.mockResolvedValue(new Map([[GOAL, 4]]));
    const { unmount } = render(await renderPage({ month: "2026-07", day: "2026-07-04" }));
    expect(screen.getByText("These Goal Wins could not be loaded.")).toBeTruthy();
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("This calendar shows the days you've accomplished this goal.")).toBeNull();
    expect(screen.queryByText("No Goal Wins recorded for this day.")).toBeNull();
    expect(screen.getByRole("link", { name: "Try again" }).getAttribute("href")).toContain("month=2026-07");
    unmount();
    markersMock.mockResolvedValue({ markers: {} });
    dayMock.mockResolvedValue(null);
    render(await renderPage());
    expect(screen.getByText("This calendar shows the days you've accomplished this goal.")).toBeTruthy();
    expect(screen.getByText("Goal Wins for this day could not be loaded.")).toBeTruthy();
    expect(screen.queryByText("No Goal Wins recorded for this day.")).toBeNull();
  });

  it("preserves the originating day when the individual month changes", async () => {
    render(await renderPage({ month: "2026-07", day: "2026-07-04", winsMonth: "2024-03" }));
    expect(screen.getByText("MARCH 2024")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to This Month" }));
    const href = String(replaceMock.mock.calls.at(-1)?.[0]);
    expect(href).toContain("month=2026-07");
    expect(href).toContain("day=2026-07-04");
    expect(href.startsWith("/dashboard/victory-room/goals/")).toBe(true);
    expect(href).not.toContain("https://");
  });

  it("redirects an unsigned visitor and does not read another member's goal", async () => {
    currentUserMock.mockResolvedValue(null);
    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT:/sign-in");
    expect(readGoalMock).not.toHaveBeenCalled();
  });

  it("stops a non-entitled member before the goal query", async () => {
    entitlementMock.mockResolvedValue({ status: "unentitled" });
    render(await renderPage());
    expect(screen.getByText("An active membership is required.")).toBeTruthy();
    expect(readGoalMock).not.toHaveBeenCalled();
    expect(markersMock).not.toHaveBeenCalled();
  });

  it("uses not-found for a malformed id, a missing goal, and does not treat a failed read as empty", async () => {
    await expect(renderPage({}, "not-a-uuid")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(readGoalMock).not.toHaveBeenCalled();
    readGoalMock.mockResolvedValue({ ok: true, goal: null });
    await expect(renderPage()).rejects.toThrow("NEXT_NOT_FOUND");
    readGoalMock.mockResolvedValue({ ok: false, error: "database_failure" });
    render(await renderPage());
    expect(screen.getByText("This goal could not be loaded.")).toBeTruthy();
    expect(screen.queryByText("No Goal Wins recorded for this day.")).toBeNull();
    expect(screen.queryByText("0 Goal Wins")).toBeNull();
  });
});
