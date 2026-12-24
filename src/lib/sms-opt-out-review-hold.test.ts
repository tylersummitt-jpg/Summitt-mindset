import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundCoachSmsEligibilityResult } from "@/lib/account-deletion/inbound-coach-send-eligibility";

import { buildInboundSolBriefExactContractPromptAppendix } from "@/lib/inbound-sol-brief-json-schema";
import { parseInboundSolBriefExtras } from "@/lib/inbound-sol-coaching-brief";
import { INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT } from "@/lib/inbound-sol-brief-interpreter";
import { INBOUND_SOL_WRITER_SYSTEM_PROMPT } from "@/lib/inbound-sol-writer";
import {
  detectSmsRelationshipExitIntent,
  goalChangeCommitsBeforeInboundSolBrief,
  isRelationshipExitLaneActive,
  ordinaryInboundTextingBoundary,
} from "@/lib/sms-relationship-exit-intent";
import { SMS_OPT_OUT_REVIEW_ACK_BODY } from "@/lib/sms-opt-out-review-hold";

const REPO = process.cwd();

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), "utf8");
}

function extras(overrides: Record<string, unknown> = {}) {
  return {
    answer_priority: "normal",
    coaching_after_answer: "no",
    user_is_correcting_coach: false,
    accomplishments: [],
    ...overrides,
  };
}

const YES_EXAMPLES = [
  "I need to stop getting these messages.",
  "Please stop texting me.",
  "I don't want these messages anymore.",
  "Stop all messages.",
  "Unsubscribe me.",
];

const NO_EXAMPLES = [
  "Stop asking me about workouts.",
  "Pause texts until Monday.",
  "Pause my daily texts.",
  "Don't send me these coaching texts anymore.",
  "These texts are too much. Pause them until Monday.",
  "These texts are too much.",
  "Leave me alone.",
  "I need to stop eating junk food.",
  "Don't stop encouraging me.",
];

