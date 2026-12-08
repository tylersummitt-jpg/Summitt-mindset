import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const constructed = vi.hoisted(() => ({ n: 0 }));
const authMock = vi.hoisted(() => vi.fn());
const currentUserMock = vi.hoisted(() => vi.fn());

vi.mock("openai", () => ({
  default: class OpenAI {
    constructor() {
      constructed.n += 1;
    }
  },
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
  currentUser: () => currentUserMock(),
}));

import { POST } from "./route";

function request(body: unknown = {}) {
  return new Request("http://localhost/api/ask-pat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as Parameters<typeof POST>[0];
}

describe("Ask Pat membership", () => {
  beforeEach(() => {
    constructed.n = 0;
    authMock.mockReset();
    currentUserMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_1" });
  });

  it("returns 401 and does not call the model when signed out", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await POST(request({ question: "What should I do?" }));
    expect(response.status).toBe(401);
    expect(constructed.n).toBe(0);
  });

  it("returns 403 and does not call the model when unentitled", async () => {
    currentUserMock.mockResolvedValue({
      id: "user_1",
      publicMetadata: { summittSubscribed: false, summittPlan: "paused" },
    });
    const response = await POST(request({ question: "What should I do?" }));
    expect(response.status).toBe(403);
    expect(constructed.n).toBe(0);
  });

  it("returns 503 and does not call the model when membership cannot be confirmed", async () => {
    currentUserMock.mockRejectedValue(new Error("clerk_down"));
    const response = await POST(request({ question: "What should I do?" }));
    expect(response.status).toBe(503);
    expect(constructed.n).toBe(0);
  });

  it("lets supported entitled metadata reach validation without a model call", async () => {
    for (const publicMetadata of [
      { summittSubscribed: true },
      { summittSubscribed: "true" },
      { summittSubscribed: false, summittPlan: "monthly" },
      { summittPlan: "annual" },
    ]) {
      currentUserMock.mockResolvedValueOnce({ id: "user_1", publicMetadata });
      const response = await POST(request({}));
      expect(response.status).toBe(400);
    }
    expect(constructed.n).toBe(0);
  });
});
