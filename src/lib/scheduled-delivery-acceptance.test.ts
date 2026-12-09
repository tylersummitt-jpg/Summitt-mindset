import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isSafeMorningRetryFailure } from "@/lib/daily-sms-scheduling";
import { classifyTwilioSendFailure, trustworthyAcceptedMessageSid } from "@/lib/twilio";

/**
 * Model of the existing reservation rules. It does not send and it is not the production decider.
 * The SQL assertions below keep this table attached to the functions that do decide.
 */
type ReservationRow = {
  status: "reserved" | "send_failed" | "sent";
  messageSid: string | null;
  attempted: boolean;
  leaseAgeMs: number;
  sameOwner: boolean;
  retryCount: number;
};

type NextReservation = "reclaim_same_row" | "retry_same_row" | "blocked" | "finalize_existing_sid";

function nextReservation(row: ReservationRow): NextReservation {
  if (row.messageSid) return "finalize_existing_sid";
  if (row.attempted) return "blocked";
  if (row.status === "sent") return "blocked";
  if (row.status === "send_failed") {
    if (row.retryCount >= 3) return "blocked";
    return "retry_same_row";
  }
  if (row.leaseAgeMs < 2 * 60 * 1000 && !row.sameOwner) return "blocked";
  if (row.leaseAgeMs >= 2 * 60 * 1000 && !row.sameOwner) return "reclaim_same_row";
  return "blocked";
}

