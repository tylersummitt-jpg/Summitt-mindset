import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDateKeyInTimezone } from "@/lib/timezone";
import { dailyGoalCompletionId } from "@/lib/v2-victory-room-progress";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, readGoalMock, recordMock, coverageMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  currentUserMock: vi.fn(),
  readGoalMock: vi.fn(),
  recordMock: vi.fn(),
  coverageMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/v2-goal-operations", () => ({
  readGoalForMember: readGoalMock,
}));
vi.mock("@/lib/v2-accomplishment-persist", () => ({
  recordAccomplishments: recordMock,
}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: vi.fn(), rpc: vi.fn() },
}));
vi.mock("@/lib/v2-win-public-read", () => ({
  loadGoalWinCommitmentIdsOnLocalDay: coverageMock,
}));

import { POST } from "./route";

const GOAL = "11111111-1111-4111-8111-111111111111";
const ZONE = "America/New_York";

function request(body: unknown) {
  return new Request("http://localhost/api/v2/goals/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("goal report intent", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    readGoalMock.mockReset();
    recordMock.mockReset();
    coverageMock.mockReset();
    coverageMock.mockResolvedValue(new Set());
    authMock.mockResolvedValue({ userId: "user_1" });
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { timezone: ZONE, summittSubscribed: true },
    });
    readGoalMock.mockResolvedValue({
      ok: true,
      goal: { status: "active", behaviorStatement: "Walk the block", title: "Walk" },
    });
    recordMock.mockResolvedValue({
      status: "completed",
      items: [
        {
          status: "recorded",
          outcome: "recorded",
          winId: "22222222-2222-4222-8222-222222222222",
          eventId: "33333333-3333-4333-8333-333333333333",
          commitmentId: GOAL,
          occurredAt: "2026-12-06T17:00:00.000Z",
          winStatus: "active",
          winKind: "goal_win",
          idempotencyKey: "win",
        },
      ],
    });
  });

  it("rejects a checkbox rendered on an earlier day without writing", async () => {
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const stale = "2020-01-01";
    expect(stale).not.toBe(today);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, stale),
        goalDayCompletion: true,
        renderedLocalDay: stale,
      })
    );
    expect(response.status).toBe(409);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it("rejects today's checkbox when the accomplishment id is not the stable daily id", async () => {
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "44444444-4444-4444-8444-444444444444",
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(response.status).toBe(409);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it("sends the server day, local noon, and unknown clock time for a current checkbox", async () => {
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(response.status).toBe(200);
    const item = recordMock.mock.calls[0]?.[0].items[0];
    expect(item.goalDayCompletion).toBe(true);
    expect(item.occurrenceLocalDate).toBe(today);
    expect(item.occurredTimeKnown).toBe(false);
    expect(item.occurredAt).toContain("T");
    expect(item.dayRangeStart).toBeTruthy();
    expect(item.dayRangeEnd).toBeTruthy();
  });

  it("keeps an older request without intent on the explicit path", async () => {
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "55555555-5555-4555-8555-555555555555",
      })
    );
    expect(response.status).toBe(200);
    const item = recordMock.mock.calls[0]?.[0].items[0];
    expect(item.goalDayCompletion).toBe(false);
    expect(item.accomplishmentId).toBe("55555555-5555-4555-8555-555555555555");
  });

  it("reuses the supplied occurrence for an explicit retry and refuses a distant one", async () => {
    const occurredAt = new Date(Date.now() - 60_000).toISOString();
    await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "66666666-6666-4666-8666-666666666666",
        operationOccurredAt: occurredAt,
      })
    );
    await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "66666666-6666-4666-8666-666666666666",
        operationOccurredAt: occurredAt,
      })
    );
    expect(recordMock.mock.calls[0]?.[0].items[0].occurredAt).toBe(new Date(occurredAt).toISOString());
    expect(recordMock.mock.calls[1]?.[0].items[0].occurredAt).toBe(
      recordMock.mock.calls[0]?.[0].items[0].occurredAt
    );
    const old = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "77777777-7777-4777-8777-777777777777",
        operationOccurredAt: "2020-01-01T00:00:00.000Z",
      })
    );
    expect(old.status).toBe(400);
    expect(recordMock).toHaveBeenCalledTimes(2);
  });

  it("reports an existing day win without claiming a new victory", async () => {
    recordMock.mockResolvedValue({
      status: "completed",
      items: [
        {
          status: "recognized",
          outcome: "recognized",
          winId: "22222222-2222-4222-8222-222222222222",
          eventId: null,
          commitmentId: GOAL,
          occurredAt: "2026-12-06T18:00:00.000Z",
          winStatus: "active",
          winKind: "goal_win",
          idempotencyKey: "existing",
        },
      ],
    });
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      result: "already_complete",
      winId: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("does not present a hidden home-day replay as a completed day", async () => {
    recordMock.mockResolvedValue({
      status: "completed",
      items: [
        {
          status: "hidden",
          outcome: "replayed",
          winId: "22222222-2222-4222-8222-222222222222",
          eventId: "33333333-3333-4333-8333-333333333333",
          commitmentId: GOAL,
          occurredAt: "2026-12-06T17:00:00.000Z",
          winStatus: "hidden",
          winKind: "goal_win",
          idempotencyKey: "hidden",
        },
      ],
    });
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(response.status).toBe(409);
    expect(coverageMock).not.toHaveBeenCalled();
  });

  it("treats a historical replay as already complete only when an active Goal Win still covers that day", async () => {
    recordMock.mockResolvedValue({
      status: "completed",
      items: [
        {
          status: "replayed",
          outcome: "replayed",
          winId: "22222222-2222-4222-8222-222222222222",
          eventId: "33333333-3333-4333-8333-333333333333",
          commitmentId: GOAL,
          occurredAt: "2026-12-06T17:00:00.000Z",
          winStatus: "active",
          winKind: "goal_win",
          idempotencyKey: "daily",
        },
      ],
    });
    coverageMock.mockResolvedValue(new Set([GOAL]));
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      result: "already_complete",
      winId: "22222222-2222-4222-8222-222222222222",
    });
    expect(coverageMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      commitmentIds: [GOAL],
      timeZone: ZONE,
      dayKey: today,
    });
  });

  it("does not mark today complete when a historical replay no longer covers the goal", async () => {
    recordMock.mockResolvedValue({
      status: "completed",
      items: [
        {
          status: "replayed",
          outcome: "replayed",
          winId: "22222222-2222-4222-8222-222222222222",
          eventId: "33333333-3333-4333-8333-333333333333",
          commitmentId: GOAL,
          occurredAt: "2026-12-06T17:00:00.000Z",
          winStatus: "active",
          winKind: "goal_win",
          idempotencyKey: "daily",
        },
      ],
    });
    coverageMock.mockResolvedValue(new Set());
    const today = getDateKeyInTimezone(new Date(), ZONE);
    const moved = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(moved.status).toBe(409);
    coverageMock.mockResolvedValue(null);
    const unreadable = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: dailyGoalCompletionId(GOAL, today),
        goalDayCompletion: true,
        renderedLocalDay: today,
      })
    );
    expect(unreadable.status).toBe(409);
    expect(recordMock).toHaveBeenCalledTimes(2);
  });

  it("returns 401 before any report write when signed out", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "55555555-5555-4555-8555-555555555555",
      })
    );
    expect(response.status).toBe(401);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it("returns 403 and does not write when the member is unentitled", async () => {
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false, summittPlan: "paused" },
    });
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "55555555-5555-4555-8555-555555555555",
      })
    );
    expect(response.status).toBe(403);
    expect(recordMock).not.toHaveBeenCalled();
    expect(readGoalMock).not.toHaveBeenCalled();
  });

  it("returns 503 and does not write when membership cannot be confirmed", async () => {
    currentUserMock.mockRejectedValue(new Error("clerk_down"));
    const response = await POST(
      request({
        kind: "goal_win",
        commitmentId: GOAL,
        accomplishmentId: "55555555-5555-4555-8555-555555555555",
      })
    );
    expect(response.status).toBe(503);
    expect(recordMock).not.toHaveBeenCalled();
  });
});
