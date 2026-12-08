import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const authMock = vi.hoisted(() => vi.fn());
const currentUserMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
  currentUser: () => currentUserMock(),
}));

vi.mock("@/lib/v2-commitment", () => ({
  releaseObsoleteBlockerWindowForRefine: async () => undefined,
}));

vi.mock("@/lib/v2-goal-operations", () => ({
  goalOperationRecordAccepted: (result: { status?: string }) => result.status === "applied",
  runGoalOperation: (...args: unknown[]) => runMock(...args),
}));

import { POST } from "./route";

const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const GOAL = "22222222-2222-4222-8222-222222222222";

function request(body: unknown) {
  return new Request("http://localhost/api/v2/goals/operate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/v2/goals/operate membership", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    runMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_1" });
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: true },
    });
    runMock.mockResolvedValue({
      status: "applied",
      operation: "pause",
      current: { deleted: false, goalStatus: "paused" },
    });
  });

  it("returns 401 and does not mutate when signed out", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await POST(request({ operation: "pause" }));
    expect(response.status).toBe(401);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("returns 403 and does not mutate when unentitled", async () => {
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false },
    });
    const response = await POST(
      request({
        operation: "pause",
        requestId: REQUEST_ID,
        commitmentId: GOAL,
        expectedUpdatedAt: "2026-12-08T00:00:00.000Z",
      })
    );
    expect(response.status).toBe(403);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("returns 503 and does not mutate when membership cannot be confirmed", async () => {
    currentUserMock.mockRejectedValue(new Error("clerk_down"));
    const response = await POST(
      request({
        operation: "pause",
        requestId: REQUEST_ID,
        commitmentId: GOAL,
        expectedUpdatedAt: "2026-12-08T00:00:00.000Z",
      })
    );
    expect(response.status).toBe(503);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("still pauses a goal for an entitled member", async () => {
    const response = await POST(
      request({
        operation: "pause",
        requestId: REQUEST_ID,
        commitmentId: GOAL,
        expectedUpdatedAt: "2026-12-08T00:00:00.000Z",
      })
    );
    expect(response.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1);
  });
});
