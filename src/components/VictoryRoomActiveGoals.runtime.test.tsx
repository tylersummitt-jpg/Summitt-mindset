import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { VictoryRoomActiveGoals, type VictoryRoomGoalRow } from "@/components/VictoryRoomActiveGoals";
import { presentActiveGoalCards, type GoalDaySnapshot } from "@/lib/v2-goal-day-completion";
import { VictoryRoomTopCard } from "@/components/VictoryRoomTopCard";
import { resolveVictoryCalendarPageState } from "@/lib/v2-victory-calendar";

const replaceMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: replaceMock,
    refresh: vi.fn(),
    push: vi.fn(),
  }),
}));

vi.mock("@/app/dashboard/victory-room/refresh-action", () => ({
  refreshVictorySurfaces: vi.fn(async () => undefined),
}));

const GOAL = "11111111-1111-4111-8111-111111111111";
const WIN = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const FINGERPRINT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const STAMP = "2026-12-14T17:00:00.000000Z";

function goal(over: Partial<VictoryRoomGoalRow> = {}): VictoryRoomGoalRow {
  return {
    id: GOAL,
    behaviorStatement: "Read daily affirmations",
    overarchingObjective: "A steadier morning",
    objectivePosture: "established",
    goalWinCount: 4,
    completedToday: true,
    cadenceKind: "daily",
    renderedLocalDay: "2026-12-14",
    fingerprint: FINGERPRINT,
    activeWins: [{ id: WIN, updatedAt: STAMP, title: "Read daily affirmations" }],
    restore: null,
    goalUpdatedAt: STAMP,
    ...over,
  };
}

