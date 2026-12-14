import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const rpcMock = vi.fn();
vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

import { POST } from "./route";

describe("POST /api/exit-feedback/apple", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_apple" });
    rpcMock.mockResolvedValue({ data: { outcome: "inserted", saved: true }, error: null });
  });

  it("persists unconfirmed Apple feedback without calling it a cancellation", async () => {
    const response = await POST(
      new Request("http://localhost/api/exit-feedback/apple", {
        method: "POST",
        body: JSON.stringify({
          reasonCode: "too_expensive",
          message: "The price",
          skippedReason: false,
          skippedComment: false,
        }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: true });
    expect(rpcMock).toHaveBeenCalledWith(
      "record_private_exit_feedback",
      expect.objectContaining({
        p_clerk_user_id: "user_apple",
        p_moment: "apple_exit_unconfirmed",
        p_reason_code: "too_expensive",
        p_message: "The price",
        p_metadata: expect.objectContaining({
          confirmed_stripe_cancel: false,
          unconfirmed_exit: true,
        }),
      })
    );
  });

  it("does not report a save when deletion blocks the write", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "account_deletion", saved: false }, error: null });
    const response = await POST(
      new Request("http://localhost/api/exit-feedback/apple", {
        method: "POST",
        body: JSON.stringify({
          reasonCode: "not_using",
          message: "Done",
          skippedReason: false,
          skippedComment: false,
        }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: false });
  });

  it("does not report a save when the database write fails", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "db_down" } });
    const response = await POST(
      new Request("http://localhost/api/exit-feedback/apple", {
        method: "POST",
        body: JSON.stringify({
          reasonCode: "not_using",
          message: "Done",
          skippedReason: false,
          skippedComment: false,
        }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: false });
  });

  it("skips an empty survey without a write", async () => {
    const response = await POST(
      new Request("http://localhost/api/exit-feedback/apple", {
        method: "POST",
        body: JSON.stringify({ skippedReason: true, skippedComment: true }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: false });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
