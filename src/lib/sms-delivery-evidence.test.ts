import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import twilio from "twilio";

import {
  deliveryEvidencePatch,
  deliveryRowDecision,
  formParamsToTwilioRecord,
  providerMessageSid,
  publicCallbackUrl,
} from "@/lib/sms-delivery-evidence";

const NOW = "2026-12-09T13:00:00.000Z";

describe("SMS delivery evidence", () => {
  it("keeps provider acceptance separate from handset delivery and ignores a late or duplicate callback", () => {
    expect(deliveryEvidencePatch(null, "sent", null, NOW)).toEqual({
      delivery_state: "accepted",
      delivery_updated_at: NOW,
      delivery_error_code: null,
    });
    expect(deliveryEvidencePatch("accepted", "sent", null, NOW)).toBeNull();
    expect(deliveryEvidencePatch("accepted", "delivered", null, NOW)?.delivery_state).toBe("delivered");
    expect(deliveryEvidencePatch("delivered", "sent", null, NOW)).toBeNull();
    expect(deliveryEvidencePatch("delivered", "undelivered", "30008", NOW)).toBeNull();
    expect(deliveryEvidencePatch("accepted", "failed", "30008", NOW)?.delivery_error_code).toBe("30008");
    expect(deliveryEvidencePatch(null, "mystery", null, NOW)).toBeNull();
    const patch = deliveryEvidencePatch(null, "delivered", null, NOW);
    expect(patch && Object.keys(patch).sort()).toEqual([
      "delivery_error_code",
      "delivery_state",
      "delivery_updated_at",
    ]);
  });

  it("does not put a delivery callback on the send path or into the lifecycle status", () => {
    const send = readFileSync(new URL("./twilio.ts", import.meta.url), "utf8");
    const route = readFileSync(new URL("../app/api/twilio/status/route.ts", import.meta.url), "utf8");
    expect(send).not.toContain("statusCallback");
    expect(route).not.toContain("messages.create");
    expect(route).not.toContain('status: "delivered"');
    expect(route).not.toContain('status: "sent"');
    expect(route).toContain("delivery_state");
    expect(route).toContain("x-twilio-signature");
    expect(route).toContain("validateRequest");
    expect(route).not.toContain("createHmac");
  });

  it("keeps one matching send, refuses an ambiguous match, and preserves repeated form values", () => {
    expect(deliveryRowDecision(0)).toBe("unmatched");
    expect(deliveryRowDecision(1)).toBe("apply");
    expect(deliveryRowDecision(2)).toBe("ambiguous");
    expect(providerMessageSid("SM" + "a".repeat(32))).toHaveLength(34);
    expect(providerMessageSid("not-a-sid")).toBeNull();
    const params = new URLSearchParams();
    params.append("MessageSid", "SM" + "ab".repeat(16));
    params.append("MessageSid", "SM" + "cd".repeat(16));
    const record = formParamsToTwilioRecord(params);
    expect(record.MessageSid).toEqual(["SM" + "ab".repeat(16), "SM" + "cd".repeat(16)]);
    expect(publicCallbackUrl({
      forwardedProto: "https,http",
      host: "example.com",
      pathname: "/api/twilio/status",
      search: "",
    })).toBe("https://example.com/api/twilio/status");
  });

  it("accepts the official Twilio signature and rejects a bad one", () => {
    const token = "test-auth-token";
    const url = "https://example.com/api/twilio/status";
    const params = formParamsToTwilioRecord(new URLSearchParams({
      AccountSid: "ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      MessageSid: "SM" + "ab".repeat(16),
      MessageStatus: "delivered",
    }));
    const signature = twilio.getExpectedTwilioSignature(token, url, params);
    expect(twilio.validateRequest(token, signature, url, params)).toBe(true);
    expect(twilio.validateRequest(token, "not-a-signature", url, params)).toBe(false);
    expect(twilio.validateRequest(token, signature, "http://example.com/api/twilio/status", params)).toBe(false);
    expect(twilio.validateRequest("", signature, url, params)).toBe(false);
  });
});