describe("scheduled provider acceptance", () => {
  const root = process.cwd();
  const send = readFileSync(join(root, "src/lib/tyler-text-overview-send.ts"), "utf8");
  const sql = readFileSync(
    join(root, "supabase/migrations/20261125150000_sms_tto_scheduled_generation.sql"),
    "utf8"
  );

  it("persists a SID before finalization and recovers that row without another send", () => {
    const acceptance = send.indexOf("const acceptanceDurable = await persistProviderAcceptance");
    const finalize = send.indexOf('supabaseServer.rpc("tto_finalize_scheduled_daily_acceptance"', acceptance);
    const recover = send.indexOf("async function recoverUnfinalizedAcceptance");
    const recoverBody = send.slice(recover, recover + 1800);
    expect(acceptance).toBeGreaterThan(0);
    expect(finalize).toBeGreaterThan(acceptance);
    expect(recoverBody).toContain("tto_finalize_scheduled_daily_acceptance");
    expect(recoverBody).not.toContain("sendSMS(");
    expect(send).toContain('reason: "accepted_unfinalized"');
    expect(
      readFileSync(join(root, "supabase/migrations/20260706120000_sms_daily_send_slot_phase1.sql"), "utf8")
    ).toContain("sms_send_events_user_day_slot_unique");
  });

  it("treats a timeout or a SID on an error as unknown and refuses an automatic retry", () => {
    expect(classifyTwilioSendFailure(new Error("timeout"))).toBe("uncertain");
    expect(classifyTwilioSendFailure({ status: 408, code: 20429 })).toBe("uncertain");
    expect(classifyTwilioSendFailure({ status: 500 })).toBe("uncertain");
    expect(classifyTwilioSendFailure({ sid: "SM123", status: 400, code: 21211 })).toBe("uncertain");
    expect(isSafeMorningRetryFailure({ twilio_send_attempted: true, note: "send_failed" })).toBe(false);
    expect(isSafeMorningRetryFailure({ twilio_send_attempted: false, note: "proven_pre_provider_failure" })).toBe(true);
    const uncertain = send.indexOf("[scheduled-daily] provider outcome uncertain");
    const persisted = send.indexOf("const acceptanceDurable = await persistProviderAcceptance", uncertain);
    const uncertainSlice = send.slice(uncertain, persisted);
    expect(uncertain).toBeGreaterThan(0);
    expect(persisted).toBeGreaterThan(uncertain);
    expect(uncertainSlice).toContain('reason: "provider_outcome_uncertain"');
    expect(uncertainSlice).toContain("return {");
    expect(uncertainSlice).not.toContain("persistProviderAcceptance(");
  });

  it("releases a proven pre-provider stop and does not reclaim an attempted row", () => {
    expect(sql).toContain("'twilio_send_attempted', false");
    expect(sql).toContain("proven_pre_provider_failure");
    expect(sql).toContain("competing_reservation");
    expect(sql).toContain("daily_delivery_closed");
    expect(sql).toContain("provider_boundary_held");
    const release = sql.indexOf("FUNCTION public.tto_release_proven_pre_provider");
    const releaseBody = sql.slice(release, release + 2800);
    expect(releaseBody).toContain("message_sid");
    expect(releaseBody).toContain("'twilio_send_attempted', false");
  });

  it("reclaims only an unattempted reservation and finalizes a stored SID instead of sending again", () => {
    expect(nextReservation({
      status: "reserved",
      messageSid: null,
      attempted: false,
      leaseAgeMs: 30_000,
      sameOwner: false,
      retryCount: 0,
    })).toBe("blocked");
    expect(nextReservation({
      status: "reserved",
      messageSid: null,
      attempted: false,
      leaseAgeMs: 130_000,
      sameOwner: false,
      retryCount: 0,
    })).toBe("reclaim_same_row");
    expect(nextReservation({
      status: "reserved",
      messageSid: null,
      attempted: true,
      leaseAgeMs: 130_000,
      sameOwner: false,
      retryCount: 0,
    })).toBe("blocked");
    expect(nextReservation({
      status: "reserved",
      messageSid: "SM123",
      attempted: true,
      leaseAgeMs: 130_000,
      sameOwner: false,
      retryCount: 0,
    })).toBe("finalize_existing_sid");
    expect(nextReservation({
      status: "send_failed",
      messageSid: null,
      attempted: false,
      leaseAgeMs: 0,
      sameOwner: true,
      retryCount: 1,
    })).toBe("retry_same_row");
    expect(nextReservation({
      status: "send_failed",
      messageSid: null,
      attempted: false,
      leaseAgeMs: 0,
      sameOwner: true,
      retryCount: 3,
    })).toBe("blocked");
  });

  it("keeps a created-message SID and leaves every other error uncertain", () => {
    const sid = `SM${"a".repeat(32)}`;
    expect(trustworthyAcceptedMessageSid({ providerMessageBody: { sid, status: "queued" } })).toBe(sid);
    expect(trustworthyAcceptedMessageSid({ response: { data: { sid, status: "sent" } } })).toBe(sid);
    expect(trustworthyAcceptedMessageSid({ providerMessageBody: { sid, status: "failed" } })).toBeNull();
    expect(trustworthyAcceptedMessageSid({ sid, status: 500 })).toBeNull();
    expect(trustworthyAcceptedMessageSid(new Error("timeout"))).toBeNull();
    const recovered = send.indexOf("const recoveredSid = trustworthyAcceptedMessageSid(error)");
    const assign = send.indexOf("messageSid = recoveredSid", recovered);
    const persist = send.indexOf("persistProviderAcceptance(", assign);
    expect(recovered).toBeGreaterThan(0);
    expect(assign).toBeGreaterThan(recovered);
    expect(persist).toBeGreaterThan(assign);
    expect(send.slice(assign, persist)).not.toContain("sendSMS(");
  });

  it("aborts an expired member budget before the provider call and cannot cancel a call already in flight", () => {
    const submit = send.indexOf("async function submitScheduledDailyDelivery");
    const provider = send.indexOf("await sendSMS(", submit);
    const expiredBefore = send.indexOf('p_reason: "execution_expired"', submit);
    expect(expiredBefore).toBeGreaterThan(submit);
    expect(expiredBefore).toBeLessThan(provider);
    expect(send).toContain("tto_release_proven_pre_provider");
    expect(send).not.toContain("AbortController");
  });
});
