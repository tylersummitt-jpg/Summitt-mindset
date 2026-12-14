import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.fn();
const submitMock = vi.fn();
const pauseMock = vi.fn();

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

vi.mock("@/lib/customer-voice/submit.server", () => ({
  submitPrivateFeedback: (...args: unknown[]) => submitMock(...args),
}));

vi.mock("@/lib/feedback-state", () => ({
  pauseFeedbackAfterText: (...args: unknown[]) => pauseMock(...args),
}));

import { POST } from "./route";

describe("POST /api/feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_1" });
    submitMock.mockResolvedValue({
      ok: true,
      outcome: "inserted",
      id: "row-1",
      disposition: "private",
    });
    pauseMock.mockResolvedValue(undefined);
  });

  it("uses the Clerk user and never reports success after a failed write", async () => {
    submitMock.mockResolvedValue({ ok: false, reason: "db_write_failed", status: 500 });
    const response = await POST(jsonRequest({ ...askPat() }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, reason: "db_write_failed" });
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({ clerkUserId: "user_1" })
    );
  });

  it("returns conflict when the same key carries a different payload", async () => {
    submitMock.mockResolvedValue({ ok: false, reason: "idempotency_conflict", status: 409 });
    const response = await POST(
      jsonRequest({ ...askPat(), idempotencyKey: "same-key-1" })
    );
    expect(response.status).toBe(409);
    expect((await response.json()).ok).toBe(false);
  });

  it("returns the original success when the write replays", async () => {
    submitMock.mockResolvedValue({
      ok: true,
      outcome: "replayed",
      id: "row-1",
      disposition: "private",
    });
    const response = await POST(jsonRequest({ ...askPat(), idempotencyKey: "same-key-1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, outcome: "replayed", disposition: "private" });
  });

  it("does not create a testimonial from a legacy seed", async () => {
    const response = await POST(
      jsonRequest({ ...askPat(), type: "testimonial_seed", message: "Quote", sharePermission: true })
    );
    expect(response.status).toBe(400);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("still accepts Ask Pat without a key", async () => {
    const response = await POST(jsonRequest(askPat()));
    expect(response.status).toBe(200);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it("requires a signed-in member", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await POST(jsonRequest(askPat()));
    expect(response.status).toBe(401);
    expect(submitMock).not.toHaveBeenCalled();
  });
});

function askPat() {
  return {
    source: "app",
    moment: "ask_pat_helpfulness",
    type: "friction",
    dayNumber: null,
    rating: 1,
    message: null,
    sharePermission: false,
  };
}

function jsonRequest(body: unknown) {
  return new Request("http://localhost/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