describe("likely_all_proactive_sms_stop contract", () => {
  const appendix = buildInboundSolBriefExactContractPromptAppendix();

  it("asks Sol the narrow question and lists the yes and no examples", () => {
    expect(appendix).toContain("likely_all_proactive_sms_stop: yes | no");
    expect(INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT).toContain("likely_all_proactive_sms_stop");
    expect(INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT).toContain(
      "If the request may withdraw SMS consent and it is unclear whether they mean scheduled texts or all SMS, yes."
    );
    expect(INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT).toContain(
      "A clear break from scheduled coaching texts is no, and text_schedule pause carries the indefinite or dated pause."
    );
    expect(INBOUND_SOL_INTERPRETER_SYSTEM_PROMPT).not.toContain("When unsure, no");
    expect(appendix).toContain("Ordinary travel is not a time-zone change.");
    expect(appendix).toContain("text_schedule_now.local_date");
    expect(appendix).toContain("occurrence_local_date");
    expect(appendix).toContain("measured from message_for.local_date");
    for (const sentence of YES_EXAMPLES) {
      expect(appendix).toContain(sentence);
    }
    for (const sentence of NO_EXAMPLES) {
      expect(appendix).toContain(sentence);
    }
  });

  it("parser accepts only exact yes; missing and anything else are no", () => {
    expect(parseInboundSolBriefExtras(extras({ likely_all_proactive_sms_stop: "yes" }))
      ?.likely_all_proactive_sms_stop).toBe("yes");
    expect(parseInboundSolBriefExtras(extras({ likely_all_proactive_sms_stop: "no" }))
      ?.likely_all_proactive_sms_stop).toBe("no");
    expect(parseInboundSolBriefExtras(extras())?.likely_all_proactive_sms_stop).toBe("no");
    expect(parseInboundSolBriefExtras(extras({ likely_all_proactive_sms_stop: "unclear" }))
      ?.likely_all_proactive_sms_stop).toBe("no");
  });

  it("writer must not claim texts were stopped", () => {
    expect(INBOUND_SOL_WRITER_SYSTEM_PROMPT).toContain("Never say the texts are off");
    expect(SMS_OPT_OUT_REVIEW_ACK_BODY).toBe(
      "I hear you. I’m making sure this gets handled."
    );
    expect(SMS_OPT_OUT_REVIEW_ACK_BODY.toLowerCase()).not.toContain("unsubscribed");
    expect(SMS_OPT_OUT_REVIEW_ACK_BODY.toLowerCase()).not.toContain("texts are off");
  });

  it("texting phrases stay a relationship lane and still reach Sol for the hold", () => {
    const det = detectSmsRelationshipExitIntent("Please stop texting me.");
    expect(det.category).toBe("texting_soft_opt_out");
    expect(
      isRelationshipExitLaneActive({ detection: det, deferToGoalHandoff: false })
    ).toBe(true);
    expect(
      goalChangeCommitsBeforeInboundSolBrief({
        relationshipExitLaneActive: true,
        identityEditLaneActive: false,
      })
    ).toBe(false);
    const leave = detectSmsRelationshipExitIntent("Leave me alone.");
    expect(leave.category).toBe("texting_soft_opt_out");
    expect(
      isRelationshipExitLaneActive({ detection: leave, deferToGoalHandoff: false })
    ).toBe(true);
    const workouts = detectSmsRelationshipExitIntent("Stop asking me about workouts.");
    expect(workouts.category).not.toBe("texting_soft_opt_out");
    expect(
      goalChangeCommitsBeforeInboundSolBrief({
        relationshipExitLaneActive: false,
        identityEditLaneActive: false,
      })
    ).toBe(true);
    const route = read("src/app/api/cron/sms-inbound-coach/route.ts");
    expect(route).toContain("textingSoftOptOutHoldJudgment");
    expect(route).toContain("relationshipBoundaryTurn: textingSoftOptOutHoldJudgment");
    expect(route).not.toContain("relationshipBoundaryTurn: exitActive");
    expect(route).not.toContain("exclusiveLaneOwnsTurn: exitActive || identityActive");
    expect(ordinaryInboundTextingBoundary("I want to cancel the reading goal.")).toBe(false);
    expect(ordinaryInboundTextingBoundary("I'm frustrated with this. Pause reading.")).toBe(false);
    expect(ordinaryInboundTextingBoundary("Please call me Alex.")).toBe(false);
    expect(ordinaryInboundTextingBoundary("Just for today, a ten-minute walk is enough.")).toBe(false);
    expect(ordinaryInboundTextingBoundary("Please stop texting me.")).toBe(true);
    expect(route).not.toContain("deferred_until_after_opt_out_judgment");
    expect(route).not.toContain("openGoalChangeAfterOptOutCheck");
    expect(route).not.toContain("sendFollowupSmsOptOutReviewAcknowledgment");
  });
});

