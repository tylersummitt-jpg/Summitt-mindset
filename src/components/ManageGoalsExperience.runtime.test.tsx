/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManageGoalsExperience } from "@/components/ManageGoalsExperience";
import type { ManagedGoalCard } from "@/lib/manage-goal-purpose";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

vi.mock("@/app/dashboard/victory-room/refresh-action", () => ({
  refreshVictorySurfaces: vi.fn(async () => undefined),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}));

const STAMPS = [
  "2026-12-01T00:00:00.000001Z",
  "2026-12-02T00:00:00.000001Z",
  "2026-12-03T00:00:00.000001Z",
];

function goal(index: number, status: "active" | "paused", cadence: "daily" | "non_daily" = "daily"): ManagedGoalCard {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return {
    id,
    behaviorStatement: `Action goal ${index} stays fully worded for the member.`,
    overarchingObjective: index % 2 === 0 ? `Purpose ${index}` : null,
    objectivePosture: index % 2 === 0 ? "established" : "declined",
    cadenceKind: cadence,
    status,
    updatedAt: `2026-12-16T00:00:00.${String(index).padStart(6, "0")}Z`,
    createdAt: `2026-12-16T00:00:00.${String(index).padStart(6, "0")}Z`,
    goalWinCount: index === 3 ? null : index % 3,
  };
}

