import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROUTE = path.join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts");
const HELPER = path.join(process.cwd(), "src/lib/notify-manual-pat-answer.ts");
const WRITER = path.join(process.cwd(), "src/lib/inbound-sol-writer.ts");
const TURN = path.join(process.cwd(), "src/lib/inbound-sol-relationship-turn.ts");
const INTERPRETER = path.join(process.cwd(), "src/lib/inbound-sol-brief-interpreter.ts");
const TWILIO_INBOUND = path.join(process.cwd(), "src/app/api/twilio/inbound/route.ts");

function solMainBlock(src: string): string {
  const start = src.indexOf("if (\n      isInboundSolMainCoachingBranch");
  const sent = src.indexOf("inbound_sol_main_sent", start);
  expect(start).toBeGreaterThan(0);
  expect(sent).toBeGreaterThan(start);
  return src.slice(start, sent + "inbound_sol_main_sent".length);
}

function solNoSendBlock(src: string): string {
  const block = solMainBlock(src);
  const noSend = block.indexOf("if (!solTurn.shouldSend || !solTurn.body?.trim())");
  const sendPath = block.indexOf("const inboundReplyBody", noSend);
  expect(noSend).toBeGreaterThan(0);
  expect(sendPath).toBeGreaterThan(noSend);
  return block.slice(noSend, sendPath);
}

function genericCancelledStart(src: string): number {
  const tag = src.indexOf('tag: "inbound_sol_main_no_send"');
  expect(tag).toBeGreaterThan(0);
  const cancelled = src.lastIndexOf('status: "cancelled"', tag);
  expect(cancelled).toBeGreaterThan(0);
  return cancelled;
}

function manualParkBlock(src: string): string {
  const noSend = solNoSendBlock(src);
  const start = noSend.indexOf('solTurn.noSendReason === "manual_pat_answer_needed"');
  const fallbackIdx = noSend.indexOf("tryBuildAuthorizedGoalChangeWriterFailureFallback", start);
  const genericIdx = genericCancelledStart(noSend);
  expect(start).toBeGreaterThan(0);
  expect(fallbackIdx).toBeGreaterThan(start);
  expect(genericIdx).toBeGreaterThan(fallbackIdx);
  return noSend.slice(start, fallbackIdx);
}

