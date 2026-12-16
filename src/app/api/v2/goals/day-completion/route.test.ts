import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDateKeyInTimezone, localDayUtcRange } from "@/lib/timezone";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, entitlementMock, rpcMock, fromMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  currentUserMock: vi.fn(),
  entitlementMock: vi.fn(),
  rpcMock: vi.fn(),
  fromMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/member-entitlement-gate", () => ({
  readSessionMembershipEntitlement: entitlementMock,
}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock, from: fromMock },
}));

import { presentActiveGoalCards, type GoalDaySnapshot } from "@/lib/v2-goal-day-completion";
import { GET, POST } from "./route";

const GOAL = "11111111-1111-4111-8111-111111111111";
const ACTION = "22222222-2222-4222-8222-222222222222";
const FINGERPRINT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROUTE_SRC = readFileSync(join(process.cwd(), "src/app/api/v2/goals/day-completion/route.ts"), "utf8");

function request(body: unknown) {
  return new Request("http://localhost/api/v2/goals/day-completion", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("goal day completion route", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    entitlementMock.mockReset();
    rpcMock.mockReset();
    fromMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_member" });
    currentUserMock.mockResolvedValue({ publicMetadata: { timezone: "America/Chicago" } });
    entitlementMock.mockResolvedValue({ status: "entitled" });
    rpcMock.mockResolvedValue({
      data: {
        result: "checked",
        reason: "recorded",
        fingerprint: FINGERPRINT,
        checked: true,
        qualifying_count: 1,
        active_goal_win_count: 1,
        active: [],
        restore: null,
        win_id: null,
        goal: {
          id: GOAL,
          behavior_statement: "Read the Bible for 20 minutes every morning",
          title: "Bible",
          overarching_objective: "A steadier faith",
          objective_posture: "established",
          cadence_kind: "daily",
          status: "active",
          updated_at: "2026-12-14T17:00:00.000000Z",
          eligible: true,
        },
      },
      error: null,
    });
  });

  it("does not call the database for an unsigned, unentitled, future, or stale today request", async () => {
    authMock.mockResolvedValue({ userId: null });
    expect((await POST(request({}))).status).toBe(401);

    authMock.mockResolvedValue({ userId: "user_member" });
    entitlementMock.mockResolvedValue({ status: "unentitled" });
    expect((await POST(request({ commitmentId: GOAL }))).status).toBe(403);

    entitlementMock.mockResolvedValue({ status: "entitled" });
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    const future = await POST(
      request({
        commitmentId: GOAL,
        dayKey: "2999-01-01",
        mode: "selected",
        desired: "checked",
        fingerprint: FINGERPRINT,
        actionId: ACTION,
        clerkUserId: "user_attacker",
        timeZone: "Pacific/Honolulu",
      })
    );
    expect(future.status).toBe(400);
    const stale = await POST(
      request({
        commitmentId: GOAL,
        dayKey: "2020-01-01",
        mode: "today",
        desired: "checked",
        fingerprint: FINGERPRINT,
        actionId: ACTION,
      })
    );
    expect(stale.status).toBe(409);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("uses the signed-in member and saved timezone, not browser identity or day bounds", async () => {
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    const range = localDayUtcRange(today, "America/Chicago");
    const response = await POST(
      request({
        commitmentId: GOAL,
        dayKey: today,
        mode: "today",
        desired: "checked",
        fingerprint: FINGERPRINT,
        actionId: ACTION,
        clerkUserId: "user_attacker",
        timeZone: "Pacific/Honolulu",
        dayStart: "2020-01-01T00:00:00.000Z",
        dayEnd: "2020-01-02T00:00:00.000Z",
      })
    );
    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    const args = rpcMock.mock.calls[0]?.[1] as Record<string, string>;
    expect(args.p_clerk_user_id).toBe("user_member");
    expect(args.p_day_key).toBe(today);
    expect(args.p_mode).toBe("today");
    expect(new Date(args.p_day_start).toISOString()).toBe(new Date(range!.startUtcIso).toISOString());
    expect(new Date(args.p_day_end).toISOString()).toBe(new Date(range!.endUtcIso).toISOString());
  });

  it("returns the snapshot wording that belongs to the saved fingerprint", async () => {
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    const response = await POST(
      request({
        commitmentId: GOAL,
        dayKey: today,
        mode: "today",
        desired: "checked",
        fingerprint: FINGERPRINT,
        actionId: ACTION,
      })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { behaviorStatement?: string; fingerprint?: string };
    expect(body.behaviorStatement).toBe("Read the Bible for 20 minutes every morning");
    expect(body.fingerprint).toBe(FINGERPRINT);
  });

  it("does not import generation, model, or messaging clients", () => {
    expect(ROUTE_SRC).not.toContain("openai");
    expect(ROUTE_SRC).not.toContain("twilio");
    expect(ROUTE_SRC).not.toContain("tto-scheduled");
    expect(ROUTE_SRC).not.toContain("body?.clerkUserId");
    expect(ROUTE_SRC).not.toContain("body.clerkUserId");
  });
});

const BIBLE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const STAMP = "2026-12-14T17:00:00.000000Z";

function snapshot(over: { fingerprint?: string; activeGoalWinCount?: number; goal?: Partial<GoalDaySnapshot["goal"]> } = {}): GoalDaySnapshot {
  return {
    fingerprint: over.fingerprint ?? BIBLE,
    checked: false,
    qualifyingCount: 0,
    active: [],
    restore: null,
    activeGoalWinCount: over.activeGoalWinCount ?? 2,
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
      ...over.goal,
    },
  };
}

const roster = [
  {
    id: GOAL,
    behaviorStatement: "Read my Daily Affirmations every morning",
    overarchingObjective: "A calmer start",
    objectivePosture: "established" as const,
    cadenceKind: "daily",
  },
];

describe("displayed goal and fingerprint", () => {
  it("renders the snapshot wording with the snapshot fingerprint after a refinement between reads", () => {
    const [card] = presentActiveGoalCards({
      roster,
      snapshots: new Map([[GOAL, snapshot()]]),
      dayKey: "2026-12-14",
    });
    expect(card?.behaviorStatement).toBe("Read the Bible for 20 minutes every morning");
    expect(card?.fingerprint).toBe(BIBLE);
    expect(card?.behaviorStatement).not.toBe(roster[0]?.behaviorStatement);
    expect(card?.completionEligible).toBe(true);
  });

  it("uses the snapshot purpose, and does not authorize a paused, deleted, or non-daily goal", () => {
    const purpose = presentActiveGoalCards({
      roster,
      snapshots: new Map([
        [
          GOAL,
          snapshot({
            goal: { overarchingObjective: "Know the text", objectivePosture: "established" },
          }),
        ],
      ]),
      dayKey: "2026-12-14",
    });
    expect(purpose[0]?.overarchingObjective).toBe("Know the text");
    expect(purpose[0]?.fingerprint).toBe(BIBLE);

    const paused = presentActiveGoalCards({
      roster,
      snapshots: new Map([[GOAL, snapshot({ goal: { status: "paused", eligible: false } })]]),
      dayKey: "2026-12-14",
    });
    expect(paused[0]?.fingerprint).toBe("");
    expect(paused[0]?.completionEligible).toBe(false);
    expect(paused[0]?.behaviorStatement).toBe("Read the Bible for 20 minutes every morning");

    const removed = presentActiveGoalCards({
      roster,
      snapshots: new Map([[GOAL, snapshot({ goal: { eligible: false, status: "paused" } })]]),
      dayKey: "2026-12-14",
    });
    expect(removed[0]?.completionEligible).toBe(false);

    const cadence = presentActiveGoalCards({
      roster,
      snapshots: new Map([[GOAL, snapshot({ goal: { cadenceKind: "non_daily", eligible: false } })]]),
      dayKey: "2026-12-14",
    });
    expect(cadence[0]?.cadenceKind).toBe("non_daily");
    expect(cadence[0]?.fingerprint).toBe("");
    expect(cadence[0]?.completionEligible).toBe(false);
  });

  it("keeps an unchanged daily goal actionable and leaves a non-daily roster goal without a fingerprint", () => {
    const same = presentActiveGoalCards({
      roster: [{ ...roster[0]!, behaviorStatement: "Read the Bible for 20 minutes every morning" }],
      snapshots: new Map([[GOAL, snapshot()]]),
      dayKey: "2026-12-14",
    });
    expect(same[0]).toMatchObject({
      behaviorStatement: "Read the Bible for 20 minutes every morning",
      fingerprint: BIBLE,
      completionEligible: true,
      goalUpdatedAt: STAMP,
      displayTitle: "Bible",
    });

    const weekly = presentActiveGoalCards({
      roster: [{ ...roster[0]!, cadenceKind: "non_daily", behaviorStatement: "Write on Sundays" }],
      snapshots: new Map([
        [
          GOAL,
          snapshot({
            fingerprint: FINGERPRINT,
            goal: {
              behaviorStatement: "Write on Sundays",
              cadenceKind: "non_daily",
              eligible: false,
            },
          }),
        ],
      ]),
      dayKey: "2026-12-14",
    });
    expect(weekly[0]?.behaviorStatement).toBe("Write on Sundays");
    expect(weekly[0]?.fingerprint).toBe("");
    expect(weekly[0]?.completionEligible).toBe(false);

    const eligibleWeekly = presentActiveGoalCards({
      roster: [{ ...roster[0]!, cadenceKind: "non_daily", behaviorStatement: "Write on Sundays" }],
      snapshots: new Map([
        [
          GOAL,
          snapshot({
            fingerprint: FINGERPRINT,
            activeGoalWinCount: 8,
            goal: {
              behaviorStatement: "Write on Sundays",
              cadenceKind: "non_daily",
              eligible: true,
            },
          }),
        ],
      ]),
      dayKey: "2026-12-14",
    });
    expect(eligibleWeekly[0]?.fingerprint).toBe(FINGERPRINT);
    expect(eligibleWeekly[0]?.completionEligible).toBe(true);
    expect(eligibleWeekly[0]?.goalWinCount).toBe(8);
  });

  it("does not manufacture a fingerprint when the snapshot is missing or belongs to another goal", () => {
    const missing = presentActiveGoalCards({ roster, snapshots: null, dayKey: "2026-12-14" });
    expect(missing[0]?.fingerprint).toBe("");
    expect(missing[0]?.completionEligible).toBe(false);
    expect(missing[0]?.behaviorStatement).toBe(roster[0]?.behaviorStatement);

    const other = presentActiveGoalCards({
      roster,
      snapshots: new Map([[GOAL, snapshot({ goal: { id: ACTION } })]]),
      dayKey: "2026-12-14",
    });
    expect(other[0]?.fingerprint).toBe("");
    expect(other[0]?.behaviorStatement).toBe(roster[0]?.behaviorStatement);
  });
});

function pausedRow(index: number, cadence: "daily" | "non_daily" = "daily") {
  const id = `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`;
  return {
    id,
    clerk_user_id: "user_member",
    status: "paused",
    title: `Paused ${index}`,
    behavior_statement: `Paused action ${index}`,
    cadence_kind: cadence,
    created_at: `2026-12-01T00:00:${String(index).padStart(2, "0")}.000000Z`,
    updated_at: "2026-12-14T17:00:00.000000Z",
    started_at: "2026-12-01T00:00:00.000000Z",
    ended_at: null,
    member_deleted_at: null,
    objective_posture: "established",
    overarching_objective: `Purpose ${index}`,
  };
}

function snapshotPayload(id: string, cadence: string) {
  return {
    commitment_id: id,
    snapshot: {
      fingerprint: FINGERPRINT,
      checked: false,
      qualifying_count: 0,
      active_goal_win_count: 3,
      active: [],
      restore: null,
      goal: {
        id,
        behavior_statement: "Paused action",
        title: "Paused",
        overarching_objective: "A purpose",
        objective_posture: "established",
        cadence_kind: cadence,
        status: "paused",
        updated_at: "2026-12-14T17:00:00.000000Z",
        eligible: true,
      },
    },
  };
}

describe("other goals read", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    entitlementMock.mockReset();
    rpcMock.mockReset();
    fromMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_member" });
    currentUserMock.mockResolvedValue({ publicMetadata: { timezone: "America/Chicago" } });
    entitlementMock.mockResolvedValue({ status: "entitled" });
  });

  function get(query: string) {
    return GET(new Request(`http://localhost/api/v2/goals/day-completion${query}`));
  }

  it("rejects an unsigned, unentitled, invalid, future, or caller-identified read before querying goals", async () => {
    authMock.mockResolvedValue({ userId: null });
    const unsigned = await get("?dayKey=2026-12-14");
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("cache-control")).toBe("private, no-store");

    authMock.mockResolvedValue({ userId: "user_member" });
    entitlementMock.mockResolvedValue({ status: "unentitled" });
    expect((await get("?dayKey=2026-12-14")).status).toBe(403);

    entitlementMock.mockResolvedValue({ status: "lookup_failed" });
    expect((await get("?dayKey=2026-12-14")).status).toBe(503);

    entitlementMock.mockResolvedValue({ status: "entitled" });
    expect((await get("?dayKey=2026-13-40")).status).toBe(400);
    expect((await get("?dayKey=2999-01-01")).status).toBe(400);
    expect((await get("?dayKey=2026-12-14&createdAt=bad,value&id=11111111-1111-4111-8111-111111111111")).status).toBe(400);
    expect((await get("?dayKey=2026-12-14&clerkUserId=user_attacker")).status).toBe(400);
    expect(fromMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("returns one paused page and one snapshot batch without a per-goal win count", async () => {
    const rows = Array.from({ length: 11 }, (_, index) => pausedRow(index, index % 2 === 0 ? "daily" : "non_daily"));
    const calls: Array<{ name: string; args: unknown[] }> = [];
    const query: Record<string, unknown> = {};
    const chain = (...args: unknown[]) => {
      calls.push({ name: "chain", args });
      return query;
    };
    for (const method of ["select", "eq", "is", "in", "order", "or"]) {
      query[method] = vi.fn((...args: unknown[]) => {
        calls.push({ name: method, args });
        return query;
      });
    }
    query.limit = vi.fn(async (size: number) => {
      calls.push({ name: "limit", args: [size] });
      return { data: rows, error: null, count: 25 };
    });
    fromMock.mockImplementation((table: string) => {
      calls.push({ name: "from", args: [table] });
      return query;
    });
    rpcMock.mockImplementation(async (name: string, args: { p_items?: unknown[]; p_clerk_user_id?: string }) => {
      calls.push({ name: "rpc", args: [name, args] });
      const items = args.p_items ?? [];
      return {
        data: items.map((item) => {
          const id = (item as { commitment_id: string }).commitment_id;
          return snapshotPayload(id, rows.find((row) => row.id === id)?.cadence_kind ?? "daily");
        }),
        error: null,
      };
    });

    const response = await get("?dayKey=2020-01-02");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = (await response.json()) as {
      goals: Array<{ id: string; cadenceKind: string; completionEligible: boolean; goalWinCount: number }>;
      hasMore: boolean;
      nextCursor: { id: string };
    };
    expect(body.goals).toHaveLength(10);
    expect(body.hasMore).toBe(true);
    expect(body.nextCursor.id).toBe(rows[9]?.id);
    expect(body.goals.every((goal) => goal.completionEligible && goal.goalWinCount === 3)).toBe(true);
    expect(body.goals.some((goal) => goal.cadenceKind === "non_daily")).toBe(true);
    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(fromMock).toHaveBeenCalledWith("v2_commitment");
    expect(calls.filter((call) => call.name === "eq").some((call) => call.args[0] === "status" && call.args[1] === "paused")).toBe(true);
    expect(calls.filter((call) => call.name === "eq").some((call) => call.args[0] === "clerk_user_id" && call.args[1] === "user_member")).toBe(true);
    expect(calls.find((call) => call.name === "limit")?.args[0]).toBe(11);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    const batch = rpcMock.mock.calls[0]?.[1] as { p_items: unknown[]; p_clerk_user_id: string };
    expect(batch.p_items).toHaveLength(10);
    expect(batch.p_clerk_user_id).toBe("user_member");
    expect(calls.some((call) => call.name === "from" && call.args[0] === "v2_win")).toBe(false);
  });

  function stubOnePausedGoal() {
    const row = pausedRow(0);
    const calls: Array<{ name: string; args: unknown[] }> = [];
    const query: Record<string, ReturnType<typeof vi.fn>> = {};
    for (const method of ["select", "eq", "is", "in", "order", "or"]) {
      query[method] = vi.fn((...args: unknown[]) => {
        calls.push({ name: method, args });
        return query;
      });
    }
    query.limit = vi.fn(async (size: number) => {
      calls.push({ name: "limit", args: [size] });
      return { data: [row], error: null, count: 1 };
    });
    fromMock.mockImplementation((table: string) => {
      calls.push({ name: "from", args: [table] });
      return query;
    });
    rpcMock.mockImplementation(async (name: string, args: { p_items?: unknown[]; p_day_start?: string; p_day_end?: string }) => {
      calls.push({ name: "rpc", args: [name, args] });
      return { data: [snapshotPayload(row.id, "daily")], error: null };
    });
    return { calls, row };
  }

  it("rejects a malformed cursor timestamp before it reaches the database and keeps a full-precision cursor", async () => {
    const malformed = await get("?dayKey=2020-01-02&createdAt=2026-12-01T99:00:00.000000Z&id=11111111-1111-4111-8111-111111111111");
    expect(malformed.status).toBe(400);
    expect(fromMock).not.toHaveBeenCalled();
    const body = (await malformed.json()) as { error?: string };
    expect(body.error ?? "").not.toMatch(/postgres|syntax|relation|violates/i);

    const createdAt = "2026-12-01T00:00:00.123456+00:00";
    const { calls } = stubOnePausedGoal();
    const accepted = await get(`?dayKey=2020-01-02&createdAt=${encodeURIComponent(createdAt)}&id=11111111-1111-4111-8111-111111111111`);
    expect(accepted.status).toBe(200);
    const filter = calls.find((call) => call.name === "or")?.args[0];
    expect(filter).toContain(createdAt);
    expect(String(filter)).not.toContain(new Date(createdAt).toISOString());
  });

  it("accepts the member's local today and rejects a day that is still tomorrow for that member", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-16T05:30:00.000Z"));
      currentUserMock.mockResolvedValue({ publicMetadata: { timezone: "America/Los_Angeles", name: "Member" } });
      stubOnePausedGoal();
      const losAngelesToday = await get("?dayKey=2026-12-15");
      expect(losAngelesToday.status).toBe(200);
      expect(losAngelesToday.headers.get("cache-control")).toBe("private, no-store");
      const batch = rpcMock.mock.calls.at(-1)?.[1] as { p_day_start: string; p_day_end: string };
      expect(batch.p_day_start).toBe(localDayUtcRange("2026-12-15", "America/Los_Angeles")?.startUtcIso);
      expect(batch.p_day_start).not.toBe(localDayUtcRange("2026-12-15", "America/New_York")?.startUtcIso);
      fromMock.mockClear();
      expect((await get("?dayKey=2026-12-16")).status).toBe(400);
      expect(fromMock).not.toHaveBeenCalled();

      vi.setSystemTime(new Date("2026-12-16T15:30:00.000Z"));
      currentUserMock.mockResolvedValue({ publicMetadata: { timezone: "Asia/Tokyo" } });
      stubOnePausedGoal();
      const tokyoToday = await get("?dayKey=2026-12-17");
      expect(tokyoToday.status).toBe(200);
      const tokyoBatch = rpcMock.mock.calls.at(-1)?.[1] as { p_day_start: string };
      expect(tokyoBatch.p_day_start).toBe(localDayUtcRange("2026-12-17", "Asia/Tokyo")?.startUtcIso);
      expect((await get("?dayKey=2026-12-18")).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });
});
