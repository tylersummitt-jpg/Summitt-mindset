import { describe, expect, it } from "vitest";

import { defaultWeeklySchedule } from "@/lib/sms-account-schedule";
import {
  appliedSmsPreferenceFields,
  describeSmsPreferenceReceipt,
  committedPreferenceMatches,
  describeSmsPreferenceWrite,
  emptySmsPreferenceSnapshot,
} from "@/lib/sms-preference-history";

describe("SMS preference history", () => {
  it("does not record a save that leaves delivery unchanged", () => {
    const before = emptySmsPreferenceSnapshot();
    before.pause_until = "2026-06-01T11:00:00.000Z";
    const change = describeSmsPreferenceWrite(before, {
      pause_until: "2026-06-01T11:00:00.000Z",
    });
    expect(change.kind).toBe("noop");
  });

  it("separates an explicit copy of the default from a real delivery change", () => {
    const confirmed = describeSmsPreferenceWrite(emptySmsPreferenceSnapshot(), {
      weekly_schedule: defaultWeeklySchedule(),
    });
    expect(confirmed.kind).toBe("confirmed_same_delivery");
    expect(confirmed.fields).toEqual(["weekly_schedule"]);

    const custom = defaultWeeklySchedule();
    custom.monday = 18 * 60;
    const changed = describeSmsPreferenceWrite(emptySmsPreferenceSnapshot(), { weekly_schedule: custom });
    expect(changed.kind).toBe("changed");
    expect(changed.fields).toEqual(["weekly_schedule"]);
    expect(changed.values).not.toHaveProperty("message");
    expect(changed.values).not.toHaveProperty("sms_body");
  });

  it("reads only the fields the save actually sent", () => {
    const applied = appliedSmsPreferenceFields({
      clerk_user_id: "user_1",
      pause_indefinite: true,
      source_message_sid: "SM1",
    });
    expect(applied).toEqual({ pause_indefinite: true });
    const change = describeSmsPreferenceWrite(emptySmsPreferenceSnapshot(), applied);
    expect(change.kind).toBe("changed");
    expect(change.fields).toEqual(["pause_indefinite"]);
  });

  it("does not record a recovered commit or an already-applied confirmation as a new delivery change", () => {
    const saved = {
      weekly_schedule: defaultWeeklySchedule(),
      schedule_timezone: "America/New_York",
      pause_until: null,
      pause_indefinite: false,
      cadence_override: null,
      weekend_send_policy: "all",
    };
    expect(
      describeSmsPreferenceReceipt({
        recovered: true,
        outcomes: { schedule: "saved", pause: "none", timezone: "none", cadence: "none" },
        saved,
      })
    ).toBeNull();
    const confirmed = describeSmsPreferenceReceipt({
      recovered: false,
      outcomes: { schedule: "already_set", pause: "none", timezone: "none", cadence: "none" },
      saved,
    });
    expect(confirmed?.kind).toBe("confirmed_same_delivery");
    const changed = describeSmsPreferenceReceipt({
      recovered: false,
      outcomes: { schedule: "saved", pause: "none", timezone: "saved", cadence: "none" },
      saved,
    });
    expect(changed?.kind).toBe("changed");
    expect(changed?.fields).toEqual(["weekly_schedule", "schedule_timezone"]);
    expect(changed?.values).not.toHaveProperty("message_sid");
  });

  it("records a write only when the returned row still has the applied fields", () => {
    const applied = appliedSmsPreferenceFields({ pause_indefinite: true });
    const stuck = emptySmsPreferenceSnapshot();
    stuck.pause_indefinite = true;
    const overwritten = emptySmsPreferenceSnapshot();
    expect(committedPreferenceMatches(applied, stuck)).toBe(true);
    expect(committedPreferenceMatches(applied, overwritten)).toBe(false);
  });
});
