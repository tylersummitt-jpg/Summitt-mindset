import { beforeEach, describe, expect, it, vi } from "vitest";

const adminMock = vi.fn();
const fromMock = vi.fn();

vi.mock("@/lib/auth/require-tyler-admin", () => ({
  requireTylerAdmin: () => adminMock(),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: (...args: unknown[]) => fromMock(...args) },
}));

import { POST as approve } from "./approve/route";
import { POST as unapprove } from "./unapprove/route";

describe("testimonial approval results", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminMock.mockResolvedValue(undefined);
  });

  it("does not report success when the testimonial id matches nothing", async () => {
    fromMock.mockReturnValue({
      select: () => ({
        eq: () => ({
          limit: async () => ({ data: [], error: null }),
        }),
      }),
    });
    const response = await approve(jsonRequest({ id: "missing" }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, reason: "not_found" });
  });

  it("reports an already approved row only after reading it", async () => {
    fromMock.mockReturnValue({
      select: () => ({
        eq: () => ({
          limit: async () => ({
            data: [
              {
                id: "row-1",
                approved: true,
                website_permission: true,
                marketing_permission: false,
                consented_at: "2026-12-13T00:00:00.000Z",
                consent_version: "customer_voice_story_v1",
                withdrawn_at: null,
                anonymous_attribution: false,
                display_name: "Jordan",
              },
            ],
            error: null,
          }),
        }),
      }),
    });
    const response = await approve(jsonRequest({ id: "row-1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, outcome: "already_approved" });
  });

  it("does not report success when unapprove matches nothing", async () => {
    fromMock.mockReturnValue({
      select: () => ({
        eq: () => ({
          limit: async () => ({ data: [], error: null }),
        }),
      }),
    });
    const response = await unapprove(jsonRequest({ id: "missing" }));
    expect(response.status).toBe(404);
    expect((await response.json()).ok).toBe(false);
  });
});

function jsonRequest(body: unknown) {
  return new Request("http://localhost/api/admin/testimonials/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