function success(over: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      ok: true,
      result: "unchecked",
      reason: "unchecked",
      checked: false,
      qualifyingCount: 0,
      winId: WIN,
      activeGoalWinCount: 3,
      fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      active: [],
      restore: { id: WIN, updatedAt: "2026-12-14T17:00:01.000000Z" },
      ...over,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function resolvedNavigation(href: string, todayKey: string) {
  const url = new URL(href, "https://summitt.test");
  return resolveVictoryCalendarPageState({
    requestedMonth: url.searchParams.get("month"),
    requestedDay: url.searchParams.get("day"),
    requestedGoalsDay: url.searchParams.get("goalsDay"),
    todayKey,
  });
}

afterEach(() => {
  cleanup();
  replaceMock.mockClear();
  vi.unstubAllGlobals();
});

describe("Victory Room reversible circles", () => {
  it("shows today by default and synchronizes a past day through the shared calendar", async () => {
    const user = userEvent.setup();
    const markers = {
      "2026-12-12": { count: 1, hasGoalWin: true, hasProudMoment: false },
      "2026-12-11": { count: 1, hasGoalWin: false, hasProudMoment: true },
      "2026-12-10": { count: 2, hasGoalWin: true, hasProudMoment: true },
    };
    const shared = {
      showAddGoal: false,
      goalsUnavailable: false,
      progressKnown: true,
      todayKey: "2026-12-14",
      returnToTodayHref: "/dashboard/victory-room",
      calendarMonth: "2026-12",
      calendarMarkers: markers,
      profile: { preferred_name: "Tyler", identity_anchor_text: "Steady" },
    } as const;
    const { rerender } = render(
      <VictoryRoomTopCard
        {...shared}
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 4 })]}
        goalsDayLabel="Today, Monday, December 14"
        selectedDayKey="2026-12-14"
      />
    );
    expect(screen.getByRole("heading", { name: "My Main Goals" })).toBeTruthy();
    const dayButton = screen.getByRole("button", { name: /Choose a day/ });
    expect(dayButton.textContent).toContain("Today, Monday, December 14");
    expect(dayButton.className).toContain("border-[#FF892E]");
    expect(dayButton.querySelectorAll("svg")).toHaveLength(2);
    expect(screen.queryByRole("link", { name: "Return to Today" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    const future = screen.getByText("15");
    expect(future.closest("a")).toBeNull();
    expect(future.closest("button")).toBeNull();
    const past = screen.getByRole("button", { name: "December 12, 2026, 1 Goal Win" });
    expect(past.querySelectorAll("circle").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "December 11, 2026, 1 Proud Moment" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "December 10, 2026, 2 Victories" }).textContent).toMatch(/2/);
    expect(screen.getByRole("button", { name: "Previous month" }).getAttribute("aria-label")).toBe("Previous month");
    expect(screen.getByRole("button", { name: "Next month" }).getAttribute("aria-label")).toBe("Next month");
    expect(screen.queryByRole("button", { name: "Previous month in My Goals" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Previous month" }));
    const browsed = String(replaceMock.mock.calls[0]?.[0]);
    expect(browsed).toBe("/dashboard/victory-room?month=2026-11&day=2026-12-14");
    expect(resolvedNavigation(browsed, "2026-12-14")).toEqual({
      monthKey: "2026-11",
      selectedDay: "2026-12-14",
    });
    expect(screen.getByRole("group", { name: "December 2026" }).getAttribute("aria-label")).toBe("December 2026");
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();
    expect(screen.getByRole("button", { name: /Close the calendar/ }).textContent).toContain(
      "Today, Monday, December 14"
    );

    await user.click(past);
    const href = String(replaceMock.mock.calls[1]?.[0]);
    expect(href).toBe("/dashboard/victory-room?month=2026-12&day=2026-12-12");
    expect(href).not.toContain("goalsDay");
    expect(resolvedNavigation(href, "2026-12-14")).toEqual({
      monthKey: "2026-12",
      selectedDay: "2026-12-12",
    });
    expect(screen.queryByRole("group", { name: "December 2026" })).toBeNull();
    expect(screen.getByRole("button", { name: /Choose a day/ }).textContent).toContain(
      "Today, Monday, December 14"
    );

    rerender(
      <VictoryRoomTopCard
        {...shared}
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: true })]}
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
      />
    );
    expect(screen.getByRole("heading", { name: "My Main Goals" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Progress for Saturday, December 12" })).toBeNull();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByText("Completed Today")).toBeNull();
    expect(screen.getByRole("link", { name: "Return to Today" }).getAttribute("href")).toBe(
      "/dashboard/victory-room"
    );
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "December 2026" })).toBeNull();
  });

  it("closes the compact calendar when the already selected day or today is chosen", async () => {
    const user = userEvent.setup();
    const card = {
      showAddGoal: false,
      goalsUnavailable: false,
      progressKnown: true,
      todayKey: "2026-12-14",
      returnToTodayHref: "/dashboard/victory-room",
      calendarMonth: "2026-12",
      profile: { preferred_name: "Tyler", identity_anchor_text: "Steady" },
    } as const;
    const { rerender } = render(
      <VictoryRoomTopCard
        {...card}
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 4 })]}
        goalsDayLabel="Today, Monday, December 14"
        selectedDayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "Today, December 14, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room", { scroll: false });
    expect(screen.queryByRole("group", { name: "December 2026" })).toBeNull();

    replaceMock.mockClear();
    rerender(
      <VictoryRoomTopCard
        {...card}
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: true })]}
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
      />
    );
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "December 12, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room?month=2026-12&day=2026-12-12", {
      scroll: false,
    });
    expect(screen.queryByRole("group", { name: "December 2026" })).toBeNull();

    replaceMock.mockClear();
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "Today, December 14, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room", { scroll: false });
    expect(resolvedNavigation("/dashboard/victory-room", "2026-12-14")).toEqual({
      monthKey: "2026-12",
      selectedDay: "2026-12-14",
    });
    expect(screen.queryByRole("group", { name: "December 2026" })).toBeNull();
  });

  it("unchecks with one tap, restores the same win, and asks which win when several qualify", async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const requested = bodies.at(-1) as { desired?: string };
      if (requested.desired === "unchecked") return success();
      return success({
        result: "checked",
        reason: "restored",
        checked: true,
        qualifyingCount: 1,
        activeGoalWinCount: 4,
        active: [{ id: WIN, updatedAt: STAMP, title: "Read daily affirmations" }],
        restore: null,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = {
      showAddGoal: false,
      goalsUnavailable: false,
      progressKnown: true,
      selectedDayKey: "2026-12-14",
      todayKey: "2026-12-14",
    } as const;
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal()]} {...view} />
    );
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies[0]).toMatchObject({
      commitmentId: GOAL,
      dayKey: "2026-12-14",
      mode: "today",
      desired: "unchecked",
      fingerprint: FINGERPRINT,
      winId: WIN,
      expectedUpdatedAt: STAMP,
    });
    rerender(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            completedToday: false,
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goalWinCount: 3,
            activeWins: [],
            restore: { id: WIN, updatedAt: "2026-12-14T17:00:01.000000Z" },
          }),
        ]}
        {...view}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodies[1]).toMatchObject({
      desired: "checked",
      winId: WIN,
      expectedUpdatedAt: "2026-12-14T17:00:01.000000Z",
    });

    cleanup();
    render(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            activeWins: [
              { id: WIN, updatedAt: STAMP, title: "Morning reading" },
              { id: OTHER, updatedAt: STAMP, title: "Evening reading" },
            ],
          }),
        ]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("checkbox"));
    expect(screen.getByText("Which win should be removed?")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Evening reading" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(bodies[2]).toMatchObject({ desired: "unchecked", winId: OTHER });
  });

  it("does not apply a response after the selected day changes", async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          })
      )
    );
    const todayGoals = [goal()];
    const pastGoals = [goal({ renderedLocalDay: "2026-12-12", completedToday: false, activeWins: [] })];
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={todayGoals}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("checkbox"));
    rerender(
      <VictoryRoomActiveGoals
        goals={pastGoals}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
      />
    );
    release(success({ checked: true, result: "checked", reason: "checked", activeGoalWinCount: 5 }));
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
  });

  it("keeps a second goal from starting until the first reconciliation finishes", async () => {
    const user = userEvent.setup();
    const goalB = "44444444-4444-4444-8444-444444444444";
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomTopCard
        profile={{ preferred_name: "Tyler", identity_anchor_text: "Steady" }}
        goals={[
          goal(),
          goal({
            id: goalB,
            behaviorStatement: "Walk after lunch",
            activeWins: [{ id: OTHER, updatedAt: STAMP, title: "Walk after lunch" }],
          }),
        ]}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    const boxes = screen.getAllByRole("checkbox");
    await user.click(boxes[0]);
    boxes[1]?.click();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(boxes[1]?.hasAttribute("disabled")).toBe(true);
    release(success());
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false"));
    expect(refreshVictorySurfaces).toHaveBeenCalled();
    expect(screen.getAllByRole("checkbox")[1]?.hasAttribute("disabled")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const after = screen.getAllByRole("checkbox");
    expect(after[1]?.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("3 Goal Wins")).toBeTruthy();
    expect(screen.getAllByText("4 Goal Wins")).toHaveLength(1);
  });

  it("releases the list after a failed save so another goal can be used", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[
          goal(),
          goal({
            id: OTHER,
            behaviorStatement: "Walk after lunch",
            completedToday: false,
            activeWins: [],
            goalWinCount: 1,
          }),
        ]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    const boxes = screen.getAllByRole("checkbox");
    await user.click(boxes[0]!);
    await waitFor(() => expect(screen.getByText(/could not confirm/)).toBeTruthy());
    expect(screen.queryByText(/could not be saved/)).toBeNull();
    expect(boxes[0]?.hasAttribute("disabled")).toBe(true);
    expect(boxes[1]?.hasAttribute("disabled")).toBe(false);
    await user.click(boxes[1]!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("accepts only the first of three rapid taps", async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const third = "55555555-5555-4555-8555-555555555555";
    render(
      <VictoryRoomActiveGoals
        goals={[
          goal({ completedToday: false, activeWins: [], goalWinCount: 1 }),
          goal({ id: OTHER, behaviorStatement: "Walk after lunch", completedToday: false, activeWins: [], goalWinCount: 1 }),
          goal({ id: third, behaviorStatement: "Stretch at night", completedToday: false, activeWins: [], goalWinCount: 1 }),
        ]}
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    const boxes = screen.getAllByRole("checkbox");
    await user.click(boxes[0]!);
    boxes[1]?.click();
    boxes[2]?.click();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(boxes[1]?.hasAttribute("disabled")).toBe(true);
    expect(boxes[2]?.hasAttribute("disabled")).toBe(true);
    release(success({ checked: true, result: "checked", activeGoalWinCount: 2 }));
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("true"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByRole("checkbox")[1]?.hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByRole("checkbox")[2]?.hasAttribute("disabled")).toBe(true);
  });
});

const shell = {
  showAddGoal: false,
  goalsUnavailable: false,
  progressKnown: true,
  selectedDayKey: "2026-12-14",
  todayKey: "2026-12-14",
} as const;

describe("displayed goal matches the snapshot fingerprint", () => {
  it("shows the refined Bible goal and sends that fingerprint", async () => {
    const user = userEvent.setup();
    const bible: GoalDaySnapshot = {
      fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      checked: false,
      qualifyingCount: 0,
      active: [],
      restore: null,
      activeGoalWinCount: 2,
      goal: {
        id: GOAL,
        behaviorStatement: "Read the Bible for 20 minutes every morning",
        title: "Bible",
        overarchingObjective: "A steadier faith",
        objectivePosture: "established",
        cadenceKind: "daily",
        status: "active",
        updatedAt: STAMP,
        eligible: true,
      },
    };
    const cards = presentActiveGoalCards({
      roster: [
        {
          id: GOAL,
          behaviorStatement: "Read my Daily Affirmations every morning",
          overarchingObjective: "A calmer start",
          objectivePosture: "established",
          cadenceKind: "daily",
        },
      ],
      snapshots: new Map([[GOAL, bible]]),
      dayKey: "2026-12-14",
    });
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return success({ checked: true, result: "checked", fingerprint: bible.fingerprint });
      })
    );
    render(<VictoryRoomActiveGoals goals={cards} {...shell} />);
    expect(screen.getByText("Read the Bible for 20 minutes every morning")).toBeTruthy();
    expect(screen.queryByText("Read my Daily Affirmations every morning")).toBeNull();
    expect(screen.getByText("A steadier faith")).toBeTruthy();
    await user.click(screen.getByRole("checkbox"));
    expect(bodies[0]?.fingerprint).toBe(bible.fingerprint);
  });

  it("hides the circle when the snapshot says the goal is ineligible and shows it for an eligible non-daily goal", () => {
    const cards = presentActiveGoalCards({
      roster: [
        {
          id: GOAL,
          behaviorStatement: "Read my Daily Affirmations every morning",
          overarchingObjective: null,
          objectivePosture: null,
          cadenceKind: "daily",
        },
      ],
      snapshots: new Map([
        [
          GOAL,
          {
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            checked: false,
            qualifyingCount: 0,
            active: [],
            restore: null,
            activeGoalWinCount: 1,
            goal: {
              id: GOAL,
              behaviorStatement: "Write on Sundays",
              title: "Sunday writing",
              overarchingObjective: null,
              objectivePosture: null,
              cadenceKind: "non_daily",
              status: "active",
              updatedAt: STAMP,
              eligible: false,
            },
          },
        ],
      ]),
      dayKey: "2026-12-14",
    });
    render(<VictoryRoomActiveGoals goals={cards} {...shell} />);
    expect(screen.getByText("Write on Sundays")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    cleanup();
    const eligible = presentActiveGoalCards({
      roster: [
        {
          id: GOAL,
          behaviorStatement: "Write on Sundays",
          overarchingObjective: "A finished page",
          objectivePosture: "established",
          cadenceKind: "non_daily",
        },
      ],
      snapshots: new Map([
        [
          GOAL,
          {
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            checked: false,
            qualifyingCount: 0,
            active: [],
            restore: null,
            activeGoalWinCount: 6,
            goal: {
              id: GOAL,
              behaviorStatement: "Write on Sundays",
              title: "Sunday writing",
              overarchingObjective: "A finished page",
              objectivePosture: "established",
              cadenceKind: "non_daily",
              status: "active",
              updatedAt: STAMP,
              eligible: true,
            },
          },
        ],
      ]),
      dayKey: "2026-12-14",
    });
    render(<VictoryRoomActiveGoals goals={eligible} {...shell} />);
    expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0);
    expect(screen.getByText("A finished page")).toBeTruthy();
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("1 of 1")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Today's Progress" })).toBeNull();
  });
});