function page(goals: ManagedGoalCard[], hasMore: boolean) {
  const last = goals[goals.length - 1];
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      view: "paused",
      goals,
      hasMore,
      nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
    }),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Manage My Goals", () => {
  it("checks an eligible goal from the card without opening Manage", async () => {
    render(
      <ManageGoalsExperience
        mainGoals={[goal(1, "active", "daily")]}
        otherGoals={[goal(3, "paused", "non_daily")]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day: "2026-12-16", month: "2026-12" }}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: goal(1, "active").id,
            behaviorStatement: goal(1, "active").behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 0,
            renderedLocalDay: "2026-12-16",
            fingerprint: "a".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
          {
            id: goal(3, "paused", "non_daily").id,
            behaviorStatement: goal(3, "paused", "non_daily").behaviorStatement,
            overarchingObjective: null,
            objectivePosture: "declined",
            completedToday: false,
            cadenceKind: "non_daily",
            goalWinCount: 0,
            renderedLocalDay: "2026-12-16",
            fingerprint: "b".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.getAttribute("aria-label")).toContain("Action goal 1");
    expect(boxes[0]?.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText("0 Goal Wins")).toBeNull();
    for (const box of boxes) expect(box.closest("details")).toBeNull();
  });

  it("shows Main Goals first, both cadences, counts, menus, and both explanations", async () => {
    const user = userEvent.setup();
    render(
      <ManageGoalsExperience
        mainGoals={[goal(1, "active", "daily"), goal(2, "active", "non_daily")]}
        otherGoals={[goal(3, "paused", "non_daily")]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day: "2026-12-16", month: "2026-12" }}
      />
    );
    const headings = screen.getAllByRole("heading").map((heading) => heading.textContent);
    expect(headings.indexOf("My Main Goals")).toBeLessThan(headings.indexOf("My Other Goals"));
    expect(screen.getByText("Action goal 1 stays fully worded for the member.")).toBeTruthy();
    expect(screen.getByText("Action goal 2 stays fully worded for the member.")).toBeTruthy();
    expect(screen.getByText("Purpose 2")).toBeTruthy();
    expect(screen.queryByText("declined")).toBeNull();
    expect(screen.getByText("1 Goal Win")).toBeTruthy();
    expect(screen.getByText("2 Goal Wins")).toBeTruthy();
    expect(screen.queryByText("0 Goal Wins")).toBeNull();
    expect(screen.getByRole("link", { name: "Add Main Goal" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add Other Goal" })).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Edit Goal" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Move to Other Goals" }).length).toBe(2);
    expect(screen.getByRole("button", { name: "Make a Main Goal" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Complete Goal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I did this" })).toBeNull();
    const wins = screen.getAllByRole("link", { name: "View Goal Wins" })[0];
    expect(wins?.getAttribute("href")).toContain("/dashboard/victory-room/goals/");
    expect(wins?.getAttribute("href")).toContain("day=2026-12-16");
    await user.click(screen.getByRole("button", { name: "About My Main Goals" }));
    expect(screen.getByText(/Think big, focus small/)).toBeTruthy();
    expect(screen.getByText(/Pat Summitt/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "About My Other Goals" }));
    expect(screen.getByText(/Continue to seek new goals/)).toBeTruthy();
  });

  it("appends three pages without duplicating a goal and retries a failed page", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const second = Array.from({ length: 10 }, (_, index) => goal(index + 11, "paused"));
    const third = [goal(21, "paused"), goal(11, "paused")];
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 500, json: async () => ({ ok: false }) };
      if (calls === 2) return page(second, true);
      return page(third, false);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[9]!.createdAt, id: first[9]!.id }}
        cap={3}
        context={{}}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByText("That page could not be loaded.")).toBeTruthy();
    expect(screen.getAllByText(/Action goal/).length).toBe(10);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getAllByText(/Action goal/).length).toBe(20);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getAllByText(/Action goal/).length).toBe(21);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("ignores a late page after a newer reload", async () => {
    const user = userEvent.setup();
    const first = [goal(1, "paused")];
    let releasePage: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      releasePage = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.includes("view=active")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "active", cap: 3, goals: [goal(8, "active")] }) };
      }
      if (url.includes("createdAt=")) return pending;
      return page([goal(8, "paused")], false);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[goal(8, "active")]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await user.click(screen.getByRole("button", { name: "Move to Other Goals" }));
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("view=active"))).toBe(true);
    });
    releasePage(page([goal(30, "paused")], false));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("Action goal 30 stays fully worded for the member.")).toBeNull();
  });

  it("refreshes a changed incoming goal before replacement and skips an ineligible one", async () => {
    const user = userEvent.setup();
    const mains = [goal(1, "active"), goal(2, "active"), goal(3, "active")];
    const other = goal(4, "paused");
    const updated = {
      ...other,
      behaviorStatement: "Updated incoming action stays fully worded.",
      overarchingObjective: "Updated purpose",
      objectivePosture: "established" as const,
      updatedAt: "2026-12-16T19:00:00.000001Z",
    };
    const changedMain = { ...mains[0], updatedAt: "2026-12-16T19:11:11.000001Z" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: updated }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, view: "active", cap: 3, goals: [changedMain, mains[1], mains[2]] }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={mains}
        otherGoals={[other]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
      />
    );
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    expect(screen.getAllByText("Updated incoming action stays fully worded.").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Updated purpose").length).toBeGreaterThan(0);
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect((screen.getByRole("button", { name: "Switch Main Goals" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
    await user.click(screen.getByRole("radio", { name: /Action goal 1/ }));
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    const body = JSON.parse(String(post?.[1]?.body));
    expect(body.operation).toBe("replace_with_existing");
    expect(body.incomingCommitmentId).toBe(other.id);
    expect(body.incomingExpectedUpdatedAt).toBe("2026-12-16T19:00:00.000001Z");
    expect(body.outgoingExpectedUpdatedAt).toBe("2026-12-16T19:11:11.000001Z");
    expect(body.expectedActiveRoster[0].updatedAt).toBe("2026-12-16T19:11:11.000001Z");
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("does not replace an incoming goal that is no longer an Other Goal", async () => {
    const user = userEvent.setup();
    const other = goal(4, "paused");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: null }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, view: "active", cap: 3, goals: [goal(1, "active"), goal(2, "active"), goal(3, "active")] }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[goal(1, "active"), goal(2, "active"), goal(3, "active")]}
        otherGoals={[other]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
      />
    );
    await user.click(screen.getByRole("button", { name: "Make a Main Goal" }));
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.queryByText(other.behaviorStatement)).toBeNull();
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "POST")).toBe(false);
  });

  it("checks, unchecks, and restores the displayed day without a second write", async () => {
    const user = userEvent.setup();
    const card = goal(1, "active");
    const win = { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-16T12:00:00.000000Z", title: card.behaviorStatement };
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const checked = body.desired === "checked";
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked,
          fingerprint: checked ? "c".repeat(32) : "b".repeat(32),
          activeGoalWinCount: checked ? 1 : 0,
          active: checked ? [win] : [],
          restore: checked ? null : { id: win.id, updatedAt: win.updatedAt },
          behaviorStatement: card.behaviorStatement,
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const base = {
      mainGoals: [card],
      otherGoals: [] as ManagedGoalCard[],
      otherHasMore: false,
      otherCursor: null,
      cap: 3,
      context: { day: "2026-12-12", month: "2026-12" },
      checksReady: true,
      selectedDayKey: "2026-12-12",
      todayKey: "2026-12-16",
      dayLabel: "Saturday, December 12",
      calendarMonth: "2026-12",
    };
    const row = {
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective ?? null,
      objectivePosture: card.objectivePosture ?? null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: 0,
      renderedLocalDay: "2026-12-12",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    };
    const { rerender } = render(<ManageGoalsExperience {...base} dayGoals={[row]} />);
    expect(screen.getByRole("button", { name: /Choose a day/ }).textContent).toContain("Saturday, December 12");
    expect(screen.getByRole("link", { name: "Return to Today" }).getAttribute("href")).toBe("/dashboard/victory-room/goals");
    expect(screen.getByRole("link", { name: "Add Main Goal" }).getAttribute("href")).toContain("day=2026-12-12");
    await user.click(screen.getByRole("checkbox", { name: /Action goal 1/ }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      commitmentId: card.id,
      dayKey: "2026-12-12",
      mode: "selected",
      desired: "checked",
      fingerprint: "a".repeat(32),
    });
    rerender(
      <ManageGoalsExperience
        {...base}
        dayGoals={[{ ...row, completedToday: true, fingerprint: "c".repeat(32), goalWinCount: 1, activeWins: [win] }]}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({ desired: "unchecked", winId: win.id, fingerprint: "c".repeat(32) });
    expect(bodies.filter((body) => body.desired === "checked")).toHaveLength(1);
  });

  it("gives the second Other Goals page its own circle and keeps that page after a refresh", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const extra = goal(11, "paused");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v2/goals/day-completion")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            goals: [
              {
                id: extra.id,
                behaviorStatement: extra.behaviorStatement,
                completedToday: false,
                cadenceKind: "daily",
                goalWinCount: 0,
                renderedLocalDay: "2026-12-16",
                fingerprint: "d".repeat(32),
                completionEligible: true,
                activeWins: [],
                restore: null,
              },
            ],
            hasMore: false,
            nextCursor: null,
          }),
        };
      }
      return page([extra], false);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mains = [goal(20, "active"), goal(21, "active"), goal(22, "active")];
    const dayGoals = [...mains, ...first].map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective ?? null,
      objectivePosture: card.objectivePosture ?? null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: card.id.slice(-4).padEnd(32, "e"),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const { rerender } = render(
      <ManageGoalsExperience
        mainGoals={[goal(20, "active"), goal(21, "active"), goal(22, "active")]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[9]!.createdAt, id: first[9]!.id }}
        cap={3}
        context={{ day: "2026-12-16", month: "2026-12" }}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={dayGoals}
      />
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(13);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText(extra.behaviorStatement)).toBeTruthy());
    const added = screen.getByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(added.getAttribute("aria-label")).toContain(extra.behaviorStatement);
    expect(screen.getAllByRole("checkbox")).toHaveLength(14);
    rerender(
      <ManageGoalsExperience
        mainGoals={[goal(20, "active"), goal(21, "active"), goal(22, "active")]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[9]!.createdAt, id: first[9]!.id }}
        cap={3}
        context={{ day: "2026-12-16", month: "2026-12" }}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={dayGoals.map((row) => ({ ...row, fingerprint: "f".repeat(32) }))}
      />
    );
    expect(screen.getByText(extra.behaviorStatement)).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeTruthy();
  });

  it("does not borrow a neighboring snapshot when the day page does not match", async () => {
    const user = userEvent.setup();
    const first = [goal(1, "paused")];
    const extra = goal(11, "paused");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/v2/goals/day-completion")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: first[0]!.id,
                  behaviorStatement: first[0]!.behaviorStatement,
                  completedToday: true,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: "a".repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          };
        }
        return page([extra], false);
      }),
    );
    render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            goalWinCount: 0,
            renderedLocalDay: "2026-12-16",
            fingerprint: "b".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText(extra.behaviorStatement)).toBeTruthy());
    expect(screen.queryByRole("checkbox", { name: new RegExp(`Action goal 11`) })).toBeNull();
    expect(screen.getByText("That day's checks could not be matched. Try again.")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /Action goal 1/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("leaves the circle checked when one of two wins is removed", async () => {
    const user = userEvent.setup();
    const card = goal(1, "active");
    const first = { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-16T12:00:00.000000Z", title: "Morning walk" };
    const second = { id: "22222222-2222-4222-8222-222222222222", updatedAt: "2026-12-16T13:00:00.000000Z", title: "Evening walk" };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        checked: true,
        fingerprint: "c".repeat(32),
        activeGoalWinCount: 1,
        active: [second],
        restore: null,
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const row = {
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: null,
      objectivePosture: null,
      completedToday: true,
      cadenceKind: "daily" as const,
      goalWinCount: 2,
      renderedLocalDay: "2026-12-16",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [first, second],
      restore: null,
    };
    const { rerender } = render(
      <ManageGoalsExperience
        mainGoals={[card]}
        otherGoals={[]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[row]}
      />
    );
    await user.click(screen.getByRole("checkbox"));
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Morning walk" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ desired: "unchecked", winId: first.id, commitmentId: card.id, dayKey: "2026-12-16" });
    rerender(
      <ManageGoalsExperience
        mainGoals={[card]}
        otherGoals={[]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[{ ...row, fingerprint: "c".repeat(32), goalWinCount: 1, activeWins: [second] }]}
      />
    );
    await waitFor(() => expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(false));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("drops a late save after the day changes and does not post it again", async () => {
    const user = userEvent.setup();
    const card = goal(1, "active");
    let release: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal("fetch", fetchMock);
    const row = {
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: null,
      objectivePosture: null,
      completedToday: false,
      cadenceKind: "daily" as const,
      goalWinCount: 0,
      renderedLocalDay: "2026-12-12",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    };
    const { rerender } = render(
      <ManageGoalsExperience
        mainGoals={[card]}
        otherGoals={[]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-12"
        todayKey="2026-12-16"
        dayLabel="Saturday, December 12"
        dayGoals={[row]}
      />
    );
    await user.click(screen.getByRole("checkbox"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender(
      <ManageGoalsExperience
        mainGoals={[card]}
        otherGoals={[]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[{ ...row, renderedLocalDay: "2026-12-16", fingerprint: "b".repeat(32) }]}
      />
    );
    release({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, checked: true, fingerprint: "c".repeat(32), activeGoalWinCount: 1, active: [], restore: null }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps management available when the day's checks cannot be loaded", () => {
    render(
      <ManageGoalsExperience
        mainGoals={[goal(1, "active")]}
        otherGoals={[]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{}}
        checksReady={false}
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[]}
      />
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("That day's checks could not be loaded.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to Other Goals" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("checks the second Other Goals page and keeps that goal after fresh first-page props", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const extra = goal(11, "paused");
    const mains = [goal(20, "active"), goal(21, "active"), goal(22, "active")];
    const calls: string[] = [];
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if ((init?.method ?? "GET") === "POST") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          posts.push(body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              checked: true,
              fingerprint: "c".repeat(32),
              activeGoalWinCount: 1,
              active: [],
              restore: null,
              behaviorStatement: extra.behaviorStatement,
            }),
          };
        }
        if (url.includes("/api/v2/goals/day-completion")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: extra.id,
                  behaviorStatement: extra.behaviorStatement,
                  completedToday: false,
                  cadenceKind: "daily",
                  goalWinCount: 2,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: "d".repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          };
        }
        return page([extra], false);
      }),
    );
    const dayGoals = [...mains, ...first].map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective ?? null,
      objectivePosture: card.objectivePosture ?? null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: "e".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const props = {
      mainGoals: mains,
      otherGoals: first,
      otherHasMore: true,
      otherCursor: { createdAt: first[9]!.createdAt, id: first[9]!.id },
      cap: 3,
      context: { day: "2026-12-16", month: "2026-12" },
      checksReady: true,
      selectedDayKey: "2026-12-16",
      todayKey: "2026-12-16",
      dayLabel: "Today, December 16",
      dayGoals,
    };
    const { rerender } = render(<ManageGoalsExperience {...props} />);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    const added = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(calls.filter((call) => call.startsWith("GET"))).toEqual([
      `GET /api/v2/goals/operate?view=paused&createdAt=${encodeURIComponent(first[9]!.createdAt)}&id=${encodeURIComponent(first[9]!.id)}`,
      `GET /api/v2/goals/day-completion?dayKey=2026-12-16&createdAt=${encodeURIComponent(first[9]!.createdAt)}&id=${encodeURIComponent(first[9]!.id)}`,
    ]);
    await user.click(added);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      commitmentId: extra.id,
      dayKey: "2026-12-16",
      desired: "checked",
      fingerprint: "d".repeat(32),
    });
    rerender(
      <ManageGoalsExperience
        {...props}
        dayGoals={dayGoals.map((row) => ({ ...row, fingerprint: "f".repeat(32), completedToday: false }))}
      />
    );
    const kept = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    await waitFor(() => expect(kept.hasAttribute("disabled")).toBe(false));
    expect(kept.getAttribute("aria-checked")).toBe("true");
    expect(kept.closest("li")?.textContent).toContain("1 Goal Win");
    expect(kept.closest("li")?.textContent).toContain(extra.behaviorStatement);
    expect(posts).toHaveLength(1);
  });

  it("ignores a late second-page save after the day leaves and returns", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const extra = goal(11, "paused");
    let release: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let posts = 0;
    let todayReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if ((init?.method ?? "GET") === "POST") {
          posts += 1;
          return pending;
        }
        if (url.includes("/api/v2/goals/day-completion")) {
          const today = url.includes("dayKey=2026-12-16");
          if (today) todayReads += 1;
          const read = today ? todayReads : 0;
          const checked = today && read >= 3;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: extra.id,
                  behaviorStatement: extra.behaviorStatement,
                  completedToday: checked,
                  cadenceKind: "daily",
                  goalWinCount: checked ? 4 : 2,
                  renderedLocalDay: today ? "2026-12-16" : "2026-12-15",
                  fingerprint: (checked ? "f" : today ? "e" : "b").repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          });
        }
        return Promise.resolve(page([extra], false));
      }),
    );
    const dayGoals = first.map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective ?? null,
      objectivePosture: card.objectivePosture ?? null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const base = {
      mainGoals: [] as ManagedGoalCard[],
      otherGoals: first,
      otherHasMore: true,
      otherCursor: { createdAt: first[9]!.createdAt, id: first[9]!.id },
      cap: 3,
      checksReady: true,
      todayKey: "2026-12-16",
      context: { day: "2026-12-16", month: "2026-12" },
    };
    const { rerender } = render(
      <ManageGoalsExperience {...base} selectedDayKey="2026-12-16" dayLabel="Today, December 16" dayGoals={dayGoals} />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await user.click(await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) }));
    expect(posts).toBe(1);
    expect(dayGoals).toHaveLength(10);
    expect(dayGoals.some((row) => row.id === extra.id)).toBe(false);
    rerender(
      <ManageGoalsExperience
        {...base}
        selectedDayKey="2026-12-15"
        dayLabel="Monday, December 15"
        context={{ day: "2026-12-15", month: "2026-12" }}
        dayGoals={dayGoals.map((row) => ({ ...row, renderedLocalDay: "2026-12-15", fingerprint: "c".repeat(32) }))}
      />
    );
    const away = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(away.getAttribute("aria-checked")).toBe("false");
    rerender(
      <ManageGoalsExperience
        {...base}
        selectedDayKey="2026-12-16"
        dayLabel="Today, December 16"
        context={{ day: "2026-12-16", month: "2026-12" }}
        dayGoals={dayGoals.map((row) => ({ ...row, fingerprint: "d".repeat(32) }))}
      />
    );
    const early = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(early.getAttribute("aria-checked")).toBe("false");
    expect(early.closest("li")?.textContent).toContain("2 Goal Wins");
    release({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        checked: true,
        fingerprint: "9".repeat(32),
        activeGoalWinCount: 9,
        active: [],
        restore: null,
      }),
    });
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: new RegExp(extra.behaviorStatement) }).getAttribute("aria-checked")).toBe("true"),
    );
    const recovered = screen.getByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(recovered.closest("li")?.textContent).toContain("4 Goal Wins");
    expect(screen.queryByText("9 Goal Wins")).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Action goal 1 stays/ }).getAttribute("aria-checked")).toBe("false");
    expect(posts).toBe(1);
    expect(todayReads).toBe(3);
  });

  it("retries an unconfirmed second-page check by reading, without a second completion", async () => {
    const user = userEvent.setup();
    const first = [goal(1, "paused")];
    const extra = goal(11, "paused");
    let posts = 0;
    const posted: Array<Record<string, unknown>> = [];
    let extraReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if ((init?.method ?? "GET") === "POST") {
          posts += 1;
          posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url.includes("/api/v2/goals/day-completion") && url.includes("createdAt")) {
          extraReads += 1;
          if (extraReads === 2) return { ok: false, status: 500, json: async () => ({ ok: false }) };
          const recovered = extraReads > 2;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: extra.id,
                  behaviorStatement: extra.behaviorStatement,
                  completedToday: false,
                  cadenceKind: "daily",
                  goalWinCount: recovered ? 3 : 2,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: (recovered ? "f" : "d").repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          };
        }
        return page([extra], false);
      }),
    );
    render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 0,
            renderedLocalDay: "2026-12-16",
            fingerprint: "a".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await user.click(await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) }));
    await waitFor(() => expect(screen.getByText("That day's checks could not be loaded.")).toBeTruthy());
    expect(screen.queryByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeNull();
    expect(posts).toBe(1);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    const restored = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(restored.hasAttribute("disabled")).toBe(false);
    expect(restored.getAttribute("aria-checked")).toBe("false");
    expect(restored.closest("li")?.textContent).toContain("3 Goal Wins");
    expect(posts).toBe(1);
    await user.click(restored);
    await waitFor(() => expect(posts).toBe(2));
    expect(posted[1]).toMatchObject({
      commitmentId: extra.id,
      dayKey: "2026-12-16",
      fingerprint: "f".repeat(32),
      desired: "checked",
    });
  });

  it("does not enable a circle when Show more returns a promoted goal and a mismatched snapshot", async () => {
    const user = userEvent.setup();
    const first = [goal(1, "paused")];
    const promoted = { ...goal(11, "paused"), status: "active" as const };
    const added = goal(12, "paused");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/v2/goals/day-completion")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: first[0]!.id,
                  behaviorStatement: first[0]!.behaviorStatement,
                  completedToday: true,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: "a".repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
                {
                  id: promoted.id,
                  behaviorStatement: promoted.behaviorStatement,
                  completedToday: true,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: "b".repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          };
        }
        return page([promoted, added], false);
      }),
    );
    render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 1,
            renderedLocalDay: "2026-12-16",
            fingerprint: "c".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByText(added.behaviorStatement)).toBeTruthy());
    expect(screen.queryByText(promoted.behaviorStatement)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Action goal 12/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Action goal 11/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Action goal 1/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("That day's checks could not be matched. Try again.")).toBeTruthy();
  });

  it("loads yesterday's check for an Other Goal past the first page", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const extra = goal(11, "paused");
    const calls: string[] = [];
    const posts: Array<Record<string, unknown>> = [];
    let releaseYesterday: (value: unknown) => void = () => undefined;
    const yesterdayRead = new Promise((resolve) => {
      releaseYesterday = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if ((init?.method ?? "GET") === "POST") {
          posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              checked: true,
              fingerprint: "c".repeat(32),
              activeGoalWinCount: 4,
              active: [],
              restore: null,
              behaviorStatement: extra.behaviorStatement,
            }),
          });
        }
        if (url.includes("dayKey=2026-12-15")) return yesterdayRead;
        if (url.includes("/api/v2/goals/day-completion")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                {
                  id: extra.id,
                  behaviorStatement: extra.behaviorStatement,
                  completedToday: false,
                  cadenceKind: "daily",
                  goalWinCount: 2,
                  renderedLocalDay: "2026-12-16",
                  fingerprint: "d".repeat(32),
                  completionEligible: true,
                  activeWins: [],
                  restore: null,
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          });
        }
        return Promise.resolve(page([extra], false));
      }),
    );
    const dayGoals = first.map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective ?? null,
      objectivePosture: card.objectivePosture ?? null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: "e".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const props = {
      mainGoals: [] as ManagedGoalCard[],
      otherGoals: first,
      otherHasMore: true,
      otherCursor: { createdAt: first[9]!.createdAt, id: first[9]!.id },
      cap: 3,
      context: { day: "2026-12-16", month: "2026-12" },
      checksReady: true,
      selectedDayKey: "2026-12-16",
      todayKey: "2026-12-16",
      dayLabel: "Today, December 16",
      dayGoals,
    };
    const { rerender } = render(<ManageGoalsExperience {...props} />);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeTruthy();
    rerender(
      <ManageGoalsExperience
        {...props}
        context={{ day: "2026-12-15", month: "2026-12" }}
        selectedDayKey="2026-12-15"
        dayLabel="Monday, December 15"
        dayGoals={dayGoals.map((row) => ({ ...row, renderedLocalDay: "2026-12-15", fingerprint: "a".repeat(32) }))}
      />
    );
    expect(screen.getByText(extra.behaviorStatement)).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeNull();
    const yesterdayUrl = `GET /api/v2/goals/day-completion?dayKey=2026-12-15&createdAt=${encodeURIComponent(first[9]!.createdAt)}&id=${encodeURIComponent(first[9]!.id)}`;
    await waitFor(() => expect(calls).toContain(yesterdayUrl));
    releaseYesterday({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        goals: [
          {
            id: extra.id,
            behaviorStatement: extra.behaviorStatement,
            completedToday: true,
            cadenceKind: "daily",
            goalWinCount: 4,
            renderedLocalDay: "2026-12-15",
            fingerprint: "b".repeat(32),
            completionEligible: true,
            activeWins: [{ id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-15T12:00:00.000000Z", title: extra.behaviorStatement }],
            restore: null,
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });
    const yesterday = await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) });
    expect(yesterday.getAttribute("aria-checked")).toBe("true");
    expect(yesterday.closest("li")?.textContent).toContain("4 Goal Wins");
    await user.click(yesterday);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      commitmentId: extra.id,
      dayKey: "2026-12-15",
      mode: "selected",
      desired: "unchecked",
      fingerprint: "b".repeat(32),
    });
    rerender(
      <ManageGoalsExperience
        {...props}
        context={{ day: "2026-12-15", month: "2026-12" }}
        selectedDayKey="2026-12-15"
        dayLabel="Monday, December 15"
        dayGoals={dayGoals.map((row) => ({ ...row, renderedLocalDay: "2026-12-15", fingerprint: "f".repeat(32), completedToday: false }))}
      />
    );
    expect(screen.getByRole("checkbox", { name: new RegExp(extra.behaviorStatement) }).getAttribute("aria-checked")).toBe("true");
    expect(posts).toHaveLength(1);
    expect(screen.getAllByText(extra.behaviorStatement)).toHaveLength(1);
  });

  it("does not read a later page when Show more was never used", async () => {
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const dayGoals = first.map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: null,
      objectivePosture: null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const props = {
      mainGoals: [] as ManagedGoalCard[],
      otherGoals: first,
      otherHasMore: true,
      otherCursor: { createdAt: first[9]!.createdAt, id: first[9]!.id },
      cap: 3,
      context: { day: "2026-12-16", month: "2026-12" },
      checksReady: true,
      selectedDayKey: "2026-12-16",
      todayKey: "2026-12-16",
      dayLabel: "Today, December 16",
      dayGoals,
    };
    const { rerender } = render(<ManageGoalsExperience {...props} />);
    rerender(
      <ManageGoalsExperience
        {...props}
        selectedDayKey="2026-12-15"
        dayLabel="Monday, December 15"
        dayGoals={dayGoals.map((row) => ({ ...row, renderedLocalDay: "2026-12-15" }))}
      />
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getAllByRole("checkbox")).toHaveLength(10);
  });

  it("continues Show more on the new day past the second page", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 10 }, (_, index) => goal(index + 1, "paused"));
    const second = Array.from({ length: 10 }, (_, index) => goal(index + 11, "paused"));
    const third = [goal(21, "paused")];
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        const day = url.includes("dayKey=2026-12-15") ? "2026-12-15" : "2026-12-16";
        const cards = url.includes(second[9]!.id) ? third : second;
        if (url.includes("/api/v2/goals/day-completion")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: cards.map((card) => ({
                id: card.id,
                behaviorStatement: card.behaviorStatement,
                completedToday: card.id === third[0]!.id,
                cadenceKind: "daily",
                goalWinCount: card.id === third[0]!.id ? 6 : 1,
                renderedLocalDay: day,
                fingerprint: "b".repeat(32),
                completionEligible: true,
                activeWins: [],
                restore: null,
              })),
              hasMore: false,
              nextCursor: null,
            }),
          });
        }
        return Promise.resolve(page(cards, cards === second));
      }),
    );
    const dayGoals = first.map((card) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: null,
      objectivePosture: null,
      completedToday: false,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: "2026-12-16",
      fingerprint: "a".repeat(32),
      completionEligible: true,
      activeWins: [],
      restore: null,
    }));
    const { rerender } = render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[9]!.createdAt, id: first[9]!.id }}
        cap={3}
        context={{ day: "2026-12-16", month: "2026-12" }}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={dayGoals}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText(second[0]!.behaviorStatement)).toBeTruthy();
    rerender(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[9]!.createdAt, id: first[9]!.id }}
        cap={3}
        context={{ day: "2026-12-15", month: "2026-12" }}
        checksReady
        selectedDayKey="2026-12-15"
        todayKey="2026-12-16"
        dayLabel="Monday, December 15"
        dayGoals={dayGoals.map((row) => ({ ...row, renderedLocalDay: "2026-12-15" }))}
      />
    );
    const yesterdayUrl = `/api/v2/goals/day-completion?dayKey=2026-12-15&createdAt=${encodeURIComponent(first[9]!.createdAt)}&id=${encodeURIComponent(first[9]!.id)}`;
    await waitFor(() => expect(calls.some((call) => call.includes(yesterdayUrl))).toBe(true));
    expect(await screen.findByRole("checkbox", { name: new RegExp(second[0]!.behaviorStatement) })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show more" }));
    const thirdUrl = `/api/v2/goals/day-completion?dayKey=2026-12-15&createdAt=${encodeURIComponent(second[9]!.createdAt)}&id=${encodeURIComponent(second[9]!.id)}`;
    await waitFor(() => expect(calls.some((call) => call.includes(thirdUrl))).toBe(true));
    const later = await screen.findByRole("checkbox", { name: new RegExp(third[0]!.behaviorStatement) });
    expect(later.getAttribute("aria-checked")).toBe("true");
    expect(later.closest("li")?.textContent).toContain("6 Goal Wins");
    expect(screen.getAllByText(second[0]!.behaviorStatement)).toHaveLength(1);
  });

  it("drops a late prior-day read and a promoted page without checking the wrong goal", async () => {
    const user = userEvent.setup();
    const first = [goal(1, "paused")];
    const extra = goal(11, "paused");
    const added = goal(31, "paused");
    const promoted = { ...extra, status: "active" as const };
    let releasePrior: (value: unknown) => void = () => undefined;
    const priorRead = new Promise((resolve) => {
      releasePrior = resolve;
    });
    let held = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("dayKey=2026-12-15") && !held) {
          held = true;
          return priorRead;
        }
        if (url.includes("/api/v2/goals/day-completion")) {
          const neighbor = held;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              goals: [
                neighbor
                  ? {
                      id: first[0]!.id,
                      behaviorStatement: first[0]!.behaviorStatement,
                      completedToday: true,
                      renderedLocalDay: "2026-12-16",
                      fingerprint: "a".repeat(32),
                      completionEligible: true,
                      goalWinCount: 8,
                      activeWins: [],
                      restore: null,
                    }
                  : {
                      id: extra.id,
                      behaviorStatement: extra.behaviorStatement,
                      completedToday: false,
                      renderedLocalDay: "2026-12-16",
                      fingerprint: "d".repeat(32),
                      completionEligible: true,
                      goalWinCount: 2,
                      activeWins: [],
                      restore: null,
                    },
              ],
              hasMore: false,
              nextCursor: null,
            }),
          });
        }
        if (held) return Promise.resolve(page([promoted, added], false));
        return Promise.resolve(page([extra], false));
      }),
    );
    const { rerender } = render(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 1,
            renderedLocalDay: "2026-12-16",
            fingerprint: "c".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeTruthy();
    rerender(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-15"
        todayKey="2026-12-16"
        dayLabel="Monday, December 15"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 1,
            renderedLocalDay: "2026-12-15",
            fingerprint: "d".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    await waitFor(() => expect(held).toBe(true));
    expect(screen.queryByRole("checkbox", { name: new RegExp(extra.behaviorStatement) })).toBeNull();
    rerender(
      <ManageGoalsExperience
        mainGoals={[]}
        otherGoals={first}
        otherHasMore
        otherCursor={{ createdAt: first[0]!.createdAt, id: first[0]!.id }}
        cap={3}
        context={{}}
        checksReady
        selectedDayKey="2026-12-16"
        todayKey="2026-12-16"
        dayLabel="Today, December 16"
        dayGoals={[
          {
            id: first[0]!.id,
            behaviorStatement: first[0]!.behaviorStatement,
            overarchingObjective: null,
            objectivePosture: null,
            completedToday: false,
            cadenceKind: "daily",
            goalWinCount: 1,
            renderedLocalDay: "2026-12-16",
            fingerprint: "e".repeat(32),
            completionEligible: true,
            activeWins: [],
            restore: null,
          },
        ]}
      />
    );
    releasePrior({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        goals: [
          {
            id: extra.id,
            behaviorStatement: extra.behaviorStatement,
            completedToday: true,
            renderedLocalDay: "2026-12-15",
            fingerprint: "b".repeat(32),
            completionEligible: true,
            goalWinCount: 8,
            activeWins: [],
            restore: null,
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });
    await waitFor(() => expect(screen.getByText(added.behaviorStatement)).toBeTruthy());
    expect(screen.queryByText(extra.behaviorStatement)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Action goal 31/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Action goal 1/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText("8 Goal Wins")).toBeNull();
    expect(screen.getAllByText(/Action goal 1/)).toHaveLength(1);
  });

  it("restores the moved Main Goal to Other Goals after a stale replacement finds room", async () => {
    const user = userEvent.setup();
    const day = "2026-12-12";
    const dayLabel = "Saturday, December 12";
    const mainA = { ...goal(1, "active"), goalWinCount: 1 };
    const mainB = { ...goal(2, "active"), goalWinCount: 2 };
    const mainC = { ...goal(3, "active"), goalWinCount: 4 };
    const otherD = { ...goal(4, "paused"), goalWinCount: 6 };
    const pausedC = { ...mainC, status: "paused" as const, goalWinCount: 5 };
    const dayRow = (
      card: ManagedGoalCard,
      checked: boolean,
      fingerprint: string,
    ) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective,
      objectivePosture: card.objectivePosture,
      completedToday: checked,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: day,
      fingerprint,
      completionEligible: true,
      activeWins: checked
        ? [{ id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-12T12:00:00.000000Z", title: card.behaviorStatement }]
        : [],
      restore: null,
    });
    let moved = false;
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: otherD }) };
      }
      if (url.includes("view=active")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            view: "active",
            cap: 3,
            goals: moved ? [mainA, mainB] : [mainA, mainB, mainC],
          }),
        };
      }
      if (url.includes("view=paused")) return page([pausedC, otherD], false);
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[mainA, mainB, mainC]}
        otherGoals={[otherD]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day, month: "2026-12" }}
        checksReady
        selectedDayKey={day}
        todayKey="2026-12-16"
        dayLabel={dayLabel}
        calendarMonth="2026-12"
        dayGoals={[
          dayRow(mainA, false, "a".repeat(32)),
          dayRow(mainB, true, "b".repeat(32)),
          dayRow(mainC, true, "c".repeat(32)),
          dayRow(otherD, false, "d".repeat(32)),
        ]}
      />
    );
    const otherMenu = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    await user.click(otherMenu.getByText("Manage"));
    await user.click(otherMenu.getByRole("button", { name: "Make a Main Goal" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy());
    await user.click(screen.getByRole("radio", { name: /Action goal 3/ }));
    moved = true;
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
      expect(screen.getByText("You have room for another Main Goal. No need to move one out.")).toBeTruthy();
    });
    const main = within(screen.getByRole("heading", { name: "My Main Goals" }).closest("section")!);
    const other = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    expect(main.getByText(mainA.behaviorStatement)).toBeTruthy();
    expect(main.getByText(mainB.behaviorStatement)).toBeTruthy();
    expect(main.queryByText(mainC.behaviorStatement)).toBeNull();
    expect(main.queryByText(otherD.behaviorStatement)).toBeNull();
    expect(other.getAllByText(pausedC.behaviorStatement)).toHaveLength(1);
    expect(other.getAllByText(otherD.behaviorStatement)).toHaveLength(1);
    expect(other.queryByText(mainA.behaviorStatement)).toBeNull();
    expect(other.queryByText(mainB.behaviorStatement)).toBeNull();
    expect(main.getByText("1 Goal Win")).toBeTruthy();
    expect(main.getByText("2 Goal Wins")).toBeTruthy();
    expect(other.getByText("5 Goal Wins")).toBeTruthy();
    expect(other.getByText("6 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: `Mark complete for ${dayLabel}: ${mainA.behaviorStatement}` }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${mainB.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${pausedC.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: `Mark complete for ${dayLabel}: ${otherD.behaviorStatement}` }).getAttribute("aria-checked")).toBe("false");
    expect(other.getAllByRole("button", { name: "Make a Main Goal" })).toHaveLength(2);
    expect(requests.filter((entry) => entry.startsWith("POST "))).toHaveLength(1);
    expect(requests.some((entry) => entry.includes("view=paused"))).toBe(true);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("does not invent the moved Main Goal when the paused read fails", async () => {
    const user = userEvent.setup();
    const day = "2026-12-12";
    const mainA = { ...goal(1, "active"), goalWinCount: 1 };
    const mainB = { ...goal(2, "active"), goalWinCount: 2 };
    const mainC = { ...goal(3, "active"), goalWinCount: 4 };
    const otherD = { ...goal(4, "paused"), goalWinCount: 6 };
    let moved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: otherD }) };
      }
      if (url.includes("view=active")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            view: "active",
            cap: 3,
            goals: moved ? [mainA, mainB] : [mainA, mainB, mainC],
          }),
        };
      }
      if (url.includes("view=paused")) return { ok: false, status: 500, json: async () => ({ ok: false }) };
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[mainA, mainB, mainC]}
        otherGoals={[otherD]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day, month: "2026-12" }}
        checksReady
        selectedDayKey={day}
        todayKey="2026-12-16"
        dayLabel="Saturday, December 12"
        calendarMonth="2026-12"
        dayGoals={[mainA, mainB, mainC, otherD].map((card, index) => ({
          id: card.id,
          behaviorStatement: card.behaviorStatement,
          overarchingObjective: card.overarchingObjective,
          objectivePosture: card.objectivePosture,
          completedToday: index === 1 || index === 2,
          cadenceKind: card.cadenceKind,
          goalWinCount: card.goalWinCount,
          renderedLocalDay: day,
          fingerprint: String(index + 1).repeat(32),
          completionEligible: true,
          activeWins: [],
          restore: null,
        }))}
      />
    );
    const otherMenu = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    await user.click(otherMenu.getByText("Manage"));
    await user.click(otherMenu.getByRole("button", { name: "Make a Main Goal" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy());
    await user.click(screen.getByRole("radio", { name: /Action goal 3/ }));
    moved = true;
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    await waitFor(() => expect(screen.getAllByText("Current goals could not be verified.").length).toBeGreaterThan(0));
    expect(screen.queryByText(mainC.behaviorStatement)).toBeNull();
    expect(screen.getByText(otherD.behaviorStatement)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("view=paused"))).toBe(true);
  });

  it("keeps both groups consistent after a stale full replacement is cancelled", async () => {
    const user = userEvent.setup();
    const day = "2026-12-12";
    const dayLabel = "Saturday, December 12";
    const mainA = { ...goal(1, "active"), goalWinCount: 1 };
    const mainB = { ...goal(2, "active"), goalWinCount: 2 };
    const mainC = { ...goal(3, "active"), goalWinCount: 4 };
    const otherD = { ...goal(4, "paused"), goalWinCount: 6 };
    const otherE = { ...goal(5, "paused"), goalWinCount: 7 };
    const freshA = { ...mainA, updatedAt: "2026-12-16T18:00:00.000001Z" };
    const freshB = { ...mainB, updatedAt: "2026-12-16T18:00:00.000002Z" };
    const freshE = { ...otherE, status: "active" as const, updatedAt: "2026-12-16T18:00:00.000005Z", goalWinCount: 8 };
    const pausedC = { ...mainC, status: "paused" as const, updatedAt: "2026-12-16T18:00:00.000003Z", goalWinCount: 5 };
    const freshD = { ...otherD, updatedAt: "2026-12-16T18:00:00.000004Z" };
    const dayRow = (card: ManagedGoalCard, checked: boolean, fingerprint: string) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective,
      objectivePosture: card.objectivePosture,
      completedToday: checked,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: day,
      fingerprint,
      completionEligible: true,
      activeWins: checked
        ? [{ id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-12T12:00:00.000000Z", title: card.behaviorStatement }]
        : [],
      restore: null,
    });
    let moved = false;
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: moved ? freshD : otherD }) };
      }
      if (url.includes("view=active")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            view: "active",
            cap: 3,
            goals: moved ? [freshA, freshB, freshE] : [mainA, mainB, mainC],
          }),
        };
      }
      if (url.includes("view=paused")) return page([pausedC, freshD], false);
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[mainA, mainB, mainC]}
        otherGoals={[otherD, otherE]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day, month: "2026-12" }}
        checksReady
        selectedDayKey={day}
        todayKey="2026-12-16"
        dayLabel={dayLabel}
        calendarMonth="2026-12"
        dayGoals={[
          dayRow(mainA, false, "a".repeat(32)),
          dayRow(mainB, true, "b".repeat(32)),
          dayRow(mainC, true, "c".repeat(32)),
          dayRow(otherD, false, "d".repeat(32)),
          dayRow(otherE, true, "e".repeat(32)),
        ]}
      />
    );
    const otherMenu = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    await user.click(within(otherMenu.getByText(otherD.behaviorStatement).closest("li")!).getByText("Manage"));
    await user.click(within(otherMenu.getByText(otherD.behaviorStatement).closest("li")!).getByRole("button", { name: "Make a Main Goal" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy());
    await user.click(screen.getByRole("radio", { name: /Action goal 3/ }));
    moved = true;
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    await waitFor(() => expect(screen.getByText("This goal changed. Review the current Main Goals before switching.")).toBeTruthy());
    expect(screen.getByRole("radio", { name: /Action goal 1/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Action goal 2/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Action goal 5/ })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Action goal 3/ })).toBeNull();
    expect((screen.getAllByRole("radio") as HTMLInputElement[]).every((radio) => !radio.checked)).toBe(true);
    expect(screen.queryByText("You have room for another Main Goal. No need to move one out.")).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    const main = within(screen.getByRole("heading", { name: "My Main Goals" }).closest("section")!);
    const other = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    expect(main.getByText(freshA.behaviorStatement)).toBeTruthy();
    expect(main.getByText(freshB.behaviorStatement)).toBeTruthy();
    expect(main.getByText(freshE.behaviorStatement)).toBeTruthy();
    expect(main.queryByText(pausedC.behaviorStatement)).toBeNull();
    expect(other.getAllByText(pausedC.behaviorStatement)).toHaveLength(1);
    expect(other.getAllByText(freshD.behaviorStatement)).toHaveLength(1);
    expect(other.queryByText(freshE.behaviorStatement)).toBeNull();
    expect(other.getByText("5 Goal Wins")).toBeTruthy();
    expect(other.getByText("6 Goal Wins")).toBeTruthy();
    expect(main.getByText("8 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${pausedC.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: `Mark complete for ${dayLabel}: ${freshD.behaviorStatement}` }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${freshE.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(requests.filter((entry) => entry.startsWith("POST "))).toHaveLength(1);
    expect(requests.some((entry) => entry.includes("view=paused"))).toBe(true);
  });

  it("keeps both groups consistent when a stale replacement finds the incoming goal already Main", async () => {
    const user = userEvent.setup();
    const day = "2026-12-12";
    const dayLabel = "Saturday, December 12";
    const mainA = { ...goal(1, "active"), goalWinCount: 1 };
    const mainB = { ...goal(2, "active"), goalWinCount: 2 };
    const mainC = { ...goal(3, "active"), goalWinCount: 4 };
    const otherD = { ...goal(4, "paused"), goalWinCount: 6 };
    const otherE = { ...goal(5, "paused"), goalWinCount: 7 };
    const freshA = { ...mainA, updatedAt: "2026-12-16T18:00:00.000001Z" };
    const freshB = { ...mainB, updatedAt: "2026-12-16T18:00:00.000002Z" };
    const freshD = { ...otherD, status: "active" as const, updatedAt: "2026-12-16T18:00:00.000004Z", goalWinCount: 9 };
    const pausedC = { ...mainC, status: "paused" as const, updatedAt: "2026-12-16T18:00:00.000003Z", goalWinCount: 5 };
    const dayRow = (card: ManagedGoalCard, checked: boolean, fingerprint: string) => ({
      id: card.id,
      behaviorStatement: card.behaviorStatement,
      overarchingObjective: card.overarchingObjective,
      objectivePosture: card.objectivePosture,
      completedToday: checked,
      cadenceKind: card.cadenceKind,
      goalWinCount: card.goalWinCount,
      renderedLocalDay: day,
      fingerprint,
      completionEligible: true,
      activeWins: checked
        ? [{ id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-12T12:00:00.000000Z", title: card.behaviorStatement }]
        : [],
      restore: null,
    });
    let moved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ ok: false, error: "This goal changed. Refresh and try again.", code: "stale" }),
        };
      }
      if (url.includes("view=goal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, view: "goal", goal: moved ? freshD : otherD }) };
      }
      if (url.includes("view=active")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            view: "active",
            cap: 3,
            goals: moved ? [freshA, freshB, freshD] : [mainA, mainB, mainC],
          }),
        };
      }
      if (url.includes("view=paused")) return page([pausedC, otherE], false);
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ManageGoalsExperience
        mainGoals={[mainA, mainB, mainC]}
        otherGoals={[otherD, otherE]}
        otherHasMore={false}
        otherCursor={null}
        cap={3}
        context={{ day, month: "2026-12" }}
        checksReady
        selectedDayKey={day}
        todayKey="2026-12-16"
        dayLabel={dayLabel}
        calendarMonth="2026-12"
        dayGoals={[
          dayRow(mainA, false, "a".repeat(32)),
          dayRow(mainB, true, "b".repeat(32)),
          dayRow(mainC, true, "c".repeat(32)),
          dayRow(otherD, false, "d".repeat(32)),
          dayRow(otherE, true, "e".repeat(32)),
        ]}
      />
    );
    const otherMenu = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    await user.click(within(otherMenu.getByText(otherD.behaviorStatement).closest("li")!).getByText("Manage"));
    await user.click(within(otherMenu.getByText(otherD.behaviorStatement).closest("li")!).getByRole("button", { name: "Make a Main Goal" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Switch Main Goals" })).toBeTruthy());
    await user.click(screen.getByRole("radio", { name: /Action goal 3/ }));
    moved = true;
    await user.click(screen.getByRole("button", { name: "Switch Main Goals" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull());
    expect(screen.queryByText("You have room for another Main Goal. No need to move one out.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Switch Main Goals" })).toBeNull();
    expect(screen.queryByText("You have room for another Main Goal. No need to move one out.")).toBeNull();
    const main = within(screen.getByRole("heading", { name: "My Main Goals" }).closest("section")!);
    const other = within(screen.getByRole("heading", { name: "My Other Goals" }).closest("section")!);
    expect(main.getByText(freshA.behaviorStatement)).toBeTruthy();
    expect(main.getByText(freshB.behaviorStatement)).toBeTruthy();
    expect(main.getByText(freshD.behaviorStatement)).toBeTruthy();
    expect(main.queryByText(pausedC.behaviorStatement)).toBeNull();
    expect(other.getAllByText(pausedC.behaviorStatement)).toHaveLength(1);
    expect(other.getAllByText(otherE.behaviorStatement)).toHaveLength(1);
    expect(other.queryByText(freshD.behaviorStatement)).toBeNull();
    expect(other.getByText("5 Goal Wins")).toBeTruthy();
    expect(other.getByText("7 Goal Wins")).toBeTruthy();
    expect(main.getByText("9 Goal Wins")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${pausedC.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: `Completed ${dayLabel}: ${otherE.behaviorStatement}` }).getAttribute("aria-checked")).toBe("true");
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("view=paused"))).toBe(true);
  });
});
