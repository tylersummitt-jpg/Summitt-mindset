import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROUTE = path.join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts");

describe("sms-inbound-coach — backup safety guard wire", () => {
  const src = fs.readFileSync(ROUTE, "utf8");

  it("imports and defines processInboundSmsSafetyShortCircuit", () => {
    expect(src).toContain('from "@/lib/sms-inbound-safety"');
    expect(src).toContain("async function processInboundSmsSafetyShortCircuit");
  });

  it("runs safety guard after tapback and before processV2NormalInboundOutcome", () => {
    const handlerStart = src.indexOf("async function handleV2SmsInboundCoachJob");
    const tapbackIdx = src.indexOf("isAppleMessengerTapbackLine", handlerStart);
    const safetyIdx = src.indexOf("processInboundSmsSafetyShortCircuit", tapbackIdx);
    const normalIdx = src.indexOf("processV2NormalInboundOutcome", safetyIdx);
    expect(handlerStart).toBeGreaterThanOrEqual(0);
    expect(tapbackIdx).toBeGreaterThan(handlerStart);
    expect(safetyIdx).toBeGreaterThan(tapbackIdx);
    expect(normalIdx).toBeGreaterThan(safetyIdx);
  });

  it("cancels unsafe jobs and checks outbound before send", () => {
    const fnStart = src.indexOf("async function processInboundSmsSafetyShortCircuit");
    const fnEnd = src.indexOf("\nasync function ", fnStart + 1);
    const fnSlice = src.slice(fnStart, fnEnd);
    expect(fnSlice).toContain('status: "cancelled"');
    expect(fnSlice).toContain("inbound_safety_cron_short_circuit");
    expect(fnSlice).toContain("!job.sent_at");
    expect(fnSlice).toContain("!job.outbound_message_sid");
    expect(fnSlice.indexOf("!job.sent_at")).toBeLessThan(fnSlice.indexOf("sendSMSChunked"));
  });

  it("requires the current membership projection before an ordinary coaching send", () => {
    const sendStart = src.indexOf("export async function commitAndSendInboundCoachReply");
    const membership = src.indexOf("readClerkMembershipProjection", sendStart);
    const twilio = src.indexOf("await sendSMSChunked", sendStart);
    expect(membership).toBeGreaterThan(sendStart);
    expect(twilio).toBeGreaterThan(membership);
  });
});