describe("opt-out review hold wiring", () => {
  const route = read("src/app/api/cron/sms-inbound-coach/route.ts");
  const turn = read("src/lib/inbound-sol-relationship-turn.ts");
  const helper = read("src/lib/sms-opt-out-review-hold.ts");
  const daily = read("src/app/api/cron/daily-sms/route.ts");
  const evening = read("src/lib/tyler-text-overview-evening-send.ts");
  const weeklySend = read("src/lib/tyler-text-overview-weekly-send.ts");
  const weeklyCron = read("src/app/api/cron/weekly-sms/route.ts");
  const burst = read("src/lib/sms-inbound-burst-pace.ts");
  const twilioInbound = read("src/app/api/twilio/inbound/route.ts");

  it("yes returns before wins and the coaching writer, and the turn does not open Goal Change", () => {
    const yesIdx = turn.indexOf('if (brief.inbound.likely_all_proactive_sms_stop === "yes")');
    expect(yesIdx).toBeGreaterThan(0);
    const goalIdx = turn.indexOf("await runSolGoalChangePendingOpenForInbound");
    expect(goalIdx).toBeGreaterThan(yesIdx);
    expect(turn.indexOf("await writeInboundSolBody", yesIdx)).toBeGreaterThan(yesIdx);
    expect(turn).toContain('noSend("sms_opt_out_review"');
    expect(turn).toContain('noSend("sms_opt_out_review_already_open"');
    expect(turn).toContain("relationshipBoundaryTurn");
    expect(turn).toContain("buildRelationshipExitLaneGuardrails");
  });

  it("acknowledgment does not use the reply status machine and keeps the hold", () => {
    const holdFn = helper.slice(
      helper.indexOf("export async function sendSmsOptOutReviewAcknowledgment"),
      helper.indexOf("async function noteAckFailure")
    );
    expect(holdFn).not.toContain("commitAndSendInboundCoachReply");
    expect(holdFn).not.toContain('status: "sent"');
    expect(holdFn).not.toContain('status: "failed"');
    expect(helper).not.toContain("commitAndSendInboundCoachReply");
    expect(helper).not.toContain('status: "failed"');
    expect(helper).toContain('status: AWAITING_SMS_OPT_OUT_REVIEW_STATUS');
    expect(helper).toContain("deliveryPatch.outbound_message_sid = outboundSid");
    expect(helper).toContain("sent_at: sentAt");
    const delivery = helper.indexOf("deliveryPatch.outbound_message_sid = outboundSid");
    const sentAt = helper.indexOf("sent_at: sentAt");
    expect(Math.abs(delivery - sentAt)).toBeLessThan(400);
  });

  it("repair will not rewrite a review row that has an outbound id", () => {
    const repair = route.indexOf("async function repairOutboundSidWithoutSentAt");
    const block = route.slice(repair, repair + 900);
    expect(block).toContain("INBOUND_PROVIDER_ACCEPTANCE_STATUSES");
    expect(block).not.toContain("awaiting_sms_opt_out_review");
    const statuses = read("src/lib/operator-sms-qa-view.ts");
    const list = statuses.slice(
      statuses.indexOf("export const INBOUND_PROVIDER_ACCEPTANCE_STATUSES"),
      statuses.indexOf("] as const", statuses.indexOf("export const INBOUND_PROVIDER_ACCEPTANCE_STATUSES"))
    );
    expect(list).toContain("provider_uncertain");
    expect(list).toContain("sending");
    expect(list).not.toContain("awaiting_sms_opt_out_review");
  });

  it("review status is not claimable and not in-flight", () => {
    expect(route).toContain('.in("status", ["pending", "failed", "reply_ready"])');
    expect(burst).not.toContain("awaiting_sms_opt_out_review");
    const claim = route.indexOf('.in("status", ["pending", "failed", "reply_ready"])');
    expect(route.slice(claim, claim + 80)).not.toContain("awaiting_sms_opt_out_review");
    expect(route).toContain("if (job.status === AWAITING_SMS_OPT_OUT_REVIEW_STATUS)");
  });

  it("an open review does not cancel the next inbound reply", () => {
    const solTurn = route.indexOf("const solTurn = await runInboundSolRelationshipTurn({");
    const block = route.slice(solTurn - 800, solTurn);
    expect(block).not.toContain("hasAwaitingManualPatAnswer");
    expect(block).not.toContain("hasAwaitingSmsOptOutReview");
    expect(block).not.toContain("awaiting_sms_opt_out_review");
  });

  it("first hold ack returns before commitAndSend; a second yes does not park another row", () => {
    const reason = route.indexOf('solTurn.noSendReason === "sms_opt_out_review"');
    const block = route.slice(reason, reason + 2800);
    const ackOk = block.indexOf("if (ack.ok)");
    const already = block.indexOf('ack.outcome === "already_open_other"');
    expect(ackOk).toBeGreaterThan(0);
    expect(already).toBeGreaterThan(ackOk);
    expect(block).toContain('status: "cancelled"');
    expect(block).toContain("inbound_sol_sms_opt_out_review_already_open");
    expect(block).not.toContain("sendFollowupSmsOptOutReviewAcknowledgment");
    expect(block).not.toContain("commitAndSendInboundCoachReply");
  });

  it("Morning production delivery does not use the fixed-window skip loop", () => {
    const production = daily.slice(daily.indexOf("export async function GET"));
    expect(production).toContain("deliverScheduledDailyCoaching");
    expect(production).not.toContain('path: "main"');
    expect(production).not.toContain('path: "retry"');
    expect(production).not.toContain("attemptMorningTtoTwilioSend(");
    const send = read("src/lib/tyler-text-overview-send.ts");
    const prepare = send.slice(send.indexOf("async function prepareScheduledDailyDelivery"));
    expect(prepare.indexOf("hasAwaitingSmsOptOutReview")).toBeLessThan(
      prepare.indexOf("scheduledDailyBodyAuthorization")
    );
  });

  it("Evening, Weekly send, and Weekly cron skip before Twilio, including manual Weekly", () => {
    expect(evening.indexOf("hasAwaitingSmsOptOutReview")).toBeLessThan(
      evening.indexOf("await sendSMS(")
    );
    const sends = weeklySend.slice(weeklySend.indexOf("export async function sendWeeklyTtoDraftAuthoritative"));
    expect(sends).toContain("weekly_delivery_retired");
    expect(sends).not.toContain("await sendSMS(");
    expect(sends).not.toContain("hasAwaitingSmsOptOutReview");
    expect(weeklyCron).toContain("weekly_delivery_retired");
    expect(weeklyCron).toContain("force_ignored");
    expect(weeklyCron).not.toContain("sendWeeklyTtoDraftAuthoritative");
    expect(weeklyCron).not.toContain("sendSMS");
  });

  it("a confirmed STOP cancels the inbound job before either review acknowledgment", () => {
    const processJob = route.indexOf("export async function processJob");
    const gate = route.indexOf('typeof identity.stopped_at === "string"', processJob);
    const handler = route.indexOf("handleV2SmsInboundCoachJob(", processJob);
    expect(processJob).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(processJob);
    expect(handler).toBeGreaterThan(gate);
    expect(route).toContain('lastError: "sms_disabled"');
    const firstAck = route.indexOf("await sendSmsOptOutReviewAcknowledgment(");
    const secondAck = route.indexOf("await sendSmsOptOutReviewAcknowledgment(", firstAck + 1);
    expect(secondAck).toBeGreaterThan(firstAck);
    const helper = read("src/lib/sms-opt-out-review-hold.ts");
    expect(helper).toContain('body: SMS_OPT_OUT_REVIEW_ACK_BODY');
    expect(helper).not.toContain("commitAndSendInboundCoachReply");
    expect(helper).not.toContain("writeMorningTtoBody");
    expect(helper).not.toContain('status: "sent"');
  });

  it("exact STOP and START copy stay the same, and review cleanup is a separate write", () => {
    expect(twilioInbound).toContain("async function runStopFlow");
    expect(twilioInbound).toContain("async function runStartFlow");
    expect(twilioInbound).toContain("HELP_TWIML_BODY");
    expect(twilioInbound).toContain(
      'return twiml("You have been unsubscribed. Reply START to rejoin.")'
    );
    expect(twilioInbound).toContain("return twiml(START_TWIML_BODY)");
    const stopFn = twilioInbound.slice(
      twilioInbound.indexOf("async function runStopFlow"),
      twilioInbound.indexOf("async function runStartFlow")
    );
    const startFn = twilioInbound.slice(
      twilioInbound.indexOf("async function runStartFlow"),
      twilioInbound.indexOf("export async function POST")
    );
    expect(stopFn).not.toContain("closeOpenSmsOptOutReviewsAfterMemberStop");
    expect(startFn).not.toContain("closeOpenSmsOptOutReviewsAfterMemberStart");
    expect(twilioInbound).toContain("await closeOpenSmsOptOutReviewsAfterMemberStop(userId)");
    expect(twilioInbound).toContain("await closeOpenSmsOptOutReviewsAfterMemberStart(userId)");
  });
});