describe("circle reconciliation waits for authoritative props", () => {
  afterEach(() => {
    vi.mocked(refreshVictorySurfaces).mockReset();
    vi.mocked(refreshVictorySurfaces).mockImplementation(async () => undefined);
    vi.useRealTimers();
  });

  function deferRefresh() {
    let releaseRefresh: () => void = () => undefined;
    vi.mocked(refreshVictorySurfaces).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseRefresh = () => resolve();
        })
    );
    return () => releaseRefresh();
  }

  it("keeps a confirmed circle when the refresh resolves before fresh props, and ignores the older payload", async () => {
    const user = userEvent.setup();
    const goalB = "44444444-4444-4444-8444-444444444444";
    const releaseRefresh = deferRefresh();
    const fetchMock = vi.fn(async () => success());
    vi.stubGlobal("fetch", fetchMock);
    const initial = [
      goal(),
      goal({
        id: goalB,
        behaviorStatement: "Walk after lunch",
        activeWins: [{ id: OTHER, updatedAt: STAMP, title: "Walk after lunch" }],
      }),
    ];
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={initial} {...shell} />
    );
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false"));
    releaseRefresh();
    await waitFor(() => expect(refreshVictorySurfaces).toHaveBeenCalled());
    expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(true);
    screen.getAllByRole("checkbox")[1]?.click();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<VictoryRoomActiveGoals goals={initial} {...shell} />);
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("3 Goal Wins")).toBeTruthy();

    rerender(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            completedToday: false,
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goalWinCount: 3,
            activeWins: [],
            restore: { id: WIN, updatedAt: "2026-12-14T17:00:01.000000Z" },
          }),
          initial[1]!,
        ]}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(false));
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByRole("checkbox")[1]?.getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getAllByRole("checkbox")[1]!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("adopts an external change instead of waiting for the fingerprint this circle just saved", async () => {
    const user = userEvent.setup();
    deferRefresh();
    vi.stubGlobal("fetch", vi.fn(async () => success()));
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal()]} {...shell} />
    );
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    rerender(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            behaviorStatement: "Read the Bible for 20 minutes every morning",
            overarchingObjective: "A steadier faith",
            fingerprint: "cccccccccccccccccccccccccccccccc",
            completedToday: true,
            goalWinCount: 5,
          }),
        ]}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    expect(screen.getByText("Read the Bible for 20 minutes every morning")).toBeTruthy();
    expect(screen.queryByText("Read daily affirmations")).toBeNull();
    expect(screen.getByText("5 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
  });

  it("sends the refined fingerprint after a goal change arrives during reconciliation", async () => {
    const user = userEvent.setup();
    deferRefresh();
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return success({ checked: true, result: "checked", activeGoalWinCount: 2 });
      })
    );
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 1 })]}
        {...shell}
      />
    );
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true"));
    rerender(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            behaviorStatement: "Read the Bible for 20 minutes every morning",
            fingerprint: "dddddddddddddddddddddddddddddddd",
            completedToday: true,
            goalWinCount: 2,
            activeWins: [{ id: WIN, updatedAt: STAMP, title: "Bible" }],
          }),
        ]}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]?.fingerprint).toBe("dddddddddddddddddddddddddddddddd");
    expect(bodies[1]?.fingerprint).not.toBe(FINGERPRINT);
  });

  it("recovers from an uncertain response when authoritative props arrive", async () => {
    const user = userEvent.setup();
    const releaseRefresh = deferRefresh();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, error: "That day changed. Refresh Victory Room and try again." }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
    const { rerender } = render(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 1 })]}
        {...shell}
      />
    );
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/day changed/));
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    releaseRefresh();
    rerender(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            completedToday: true,
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goalWinCount: 2,
            activeWins: [{ id: WIN, updatedAt: STAMP, title: "Read daily affirmations" }],
          }),
        ]}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("releases the list when refresh fails and still ignores a stale payload", async () => {
    const user = userEvent.setup();
    vi.mocked(refreshVictorySurfaces).mockRejectedValue(new Error("refresh failed"));
    const goalB = "44444444-4444-4444-8444-444444444444";
    const fetchMock = vi.fn(async () => success());
    vi.stubGlobal("fetch", fetchMock);
    const initial = [
      goal(),
      goal({
        id: goalB,
        behaviorStatement: "Walk after lunch",
        completedToday: false,
        activeWins: [],
        goalWinCount: 1,
      }),
    ];
    const { rerender } = render(<VictoryRoomActiveGoals goals={initial} {...shell} />);
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not be verified/));
    expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByRole("checkbox")[1]?.hasAttribute("disabled")).toBe(false);
    rerender(<VictoryRoomActiveGoals goals={initial} {...shell} />);
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    await user.click(screen.getAllByRole("checkbox")[1]!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("shows the newly selected day instead of the previous day's saved count", async () => {
    const user = userEvent.setup();
    deferRefresh();
    let release: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          })
      )
    );
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal()]} {...shell} />
    );
    await user.click(screen.getByRole("checkbox"));
    release(success({ activeGoalWinCount: 3 }));
    await waitFor(() => expect(screen.getByText("3 Goal Wins")).toBeTruthy());
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: false, goalWinCount: 4, activeWins: [] })]}
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("3 Goal Wins")).toBeNull();
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
  });

  it("does not stay busy when refreshed props never arrive", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => success()));
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    screen.getByRole("checkbox").click();
    await vi.waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("alert").textContent).toMatch(/still catching up/);
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
  });
});

