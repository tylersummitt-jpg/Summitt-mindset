import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

describe("retired collection routes", () => {
  it("does not mint pulse tokens or write feedback from the day 4–5 cron", () => {
    const src = source("src/app/api/cron/day4-5-sms-pulse/route.ts");
    expect(src).toContain("day4_5_sms_pulse_retired");
    expect(src).not.toContain("createPulseToken");
    expect(src).not.toContain("feedback_events");
    expect(src).not.toContain("listClerkUsers");
  });

  it("does not persist pulse, rescue, or winback submissions", () => {
    for (const path of [
      "src/app/api/sms/pulse-reply/route.ts",
      "src/app/api/rescue/route.ts",
      "src/app/api/winback/route.ts",
    ]) {
      const src = source(path);
      expect(src).toContain('reason: "retired"');
      expect(src).not.toContain("feedback_events");
      expect(src).not.toContain("updateClerkPublicMetadata");
      expect(src).not.toContain("verifyPulseToken");
      expect(src).not.toContain("verifyRescueToken");
      expect(src).not.toContain("verifyWinbackToken");
    }
  });

  it("keeps the no-send crons and fences their marker writes", () => {
    const rescue = source("src/app/api/cron/inactivity-rescue/route.ts");
    const winback = source("src/app/api/cron/post-churn-winback/route.ts");
    expect(rescue).toContain('INACTIVITY_RESCUE_SMS_ENABLED !== "true"');
    expect(rescue).toContain("record_legacy_no_send_marker");
    expect(rescue).not.toMatch(/\bsendSMS\s*\(/);
    expect(winback).toContain("record_legacy_no_send_marker");
    expect(winback).not.toMatch(/\bsendSMS\s*\(/);
    expect(winback).not.toContain("createWinbackToken");
  });
});
