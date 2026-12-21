import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const metadataMock = vi.hoisted(() => vi.fn());
const updateMetadataMock = vi.hoisted(() => vi.fn());
const syncSmsMock = vi.hoisted(() => vi.fn());
const activationMock = vi.hoisted(() => vi.fn());
const seedMock = vi.hoisted(() => vi.fn());

vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));
vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: (...args: unknown[]) => metadataMock(...args),
}));
vi.mock("@/lib/clerk-public-metadata", () => ({
  updateClerkPublicMetadata: (...args: unknown[]) => updateMetadataMock(...args),
}));
vi.mock("@/lib/sms-audience-sync", () => ({
  syncSmsAudience: (...args: unknown[]) => syncSmsMock(...args),
}));
vi.mock("@/lib/onboarding-complete-activation", () => ({
  runSobCompleteOnboardingActivation: (...args: unknown[]) => activationMock(...args),
}));
vi.mock("@/lib/onboarding-victory-milestones", () => ({
  seedOnboardingVictoryMilestones: (...args: unknown[]) => seedMock(...args),
}));

const ROUTE = join(process.cwd(), "src/app/api/onboarding/complete/route.ts");

function post() {
  return new Request("http://localhost/api/onboarding/complete", {
    method: "POST",
    body: JSON.stringify({ timezone: "America/New_York" }),
    headers: { "Content-Type": "application/json" },
  });
}

async function loadPost() {
  const { POST } = await import("./route");
  return POST;
}

describe("POST /api/onboarding/complete", () => {
  const src = readFileSync(ROUTE, "utf8");

  it("refuses the obsolete completion writer", () => {
    expect(src).toContain("This page is out of date. Refresh and check your setup.");
    expect(src).toContain("ok: false");
    expect(src).not.toContain("hasValidSmsConsent");
    expect(src).not.toContain("runSobCompleteOnboardingActivation");
    expect(src).not.toContain("healSmsAudience");
    expect(src).not.toContain("syncSmsAudience");
    expect(src).not.toContain("seedOnboardingVictoryMilestones");
  });

  it("does not inline activate commitment", () => {
    expect(src).not.toContain('.update({\n          status: "active"');
  });
});

describe("POST /api/onboarding/complete refuses without mutation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_new" });
    metadataMock.mockResolvedValue({ onboardingCompleted: false });
  });

  it("returns 409 for a signed-in old client and does not activate, patch Clerk, heal, or seed", async () => {
    const POST: (req: Request) => Promise<Response> = await loadPost();
    const res = await POST(post());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: "This page is out of date. Refresh and check your setup.",
    });
    expect(activationMock).not.toHaveBeenCalled();
    expect(updateMetadataMock).not.toHaveBeenCalled();
    expect(syncSmsMock).not.toHaveBeenCalled();
    expect(seedMock).not.toHaveBeenCalled();
  });

  it("returns 401 when there is no session", async () => {
    authMock.mockResolvedValue({ userId: null });
    const POST = await loadPost();
    const res = await POST();
    expect(res.status).toBe(401);
    expect(activationMock).not.toHaveBeenCalled();
    expect(seedMock).not.toHaveBeenCalled();
  });

  it("still refuses when Clerk already says complete", async () => {
    metadataMock.mockResolvedValue({ onboardingCompleted: true });
    const POST = await loadPost();
    const res = await POST();
    expect(res.status).toBe(409);
    expect(syncSmsMock).not.toHaveBeenCalled();
    expect(seedMock).not.toHaveBeenCalled();
  });
});