const OTHER_A = "44444444-4444-4444-8444-000000000001";
const OTHER_B = "44444444-4444-4444-8444-000000000002";

function otherGoal(id: string, statement: string, cadence = "daily"): VictoryRoomGoalRow {
  return {
    id,
    behaviorStatement: statement,
    overarchingObjective: cadence === "daily" ? "A saved purpose" : null,
    objectivePosture: cadence === "daily" ? "established" : null,
    goalWinCount: 5,
    completedToday: false,
    cadenceKind: cadence,
    completionEligible: true,
    renderedLocalDay: "2026-12-14",
    fingerprint: FINGERPRINT,
    activeWins: [] as { id: string; updatedAt: string; title: string }[],
    restore: null,
  };
}

function otherResponse(
  goals: ReturnType<typeof otherGoal>[],
  nextCursor: { createdAt: string; id: string } | null
) {
  return new Response(
    JSON.stringify({ ok: true, goals, hasMore: nextCursor != null, nextCursor }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("My Other Goals", () => {
  it("stays collapsed without a request, and information does not expand it", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal({ overarchingObjective: null, objectivePosture: null })]} {...shell} />);
    expect(screen.getByRole("heading", { name: "My Main Goals" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "My Other Goals" })).toBeTruthy();
    expect(screen.queryByText("A steadier morning")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ overarchingObjective: null, objectivePosture: null, renderedLocalDay: "2026-12-12" })]}
        {...shell}
        selectedDayKey="2026-12-12"
        goalsDayLabel="Saturday, December 12"
      />
    );
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "About My Other Goals" }));
    expect(screen.getByText(/It's harder to stay on top/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show" }).getAttribute("aria-expanded")).toBe("false");
    expect(fetchMock).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(screen.queryByText(/It's harder to stay on top/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "About My Main Goals" }));
    expect(screen.getByText(/Think big, focus small/)).toBeTruthy();
    expect(screen.getByText(/Choose up to three Main Goals/)).toBeTruthy();
  });

  it("loads paused pages on demand, appends the next page, and ignores a late previous day", async () => {
    const user = userEvent.setup();
    const first = [otherGoal(OTHER_A, "Cook dinner"), otherGoal(OTHER_B, "Write on Sundays", "non_daily")];
    const second = [otherGoal("44444444-4444-4444-8444-000000000003", "Walk at dusk")];
    const laterDay = [{ ...otherGoal(OTHER_A, "Cook dinner on Saturday"), renderedLocalDay: "2026-12-12" }];
    const releaseFirst: Array<(response: Response) => void> = [];
    let todayLoads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("dayKey=2026-12-12")) {
        return Promise.resolve(otherResponse(laterDay, null));
      }
      if (url.includes("createdAt=")) {
        return Promise.resolve(otherResponse(second, null));
      }
      todayLoads += 1;
      if (todayLoads === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst.push(resolve);
        });
      }
      return Promise.resolve(otherResponse(first, { createdAt: "2026-12-01T00:00:00.000000Z", id: OTHER_B }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("Loading your other goals.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cook dinner/ })).toBeNull();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-12" })]}
        {...shell}
        selectedDayKey="2026-12-12"
        goalsDayLabel="Saturday, December 12"
      />
    );
    releaseFirst[0]?.(otherResponse(first, { createdAt: "2026-12-01T00:00:00.000000Z", id: OTHER_B }));
    await waitFor(() => expect(screen.getByText("Cook dinner on Saturday")).toBeTruthy());
    expect(screen.queryByText("Write on Sundays")).toBeNull();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("dayKey=2026-12-12"))).toBe(true);
    expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(1);

    rerender(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await waitFor(() => expect(screen.getByText("Cook dinner")).toBeTruthy());
    expect(screen.getByText("A saved purpose")).toBeTruthy();
    expect(screen.getByText("Write on Sundays")).toBeTruthy();
    expect(screen.getAllByText("5 Goal Wins").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText("Walk at dusk")).toBeTruthy());
    const ids = screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"));
    expect(new Set(ids).size).toBe(ids.length);
    expect(screen.getByText("Cook dinner")).toBeTruthy();
  });

  it("keeps loaded pages after a completion and ignores a second Show more while the first is in flight", async () => {
    const user = userEvent.setup();
    const first = [otherGoal(OTHER_A, "Cook dinner"), otherGoal(OTHER_B, "Write on Sundays", "non_daily")];
    const second = [otherGoal("44444444-4444-4444-8444-000000000003", "Walk at dusk")];
    const releaseMore: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { commitmentId?: string };
        if (body.commitmentId === OTHER_B) {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: "That could not be saved." }), { status: 409 }));
        }
        return Promise.resolve(
          success({
            checked: true,
            result: "checked",
            reason: "checked",
            activeGoalWinCount: 9,
            fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          })
        );
      }
      if (String(input).includes("createdAt=")) {
        return new Promise<Response>((resolve) => {
          releaseMore.push(resolve);
        });
      }
      return Promise.resolve(otherResponse(first, { createdAt: "2026-12-01T00:00:00.000000Z", id: OTHER_B }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Write on Sundays")).toBeTruthy());
    const sunday = screen.getByRole("checkbox", { name: /Write on Sundays/ });
    await user.click(sunday);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not be saved/));
    expect(screen.getByRole("checkbox", { name: /Write on Sundays/ }).getAttribute("aria-checked")).toBe("false");
    rerender(<VictoryRoomActiveGoals goals={[goal({ fingerprint: "dddddddddddddddddddddddddddddddd" })]} {...shell} />);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Write on Sundays/ }).hasAttribute("disabled")).toBe(false));

    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getByText("9 Goal Wins")).toBeTruthy());
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true");
    rerender(<VictoryRoomActiveGoals goals={[goal({ fingerprint: "cccccccccccccccccccccccccccccccc" })]} {...shell} />);
    expect(screen.getByText("Write on Sundays")).toBeTruthy();
    expect(screen.getByText("Cook dinner")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true");

    const more = screen.getByRole("button", { name: "Show more" });
    more.click();
    more.click();
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes("createdAt="))).toHaveLength(1);
    releaseMore[0]?.(otherResponse(second, null));
    await waitFor(() => expect(screen.getByText("Walk at dusk")).toBeTruthy());
    expect(screen.getByText("Cook dinner")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true");
  });
});

