import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc: vi.fn() },
}));

const authMock = vi.hoisted(() => vi.fn());
const currentUserMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());
const readActiveMock = vi.hoisted(() => vi.fn());
const readSavedMock = vi.hoisted(() => vi.fn());
const readOneMock = vi.hoisted(() => vi.fn());
const readCapMock = vi.hoisted(() => vi.fn());
const countMock = vi.hoisted(() => vi.fn());

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
  currentUser: () => currentUserMock(),
}));

vi.mock("@/lib/v2-commitment", () => ({
  releaseObsoleteBlockerWindowForRefine: async (args: { expectedUpdatedAt: string }) => args.expectedUpdatedAt,
}));

vi.mock("@/lib/v2-win-public-read", () => ({
  countActiveGoalWinsForCommitments: (...args: unknown[]) => countMock(...args),
}));

vi.mock("@/lib/v2-goal-operations", async () => {
  const actual = await vi.importActual<typeof import("@/lib/v2-goal-operations")>("@/lib/v2-goal-operations");
  return {
    goalOperationRecordAccepted: actual.goalOperationRecordAccepted,
    runGoalOperation: (...args: unknown[]) => runMock(...args),
    readActiveGoals: (...args: unknown[]) => readActiveMock(...args),
    readSavedAndHistoricalGoals: (...args: unknown[]) => readSavedMock(...args),
    readGoalForMember: (...args: unknown[]) => readOneMock(...args),
    readCoachedGoalCap: (...args: unknown[]) => readCapMock(...args),
  };
});

import { GET, POST } from "./route";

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

const ACTION = "Walk 10,000 steps every day before breakfast.";
const STAMP = "2026-12-16T12:38:23.730829Z";
const ROSTER = [
  { id: GOAL, updatedAt: STAMP },
  { id: "33333333-3333-4333-8333-333333333333", updatedAt: "2026-12-16T12:38:23.100000Z" },
  { id: "44444444-4444-4444-8444-444444444444", updatedAt: "2026-12-16T12:38:23.200000Z" },
];

function entitled() {
  authMock.mockResolvedValue({ userId: "user_1" });
  currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { summittSubscribed: true } });
}

