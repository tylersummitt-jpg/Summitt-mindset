import { beforeEach, describe, expect, it, vi } from "vitest";

const adminMock = vi.hoisted(() => vi.fn());
const resumeMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/require-tyler-admin", () => ({
  requireTylerAdmin: () => adminMock(),
}));

vi.mock("@/lib/onboarding-finish-setup-resume", () => ({
  resumePendingFinishSetup: (...args: unknown[]) => resumeMock(...args),
}));

import { POST } from "@/app/api/admin/onboarding-health/resume/route";

const MEMBER = "user_admin_resume";
const OPERATION = "33333333-3333-4333-8333-333333333333";

describe("admin onboarding health resume", () => {
  beforeEach(() => {
    adminMock.mockReset();
    resumeMock.mockReset();
    adminMock.mockResolvedValue({ userId: "user_tyler" });
    resumeMock.mockResolvedValue({ status: "verified_enrolled", operationId: OPERATION });
  });

  it("rejects unauthorized admin access", async () => {
    const err = new Error("FORBIDDEN") as Error & { status: number };
    err.status = 403;
    adminMock.mockRejectedValue(err);
    const res = await POST(
      new Request("https://summittmindset.com/api/admin/onboarding-health/resume", {
        method: "POST",
        body: JSON.stringify({ clerkUserId: MEMBER, expectedOperationId: OPERATION }),
      }),
    );
    expect(res.status).toBe(403);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it("refuses new customer choices", async () => {
    const res = await POST(
      new Request("https://summittmindset.com/api/admin/onboarding-health/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clerkUserId: MEMBER,
          expectedOperationId: OPERATION,
          phoneNumber: "+15551234567",
        }),
      }),
    );
    expect(res.status).toBe(400);
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it("passes only the target member and exact operation identity", async () => {
    const res = await POST(
      new Request("https://summittmindset.com/api/admin/onboarding-health/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clerkUserId: MEMBER, expectedOperationId: OPERATION }),
      }),
    );
    expect(res.status).toBe(200);
    expect(resumeMock).toHaveBeenCalledWith(MEMBER, OPERATION);
    expect(await res.json()).toEqual({
      ok: true,
      result: { status: "verified_enrolled", operationId: OPERATION },
    });
  });
});
