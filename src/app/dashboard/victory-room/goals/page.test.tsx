/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDateKeyInTimezone } from "@/lib/timezone";

const currentUserMock = vi.fn();
const authMock = vi.fn();
const entitlementMock = vi.fn();
const activeMock = vi.fn();
const savedMock = vi.fn();
const capMock = vi.fn();
const snapshotsMock = vi.fn();
const countMock = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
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
  readActiveGoals: (...args: unknown[]) => activeMock(...args),
  readSavedAndHistoricalGoals: (...args: unknown[]) => savedMock(...args),
  readCoachedGoalCap: (...args: unknown[]) => capMock(...args),
}));

vi.mock("@/lib/v2-win-public-read", () => ({
  countActiveGoalWinsForCommitments: (...args: unknown[]) => countMock(...args),
  loadGoalDaySnapshots: (...args: unknown[]) => snapshotsMock(...args),
}));

import ManageGoalsPage from "./page";

function record(index: number, status: "active" | "paused") {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    behaviorStatement: `Action ${index} stays fully worded.`,
    overarchingObjective: null,
    objectivePosture: null,
    cadenceKind: index % 2 === 0 ? "non_daily" : "daily",
    status,
    updatedAt: "2026-12-16T00:00:00.000001Z",
    createdAt: "2026-12-16T00:00:00.000001Z",
  };
}

function snapshot(goal: ReturnType<typeof record>) {
  return {
    fingerprint: "a".repeat(32),
    checked: false,
    qualifyingCount: 0,
    active: [],
    restore: null,
    activeGoalWinCount: 0,
    goal: {
      id: goal.id,
      behaviorStatement: goal.behaviorStatement,
      title: goal.behaviorStatement,
      overarchingObjective: null,
      objectivePosture: null,
      cadenceKind: goal.cadenceKind,
      status: goal.status,
      updatedAt: goal.updatedAt,
      eligible: true,
    },
  };
}

function previousDay(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const value = new Date(Date.UTC(year!, month! - 1, date!));
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Manage My Goals page snapshots", () => {
  it("loads three Main Goals and ten Other Goals in snapshot requests of ten and three", async () => {
    const today = getDateKeyInTimezone(new Date(), "America/Los_Angeles");
    const day = previousDay(today);
    const mains = [1, 2, 3].map((index) => record(index, "active"));
    const others = Array.from({ length: 10 }, (_, index) => record(index + 4, "paused"));
    currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { timezone: "America/Los_Angeles" } });
    authMock.mockResolvedValue({ userId: "user_1" });
    entitlementMock.mockResolvedValue({ status: "entitled" });
    activeMock.mockResolvedValue({ ok: true, goals: mains });
    savedMock.mockResolvedValue({ ok: true, goals: others, hasMore: true, nextCursor: { createdAt: others[9]!.createdAt, id: others[9]!.id } });
    capMock.mockResolvedValue({ ok: true, cap: 3 });
    snapshotsMock.mockImplementation(async (args: { commitmentIds: string[]; dayKey: string }) => {
      return new Map(args.commitmentIds.map((id) => {
        const goal = [...mains, ...others].find((item) => item.id === id)!;
        return [id, snapshot(goal)];
      }));
    });
    const view = await ManageGoalsPage({ searchParams: Promise.resolve({ day, month: day.slice(0, 7) }) });
    render(view);
    expect(snapshotsMock.mock.calls.map((call) => call[0].commitmentIds.length)).toEqual([10, 3]);
    expect(snapshotsMock.mock.calls[0]?.[0].dayKey).toBe(day);
    expect(snapshotsMock.mock.calls[1]?.[0].dayKey).toBe(day);
    expect(snapshotsMock.mock.calls[0]?.[0].timeZone).toBe("America/Los_Angeles");
    expect(countMock).not.toHaveBeenCalled();
    expect(screen.getAllByRole("checkbox")).toHaveLength(13);
    expect(screen.getByRole("checkbox", { name: /Action 3/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("splits a roster above twenty ids into bounded batches and does not call an empty batch", async () => {
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    const mains = Array.from({ length: 11 }, (_, index) => record(index + 1, "active"));
    const others = Array.from({ length: 10 }, (_, index) => record(index + 20, "paused"));
    currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { timezone: "America/Chicago" } });
    authMock.mockResolvedValue({ userId: "user_1" });
    entitlementMock.mockResolvedValue({ status: "entitled" });
    activeMock.mockResolvedValue({ ok: true, goals: mains });
    savedMock.mockResolvedValue({ ok: true, goals: others, hasMore: false, nextCursor: null });
    capMock.mockResolvedValue({ ok: true, cap: 3 });
    snapshotsMock.mockImplementation(async (args: { commitmentIds: string[] }) => new Map(args.commitmentIds.map((id) => [id, snapshot([...mains, ...others].find((item) => item.id === id)!)])));
    await ManageGoalsPage({ searchParams: Promise.resolve({}) });
    const sizes = snapshotsMock.mock.calls.map((call) => call[0].commitmentIds.length);
    expect(sizes).toEqual([10, 10, 1]);
    expect(sizes.every((size: number) => size >= 1 && size <= 10)).toBe(true);
    expect(snapshotsMock.mock.calls[0]?.[0].dayKey).toBe(today);
  });

  it("keeps a future requested day on the member's local today", async () => {
    const today = getDateKeyInTimezone(new Date(), "America/Los_Angeles");
    currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { timezone: "America/Los_Angeles" } });
    authMock.mockResolvedValue({ userId: "user_1" });
    entitlementMock.mockResolvedValue({ status: "entitled" });
    activeMock.mockResolvedValue({ ok: true, goals: [] });
    savedMock.mockResolvedValue({ ok: true, goals: [], hasMore: false, nextCursor: null });
    capMock.mockResolvedValue({ ok: true, cap: 3 });
    const view = await ManageGoalsPage({ searchParams: Promise.resolve({ day: "2099-01-01", month: "2099-01" }) });
    render(view);
    expect(snapshotsMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: /Choose a day/ }).textContent).toContain("Today");
    expect(snapshotsMock.mock.calls).toHaveLength(0);
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
