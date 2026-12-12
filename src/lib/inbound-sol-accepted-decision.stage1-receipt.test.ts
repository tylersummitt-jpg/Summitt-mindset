import { describe, expect, it } from "vitest";

import {
  carryTextScheduleResult,
  keepStoredOverlayReceipt,
  type AcceptedCoachingDecision,
  type TextScheduleExecutionReceipt,
} from "@/lib/inbound-sol-accepted-decision";

const historical: AcceptedCoachingDecision = {
  version: "inbound_sol_decision_v1",
  goal_change: null,
  goal_request_id: "req-historical",
  brief: null,
  accomplishment_ids: ["win-1"],
  consequences_applied: ["win-1"],
  revision: 2,
  outbound_reply: {
    body: "Good work.",
    question_goal_id: null,
    photo_requested: false,
    candidate_photo_win_id: null,
  },
};

const receipt: TextScheduleExecutionReceipt = {
  version: "text_schedule_result_v1",
  message_sid: "SMoriginal",
  anchored_at: "2026-12-04T15:05:00.000Z",
  outcomes: { schedule: "saved", pause: "none", timezone: "none", cadence: "none" },
  saved: {
    weekly_schedule: { monday: 540, tuesday: 540, wednesday: 540, thursday: 540, friday: 540, saturday: null, sunday: null },
    schedule_timezone: "America/Chicago",
    pause_until: null,
    pause_indefinite: false,
    cadence_override: null,
    weekend_send_policy: null,
  },
};

describe("text schedule receipt propagation", () => {
  it("carries the database revision and receipt and keeps the coaching decision", () => {
    const next = carryTextScheduleResult(historical, { revision: 4, text_schedule_result: receipt });
    expect(next.revision).toBe(4);
    expect(next.text_schedule_result).toEqual(receipt);
    expect(next.goal_change).toBeNull();
    expect(next.goal_request_id).toBe("req-historical");
    expect(next.brief).toBeNull();
    expect(next.accomplishment_ids).toEqual(["win-1"]);
    expect(next.consequences_applied).toEqual(["win-1"]);
    expect(next.outbound_reply?.body).toBe("Good work.");
  });

  it("replaces a different in-memory receipt with the authoritative one", () => {
    const fabricated = {
      ...receipt,
      message_sid: "SMfabricated",
      outcomes: { ...receipt.outcomes, schedule: "saved" as const },
    };
    const next = carryTextScheduleResult(
      { ...historical, text_schedule_result: fabricated },
      { revision: 5, text_schedule_result: receipt }
    );
    expect(next.text_schedule_result?.message_sid).toBe("SMoriginal");
    expect(next.revision).toBe(5);
  });

  it("does not let an ordinary save introduce a receipt the database did not generate", () => {
    const next = carryTextScheduleResult(
      { ...historical, text_schedule_result: receipt },
      null
    );
    expect(next.text_schedule_result).toBeUndefined();
    expect(next.accomplishment_ids).toEqual(["win-1"]);
    expect(next.outbound_reply?.body).toBe("Good work.");
  });

  it("keeps the stored withdrawal receipt and drops a caller-supplied one", () => {
    const storedReceipt = {
      withdraw: {
        commitment_id: "goal-1",
        text: "Read four pages.",
        message_sid: "SMoriginal",
      },
    };
    const next = keepStoredOverlayReceipt(
      {
        ...historical,
        overlay_execution: {
          withdraw: {
            commitment_id: "goal-1",
            text: "Read four pages.",
            message_sid: "SMforged",
          },
        },
      },
      { ...historical, overlay_execution: storedReceipt }
    );
    expect(next.overlay_execution).toEqual(storedReceipt);
    expect(next.goal_request_id).toBe("req-historical");
  });

  it("does not let an ordinary save introduce a withdrawal receipt", () => {
    const next = keepStoredOverlayReceipt(
      {
        ...historical,
        overlay_execution: {
          withdraw: {
            commitment_id: "goal-1",
            text: "Read four pages.",
            message_sid: "SMforged",
          },
        },
      },
      historical
    );
    expect(next.overlay_execution).toBeUndefined();
    expect(next.accomplishment_ids).toEqual(["win-1"]);
  });

  it("leaves a historical decision without a receipt unchanged", () => {
    const next = carryTextScheduleResult(historical, null);
    expect(next.text_schedule_result).toBeUndefined();
    expect(next.revision).toBe(2);
    expect(next.goal_request_id).toBe("req-historical");
  });
});