const eligibilityMock = vi.hoisted(() =>
  vi.fn(
    async (..._args: unknown[]): Promise<InboundCoachSmsEligibilityResult> => ({
      ok: true,
      reason: "eligible",
    })
  )
);

vi.mock("@/lib/account-deletion/inbound-coach-send-eligibility", () => ({
  checkInboundCoachSmsEligibility: (...args: unknown[]) => eligibilityMock(...args),
}));

const db = vi.hoisted(() => ({
  jobs: [] as Array<{ message_sid: string; clerk_user_id: string; status: string }>,
  lookupError: null as { message: string } | null,
  updates: [] as Array<Record<string, unknown>>,
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/twilio", () => ({
  isTwilioReady: () => true,
  sendSMSChunked: vi.fn(async () => ({
    chunkCount: 1,
    chunkLengths: [42],
    messageSids: ["SMout1"],
    firstStatus: "queued",
    firstSid: "SMout1",
  })),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: () => {
      const state: {
        op: "select" | "update";
        patch: Record<string, unknown> | null;
        filters: Record<string, unknown>;
      } = { op: "select", patch: null, filters: {} };
      const builder: Record<string, unknown> = {
        select: () => builder,
        update: (patch: Record<string, unknown>) => {
          state.op = "update";
          state.patch = patch;
          db.updates.push(patch);
          return builder;
        },
        eq: (k: string, v: unknown) => {
          state.filters[k] = v;
          return builder;
        },
        limit: () => builder,
        maybeSingle: async () => {
          if (db.lookupError && state.op === "select") {
            return { data: null, error: db.lookupError };
          }
          if (state.op === "update") {
            return { data: { message_sid: "SM1" }, error: null };
          }
          const rows = db.jobs.filter((j) => {
            if (
              typeof state.filters.clerk_user_id === "string" &&
              j.clerk_user_id !== state.filters.clerk_user_id
            ) {
              return false;
            }
            if (typeof state.filters.status === "string" && j.status !== state.filters.status) {
              return false;
            }
            return true;
          });
          return { data: rows[0] ?? null, error: null };
        },
        then: (
          resolve: (value: { data: null; error: null }) => void,
          _reject?: (reason: unknown) => void
        ) => resolve({ data: null, error: null }),
      };
      return builder;
    },
  },
}));

