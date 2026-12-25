import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDateKeyInTimezone, localDayUtcRange } from "@/lib/timezone";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, rpcMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  currentUserMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: rpcMock },
}));

import { GET } from "./route";

const GOAL = "11111111-1111-4111-8111-111111111111";
const WIN = "22222222-2222-4222-8222-222222222222";
const STAMP = "2026-12-14T17:00:00.123456Z";
const FINGERPRINT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: FINGERPRINT,
    checked: false,
    qualifying_count: 0,
    active_goal_win_count: 2,
    active: [],
    restore: null,
    goal: {
      id: GOAL,
      behavior_statement: "Walk",
      title: "Walk",
      overarching_objective: null,
      objective_posture: null,
      cadence_kind: "non_daily",
      status: "active",
      updated_at: STAMP,
      eligible: true,
    },
    ...overrides,
  };
}

function get(query = "") {
  return GET(new Request(`http://localhost/api/v2/goals/main-day${query}`));
}

describe("main goal day route", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    rpcMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_member" });
    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: { summittSubscribed: true, timezone: "America/Chicago" },
    });
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    rpcMock.mockResolvedValue({
      data: { ok: true, day_key: today, goals: [] },
      error: null,
    });
  });

  it("returns JSON failures without reading goals for unsigned, mismatched, unentitled, or unsupported queries", async () => {
    authMock.mockResolvedValue({ userId: null });
    const unsigned = await get();
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("cache-control")).toBe("private, no-store");
    expect(await unsigned.json()).toMatchObject({ ok: false, reason: "unauthenticated" });

    authMock.mockResolvedValue({ userId: "user_member" });
    currentUserMock.mockResolvedValue({
      id: "user_other",
      publicMetadata: { summittSubscribed: true, timezone: "America/Chicago" },
    });
    expect((await get()).status).toBe(503);

    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: { timezone: "America/Chicago" },
    });
    const denied = await get();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ reason: "membership_denied" });

    currentUserMock.mockResolvedValue({
      id: "user_member",
      publicMetadata: { summittSubscribed: true, timezone: "America/Chicago" },
    });
    expect((await get("?userId=user_attacker")).status).toBe(400);
    expect((await get("?clerkUserId=user_attacker")).status).toBe(400);
    expect((await get("?foo=1")).status).toBe(400);
    expect((await get("?dayKey=")).status).toBe(400);
    expect((await get("?dayKey=2026-12-14&dayKey=2026-12-13")).status).toBe(400);
    expect((await get("?dayKey=2026-13-40")).status).toBe(400);
    expect((await get("?dayKey=2999-01-01")).status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(currentUserMock).toHaveBeenCalled();
  });

  it("reads one coherent Main Goal day and keeps an empty roster distinct from failure", async () => {
    const empty = await get();
    expect(empty.status).toBe(200);
    expect(empty.headers.get("cache-control")).toBe("private, no-store");
    const emptyBody = (await empty.json()) as {
      memberId: string;
      timeZone: string;
      today: string;
      day: string;
      nextLocalMidnight: string;
      goals: unknown[];
    };
    const today = getDateKeyInTimezone(new Date(), "America/Chicago");
    expect(emptyBody).toMatchObject({
      memberId: "user_member",
      timeZone: "America/Chicago",
      today,
      day: today,
      goals: [],
    });
    expect(emptyBody.nextLocalMidnight).toBe(localDayUtcRange(today, "America/Chicago")?.endUtcIso);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[0]?.[0]).toBe("v2_main_goal_day_read");
    expect(rpcMock.mock.calls[0]?.[1]).toMatchObject({
      p_clerk_user_id: "user_member",
      p_day_key: today,
    });

    rpcMock.mockResolvedValue({
      data: {
        ok: true,
        day_key: "2026-12-14",
        goals: [{ commitment_id: GOAL, snapshot: snapshot() }],
      },
      error: null,
    });
    const filled = await get("?dayKey=2026-12-14");
    expect(filled.status).toBe(200);
    const filledBody = (await filled.json()) as {
      day: string;
      goals: Array<{ id: string; goalWinCount: number; action: string; cadenceKind: string; goalUpdatedAt: string }>;
    };
    expect(filledBody.day).toBe("2026-12-14");
    expect(filledBody.goals).toEqual([
      expect.objectContaining({
        id: GOAL,
        goalWinCount: 2,
        action: "check",
        cadenceKind: "non_daily",
        goalUpdatedAt: STAMP,
      }),
    ]);
  });

  it("maps deletion, unavailable snapshots, mismatched days, and choose_win without exposing extra wins", async () => {
    rpcMock.mockResolvedValue({
      data: { ok: false, reason: "account_deletion_blocked" },
      error: null,
    });
    const deleted = await get();
    expect(deleted.status).toBe(403);
    expect(await deleted.json()).toMatchObject({ reason: "account_deletion_blocked" });

    rpcMock.mockResolvedValue({
      data: { ok: true, day_key: "2026-12-14", goals: [{ commitment_id: GOAL, snapshot: null }] },
      error: null,
    });
    expect((await get("?dayKey=2026-12-14")).status).toBe(503);

    rpcMock.mockResolvedValue({ data: null, error: { code: "57014" } });
    expect((await get()).status).toBe(503);

    const missingChecked = snapshot();
    delete missingChecked.checked;
    rpcMock.mockResolvedValue({
      data: {
        ok: true,
        day_key: "2026-12-14",
        goals: [{ commitment_id: GOAL, snapshot: missingChecked }],
      },
      error: null,
    });
    expect((await get("?dayKey=2026-12-14")).status).toBe(503);

    rpcMock.mockResolvedValue({
      data: {
        ok: true,
        day_key: "2026-12-13",
        goals: [],
      },
      error: null,
    });
    expect((await get("?dayKey=2026-12-14")).status).toBe(503);

    rpcMock.mockResolvedValue({
      data: {
        ok: true,
        day_key: "2026-12-14",
        goals: [
          {
            commitment_id: GOAL,
            snapshot: snapshot({
              checked: true,
              qualifying_count: 2,
              active_goal_win_count: 2,
              active: [
                { id: WIN, updated_at: STAMP, display_title: "Walk" },
                { id: "33333333-3333-4333-8333-333333333333", updated_at: STAMP, display_title: "Again" },
              ],
            }),
          },
        ],
      },
      error: null,
    });
    const many = await get("?dayKey=2026-12-14");
    const body = (await many.json()) as { goals: Array<{ action: string; target: unknown }> };
    expect(body.goals[0]).toMatchObject({ action: "choose_win", target: null });
    expect(JSON.stringify(body)).not.toContain(WIN);
  });
});