function pagedGoal(index: number, over: Record<string, unknown> = {}) {
  return {
    ...otherGoal(`55555555-5555-4555-8555-${String(index).padStart(12, "0")}`, `Paged goal ${index}`),
    status: "paused",
    ...over,
  };
}

describe("Package C corrections", () => {
  beforeEach(() => {
    vi.mocked(refreshVictorySurfaces).mockReset();
    vi.mocked(refreshVictorySurfaces).mockImplementation(async () => undefined);
  });

  it("shows zero, one, and many Goal Wins, and leaves an unknown count blank", () => {
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal({ goalWinCount: 0, completedToday: false, activeWins: [] })]} {...shell} />
    );
    expect(screen.getByText("0 Goal Wins")).toBeTruthy();
    rerender(<VictoryRoomActiveGoals goals={[goal({ goalWinCount: 1, completedToday: false, activeWins: [] })]} {...shell} />);
    expect(screen.getByText("1 Goal Win")).toBeTruthy();
    rerender(<VictoryRoomActiveGoals goals={[goal({ goalWinCount: 2, completedToday: false, activeWins: [] })]} {...shell} />);
    expect(screen.getByText("2 Goal Wins")).toBeTruthy();
    rerender(<VictoryRoomActiveGoals goals={[goal({ goalWinCount: null, completedToday: false, activeWins: [] })]} {...shell} />);
    expect(screen.queryByText(/Goal Win/)).toBeNull();
  });

  it("does not offer yesterday's circle or chooser for the newly selected day", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const wins = [
      { id: WIN, updatedAt: STAMP, title: "First win" },
      { id: OTHER, updatedAt: STAMP, title: "Second win" },
    ];
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal({ activeWins: wins })]} {...shell} />);
    await user.click(screen.getByRole("checkbox"));
    expect(screen.getByText("Which win should be removed?")).toBeTruthy();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ activeWins: wins, renderedLocalDay: "2026-12-14" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    expect(screen.queryByText("Which win should be removed?")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not apply an in-flight day A save onto a newer day A snapshot", async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 1 })]} {...shell} />
    );
    await user.click(screen.getByRole("checkbox"));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { dayKey?: string };
    expect(body.dayKey).toBe("2026-12-14");
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13", completedToday: false, activeWins: [], goalWinCount: 2 })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: true, goalWinCount: 9, activeWins: [{ id: WIN, updatedAt: STAMP, title: "Read daily affirmations" }] })]}
        {...shell}
      />
    );
    release(success({ checked: true, result: "checked", activeGoalWinCount: 3 }));
    await waitFor(() => expect(screen.getByText("9 Goal Wins")).toBeTruthy());
    expect(screen.queryByText("3 Goal Wins")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
  });

  it("announces other-goal loading and requests the read with no-store", async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByRole("status").textContent).toMatch(/Loading your other goals/);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "GET", cache: "no-store" });
    release(otherResponse([], null));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("keeps a failed uncheck checked and reloads an other goal after a conflict without writing again", async () => {
    const user = userEvent.setup();
    let reads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: "That day changed. Refresh Victory Room and try again." }), { status: 409 }));
      }
      reads += 1;
      const checked = reads > 1;
      return Promise.resolve(
        otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: checked, goalWinCount: checked ? 6 : 5 }], null)
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal()]}
        {...shell}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("false"));
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("reconciles a lost response from the authoritative read and does not repeat the write", async () => {
    const user = userEvent.setup();
    let reads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.reject(new Error("socket closed"));
      reads += 1;
      return Promise.resolve(
        otherResponse(
          [{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: reads > 1, goalWinCount: reads > 1 ? 6 : 5 }],
          null
        )
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByText(/could not be saved/)).toBeNull();
    expect(screen.queryByText(/could not confirm/)).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("keeps a newer other-goal confirmation when an older read arrives, then accepts a later read", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    let releaseReload: (response: Response) => void = () => undefined;
    let gets = 0;
    const replacement = "99999999-9999-4999-8999-999999999999";
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      gets += 1;
      if (gets === 1) return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused" }], null));
      return new Promise<Response>((resolve) => {
        releaseReload = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    rerender(<VictoryRoomActiveGoals goals={[goal({ id: replacement, behaviorStatement: "Replacement goal" })]} {...shell} />);
    await waitFor(() => expect(gets).toBe(2));
    releasePost(success({ checked: true, result: "checked", reason: "checked", activeGoalWinCount: 8, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    releaseReload(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: false, goalWinCount: 5 }], null));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("8 Goal Wins")).toBeTruthy();

    const releaseNewer: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(success());
      return new Promise<Response>((resolve) => {
        releaseNewer.push(resolve);
      });
    });
    rerender(<VictoryRoomActiveGoals goals={[goal({ id: GOAL, behaviorStatement: "Read daily affirmations" })]} {...shell} />);
    await waitFor(() => expect(releaseNewer.length).toBeGreaterThan(0));
    const finishNewer = releaseNewer[0];
    if (!finishNewer) throw new Error("The newer read did not start.");
    finishNewer(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: false, goalWinCount: 2 }], null));
    await waitFor(() => expect(screen.getByText("2 Goal Wins")).toBeTruthy());
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("moves a promoted goal to Main Goals and a demoted goal into Other Goals without duplicating it", async () => {
    const user = userEvent.setup();
    const promoted = "66666666-6666-4666-8666-666666666666";
    let phase: "promoted" | "demoted" = "promoted";
    const fetchMock = vi.fn(() => {
      if (phase === "promoted") {
        return Promise.resolve(otherResponse([{ ...otherGoal(promoted, "Evening stretch"), status: "paused", goalWinCount: 0 }], null));
      }
      return Promise.resolve(
        otherResponse([{ ...otherGoal(GOAL, "Read daily affirmations"), status: "paused", goalWinCount: 4, completedToday: false, activeWins: [] }], null)
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal({ completedToday: false, activeWins: [] })]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Evening stretch")).toBeTruthy());
    expect(screen.getByText("0 Goal Wins")).toBeTruthy();
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: false, activeWins: [] }), goal({ id: promoted, behaviorStatement: "Evening stretch", completedToday: false, activeWins: [], goalWinCount: 0 })]}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getAllByText("Evening stretch")).toHaveLength(1));
    phase = "demoted";
    rerender(<VictoryRoomActiveGoals goals={[]} {...shell} />);
    await waitFor(() => expect(screen.getByText("Read daily affirmations")).toBeTruthy());
    expect(screen.getAllByText("Read daily affirmations")).toHaveLength(1);
  });

  it("drops a cached other goal that the snapshot says is no longer paused", async () => {
    const user = userEvent.setup();
    let reads = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: "That day changed. Refresh Victory Room and try again." }), { status: 409 }));
      }
      reads += 1;
      if (reads === 1) return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused" }], null));
      return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "deleted", completionEligible: false }], null));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Cook dinner")).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.queryByText("Cook dinner")).toBeNull());
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("pages through 21 other goals without a batch above 10, and retries a failed next page", async () => {
    const user = userEvent.setup();
    const pages = [
      Array.from({ length: 10 }, (_, index) => pagedGoal(index)),
      Array.from({ length: 10 }, (_, index) => pagedGoal(index + 10)),
      [pagedGoal(20)],
    ];
    let nextPage = 0;
    let failedOnce = false;
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("createdAt=")) {
        nextPage = 1;
        expect(pages[0]!.length).toBeLessThanOrEqual(10);
        return Promise.resolve(otherResponse(pages[0]!, { createdAt: "2026-12-01T00:00:00.000000Z", id: pages[0]!.at(-1)!.id }));
      }
      if (!failedOnce) {
        failedOnce = true;
        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: "Your other goals could not be loaded." }), { status: 503 }));
      }
      const page = nextPage;
      nextPage += 1;
      expect(pages[page]!.length).toBeLessThanOrEqual(10);
      const next = page < 2 ? { createdAt: `2026-12-01T00:00:0${page}.123456+00:00`, id: pages[page]!.at(-1)!.id } : null;
      return Promise.resolve(otherResponse(pages[page]!, next));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Paged goal 0")).toBeTruthy());
    expect(screen.queryByText("Paged goal 10")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
    expect(screen.queryByText("Paged goal 10")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("Paged goal 10")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText("Paged goal 20")).toBeTruthy());
    expect(screen.getByText("Paged goal 0")).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(0);
    expect(fetchMock.mock.calls.length).toBe(4);
  });

  it("ignores a stale read when Other Goals is closed and opened again", async () => {
    const user = userEvent.setup();
    const pending: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await user.click(screen.getByRole("button", { name: "Hide" }));
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(pending).toHaveLength(2);
    pending[0]?.(otherResponse([otherGoal(OTHER_A, "Stale dinner")], null));
    pending[1]?.(otherResponse([otherGoal(OTHER_B, "Fresh dinner")], null));
    await waitFor(() => expect(screen.getByText("Fresh dinner")).toBeTruthy());
    expect(screen.queryByText("Stale dinner")).toBeNull();
  });

  it("leaves the circle checked when one of several wins is hidden", async () => {
    const user = userEvent.setup();
    const second = "77777777-7777-4777-8777-777777777777";
    const fetchMock = vi.fn(async () =>
      success({
        checked: true,
        result: "checked",
        reason: "still_qualifying",
        activeGoalWinCount: 4,
        active: [{ id: second, updatedAt: STAMP, title: "Second win" }],
        restore: null,
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[
          goal({
            activeWins: [
              { id: WIN, updatedAt: STAMP, title: "First win" },
              { id: second, updatedAt: STAMP, title: "Second win" },
            ],
          }),
        ]}
        {...shell}
      />
    );
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "First win" }));
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a saved-read failure without sending the completion again", async () => {
    const user = userEvent.setup();
    vi.mocked(refreshVictorySurfaces).mockRejectedValue(new Error("refresh failed"));
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      success({ checked: false, activeGoalWinCount: 3 })
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(vi.mocked(refreshVictorySurfaces).mock.calls.length).toBeGreaterThan(1));
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("reloads the open list when a day A completion resolves after returning to day A", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    let dayALoads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      const url = String(input);
      if (url.includes("dayKey=2026-12-13")) {
        return Promise.resolve(
          otherResponse(
            [{ ...otherGoal(OTHER_A, "Day B dinner"), renderedLocalDay: "2026-12-13", status: "paused", completedToday: false, goalWinCount: 5 }],
            null
          )
        );
      }
      dayALoads += 1;
      const reconciled = dayALoads > 2;
      return Promise.resolve(
        otherResponse(
          [
            {
              ...otherGoal(OTHER_A, "Cook dinner"),
              status: "paused",
              completedToday: reconciled,
              goalWinCount: reconciled ? 6 : 5,
            },
          ],
          null
        )
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText("5 Goal Wins")).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(true));
    const posted = JSON.parse(String(fetchMock.mock.calls.find((call) => call[1]?.method === "POST")?.[1]?.body)) as { dayKey?: string };
    expect(posted.dayKey).toBe("2026-12-14");

    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(screen.getByText("Day B dinner")).toBeTruthy());
    rerender(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText("5 Goal Wins")).toBeTruthy();

    releasePost(success({ checked: true, result: "checked", activeGoalWinCount: 3, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("3 Goal Wins")).toBeNull();
    expect(screen.queryByText("Day B dinner")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(dayALoads).toBe(3);
  });

  it("reconciles a late completion with the day still on screen, without copying the other day's check", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    let dayBLoads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      if (String(input).includes("dayKey=2026-12-13")) {
        dayBLoads += 1;
        return Promise.resolve(
          otherResponse(
            [
              {
                ...otherGoal(OTHER_A, "Day B dinner"),
                renderedLocalDay: "2026-12-13",
                status: "paused",
                completedToday: false,
                goalWinCount: dayBLoads > 1 ? 9 : 5,
              },
            ],
            null
          )
        );
      }
      return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", goalWinCount: 5 }], null));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Day B dinner/ }).getAttribute("aria-checked")).toBe("false"));
    releasePost(success({ checked: true, result: "checked", activeGoalWinCount: 3, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    await waitFor(() => expect(screen.getByText("9 Goal Wins")).toBeTruthy());
    expect(screen.getByRole("checkbox", { name: /Day B dinner/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText("Cook dinner")).toBeNull();
    expect(screen.queryByText("3 Goal Wins")).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(dayBLoads).toBe(2);
  });

  it("does not read Other Goals when a late completion resolves while the section is collapsed", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    let gets = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      gets += 1;
      const reconciled = gets > 1;
      return Promise.resolve(
        otherResponse(
          [{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: reconciled, goalWinCount: reconciled ? 6 : 5 }],
          null
        )
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await user.click(screen.getByRole("button", { name: "Hide" }));
    const readsBeforeLateResponse = gets;
    releasePost(success({ checked: true, result: "checked", activeGoalWinCount: 6, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    await waitFor(() => expect(vi.mocked(refreshVictorySurfaces).mock.calls.length).toBeGreaterThan(0));
    expect(gets).toBe(readsBeforeLateResponse);
    expect(screen.getByRole("button", { name: "Show" }).getAttribute("aria-expanded")).toBe("false");
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(gets).toBe(readsBeforeLateResponse + 1);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("reloads the current day after a network exception once the member has changed days", async () => {
    const user = userEvent.setup();
    let rejectPost: (error: Error) => void = () => undefined;
    let dayBLoads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((_resolve, reject) => {
          rejectPost = reject;
        });
      }
      if (String(input).includes("dayKey=2026-12-13")) {
        dayBLoads += 1;
        return Promise.resolve(
          otherResponse(
            [
              {
                ...otherGoal(OTHER_A, "Day B dinner"),
                renderedLocalDay: "2026-12-13",
                status: "paused",
                completedToday: false,
                goalWinCount: dayBLoads > 1 ? 8 : 5,
              },
            ],
            null
          )
        );
      }
      return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused" }], null));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(screen.getByText("Day B dinner")).toBeTruthy());
    rejectPost(new Error("socket closed"));
    await waitFor(() => expect(screen.getByText("8 Goal Wins")).toBeTruthy());
    expect(screen.getByRole("checkbox", { name: /Day B dinner/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(/could not be saved/)).toBeNull();
    expect(screen.queryByText(/could not confirm/)).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(dayBLoads).toBe(2);
  });

  it("treats a platform 502 as unconfirmed and replaces it with the authoritative read", async () => {
    const user = userEvent.setup();
    let releaseRead: (response: Response) => void = () => undefined;
    let reads = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(new Response("bad gateway", { status: 502 }));
      reads += 1;
      if (reads === 1) return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", goalWinCount: 5 }], null));
      return new Promise<Response>((resolve) => {
        releaseRead = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not confirm/));
    expect(screen.queryByText(/could not be saved/)).toBeNull();
    releaseRead(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: true, goalWinCount: 6 }], null));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).hasAttribute("disabled")).toBe(false);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("treats an incomplete success response as unconfirmed and uses the authoritative read", async () => {
    const user = userEvent.setup();
    let releaseRead: (response: Response) => void = () => undefined;
    let reads = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, checked: true, activeGoalWinCount: 9 }), { status: 200 }));
      }
      reads += 1;
      if (reads === 1) return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", goalWinCount: 5 }], null));
      return new Promise<Response>((resolve) => {
        releaseRead = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not confirm/));
    expect(screen.queryByText("9 Goal Wins")).toBeNull();
    releaseRead(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: true, goalWinCount: 6 }], null));
    await waitFor(() => expect(screen.getByText("6 Goal Wins")).toBeTruthy());
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText("9 Goal Wins")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("retries a failed replacement read without repeating the completion", async () => {
    const user = userEvent.setup();
    let reads = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(new Response("bad gateway", { status: 502 }));
      reads += 1;
      if (reads === 1) return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", goalWinCount: 5 }], null));
      if (reads === 2) {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: "Your other goals could not be loaded." }), { status: 503 }));
      }
      return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", completedToday: true, goalWinCount: 6 }], null));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ })).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Try again" }).length).toBeGreaterThan(0));
    expect(screen.queryByText(/could not be saved/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/could not be verified/);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    await user.click(screen.getAllByRole("button", { name: "Try again" }).at(-1)!);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText("6 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /Cook dinner/ }).hasAttribute("disabled")).toBe(false);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("discards a replacement read when the day changes again before it finishes", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    let holdReads = false;
    const held: Array<{ url: string; resolve: (response: Response) => void }> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      const url = String(input);
      if (holdReads) {
        return new Promise<Response>((resolve) => {
          held.push({ url, resolve });
        });
      }
      if (url.includes("dayKey=2026-12-13")) {
        return Promise.resolve(
          otherResponse([{ ...otherGoal(OTHER_A, "Day B dinner"), renderedLocalDay: "2026-12-13", status: "paused" }], null)
        );
      }
      return Promise.resolve(otherResponse([{ ...otherGoal(OTHER_A, "Cook dinner"), status: "paused", goalWinCount: 5 }], null));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Cook dinner")).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Cook dinner/ }));
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(screen.getByText("Day B dinner")).toBeTruthy());
    rerender(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await waitFor(() => expect(screen.getByText("Cook dinner")).toBeTruthy());
    holdReads = true;
    releasePost(success({ checked: true, result: "checked", activeGoalWinCount: 6, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    await waitFor(() => expect(held.some((item) => item.url.includes("dayKey=2026-12-14"))).toBe(true));
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-12" })]}
        {...shell}
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(held.some((item) => item.url.includes("dayKey=2026-12-12"))).toBe(true));
    held.find((item) => item.url.includes("dayKey=2026-12-14"))?.resolve(
      otherResponse([{ ...otherGoal(OTHER_A, "Stale dinner"), status: "paused", completedToday: true, goalWinCount: 6 }], null)
    );
    held.find((item) => item.url.includes("dayKey=2026-12-12"))?.resolve(
      otherResponse([{ ...otherGoal(OTHER_A, "Sunday dinner"), renderedLocalDay: "2026-12-12", status: "paused", goalWinCount: 5 }], null)
    );
    await waitFor(() => expect(screen.getByText("Sunday dinner")).toBeTruthy());
    expect(screen.queryByText("Stale dinner")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("keeps the loaded page depth when a late completion reloads the current day", async () => {
    const user = userEvent.setup();
    let releasePost: (response: Response) => void = () => undefined;
    const calls: string[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push("POST");
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      const url = String(input);
      calls.push(url);
      const dayB = url.includes("dayKey=2026-12-13");
      const more = url.includes("createdAt=");
      if (dayB && more) {
        return Promise.resolve(
          otherResponse([{ ...otherGoal(OTHER_B, "Day B extra"), renderedLocalDay: "2026-12-13", status: "paused" }], null)
        );
      }
      if (dayB) {
        return Promise.resolve(
          otherResponse(
            [{ ...otherGoal(OTHER_A, "Day B dinner"), renderedLocalDay: "2026-12-13", status: "paused" }],
            { createdAt: "2026-12-01T00:00:00.000000Z", id: OTHER_A }
          )
        );
      }
      if (more) return Promise.resolve(otherResponse([pagedGoal(10)], null));
      return Promise.resolve(
        otherResponse([pagedGoal(0)], { createdAt: "2026-12-01T00:00:00.000000Z", id: pagedGoal(0).id })
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("Paged goal 0")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText("Paged goal 10")).toBeTruthy());
    await user.click(screen.getByRole("checkbox", { name: /Paged goal 0/ }));
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-13" })]}
        {...shell}
        selectedDayKey="2026-12-13"
        todayKey="2026-12-14"
      />
    );
    await waitFor(() => expect(screen.getByText("Day B extra")).toBeTruthy());
    rerender(<VictoryRoomActiveGoals goals={[goal()]} {...shell} />);
    await waitFor(() => expect(screen.getByText("Paged goal 10")).toBeTruthy());
    const callsBeforeLateResponse = calls.length;
    releasePost(success({ checked: true, result: "checked", activeGoalWinCount: 7, fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
    await waitFor(() =>
      expect(
        calls.slice(callsBeforeLateResponse).some((url) => url.includes("createdAt=") && url.includes("dayKey=2026-12-14"))
      ).toBe(true)
    );
    expect(screen.getByText("Paged goal 0")).toBeTruthy();
    expect(screen.getByText("Paged goal 10")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide" })).toBeTruthy();
    expect(calls.filter((call) => call === "POST")).toHaveLength(1);
  });

  it("keeps Goal Win circles available when the widget guide is present", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => success({ checked: true, result: "checked", activeGoalWinCount: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <VictoryRoomActiveGoals
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 0 })]}
        {...shell}
        widgetInstallAudience="native-ios"
      />
    );
    expect(screen.getByText("Your goals. Right on your Home Screen.")).toBeTruthy();
    expect(screen.getByText("Add the Summitt Mindset widget.")).toBeTruthy();
    const circle = screen.getByRole("checkbox", { name: /Read daily affirmations/ });
    expect(circle).toBeTruthy();
    await user.click(circle);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/v2/goals/day-completion");
  });
});