describe("hasAwaitingSmsOptOutReview", () => {
  beforeEach(() => {
    db.jobs = [];
    db.lookupError = null;
    db.updates = [];
    eligibilityMock.mockReset();
    eligibilityMock.mockResolvedValue({ ok: true, reason: "eligible" });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("fails closed when the lookup errors", async () => {
    const { hasAwaitingSmsOptOutReview } = await import("@/lib/sms-opt-out-review-hold");
    db.lookupError = { message: "db down" };
    expect(await hasAwaitingSmsOptOutReview("user_1")).toBe(true);
  });

  it("is true only for an open review row", async () => {
    const { hasAwaitingSmsOptOutReview } = await import("@/lib/sms-opt-out-review-hold");
    expect(await hasAwaitingSmsOptOutReview("user_1")).toBe(false);
    db.jobs.push({
      message_sid: "SMhold",
      clerk_user_id: "user_1",
      status: "awaiting_sms_opt_out_review",
    });
    expect(await hasAwaitingSmsOptOutReview("user_1")).toBe(true);
    expect(await hasAwaitingSmsOptOutReview("user_2")).toBe(false);
  });

  it("writes outbound sid and sent_at while status stays the review hold", async () => {
    const { sendSmsOptOutReviewAcknowledgment, AWAITING_SMS_OPT_OUT_REVIEW_STATUS } =
      await import("@/lib/sms-opt-out-review-hold");
    const result = await sendSmsOptOutReviewAcknowledgment({
      messageSid: "SM1",
      clerkUserId: "user_1",
      toPhone: "+15555550100",
    });
    expect(result).toEqual({ ok: true, outcome: "acknowledged" });
    const parked = db.updates.find((u) => u.status === AWAITING_SMS_OPT_OUT_REVIEW_STATUS && !u.sent_at);
    const delivered = db.updates.find((u) => u.sent_at && u.outbound_message_sid);
    expect(parked?.status).toBe(AWAITING_SMS_OPT_OUT_REVIEW_STATUS);
    expect(delivered).toMatchObject({
      status: AWAITING_SMS_OPT_OUT_REVIEW_STATUS,
      outbound_message_sid: "SMout1",
      reply_body: "I hear you. I’m making sure this gets handled.",
    });
    expect(typeof delivered?.sent_at).toBe("string");
    expect(db.updates.some((u) => u.status === "sent" || u.status === "failed")).toBe(false);
  });

  it("a second open review does not park this job", async () => {
    const { sendSmsOptOutReviewAcknowledgment } = await import("@/lib/sms-opt-out-review-hold");
    db.jobs.push({
      message_sid: "SMfirst",
      clerk_user_id: "user_1",
      status: "awaiting_sms_opt_out_review",
    });
    const result = await sendSmsOptOutReviewAcknowledgment({
      messageSid: "SM2",
      clerkUserId: "user_1",
      toPhone: "+15555550100",
    });
    expect(result).toEqual({
      ok: false,
      outcome: "already_open_other",
      error: "sms_opt_out_review_already_open",
    });
    expect(db.updates).toHaveLength(0);
    const { sendSMSChunked } = await import("@/lib/twilio");
    expect(sendSMSChunked).not.toHaveBeenCalled();
  });

  it("a STOP that arrives before the acknowledgment does not send", async () => {
    const { sendSmsOptOutReviewAcknowledgment, AWAITING_SMS_OPT_OUT_REVIEW_STATUS } =
      await import("@/lib/sms-opt-out-review-hold");
    eligibilityMock.mockResolvedValueOnce({
      ok: false,
      reason: "sms_stopped",
      lastErrorCode: "sms_not_eligible",
    });
    const result = await sendSmsOptOutReviewAcknowledgment({
      messageSid: "SM1",
      clerkUserId: "user_1",
      toPhone: "+15555550100",
    });
    expect(result).toEqual({ ok: false, outcome: "ack_failed", error: "sms_not_eligible" });
    const { sendSMSChunked } = await import("@/lib/twilio");
    expect(sendSMSChunked).not.toHaveBeenCalled();
    expect(db.updates.some((u) => u.status === "sent")).toBe(false);
    expect(db.updates.some((u) => u.status === AWAITING_SMS_OPT_OUT_REVIEW_STATUS)).toBe(true);
  });

  it("a disabled identity, phone mismatch, deletion, or failed lookup does not send", async () => {
    const { sendSmsOptOutReviewAcknowledgment } = await import("@/lib/sms-opt-out-review-hold");
    const { sendSMSChunked } = await import("@/lib/twilio");
    for (const lastErrorCode of ["sms_not_eligible", "account_deleting"] as const) {
      eligibilityMock.mockResolvedValueOnce({
        ok: false,
        reason: lastErrorCode === "account_deleting" ? "account_deleting" : "phone_mismatch",
        lastErrorCode,
      });
      const result = await sendSmsOptOutReviewAcknowledgment({
        messageSid: "SM1",
        clerkUserId: "user_1",
        toPhone: "+15555550100",
      });
      expect(result.ok).toBe(false);
    }
    eligibilityMock.mockRejectedValueOnce(new Error("db down"));
    const failed = await sendSmsOptOutReviewAcknowledgment({
      messageSid: "SM1",
      clerkUserId: "user_1",
      toPhone: "+15555550100",
    });
    expect(failed).toEqual({ ok: false, outcome: "ack_failed", error: "eligibility_lookup_failed" });
    expect(sendSMSChunked).not.toHaveBeenCalled();
  });

  it("a failed Twilio send leaves the review parked", async () => {
    const { sendSmsOptOutReviewAcknowledgment, AWAITING_SMS_OPT_OUT_REVIEW_STATUS } =
      await import("@/lib/sms-opt-out-review-hold");
    const { sendSMSChunked } = await import("@/lib/twilio");
    vi.mocked(sendSMSChunked).mockRejectedValueOnce(new Error("twilio down"));
    const result = await sendSmsOptOutReviewAcknowledgment({
      messageSid: "SM1",
      clerkUserId: "user_1",
      toPhone: "+15555550100",
    });
    expect(result).toEqual({ ok: false, outcome: "ack_failed", error: "twilio down" });
    expect(
      db.updates.some((u) => u.status === AWAITING_SMS_OPT_OUT_REVIEW_STATUS)
    ).toBe(true);
    expect(db.updates.some((u) => u.status === "sent" || u.status === "failed")).toBe(false);
    expect(db.updates.some((u) => u.sent_at)).toBe(false);
  });
});
