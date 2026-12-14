import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.fn();
const storyMock = vi.fn();

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

vi.mock("@/lib/customer-voice/submit.server", () => ({
  submitMemberStory: (...args: unknown[]) => storyMock(...args),
}));

import { POST } from "./route";

describe("POST /api/customer-voice/story", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_1" });
  });

  it("tells the member when neither permission stays private", async () => {
    storyMock.mockResolvedValue({
      ok: true,
      outcome: "inserted",
      id: "fb-1",
      disposition: "private",
    });
    const response = await POST(
      jsonRequest({
        quote: "Just for Pat.",
        websitePermission: false,
        marketingPermission: false,
        idempotencyKey: "story-key-9",
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, disposition: "private" });
  });

  it("returns a permissioned disposition without approving the story", async () => {
    storyMock.mockResolvedValue({
      ok: true,
      outcome: "inserted",
      id: "tm-1",
      disposition: "permissioned",
    });
    const response = await POST(
      jsonRequest({
        quote: "I stayed with it.",
        displayName: "Jordan",
        websitePermission: true,
        marketingPermission: false,
        idempotencyKey: "story-key-8",
      })
    );
    expect(await response.json()).toMatchObject({
      ok: true,
      disposition: "permissioned",
      id: "tm-1",
    });
  });

  it("does not report success when the story write fails", async () => {
    storyMock.mockResolvedValue({ ok: false, reason: "db_write_failed", status: 500 });
    const response = await POST(
      jsonRequest({
        quote: "I stayed with it.",
        displayName: "Jordan",
        websitePermission: true,
        marketingPermission: true,
        idempotencyKey: "story-key-7",
      })
    );
    expect(response.status).toBe(500);
    expect((await response.json()).ok).toBe(false);
  });
});

function jsonRequest(body: unknown) {
  return new Request("http://localhost/api/customer-voice/story", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
