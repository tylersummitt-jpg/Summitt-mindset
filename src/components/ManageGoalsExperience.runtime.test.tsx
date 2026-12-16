/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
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
});
