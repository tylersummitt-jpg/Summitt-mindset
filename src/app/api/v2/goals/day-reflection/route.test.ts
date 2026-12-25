import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { authMock, currentUserMock, entitlementMock, readActiveGoalsMock, readNotesMock, createMock, editMock, removeMock } =
  vi.hoisted(() => ({
    authMock: vi.fn(),
    currentUserMock: vi.fn(),
    entitlementMock: vi.fn(),
    readActiveGoalsMock: vi.fn(),
    readNotesMock: vi.fn(),
    createMock: vi.fn(),
    editMock: vi.fn(),
    removeMock: vi.fn(),
  }));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  currentUser: currentUserMock,
}));
vi.mock("@/lib/member-entitlement-gate", () => ({
  readSessionMembershipEntitlement: entitlementMock,
}));
vi.mock("@/lib/v2-goal-operations", () => ({
  readActiveGoals: readActiveGoalsMock,
}));
vi.mock("@/lib/v2-goal-day-reflection", async () => {
  const actual = await vi.importActual<typeof import("@/lib/v2-goal-day-reflection")>(
    "@/lib/v2-goal-day-reflection"
  );
  return {
    ...actual,
    readGoalDayReflections: readNotesMock,
    createGoalDayReflection: createMock,
    editGoalDayReflection: editMock,
    removeGoalDayReflection: removeMock,
  };
});

import { GET, POST } from "./route";

const GOAL = "11111111-1111-4111-8111-111111111111";
const NOTE = {
  id: "22222222-2222-4222-8222-222222222222",
  commitmentId: GOAL,
  localDate: "2026-12-14",
  body: "Onboarding problems consumed the afternoon.",
  revision: 1,
  actionStatement: "Distribute the offer",
  cadenceKind: "daily",
  goalUpdatedAt: "2026-12-14T17:00:00.123456Z",
  createdAt: "2026-12-14T17:00:00.123456Z",
  updatedAt: "2026-12-14T17:00:00.123456Z",
  actionCurrent: true,
};

describe("day reflection API", () => {
  beforeEach(() => {
    authMock.mockReset();
    currentUserMock.mockReset();
    entitlementMock.mockReset();
    readActiveGoalsMock.mockReset();
    readNotesMock.mockReset();
    createMock.mockReset();
    editMock.mockReset();
    removeMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_1" });
    currentUserMock.mockResolvedValue({ publicMetadata: { timezone: "America/New_York" } });
    entitlementMock.mockResolvedValue({ status: "entitled" });
    readActiveGoalsMock.mockResolvedValue({
      ok: true,
      goals: [{ id: GOAL, behaviorStatement: "Distribute the offer", cadenceKind: "daily" }],
    });
  });

  it("batch-reads Main Goal notes for the selected day", async () => {
    readNotesMock.mockResolvedValue({ ok: true, notes: [NOTE], previousNotes: [], absences: [] });
    const res = await GET(new Request("http://localhost/api/v2/goals/day-reflection?dayKey=2026-12-14"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      dayKey: "2026-12-14",
      notes: [NOTE],
      previousNotes: [],
      absences: [],
    });
    expect(readNotesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clerkUserId: "user_1",
        commitmentIds: [GOAL],
        dayKey: "2026-12-14",
      })
    );
  });

  it("rejects another member goal and unauthenticated reads", async () => {
    authMock.mockResolvedValueOnce({ userId: null });
    const signedOut = await GET(new Request("http://localhost/api/v2/goals/day-reflection?dayKey=2026-12-14"));
    expect(signedOut.status).toBe(401);

    readNotesMock.mockResolvedValue({ ok: true, notes: [], previousNotes: [], absences: [] });
    const missing = await GET(
      new Request(
        "http://localhost/api/v2/goals/day-reflection?dayKey=2026-12-14&commitmentId=33333333-3333-4333-8333-333333333333"
      )
    );
    expect(missing.status).toBe(404);
  });

  it("creates, edits, and removes through explicit intent", async () => {
    createMock.mockResolvedValue({ ok: true, result: "created", note: NOTE });
    const created = await POST(
      new Request("http://localhost/api/v2/goals/day-reflection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "create",
          commitmentId: GOAL,
          dayKey: "2026-12-14",
          body: NOTE.body,
          expectedActionStatement: "Distribute the offer",
          expectedCadenceKind: "daily",
          expectedGoalUpdatedAt: "2026-12-14T17:00:00.123456Z",
          expectedAbsenceRevision: 0,
        }),
      })
    );
    expect(created.status).toBe(200);

    editMock.mockResolvedValue({ ok: true, result: "updated", note: { ...NOTE, revision: 2 } });
    const edited = await POST(
      new Request("http://localhost/api/v2/goals/day-reflection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "edit",
          commitmentId: GOAL,
          dayKey: "2026-12-14",
          body: "Still blocked.",
          reflectionId: NOTE.id,
          expectedRevision: 1,
          expectedActionStatement: "Distribute the offer",
          expectedCadenceKind: "daily",
          expectedGoalUpdatedAt: "2026-12-14T17:00:00.123456Z",
        }),
      })
    );
    expect(edited.status).toBe(200);

    removeMock.mockResolvedValue({ ok: true, result: "removed", note: null });
    const removed = await POST(
      new Request("http://localhost/api/v2/goals/day-reflection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "remove",
          commitmentId: GOAL,
          dayKey: "2026-12-14",
          reflectionId: NOTE.id,
          expectedRevision: 2,
          expectedActionStatement: "Distribute the offer",
          expectedCadenceKind: "daily",
        }),
      })
    );
    expect(removed.status).toBe(200);
  });

  it("rejects whitespace-only note text at the API boundary", async () => {
    const res = await POST(
      new Request("http://localhost/api/v2/goals/day-reflection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "create",
          commitmentId: GOAL,
          dayKey: "2026-12-14",
          body: "   ",
          expectedActionStatement: "Distribute the offer",
          expectedCadenceKind: "daily",
          expectedGoalUpdatedAt: "2026-12-14T17:00:00.123456Z",
          expectedAbsenceRevision: 0,
        }),
      })
    );
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("reads a previous-goal note for owner-controlled removal", async () => {
    readActiveGoalsMock.mockResolvedValue({ ok: true, goals: [] });
    readNotesMock.mockResolvedValue({
      ok: true,
      notes: [],
      previousNotes: [{ ...NOTE, commitmentId: "33333333-3333-4333-8333-333333333333" }],
      absences: [],
    });
    const res = await GET(
      new Request(
        "http://localhost/api/v2/goals/day-reflection?dayKey=2026-12-14&commitmentId=33333333-3333-4333-8333-333333333333"
      )
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { previousNotes: Array<{ commitmentId: string }> };
    expect(payload.previousNotes[0]?.commitmentId).toBe("33333333-3333-4333-8333-333333333333");
  });
});
