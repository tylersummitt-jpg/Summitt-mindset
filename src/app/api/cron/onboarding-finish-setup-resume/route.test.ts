import { beforeEach, describe, expect, it, vi } from "vitest";

const passMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/onboarding-finish-setup-recovery.server", () => ({
  runFinishSetupRecoveryPass: (...args: unknown[]) => passMock(...args),
}));

import { GET } from "@/app/api/cron/onboarding-finish-setup-resume/route";

describe("onboarding finish setup resume cron", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = "cron-test-secret";
    passMock.mockResolvedValue({
      ok: true,
      examined: 0,
      attempted: 0,
      succeeded: 0,
      held: 0,
      temporary: 0,
      skipped: 0,
      stoppedForProvider: false,
      stoppedForBudget: false,
    });
  });

  it("rejects an unauthorized cron request", async () => {
    const res = await GET(new Request("https://summittmindset.com/api/cron/onboarding-finish-setup-resume"));
    expect(res.status).toBe(401);
    expect(passMock).not.toHaveBeenCalled();
  });

  it("runs the isolated recovery pass when the cron secret matches", async () => {
    const res = await GET(
      new Request("https://summittmindset.com/api/cron/onboarding-finish-setup-resume", {
        headers: { "x-cron-secret": "cron-test-secret" },
      }),
    );
    expect(res.status).toBe(200);
    expect(passMock).toHaveBeenCalledTimes(1);
  });
});
