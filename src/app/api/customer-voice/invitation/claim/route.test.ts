import { beforeEach, describe, expect, it, vi } from "vitest";

const currentUserMock = vi.fn();
const ageMock = vi.fn();
const claimMock = vi.fn();

vi.mock("@clerk/nextjs/server", () => ({
  currentUser: () => currentUserMock(),
}));

vi.mock("@/lib/customer-voice/experience-age.server", () => ({
  readCustomerVoiceExperienceDay: (...args: unknown[]) => ageMock(...args),
}));

vi.mock("@/lib/customer-voice/submit.server", () => ({
  claimCustomerVoiceInvitation: (...args: unknown[]) => claimMock(...args),
}));

import { POST } from "./route";

const member = {
  id: "user_1",
  publicMetadata: { summittSubscribed: true, timezone: "America/New_York" },
};

describe("POST /api/customer-voice/invitation/claim", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUserMock.mockResolvedValue(member);
    ageMock.mockResolvedValue(17);
    claimMock.mockResolvedValue({
      ok: true,
      show: true,
      outcome: "reserved",
      id: "11111111-1111-4111-8111-111111111111",
      milestoneKey: "early_private_feedback",
      kind: "private_feedback",
    });
  });

  it("ignores a client-supplied day and uses the server age", async () => {
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      show: true,
      milestoneKey: "early_private_feedback",
    });
    expect(claimMock).toHaveBeenCalledWith({ clerkUserId: "user_1", experienceDay: 17 });
    expect(JSON.stringify(claimMock.mock.calls)).not.toContain("currentDay");
  });

  it("shows nothing on day 3 and does not claim", async () => {
    ageMock.mockResolvedValue(3);
    const response = await POST();
    expect(await response.json()).toMatchObject({ show: false, outcome: "ineligible" });
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("shows nothing when experience age is unknown", async () => {
    ageMock.mockResolvedValue(null);
    const response = await POST();
    expect(await response.json()).toMatchObject({ show: false, outcome: "experience_age_unknown" });
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("does not claim for a member who is not entitled", async () => {
    currentUserMock.mockResolvedValue({ id: "user_1", publicMetadata: {} });
    const response = await POST();
    expect(await response.json()).toMatchObject({ show: false, outcome: "ineligible" });
    expect(ageMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("keeps the response successful when the invitation system fails", async () => {
    claimMock.mockRejectedValue(new Error("down"));
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ show: false, outcome: "unavailable" });
  });
});
