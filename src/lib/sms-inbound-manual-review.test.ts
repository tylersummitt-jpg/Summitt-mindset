import { describe, expect, it } from "vitest";
import { presentInboundManualReviewRow } from "@/lib/sms-inbound-manual-review";

describe("inbound manual review rows", () => {
  it("shows the job, reason, age, and lane without the message body", () => {
    const row = presentInboundManualReviewRow(
      {
        message_sid: "SMreview",
        clerk_user_id: "user_1",
        attempt_count: 25,
        last_error: "exceptional_lane_retained: lane=identity_edit recovery=pause_saved",
        created_at: "2026-12-01T15:00:00.000Z",
        updated_at: "2026-12-04T15:00:00.000Z",
        raw_body: "Please change my identity and pause texts.",
        accepted_coaching_decision: {
          exceptional_stop_lane: "identity_edit",
          exceptional_pause_disposition: "failed",
          brief: { inbound: { latest: "secret" } },
        },
      },
      "requested"
    );
    expect(row).toMatchObject({
      messageSid: "SMreview",
      clerkUserId: "user_1",
      attemptCount: 25,
      lane: "identity_edit",
      pauseDisposition: "failed",
      accountDeletion: "requested",
    });
    expect(row?.reason).toContain("exceptional_lane_retained");
    expect(JSON.stringify(row)).not.toContain("Please change my identity");
    expect(JSON.stringify(row)).not.toContain("secret");
  });
});