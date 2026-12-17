/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadGoalDaySnapshots } from "@/lib/v2-win-public-read";

type RpcItem = { commitment_id: string; daily_accomplishment_id: string };
type RpcArgs = {
  p_items?: RpcItem[];
  p_day_key?: string;
  p_clerk_user_id?: string;
};

const { rpcCalls, countIds, transport } = vi.hoisted(() => {
  const rpcCalls: Array<{ name: string; args: RpcArgs }> = [];
  const countIds: string[] = [];
  const transport = {
    nullWhenLongerThan: 10,
    nullOnCall: 0,
    omitId: "",
    reverse: false,
  };
  return { rpcCalls, countIds, transport };
});

vi.mock("server-only", () => ({}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    rpc: async (name: string, args: RpcArgs) => {
      rpcCalls.push({ name, args });
      const items = args.p_items ?? [];
      const call = rpcCalls.length;
      if (items.length > transport.nullWhenLongerThan || (transport.nullOnCall > 0 && call === transport.nullOnCall)) {
        return { data: null, error: null };
      }
      let rows = items.map((item) => wireRow(item.commitment_id));
      if (transport.omitId) rows = rows.filter((row) => row.commitment_id !== transport.omitId);
      if (transport.reverse) rows = [...rows].reverse();
      return { data: rows, error: null };
    },
    from: () => {
      const query: { select: () => typeof query; eq: (col: string, val: string) => typeof query; then: Promise<{ count: number; error: null }>["then"] } = {
        select: () => query,
        eq: (col: string, val: string) => {
          if (col === "commitment_id") countIds.push(val);
          return query;
        },
        then: (resolve, reject) => Promise.resolve({ count: 7, error: null }).then(resolve, reject),
      };
      return query;
    },
  },
}));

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
  auth: async () => ({ userId: "user_member" }),
  currentUser: async () => ({ id: "user_member", publicMetadata: { timezone: "America/Chicago" } }),
}));

vi.mock("@/lib/member-entitlement-gate", () => ({
  readSessionMembershipEntitlement: async () => ({ status: "entitled" }),
}));

vi.mock("@/lib/v2-goal-operations", () => ({
  readActiveGoals: async () => ({ ok: true, goals: roster.main }),
  readSavedAndHistoricalGoals: async () => ({
    ok: true,
    goals: roster.other,
    hasMore: false,
    nextCursor: null,
  }),
  readCoachedGoalCap: async () => ({ ok: true, cap: 3 }),
}));

import ManageGoalsPage from "./page";

type GoalRecord = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: null;
  objectivePosture: null;
  cadenceKind: "daily" | "non_daily";
  status: "active" | "paused";
  updatedAt: string;
  createdAt: string;
};

const roster: { main: GoalRecord[]; other: GoalRecord[] } = { main: [], other: [] };

function goalId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function record(index: number, status: "active" | "paused"): GoalRecord {
  return {
    id: goalId(index),
    behaviorStatement: `Action ${index} stays fully worded.`,
    overarchingObjective: null,
    objectivePosture: null,
    cadenceKind: index % 2 === 0 ? "non_daily" : "daily",
    status,
    updatedAt: "2026-12-16T00:00:00.000001Z",
    createdAt: "2026-12-16T00:00:00.000001Z",
  };
}

function wireRow(id: string) {
  const index = Number(id.slice(-2));
  const checked = index % 2 === 0;
  return {
    commitment_id: id,
    snapshot: {
      fingerprint: (checked ? "a" : "b").repeat(32),
      checked,
      qualifying_count: checked ? 1 : 0,
      active_goal_win_count: checked ? 4 : 2,
      active: [],
      restore: null,
      goal: {
        id,
        behavior_statement: `Action ${index} stays fully worded.`,
        title: `Action ${index}`,
        overarching_objective: null,
        objective_posture: null,
        cadence_kind: index % 2 === 0 ? "non_daily" : "daily",
        status: index <= 3 ? "active" : "paused",
        updated_at: "2026-12-16T00:00:00.000001Z",
        eligible: true,
      },
    },
  };
}

function useRoster(mainCount: number, otherCount: number) {
  roster.main = Array.from({ length: mainCount }, (_, index) => record(index + 1, "active"));
  roster.other = Array.from({ length: otherCount }, (_, index) => record(index + mainCount + 1, "paused"));
}

function itemSizes(): number[] {
  return rpcCalls.map((call) => call.args.p_items?.length ?? 0);
}

function itemIds(): string[] {
  return rpcCalls.flatMap((call) => (call.args.p_items ?? []).map((item) => item.commitment_id));
}

afterEach(() => {
  cleanup();
  rpcCalls.length = 0;
  countIds.length = 0;
  transport.nullWhenLongerThan = 10;
  transport.nullOnCall = 0;
  transport.omitId = "";
  transport.reverse = false;
  roster.main = [];
  roster.other = [];
});