describe("POST /api/v2/goals/operate package D", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    runMock.mockReset();
    entitled();
    runMock.mockResolvedValue({
      status: "applied",
      operation: "create_active",
      current: { deleted: false, goalStatus: "active", updatedAt: STAMP },
    });
  });

  it("derives a missing title and omits an absent purpose", async () => {
    const response = await POST(request({ operation: "create_active", requestId: REQUEST_ID, behaviorStatement: `  ${ACTION}  `, cadence: "daily" }));
    expect(response.status).toBe(200);
    const input = runMock.mock.calls[0]?.[0] as { title: string; purpose?: unknown; behaviorStatement: string };
    expect(input.title).toBe(ACTION);
    expect(input.behaviorStatement).toBe(`  ${ACTION}  `);
    expect(input.purpose).toBeUndefined();
  });

  it("sends an established purpose and keeps a caller-supplied title", async () => {
    await POST(request({
      operation: "create_saved",
      requestId: REQUEST_ID,
      behaviorStatement: ACTION,
      title: "Saved name",
      cadence: "non_daily",
      objectivePosture: "established",
      objectiveText: "  Grow my business  ",
    }));
    const input = runMock.mock.calls[0]?.[0] as { title: string; purpose: { posture: string; text: string }; kind: string };
    expect(input.kind).toBe("create_saved");
    expect(input.title).toBe("Saved name");
    expect(input.purpose).toEqual({ posture: "established", text: "Grow my business" });
  });

  it("omits the title on refine and preserves the reviewed timestamp", async () => {
    runMock.mockResolvedValue({ status: "applied", operation: "refine", current: { deleted: false, updatedAt: STAMP } });
    await POST(request({
      operation: "refine",
      requestId: REQUEST_ID,
      commitmentId: GOAL,
      expectedUpdatedAt: STAMP,
      behaviorStatement: ACTION,
      cadence: "daily",
    }));
    const input = runMock.mock.calls[0]?.[0] as { title?: string; expectedUpdatedAt: string; purpose?: unknown };
    expect(input.title).toBeUndefined();
    expect(input.expectedUpdatedAt).toBe(STAMP);
    expect(input.purpose).toBeUndefined();
  });

  it("rejects a contradictory purpose and a replacement without a roster", async () => {
    const purpose = await POST(request({
      operation: "refine",
      requestId: REQUEST_ID,
      commitmentId: GOAL,
      expectedUpdatedAt: STAMP,
      behaviorStatement: ACTION,
      objectivePosture: "none",
      objectiveText: "Still here",
    }));
    expect(purpose.status).toBe(400);
    const roster = await POST(request({
      operation: "replace_with_existing",
      requestId: REQUEST_ID,
      outgoingCommitmentId: GOAL,
      outgoingExpectedUpdatedAt: STAMP,
      incomingCommitmentId: "33333333-3333-4333-8333-333333333333",
      incomingExpectedUpdatedAt: STAMP,
    }));
    expect(roster.status).toBe(400);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("requires the outgoing goal to be inside the exact reviewed roster", async () => {
    const response = await POST(request({
      operation: "replace_with_new",
      requestId: REQUEST_ID,
      behaviorStatement: ACTION,
      cadence: "daily",
      outgoingCommitmentId: GOAL,
      outgoingExpectedUpdatedAt: STAMP,
      expectedActiveRoster: ROSTER,
      objectivePosture: "established",
      objectiveText: "Lose 25 pounds",
    }));
    expect(response.status).toBe(200);
    const input = runMock.mock.calls[0]?.[0] as { expectedActiveRoster: typeof ROSTER; purpose: { text: string } };
    expect(input.expectedActiveRoster).toEqual(ROSTER);
    expect(input.purpose.text).toBe("Lose 25 pounds");
    expect(JSON.stringify(input.expectedActiveRoster)).toContain("730829Z");
  });

  it("accepts a replayed creation and does not treat a later lifecycle change as a failed create", async () => {
    const replayed = {
      status: "replayed",
      outcome: "replayed",
      operation: "create_active",
      original: {
        commitmentId: GOAL,
        behaviorStatement: ACTION,
        goalStatus: "active",
        updatedAt: STAMP,
        appliedAt: STAMP,
      },
      current: { deleted: false, goalStatus: "active", updatedAt: STAMP },
    };
    runMock.mockResolvedValue(replayed);
    const saved = await POST(request({
      operation: "create_active",
      requestId: REQUEST_ID,
      behaviorStatement: ACTION,
      cadence: "daily",
    }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, updatedAt: STAMP });

    runMock.mockResolvedValue({
      ...replayed,
      current: { deleted: true, goalStatus: "paused", updatedAt: STAMP },
    });
    const later = await POST(request({
      operation: "create_active",
      requestId: REQUEST_ID,
      behaviorStatement: ACTION,
      cadence: "daily",
    }));
    expect(later.status).toBe(200);
    expect(await later.json()).toMatchObject({ ok: false, code: "recorded" });
    expect(runMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a caller-supplied member id and an unauthenticated read", async () => {
    const overridden = await POST(request({ operation: "pause", requestId: REQUEST_ID, commitmentId: GOAL, expectedUpdatedAt: STAMP, clerkUserId: "user_2" }));
    expect(overridden.status).toBe(400);
    expect(runMock).not.toHaveBeenCalled();
    authMock.mockResolvedValue({ userId: null });
    const read = await GET(new Request("http://localhost/api/v2/goals/operate?view=active"));
    expect(read.status).toBe(401);
    expect(read.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("GET /api/v2/goals/operate", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    readActiveMock.mockReset();
    readSavedMock.mockReset();
    readCapMock.mockReset();
    countMock.mockReset();
    entitled();
  });

  it("reads paused goals before the page and leaves an unknown count unknown", async () => {
    readSavedMock.mockResolvedValue({
      ok: true,
      goals: [
        {
          id: GOAL,
          status: "paused",
          cadenceKind: "non_daily",
          behaviorStatement: ACTION,
          overarchingObjective: null,
          objectivePosture: "declined",
          updatedAt: STAMP,
          createdAt: STAMP,
        },
      ],
      hasMore: true,
      nextCursor: { createdAt: STAMP, id: GOAL },
      totalCount: 21,
    });
    countMock.mockResolvedValue(new Map([[GOAL, null]]));
    const response = await GET(new Request(`http://localhost/api/v2/goals/operate?view=paused&createdAt=${encodeURIComponent(STAMP)}&id=${GOAL}`));
    expect(response.status).toBe(200);
    expect(readSavedMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      pageSize: 10,
      savedForLaterOnly: true,
      cursor: { createdAt: STAMP, id: GOAL },
    });
    const body = await response.json();
    expect(body.goals[0].goalWinCount).toBeNull();
    expect(body.goals[0].objectivePosture).toBe("declined");
    expect(body.nextCursor.createdAt).toBe(STAMP);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("rejects a bad cursor and does not read", async () => {
    const response = await GET(new Request("http://localhost/api/v2/goals/operate?view=paused&createdAt=yesterday&id=nope"));
    expect(response.status).toBe(400);
    expect(readSavedMock).not.toHaveBeenCalled();
  });

  it("returns 403 for an unentitled member", async () => {
    currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: { summittSubscribed: false } });
    const response = await GET(new Request("http://localhost/api/v2/goals/operate?view=active"));
    expect(response.status).toBe(403);
    expect(readActiveMock).not.toHaveBeenCalled();
  });
});
