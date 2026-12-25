import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/widget-refresh-worker", () => ({
  WIDGET_WORKER_MAX_DURATION_SECONDS: 60,
  runWidgetRefreshWorker: vi.fn(async () => ({
    ok: true,
    status: "no_work",
    detectorPages: 0,
    deletionRemoved: 0,
    claimed: 0,
    submitted: 0,
    accepted: 0,
    releasedUnused: 0,
    outcomesRecorded: 0,
    deadlineReached: false,
  })),
}));

import { GET } from "@/app/api/cron/widget-refresh/route";
import { runWidgetRefreshWorker } from "@/lib/widget-refresh-worker";

describe("widget refresh cron route", () => {
  it("rejects an unauthorized cron request before any worker work", async () => {
    process.env.CRON_SECRET = "cron-test-secret";
    const res = await GET(new Request("https://summittmindset.com/api/cron/widget-refresh"));
    expect(res.status).toBe(401);
    expect(runWidgetRefreshWorker).not.toHaveBeenCalled();
  });

  it("runs the isolated worker when the cron secret matches", async () => {
    process.env.CRON_SECRET = "cron-test-secret";
    const res = await GET(
      new Request("https://summittmindset.com/api/cron/widget-refresh", {
        headers: { "x-cron-secret": "cron-test-secret" },
      })
    );
    expect(res.status).toBe(200);
    expect(runWidgetRefreshWorker).toHaveBeenCalledTimes(1);
  });
});
