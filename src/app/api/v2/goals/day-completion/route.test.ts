import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDateKeyInTimezone, localDayUtcRange } from "@/lib/timezone";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, entitlementMock, rpcMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  currentUserMock: vi.fn(),
  entitlementMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/member-entitlement-gate", () => ({
  readSessionMembershipEntitlement: entitlementMock,
}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { presentActiveGoalCards, type GoalDaySnapshot } from "@/lib/v2-goal-day-completion";
import { POST } from "./route";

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

function snapshot(over: { fingerprint?: string; goal?: Partial<GoalDaySnapshot["goal"]> } = {}): GoalDaySnapshot {
  return {
    fingerprint: over.fingerprint ?? BIBLE,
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