describe("commit 3 — manual Pat answer email notify wire", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  const helper = fs.readFileSync(HELPER, "utf8");
  const turn = fs.readFileSync(TURN, "utf8");
  const writer = fs.readFileSync(WRITER, "utf8");
  const interpreter = fs.readFileSync(INTERPRETER, "utf8");
  const twilioInbound = fs.readFileSync(TWILIO_INBOUND, "utf8");

  it("1: parks the job before attempting email", () => {
    const manual = manualParkBlock(src);
    expect(manual).toContain("parkInboundForManualPatAnswer");
    expect(src).toContain("v2_park_inbound_for_manual_pat_answer");
    const helperStart = src.indexOf("async function parkInboundForManualPatAnswer");
    const helper = src.slice(helperStart, src.indexOf("function finalVoiceSkipLastError"));
    const parkIdx = helper.indexOf("v2_park_inbound_for_manual_pat_answer");
    const notifyIdx = helper.indexOf("await notifyManualPatAnswerNeeded(");
    expect(parkIdx).toBeGreaterThan(0);
    expect(notifyIdx).toBeGreaterThan(parkIdx);
  });

  it("2: successful email is attempted only after confirmed awaiting status", () => {
    const manual = manualParkBlock(src);
    expect(src).toContain('from "@/lib/notify-manual-pat-answer"');
    expect(manual).toContain("parkInboundForManualPatAnswer");
    expect(manual).toContain("preferredName");
    expect(manual).toContain("question: userMessage || job.raw_body || \"\"");
    const helperStart = src.indexOf("async function parkInboundForManualPatAnswer");
    const helper = src.slice(helperStart, src.indexOf("function finalVoiceSkipLastError"));
    expect(helper).toContain("await notifyManualPatAnswerNeeded(");
    expect(helper).toContain("messageSid: args.job.message_sid");
    expect(manual).not.toContain('status: "cancelled"');
    expect(helper).toContain("already_parked");
    expect(helper.indexOf("v2_park_inbound_for_manual_pat_answer")).toBeLessThan(
      helper.indexOf("await notifyManualPatAnswerNeeded(")
    );
    expect(helper).toContain("manual_pat_park_unconfirmed");
  });

  it("3: email failure is fail-soft and cannot change job status", () => {
    const helperStart = src.indexOf("async function parkInboundForManualPatAnswer");
    const helper = src.slice(helperStart, src.indexOf("function finalVoiceSkipLastError"));
    expect(helper).toContain("} catch (notifyErr)");
    expect(helper).toContain("manual_pat_answer_notification_failed");
    const catchStart = helper.indexOf("} catch (notifyErr)");
    expect(catchStart).toBeGreaterThan(0);
    const catchBlock = helper.slice(catchStart, catchStart + 320);
    expect(catchBlock).toContain("manual_pat_answer_notification_failed");
    expect(catchBlock).not.toContain("markJobFinal");
    expect(catchBlock).not.toContain('status: "failed"');
    expect(catchBlock).not.toContain('status: "cancelled"');
    expect(helper).toContain("} catch (notifyErr)");
    expect(fs.readFileSync(HELPER, "utf8")).toContain("never throws");
  });

  it("4: email is not attempted if DB park is not confirmed", () => {
    const helperStart = src.indexOf("async function parkInboundForManualPatAnswer");
    const helper = src.slice(helperStart, src.indexOf("function finalVoiceSkipLastError"));
    expect(helper).toContain("manual_pat_park_unconfirmed");
    const unconfirmed = helper.indexOf("if (!committed)");
    const notifyIdx = helper.indexOf("await notifyManualPatAnswerNeeded(");
    expect(unconfirmed).toBeGreaterThan(0);
    expect(notifyIdx).toBeGreaterThan(unconfirmed);
    expect(helper.slice(unconfirmed, notifyIdx)).toContain("return false");
  });

  it("5: re-entry of awaiting_manual_pat_answer does not email again", () => {
    const processStart = src.indexOf("export async function processJob(claimedJob: JobRow)");
    const processEnd = src.indexOf("export async function GET(req: Request)");
    const processFn = src.slice(processStart, processEnd);
    const idempotent = processFn.indexOf(
      'if (job.status === "awaiting_manual_pat_answer")'
    );
    expect(idempotent).toBeGreaterThan(0);
    const early = processFn.slice(idempotent, processFn.indexOf("return;", idempotent) + 8);
    expect(early).toContain("inbound_sol_awaiting_manual_pat_answer_idempotent");
    expect(early).not.toContain("notifyManualPatAnswerNeeded");
    expect(processFn).not.toContain("notifyManualPatAnswerNeeded");
  });

  it("6: generic cancelled no-send does not email", () => {
    const noSend = solNoSendBlock(src);
    const generic = noSend.slice(genericCancelledStart(noSend));
    const genericMark = generic.slice(
      0,
      generic.indexOf("insertInboundTurnTelemetryBestEffort")
    );
    expect(genericMark).toContain('status: "cancelled"');
    expect(genericMark).toContain("inbound_sol_main_no_send");
    expect(genericMark).not.toContain("notifyManualPatAnswerNeeded");
  });

  it("7: normal grounded Pat send does not email", () => {
    const block = solMainBlock(src);
    const sendPath = block.slice(block.indexOf("const inboundReplyBody"));
    expect(sendPath).toContain("persistOwnedReplyReady");
    expect(sendPath).toContain("commitAndSendInboundCoachReply");
    expect(sendPath).not.toContain("notifyManualPatAnswerNeeded");
  });

  it("8: manual path still does not send Twilio", () => {
    const manual = manualParkBlock(src);
    expect(manual).not.toContain("commitAndSendInboundCoachReply");
    expect(manual).not.toContain("sendSMSChunked");
    expect(src).toContain("v2_park_inbound_for_manual_pat_answer");
  });

  it("9: no new OpenAI/model calls", () => {
    expect(src.split("await runInboundSolRelationshipTurn({").length - 1).toBe(3);
    expect(turn.split("writeInboundSolBody({").length - 1).toBe(1);
    expect(turn.split("runInboundSolBriefInterpreter({").length - 1).toBe(1);
    expect(writer.split("chat.completions.create").length - 1).toBe(1);
    expect(interpreter.split("chat.completions.create").length - 1).toBe(1);
    expect(helper).not.toContain("openai");
    expect(helper).not.toContain("chat.completions");
  });

  it("10: no admin / M/E/W / answer-UI behavior yet", () => {
    const manual = manualParkBlock(src);
    expect(manual).not.toMatch(/\bmorning\b/i);
    expect(manual).not.toMatch(/\bevening\b/i);
    expect(manual).not.toMatch(/\bweekly\b/i);
    expect(manual).not.toContain("/admin/");
    expect(helper).not.toContain("/admin/");
    expect(helper).not.toContain("tyler-text-overview");
    expect(helper).not.toContain("sendSMS");
    expect(src).not.toContain('from "resend"');
    const safetyFn = src.slice(
      src.indexOf("async function processInboundSmsSafetyShortCircuit"),
      src.indexOf("async function handleV2SmsInboundCoachJob")
    );
    expect(safetyFn).not.toContain("notifyManualPatAnswerNeeded");
    expect(twilioInbound).toContain("isStopCommand(body)");
  });

  it("claim list and retry statuses are unchanged", () => {
    const get = src.slice(src.indexOf("export async function GET(req: Request)"));
    expect(get).toContain('.in("status", ["pending", "failed", "reply_ready"])');
    expect(get.match(/\.in\("status", \["pending", "failed", "reply_ready"\]\)/g)?.length).toBe(
      1
    );
    expect(src).toContain("const MAX_ATTEMPTS = 25");
  });
});
