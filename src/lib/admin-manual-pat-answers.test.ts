import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendSMS = vi.hoisted(() => vi.fn());
const isTwilioReady = vi.hoisted(() => vi.fn(() => true));
const classifyTwilioSendFailure = vi.hoisted(() => vi.fn(() => "uncertain"));
const trustworthyAcceptedMessageSid = vi.hoisted(() => vi.fn(() => null));
const membershipMock = vi.hoisted(() => vi.fn(async () => ({ status: "entitled" })));
const enqueueMemoryMock = vi.hoisted(() => vi.fn(async () => undefined));
const exactThreadMock = vi.hoisted(() => vi.fn());
const clerkMetaMock = vi.hoisted(() =>
  vi.fn(async () => ({ timezone: "America/New_York", summittSubscribed: true }))
);
const rpcMock = vi.hoisted(() => vi.fn());

type Job = {
  message_sid: string;
  clerk_user_id: string;
  from_phone: string;
  raw_body: string;
  status: string;
  reply_body: string | null;
  sent_at: string | null;
  outbound_message_sid: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  manual_pat_parked_at: string | null;
  member_turn_token: string | null;
};

const { db, makeBuilder } = vi.hoisted(() => {
  const db = {
    jobs: [] as Job[],
    profiles: [] as Array<{ clerk_user_id: string; preferred_name: string | null }>,
  };

  function makeBuilder(table: string) {
    const filters: Record<string, unknown> = {};
    const isNull: string[] = [];
    const notNull: string[] = [];
    let inStatus: string[] | null = null;
    let gteSentAt: string | null = null;
    let limitN: number | null = null;
    let patch: Record<string, unknown> | null = null;
    let inIds: string[] | null = null;
    let wantSingle = false;

    const runSelect = () => {
      if (table === "user_profiles") {
        const rows = db.profiles.filter(
          (p) => !inIds || inIds.includes(p.clerk_user_id)
        );
        return { data: rows, error: null };
      }
      let rows = [...db.jobs];
      if (typeof filters.message_sid === "string") {
        rows = rows.filter((j) => j.message_sid === filters.message_sid);
      }
      if (typeof filters.status === "string") {
        rows = rows.filter((j) => j.status === filters.status);
      }
      if (isNull.includes("manual_pat_parked_at")) {
        rows = rows.filter((j) => j.manual_pat_parked_at == null);
      }
      if (isNull.includes("sent_at")) {
        rows = rows.filter((j) => j.sent_at == null);
      }
      if (isNull.includes("outbound_message_sid")) {
        rows = rows.filter((j) => j.outbound_message_sid == null);
      }
      if (inStatus) {
        rows = rows.filter((j) => inStatus!.includes(j.status));
      }
      if (notNull.includes("manual_pat_parked_at")) {
        rows = rows.filter((j) => Boolean(j.manual_pat_parked_at));
      }
      if (gteSentAt) {
        rows = rows.filter((j) => (j.sent_at ?? "") >= gteSentAt!);
      }
      rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (limitN != null) rows = rows.slice(0, limitN);
      if (wantSingle) {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    };

    const runUpdate = () => {
      const idx = db.jobs.findIndex((j) => {
        if (
          typeof filters.message_sid === "string" &&
          j.message_sid !== filters.message_sid
        ) {
          return false;
        }
        if (typeof filters.status === "string" && j.status !== filters.status) {
          return false;
        }
        if (isNull.includes("manual_pat_parked_at") && j.manual_pat_parked_at != null) {
          return false;
        }
        if (isNull.includes("sent_at") && j.sent_at != null) {
          return false;
        }
        if (isNull.includes("outbound_message_sid") && j.outbound_message_sid != null) {
          return false;
        }
        return true;
      });
      if (idx < 0 || !patch) {
        return { data: wantSingle ? null : [], error: null };
      }
      db.jobs[idx] = { ...db.jobs[idx]!, ...patch } as Job;
      const row = db.jobs[idx]!;
      return { data: wantSingle ? row : [row], error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      update: (p: Record<string, unknown>) => {
        patch = p;
        return builder;
      },
      eq: (k: string, v: unknown) => {
        filters[k] = v;
        return builder;
      },
      in: (k: string, ids: string[]) => {
        if (k === "status") inStatus = ids;
        else inIds = ids;
        return builder;
      },
      is: (k: string, v: unknown) => {
        if (v === null) isNull.push(k);
        return builder;
      },
      not: (k: string, op: string) => {
        if (op === "is") notNull.push(k);
        return builder;
      },
      gte: (k: string, v: string) => {
        if (k === "sent_at") gteSentAt = v;
        return builder;
      },
      order: () => builder,
      limit: (n: number) => {
        limitN = n;
        return builder;
      },
      maybeSingle: async () => {
        wantSingle = true;
        return patch ? runUpdate() : runSelect();
      },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
        Promise.resolve(patch ? runUpdate() : runSelect()).then(resolve, reject),
    };
    return builder;
  }

  return { db, makeBuilder };
});

vi.mock("server-only", () => ({}));

vi.mock("@/lib/twilio", () => ({
  sendSMS: (...args: unknown[]) => (sendSMS as (...inner: unknown[]) => unknown)(...args),
  isTwilioReady: () => isTwilioReady(),
  classifyTwilioSendFailure: (...args: unknown[]) =>
    (classifyTwilioSendFailure as (...inner: unknown[]) => unknown)(...args),
  trustworthyAcceptedMessageSid: (...args: unknown[]) =>
    (trustworthyAcceptedMessageSid as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/lib/member-entitlement-gate", () => ({
  readClerkMembershipProjection: (...args: unknown[]) =>
    (membershipMock as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/lib/lifetime-memory", () => ({
  enqueueMemberMemoryIndex: (...args: unknown[]) =>
    (enqueueMemoryMock as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/lib/sms-recent-exact-thread-72h", async () => {
  const actual = await vi.importActual<typeof import("@/lib/sms-recent-exact-thread-72h")>(
    "@/lib/sms-recent-exact-thread-72h"
  );
  return {
    ...actual,
    buildRecentExactThread72h: (...args: unknown[]) =>
      (exactThreadMock as (...inner: unknown[]) => unknown)(...args),
  };
});

vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: (...args: unknown[]) =>
    (clerkMetaMock as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: (table: string) => makeBuilder(table),
    rpc: (name: string, args?: unknown) => rpcMock(name, args),
  },
}));

function seedJob(over: Partial<Job> = {}): Job {
  const job: Job = {
    message_sid: "SMpark1",
    clerk_user_id: "user_brooke",
    from_phone: "+15551112222",
    raw_body: "Did you set alarms at night?",
    status: "awaiting_manual_pat_answer",
    reply_body: null,
    sent_at: null,
    outbound_message_sid: null,
    last_error: JSON.stringify({ tag: "inbound_sol_awaiting_manual_pat_answer" }),
    created_at: "2026-08-30T11:00:00.000Z",
    updated_at: "2026-08-30T11:00:00.000Z",
    manual_pat_parked_at: "2026-08-30T11:05:00.000Z",
    member_turn_token: null,
    ...over,
  };
  db.jobs.push(job);
  return job;
}

function installRpc(): void {
  rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    const sid = String(args?.p_message_sid ?? "");
    const job = db.jobs.find((j) => j.message_sid === sid);
    if (!job) return { data: { ok: false, outcome: "missing" }, error: null };
    if (name === "v2_begin_manual_pat_answer_send") {
      const attempt = typeof args?.p_turn_token === "string" ? args.p_turn_token : "";
      if (!attempt) {
        return { data: { ok: false, outcome: "invalid_input" }, error: null };
      }
      if (
        job.status === "sending" &&
        job.member_turn_token === attempt &&
        job.reply_body === args?.p_reply_body
      ) {
        return {
          data: {
            ok: true,
            outcome: "sending",
            turn_token: attempt,
            reply_body: job.reply_body,
          },
          error: null,
        };
      }
      if (!job.manual_pat_parked_at) {
        return { data: { ok: false, outcome: "not_waiting" }, error: null };
      }
      if (job.reply_body !== args?.p_reply_body) {
        return { data: { ok: false, outcome: "draft_mismatch" }, error: null };
      }
      if (job.status !== "awaiting_manual_pat_answer") {
        return { data: { ok: false, outcome: "not_waiting" }, error: null };
      }
      job.status = "sending";
      job.member_turn_token = attempt;
      return {
        data: {
          ok: true,
          outcome: "sending",
          turn_token: attempt,
          reply_body: job.reply_body,
        },
        error: null,
      };
    }
    if (name === "v2_authorize_manual_pat_answer_dispatch") {
      if (
        job.status === "sending" &&
        job.member_turn_token === args?.p_turn_token &&
        job.reply_body === args?.p_reply_body
      ) {
        return { data: { ok: true, outcome: "authorized" }, error: null };
      }
      return { data: { ok: false, outcome: "not_authorized" }, error: null };
    }
    if (name === "v2_reject_manual_pat_answer_send") {
      if (job.status === "provider_uncertain") {
        return { data: { ok: false, outcome: "already_uncertain" }, error: null };
      }
      job.status = "awaiting_manual_pat_answer";
      job.member_turn_token = null;
      return { data: { ok: true, outcome: "awaiting" }, error: null };
    }
    if (name === "v2_mark_manual_pat_answer_uncertain") {
      job.status = "provider_uncertain";
      return { data: { ok: true, outcome: "provider_uncertain" }, error: null };
    }
    if (name === "v2_accept_manual_pat_answer_send") {
      job.status = "sent";
      job.outbound_message_sid = String(args?.p_outbound_message_sid ?? "");
      job.sent_at = String(args?.p_accepted_at ?? "");
      job.last_error = null;
      return { data: { ok: true, outcome: "sent" }, error: null };
    }
    return { data: null, error: null };
  });
}

import {
  listManualPatAnswers,
  saveManualPatDraft,
  sendManualPatCoachReply,
} from "@/lib/admin-manual-pat-answers";
import { coachJobReplyStrongDeliveryEvidence } from "@/lib/sms-recent-exact-thread-72h";

describe("admin manual Pat answers", () => {
  beforeEach(() => {
    db.jobs = [];
    db.profiles = [{ clerk_user_id: "user_brooke", preferred_name: "Brooke" }];
    sendSMS.mockReset();
    sendSMS.mockImplementation(async (args: { beforeCreate?: () => Promise<void> }) => {
      if (args.beforeCreate) await args.beforeCreate();
      return { sid: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "queued" };
    });
    isTwilioReady.mockReturnValue(true);
    classifyTwilioSendFailure.mockReturnValue("uncertain");
    trustworthyAcceptedMessageSid.mockReturnValue(null);
    membershipMock.mockReset();
    membershipMock.mockResolvedValue({ status: "entitled" });
    enqueueMemoryMock.mockClear();
    exactThreadMock.mockReset();
    exactThreadMock.mockResolvedValue({
      messages: [
        {
          role: "user",
          body: "Did you set alarms at night?",
          at: "2026-08-30T11:00:00.000Z",
          at_local: "Aug 30, 7:00 AM",
        },
      ],
    });
    clerkMetaMock.mockClear();
    rpcMock.mockReset();
    installRpc();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("lists waiting rows oldest first and keeps recent accepted separate", async () => {
    seedJob({
      message_sid: "SMnew",
      created_at: "2026-08-30T12:00:00.000Z",
      raw_body: "What about the second question?",
    });
    seedJob({
      message_sid: "SMold",
      created_at: "2026-08-30T10:00:00.000Z",
      raw_body: "Did you set alarms at night?",
    });
    seedJob({
      message_sid: "SMsent",
      status: "sent",
      sent_at: new Date().toISOString(),
      outbound_message_sid: "SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      created_at: "2026-08-30T09:00:00.000Z",
    });
    seedJob({
      message_sid: "SMordUncertain",
      status: "provider_uncertain",
      manual_pat_parked_at: null,
    });
    const listed = await listManualPatAnswers();
    expect(listed.rows.map((r) => r.messageSid)).toEqual(["SMold", "SMnew"]);
    expect(listed.recentAccepted.map((r) => r.messageSid)).toEqual(["SMsent"]);
    expect(listed.rows[0]?.preferredName).toBe("Brooke");
    expect(listed.rows[0]?.question).toBe("Did you set alarms at night?");
  });

  it("save persists exact body, no Twilio, reload restores draft", async () => {
    seedJob();
    const saved = await saveManualPatDraft({
      messageSid: "SMpark1",
      replyBody: "Yes. We set the gym alarms every night.\n",
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.replyBody).toBe("Yes. We set the gym alarms every night.\n");
    }
    expect(db.jobs[0]?.status).toBe("awaiting_manual_pat_answer");
    expect(sendSMS).not.toHaveBeenCalled();
  });

  it("save after send starts is rejected", async () => {
    seedJob({ status: "sending", reply_body: "draft" });
    const saved = await saveManualPatDraft({
      messageSid: "SMpark1",
      replyBody: "newer",
    });
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.status).toBe(409);
    expect(db.jobs[0]?.reply_body).toBe("draft");
  });

  it("unsent awaiting reply_body is not strong Coach delivery evidence", () => {
    const evidence = coachJobReplyStrongDeliveryEvidence(
      {
        status: "awaiting_manual_pat_answer",
        reply_body: "Unsent Tyler draft",
        sent_at: null,
        outbound_message_sid: null,
      },
      "Unsent Tyler draft"
    );
    expect(evidence).toBeNull();
  });

  it("blank Send is blocked", async () => {
    seedJob({ reply_body: "   " });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "   ",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toBe("Answer is empty.");
    }
    expect(sendSMS).not.toHaveBeenCalled();
  });

  it("Send claims the exact reviewed body and uses one sendSMS request", async () => {
    seedJob({ reply_body: "  Yes. Early, every night.  " });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "  Yes. Early, every night.  ",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bodySent).toBe("  Yes. Early, every night.  ");
      expect(result.providerAccepted).toBe(true);
    }
    expect(sendSMS).toHaveBeenCalledTimes(1);
    expect(sendSMS.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        to: "+15551112222",
        body: "  Yes. Early, every night.  ",
      })
    );
    expect(db.jobs[0]?.status).toBe("sent");
    expect(enqueueMemoryMock).toHaveBeenCalled();
  });

  it("unstamped waiting questions are adopted, then Manual Send uses the normal claim", async () => {
    seedJob({ reply_body: "Yes.", manual_pat_parked_at: null });
    const listed = await listManualPatAnswers();
    expect(listed.rows[0]?.canSave).toBe(true);
    expect(listed.rows[0]?.canSend).toBe(true);
    expect(listed.rows[0]?.parkedAt).toBeNull();
    expect(db.jobs[0]?.manual_pat_parked_at).toBeNull();
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Yes.",
    });
    expect(result.ok).toBe(true);
    expect(db.jobs[0]?.manual_pat_parked_at).toBeTruthy();
    expect(sendSMS).toHaveBeenCalledTimes(1);
  });

  it("listing waiting questions does not adopt unmarked rows", async () => {
    seedJob({
      reply_body: "Existing historical draft",
      manual_pat_parked_at: null,
      member_turn_token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    });
    const listed = await listManualPatAnswers();
    expect(listed.rows).toHaveLength(1);
    expect(listed.rows[0]?.parkedAt).toBeNull();
    expect(db.jobs[0]?.manual_pat_parked_at).toBeNull();
    expect(db.jobs[0]?.member_turn_token).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(db.jobs[0]?.reply_body).toBe("Existing historical draft");
  });

  it("save adopts an unmarked waiting question, then persists the draft", async () => {
    seedJob({
      reply_body: "Existing historical draft",
      manual_pat_parked_at: null,
      member_turn_token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    });
    const saved = await saveManualPatDraft({
      messageSid: "SMpark1",
      replyBody: "Updated historical draft",
    });
    expect(saved.ok).toBe(true);
    expect(db.jobs[0]?.manual_pat_parked_at).toBeTruthy();
    expect(db.jobs[0]?.member_turn_token).toBeNull();
    expect(db.jobs[0]?.reply_body).toBe("Updated historical draft");
    expect(db.jobs[0]?.raw_body).toBe("Did you set alarms at night?");
    expect(sendSMS).not.toHaveBeenCalled();
  });

  it("uncertain answers stay non-retryable", async () => {
    seedJob({ status: "provider_uncertain", reply_body: "Yes." });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Yes.",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(409);
    expect(sendSMS).not.toHaveBeenCalled();
  });

  it("timeout after provider initiation becomes uncertain, not waiting", async () => {
    seedJob({ reply_body: "Keep this draft." });
    sendSMS.mockImplementationOnce(async (args: { beforeCreate?: () => Promise<void> }) => {
      if (args.beforeCreate) await args.beforeCreate();
      throw new Error("twilio_timeout");
    });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(result.ok).toBe(false);
    expect(db.jobs[0]?.status).toBe("provider_uncertain");
    expect(db.jobs[0]?.reply_body).toBe("Keep this draft.");
    expect(sendSMS).toHaveBeenCalledTimes(1);
  });

  it("lost own claim response releases only this attempt and does not call Twilio", async () => {
    seedJob({ reply_body: "Keep this draft." });
    rpcMock.mockImplementationOnce(async (name: string, args?: Record<string, unknown>) => {
      const job = db.jobs[0]!;
      job.status = "sending";
      job.member_turn_token = String(args?.p_turn_token ?? "");
      return { data: null, error: { message: "network" } };
    });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(result.ok).toBe(false);
    expect(sendSMS).not.toHaveBeenCalled();
    expect(db.jobs[0]?.status).toBe("awaiting_manual_pat_answer");
    expect(db.jobs[0]?.reply_body).toBe("Keep this draft.");
  });

  it("does not release another invocation's sending attempt", async () => {
    seedJob({ reply_body: "Keep this draft." });
    rpcMock.mockImplementationOnce(async () => {
      const job = db.jobs[0]!;
      job.status = "sending";
      job.member_turn_token = "other-token";
      return { data: null, error: { message: "network" } };
    });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.uiState).toBe("sending");
    expect(sendSMS).not.toHaveBeenCalled();
    expect(db.jobs[0]?.member_turn_token).toBe("other-token");
    expect(db.jobs[0]?.status).toBe("sending");
  });

  it("failed authorization never contacts the provider and releases the attempt", async () => {
    seedJob({ reply_body: "Keep this draft." });
    const original = rpcMock.getMockImplementation();
    rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
      if (name === "v2_authorize_manual_pat_answer_dispatch") {
        return { data: { ok: false, outcome: "sms_consent" }, error: null };
      }
      return original ? original(name, args) : { data: null, error: null };
    });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(result.ok).toBe(false);
    expect(sendSMS).toHaveBeenCalledTimes(1);
    expect(db.jobs[0]?.status).toBe("awaiting_manual_pat_answer");
  });

  it("lost pre-dispatch authorization response releases the unsent attempt", async () => {
    seedJob({ reply_body: "Keep this draft." });
    const original = rpcMock.getMockImplementation();
    rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
      if (name === "v2_authorize_manual_pat_answer_dispatch") {
        return { data: null, error: { message: "network" } };
      }
      return original ? original(name, args) : { data: null, error: null };
    });
    const result = await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(result.ok).toBe(false);
    expect(sendSMS).toHaveBeenCalledTimes(1);
    expect(db.jobs[0]?.status).toBe("awaiting_manual_pat_answer");
    expect(db.jobs[0]?.reply_body).toBe("Keep this draft.");
  });

  it("checks membership before the final database authorization", async () => {
    seedJob({ reply_body: "Keep this draft." });
    const order: string[] = [];
    membershipMock.mockImplementation(async () => {
      order.push("membership");
      return { status: "entitled" };
    });
    const original = rpcMock.getMockImplementation();
    rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
      if (name === "v2_authorize_manual_pat_answer_dispatch") order.push("authorize");
      return original ? original(name, args) : { data: null, error: null };
    });
    await sendManualPatCoachReply({
      messageSid: "SMpark1",
      replyBody: "Keep this draft.",
    });
    expect(order).toEqual(["membership", "authorize"]);
  });
});