describe("snapshot loader transport", () => {
  it("sends one RPC for the ids it is given and treats a null payload as a failed read", async () => {
    const ids = Array.from({ length: 11 }, (_, index) => goalId(index + 1));
    const loaded = await loadGoalDaySnapshots({
      clerkUserId: "user_member",
      commitmentIds: ids,
      timeZone: "America/Chicago",
      dayKey: "2020-01-02",
    });
    expect(rpcCalls.map((call) => call.name)).toEqual(["v2_goal_day_completion_snapshots"]);
    expect(itemSizes()).toEqual([11]);
    expect(loaded).toBeNull();
    expect(countIds).toEqual([]);
  });
});

describe("Manage page snapshot transport", () => {
  async function open(mainCount: number, otherCount: number, day = "2020-01-02") {
    useRoster(mainCount, otherCount);
    const view = await ManageGoalsPage({
      searchParams: Promise.resolve({ day, month: day.slice(0, 7) }),
    });
    render(view);
  }

  it("issues no snapshot RPC and no win-count query when nothing is visible", async () => {
    await open(0, 0);
    expect(rpcCalls).toEqual([]);
    expect(countIds).toEqual([]);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("keeps a ten-id read in one request and does not count wins again", async () => {
    await open(3, 7);
    expect(rpcCalls.every((call) => call.name === "v2_goal_day_completion_snapshots")).toBe(true);
    expect(itemSizes()).toEqual([10]);
    expect(itemIds()).toEqual([...roster.main, ...roster.other].map((goal) => goal.id));
    expect(countIds).toEqual([]);
    expect(screen.getByRole("checkbox", { name: /Action 2 stays/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: /Action 1 stays/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByText("4 Goal Wins").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2 Goal Wins").length).toBeGreaterThan(0);
    expect(screen.queryByText("0 Goal Wins")).toBeNull();
  });

  it("splits 3 Main and 8 Other into requests of at most ten and still parses every card", async () => {
    await open(3, 8);
    expect(itemSizes().every((size) => size >= 1 && size <= 10)).toBe(true);
    expect(itemSizes()).toEqual([10, 1]);
    expect(itemIds()).toEqual([...roster.main, ...roster.other].map((goal) => goal.id));
    expect(new Set(itemIds()).size).toBe(11);
    expect(countIds).toEqual([]);
    expect(screen.getAllByRole("checkbox")).toHaveLength(11);
    expect(rpcCalls[0]?.args.p_day_key).toBe("2020-01-02");
  });

  it("splits 3 Main and 10 Other into ten and three", async () => {
    await open(3, 10);
    expect(itemSizes()).toEqual([10, 3]);
    expect(itemIds()).toEqual([...roster.main, ...roster.other].map((goal) => goal.id));
    expect(countIds).toEqual([]);
    expect(screen.getAllByRole("checkbox")).toHaveLength(13);
    expect(screen.getByRole("checkbox", { name: /Action 13 stays/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("splits twenty and twenty-one ids without a request above ten", async () => {
    await open(10, 10);
    expect(itemSizes()).toEqual([10, 10]);
    rpcCalls.length = 0;
    countIds.length = 0;
    cleanup();
    await open(11, 10);
    expect(itemSizes()).toEqual([10, 10, 1]);
    expect(itemSizes().every((size) => size >= 1 && size <= 10)).toBe(true);
    expect(itemIds()).toEqual([...roster.main, ...roster.other].map((goal) => goal.id));
  });

  it("does not turn a null second request or a missing row into a ready unchecked circle", async () => {
    transport.nullOnCall = 2;
    await open(3, 8);
    expect(itemSizes()).toEqual([10, 1]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("That day's checks could not be loaded.")).toBeTruthy();
    expect(countIds).toEqual([...roster.main, ...roster.other].map((goal) => goal.id));
    expect(screen.queryByText("0 Goal Wins")).toBeNull();

    cleanup();
    rpcCalls.length = 0;
    countIds.length = 0;
    transport.nullOnCall = 0;
    transport.omitId = goalId(11);
    await open(3, 8);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("That day's checks could not be loaded.")).toBeTruthy();
  });

  it("parses a reordered batch by goal id and a later read restores that day without a completion write", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    transport.reverse = true;
    await open(3, 7, "2020-01-02");
    expect(screen.getByRole("checkbox", { name: /Action 2 stays/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: /Action 3 stays/ }).getAttribute("aria-checked")).toBe("false");
    cleanup();
    rpcCalls.length = 0;
    transport.reverse = false;
    transport.nullOnCall = 2;
    await open(3, 8, "2020-01-03");
    expect(screen.queryByRole("checkbox")).toBeNull();
    cleanup();
    rpcCalls.length = 0;
    countIds.length = 0;
    transport.nullOnCall = 0;
    await open(3, 8, "2020-01-03");
    expect(itemSizes()).toEqual([10, 1]);
    expect(rpcCalls.every((call) => call.args.p_day_key === "2020-01-03")).toBe(true);
    expect(screen.getAllByRole("checkbox")).toHaveLength(11);
    expect(screen.getByRole("checkbox", { name: /Action 4 stays/ }).getAttribute("aria-checked")).toBe("true");
    expect(countIds).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
