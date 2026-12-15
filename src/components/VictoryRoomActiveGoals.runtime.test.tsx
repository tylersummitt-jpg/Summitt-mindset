import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      futureGoals: [],
      futureTotal: 0,
      futureHasMore: false,
      profile: { preferred_name: "Tyler", identity_anchor_text: "Steady" },
    } as const;
    const { rerender } = render(
      <VictoryRoomTopCard
        {...shared}
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 4 })]}
        completedCount={0}
        goalsDayLabel="Today, Monday, December 14"
        selectedDayKey="2026-12-14"
      />
    );
    expect(screen.getByRole("heading", { name: "Today's Progress" })).toBeTruthy();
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
    await user.click(screen.getByRole("button", { name: "Previous month in My Goals" }));
    const browsed = String(replaceMock.mock.calls[0]?.[0]);
    expect(browsed).toBe("/dashboard/victory-room?month=2026-11&day=2026-12-14");
    expect(resolvedNavigation(browsed, "2026-12-14")).toEqual({
      monthKey: "2026-11",
      selectedDay: "2026-12-14",
    });
    expect(screen.getByRole("group", { name: "My Goals, December 2026" })).toBeTruthy();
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
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();
    expect(screen.getByRole("button", { name: /Choose a day/ }).textContent).toContain(
      "Today, Monday, December 14"
    );

    rerender(
      <VictoryRoomTopCard
        {...shared}
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: true })]}
        completedCount={1}
        progressHeading="Progress for Saturday, December 12"
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
      />
    );
    expect(screen.getByRole("heading", { name: "Progress for Saturday, December 12" })).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByText("Completed Today")).toBeNull();
    expect(screen.getByRole("link", { name: "Return to Today" }).getAttribute("href")).toBe(
      "/dashboard/victory-room"
    );
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();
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
      futureGoals: [],
      futureTotal: 0,
      futureHasMore: false,
      profile: { preferred_name: "Tyler", identity_anchor_text: "Steady" },
    } as const;
    const { rerender } = render(
      <VictoryRoomTopCard
        {...card}
        goals={[goal({ completedToday: false, activeWins: [], goalWinCount: 4 })]}
        completedCount={0}
        goalsDayLabel="Today, Monday, December 14"
        selectedDayKey="2026-12-14"
      />
    );
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "Today, December 14, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room", { scroll: false });
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();

    replaceMock.mockClear();
    rerender(
      <VictoryRoomTopCard
        {...card}
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: true })]}
        completedCount={1}
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
      />
    );
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "December 12, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room?month=2026-12&day=2026-12-12", {
      scroll: false,
    });
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();

    replaceMock.mockClear();
    await user.click(screen.getByRole("button", { name: /Choose a day/ }));
    await user.click(screen.getByRole("button", { name: "Today, December 14, 2026, no Victories" }));
    expect(replaceMock).toHaveBeenCalledWith("/dashboard/victory-room", { scroll: false });
    expect(resolvedNavigation("/dashboard/victory-room", "2026-12-14")).toEqual({
      monthKey: "2026-12",
      selectedDay: "2026-12-14",
    });
    expect(screen.queryByRole("group", { name: "My Goals, December 2026" })).toBeNull();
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
      <VictoryRoomActiveGoals goals={[goal()]} completedCount={1} {...view} />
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
        completedCount={0}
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
        completedCount={1}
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
        completedCount={1}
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
        completedCount={0}
        progressHeading="Progress for Saturday, December 12"
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
      />
    );
    release(success({ checked: true, result: "checked", reason: "checked", activeGoalWinCount: 5 }));
    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText("0 of 1")).toBeTruthy();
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
        completedCount={2}
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
        futureGoals={[]}
        futureTotal={0}
        futureHasMore={false}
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
    expect(screen.getByText("1 of 2")).toBeTruthy();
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
        completedCount={2}
        selectedDayKey="2026-12-14"
        todayKey="2026-12-14"
      />
    );
    const boxes = screen.getAllByRole("checkbox");
    await user.click(boxes[0]!);
    await waitFor(() => expect(screen.getByText(/could not be saved/)).toBeTruthy());
    expect(boxes[0]?.hasAttribute("disabled")).toBe(false);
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
        completedCount={0}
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
    await waitFor(() => expect(screen.getByText("1 of 3")).toBeTruthy());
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
    render(<VictoryRoomActiveGoals goals={cards} completedCount={0} {...shell} />);
    expect(screen.getByText("Read the Bible for 20 minutes every morning")).toBeTruthy();
    expect(screen.queryByText("Read my Daily Affirmations every morning")).toBeNull();
    expect(screen.getByText("A steadier faith")).toBeTruthy();
    await user.click(screen.getByRole("checkbox"));
    expect(bodies[0]?.fingerprint).toBe(bible.fingerprint);
  });

  it("does not offer a circle after the snapshot says the goal is no longer daily", () => {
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
    render(<VictoryRoomActiveGoals goals={cards} completedCount={0} {...shell} />);
    expect(screen.getByText("Write on Sundays")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/every day/)).toBeTruthy();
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
      <VictoryRoomActiveGoals goals={initial} completedCount={2} {...shell} />
    );
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false"));
    releaseRefresh();
    await waitFor(() => expect(refreshVictorySurfaces).toHaveBeenCalled());
    expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(true);
    screen.getAllByRole("checkbox")[1]?.click();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<VictoryRoomActiveGoals goals={initial} completedCount={2} {...shell} />);
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("1 of 2")).toBeTruthy();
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
        completedCount={1}
        {...shell}
      />
    );
    await waitFor(() => expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(false));
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByRole("checkbox")[1]?.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("1 of 2")).toBeTruthy();
    await user.click(screen.getAllByRole("checkbox")[1]!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("adopts an external change instead of waiting for the fingerprint this circle just saved", async () => {
    const user = userEvent.setup();
    deferRefresh();
    vi.stubGlobal("fetch", vi.fn(async () => success()));
    const { rerender } = render(
      <VictoryRoomActiveGoals goals={[goal()]} completedCount={1} {...shell} />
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
        completedCount={1}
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
        completedCount={0}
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
        completedCount={1}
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
        completedCount={0}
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
        completedCount={1}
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
    const { rerender } = render(<VictoryRoomActiveGoals goals={initial} completedCount={1} {...shell} />);
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/could not refresh/));
    expect(screen.getAllByRole("checkbox")[0]?.hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-checked")).toBe("false");
    rerender(<VictoryRoomActiveGoals goals={initial} completedCount={1} {...shell} />);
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
      <VictoryRoomActiveGoals goals={[goal()]} completedCount={1} {...shell} />
    );
    await user.click(screen.getByRole("checkbox"));
    release(success({ activeGoalWinCount: 3 }));
    await waitFor(() => expect(screen.getByText("3 Goal Wins")).toBeTruthy());
    rerender(
      <VictoryRoomActiveGoals
        goals={[goal({ renderedLocalDay: "2026-12-12", completedToday: false, goalWinCount: 4, activeWins: [] })]}
        completedCount={0}
        progressHeading="Progress for Saturday, December 12"
        goalsDayLabel="Saturday, December 12"
        selectedDayKey="2026-12-12"
        todayKey="2026-12-14"
        showAddGoal={false}
        goalsUnavailable={false}
        progressKnown
      />
    );
    await waitFor(() => expect(screen.getByText("0 of 1")).toBeTruthy());
    expect(screen.getByText("4 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("3 Goal Wins")).toBeNull();
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
  });

  it("does not stay busy when refreshed props never arrive", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => success()));
    render(<VictoryRoomActiveGoals goals={[goal()]} completedCount={1} {...shell} />);
    screen.getByRole("checkbox").click();
    await vi.waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("alert").textContent).toMatch(/still catching up/);
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
  });
});
