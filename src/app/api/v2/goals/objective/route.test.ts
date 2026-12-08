import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const authMock = vi.hoisted(() => vi.fn());
const currentUserMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
  currentUser: () => currentUserMock(),
}));

vi.mock("@/lib/v2-goal-objective", () => ({
  applyGoalObjective: (...args: unknown[]) => applyMock(...args),
}));

import { POST } from "./route";

const GOAL = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";

function request(body: unknown) {
  return new Request("http://localhost/api/v2/goals/objective", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const valid = {
  goalId: GOAL,
  requestId: REQUEST_ID,
  expectedUpdatedAt: "2026-12-08T00:00:00.000Z",
  posture: "none",
  objectiveText: "",
};

describe("POST /api/v2/goals/objective membership", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    applyMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_1" });
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittPlan: "annual" },
    });
    applyMock.mockResolvedValue({ outcome: "applied", updatedAt: "2026-12-08T00:00:00.000Z" });
  });

  it("returns 401 and does not mutate when signed out", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await POST(request(valid));
    expect(response.status).toBe(401);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("returns 403 and does not mutate when unentitled", async () => {
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false, summittPlan: "paused" },
    });
    const response = await POST(request(valid));
    expect(response.status).toBe(403);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("returns 503 and does not mutate when membership cannot be confirmed", async () => {
    currentUserMock.mockRejectedValue(new Error("clerk_down"));
    const response = await POST(request(valid));
    expect(response.status).toBe(503);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("still saves an objective for a plan-entitled member", async () => {
    const response = await POST(request(valid));
    expect(response.status).toBe(200);
    expect(applyMock).toHaveBeenCalledTimes(1);
  });
});
