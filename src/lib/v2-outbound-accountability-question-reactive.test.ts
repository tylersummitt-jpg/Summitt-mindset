import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: async () => {
    if (controls.clerkThrows) throw new Error("clerk_down");
    return controls.metadata;
  },
  getClerkUserOrNull: async () => {
    if (controls.clerkThrows) throw new Error("clerk_down");
    return { id: "user_reactive_a3", public_metadata: controls.metadata };
  },
}));

const PROVIDER_AT = "2020-01-01T00:00:00.000Z";
const CLERK = "user_reactive_a3";
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GOAL = "11111111-1111-4111-8111-111111111111";

type Job = {
  message_sid: string;
  clerk_user_id: string;
  from_phone: string;
  raw_body: string;
  status: string;
  attempt_count: number;
  next_retry_at: string;
  reply_body: string | null;
  sent_at: string | null;
  last_error: string | null;
  outbound_message_sid: string | null;
  created_at: string;
  updated_at: string;
  member_turn_token: string | null;
  member_turn_lease_until: string | null;
  accepted_coaching_decision: {
    outbound_reply: { body: string; question_goal_id: string };
  } | null;
};

const controls = vi.hoisted(() => ({
  jobs: [] as Job[],
  sends: [] as string[],
  lookups: [] as string[],
  questionCalls: [] as string[],
  questionError: null as { message: string } | null,
  lookup: { result: "accepted", messageStatus: "sent", acceptedAt: "2020-01-01T00:00:00.000Z" } as {
    result: "accepted" | "not_found" | "unknown";
    messageStatus?: string;
    acceptedAt?: string | null;
  },
  sendError: null as Error | null,
  metadata: { summittSubscribed: true, smsEnabled: true } as Record<string, unknown>,
  clerkThrows: false,
}));

function futureLease(): string {
  return new Date(Date.now() + 120_000).toISOString();
}

function job(over: Partial<Job> = {}): Job {
  return {
    message_sid: "SMin",
    clerk_user_id: CLERK,
    from_phone: "+15551212",
    raw_body: "yes",
    status: "reply_ready",
    attempt_count: 0,
    next_retry_at: "2026-12-06T15:00:00.000Z",
    reply_body: "Did you walk?",
    sent_at: null,
    last_error: null,
    outbound_message_sid: null,
    created_at: "2026-12-06T14:00:00.000Z",
    updated_at: "2026-12-06T14:00:00.000Z",
    member_turn_token: TOKEN,
    member_turn_lease_until: futureLease(),
    accepted_coaching_decision: {
      outbound_reply: { body: "Did you walk?", question_goal_id: GOAL },
    },
    ...over,
  };
}

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from(table: string) {
      const filters: Array<(row: Job) => boolean> = [];
      let patch: Partial<Job> | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Partial<Job>) {
          patch = next;
          return api;
        },
        eq(column: keyof Job, value: unknown) {
          filters.push((row) => row[column] === value);
          return api;
        },
        is(column: keyof Job, value: unknown) {
          filters.push((row) => (value === null ? row[column] == null : row[column] === value));
          return api;
        },
        in(column: keyof Job, values: unknown[]) {
          filters.push((row) => values.includes(row[column]));
          return api;
        },
        gt(column: keyof Job, value: unknown) {
          filters.push((row) => String(row[column] ?? "") > String(value));
          return api;
        },
        not(column: keyof Job, operator: string, value: unknown) {
          if (operator === "is" && value === null) {
            filters.push((row) => row[column] != null && row[column] !== "");
          }
          return api;
        },
        limit() {
          return api;
        },
        order() {
          return api;
        },
        maybeSingle() {
          return Promise.resolve(run(true));
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(run(false)).then(resolve, reject);
        },
      };
      function run(single: boolean) {
        if (table !== "sms_inbound_coach_jobs") return { data: single ? null : [], error: null };
        const rows = controls.jobs.filter((row) => filters.every((filter) => filter(row)));
        if (patch) {
          for (const row of rows) Object.assign(row, patch);
        }
        return { data: single ? rows[0] ?? null : rows, error: null };
      }
      return api;
    },
    async rpc(name: string, args: { p_source_id?: string }) {
      if (name !== "v2_record_outbound_accountability_question") {
        return { data: null, error: { message: `unexpected ${name}` } };
      }
      controls.questionCalls.push(args.p_source_id ?? "");
      if (controls.questionError) return { data: null, error: controls.questionError };
      return { data: [{ outcome: "recorded", reason: "created" }], error: null };
    },
  },
}));

vi.mock("@/lib/twilio", async () => {
  const actual = await vi.importActual<typeof import("@/lib/twilio")>("@/lib/twilio");
  return {
    ...actual,
    isTwilioReady: () => true,
    sendSMSChunked: async (args: { body: string }) => {
      if (controls.sendError) throw controls.sendError;
      controls.sends.push(args.body);
      return { firstSid: "SMout", chunkCount: 1, messageSids: ["SMout"] };
    },
    lookupTwilioMessageAcceptance: async (sid: string) => {
      controls.lookups.push(sid);
      return controls.lookup;
    },
  };
});

vi.mock("@/lib/account-deletion/inbound-coach-send-eligibility", () => ({
  checkInboundCoachSmsEligibility: async () => ({ ok: true }),
}));

vi.mock("@/lib/lifetime-memory", async () => {
  const actual = await vi.importActual<typeof import("@/lib/lifetime-memory")>("@/lib/lifetime-memory");
  return {
    ...actual,
    readLifetimeBoundaryGate: async () => ({
      ok: true,
      missing: true,
      pending: false,
      withhold: false,
      epoch: null,
      boundaryMessageSid: null,
    }),
  };
});

import {
  commitAndSendInboundCoachReply,
  processJob,
  repairOutboundSidWithoutSentAt,
} from "@/app/api/cron/sms-inbound-coach/route";
import {
  INBOUND_PROVIDER_ACCEPTANCE_STATUSES,
  reconcileConfirmedOutboundAcceptance,
} from "@/lib/operator-sms-qa-view";

describe("reactive acceptance finalization", () => {
  beforeEach(() => {
    controls.jobs = [];
    controls.sends = [];
    controls.lookups = [];
    controls.questionCalls = [];
    controls.questionError = null;
    controls.sendError = null;
    controls.lookup = { result: "accepted", messageStatus: "sent", acceptedAt: PROVIDER_AT };
    controls.metadata = { summittSubscribed: true, smsEnabled: true };
    controls.clerkThrows = false;
  });

  it("stamps the worker acceptance time only after this worker receives a SID", async () => {
    controls.jobs.push(job());
    const before = Date.now();
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual(["Did you walk?"]);
    expect(controls.jobs[0]?.status).toBe("sent");
    expect(controls.jobs[0]?.outbound_message_sid).toBe("SMout");
    const sentAt = Date.parse(controls.jobs[0]?.sent_at ?? "");
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(controls.questionCalls).toEqual(["SMin"]);
    expect(controls.lookups).toEqual([]);
  });

  it("reconciles a lost claim from the provider time and does not send again", async () => {
    controls.jobs.push(job({ status: "sending", outbound_message_sid: "SMwinner" }));
    await commitAndSendInboundCoachReply(job({ outbound_message_sid: null, sent_at: null }), CLERK);
    expect(controls.sends).toEqual([]);
    expect(controls.lookups).toEqual(["SMwinner"]);
    expect(controls.jobs[0]).toEqual(
      expect.objectContaining({ status: "sent", sent_at: PROVIDER_AT, outbound_message_sid: "SMwinner" })
    );
    expect(controls.questionCalls).toEqual(["SMin"]);
  });

  it("writes nothing when the provider cannot confirm the lost claim", async () => {
    controls.lookup = { result: "unknown" };
    controls.jobs.push(job({ status: "sending", outbound_message_sid: "SMwinner" }));
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual([]);
    expect(controls.jobs[0]?.sent_at).toBeNull();
    expect(controls.jobs[0]?.status).toBe("sending");
    expect(controls.questionCalls).toEqual([]);
  });

  it("still raises a lost claim when no outbound SID exists", async () => {
    controls.jobs.push(job({ member_turn_lease_until: "2020-01-01T00:00:00.000Z" }));
    await expect(commitAndSendInboundCoachReply(job(), CLERK)).rejects.toThrow(/send_claim_lost/);
    expect(controls.sends).toEqual([]);
    expect(controls.jobs[0]?.sent_at).toBeNull();
  });

  it("finalizes every known-SID recovery status from the provider and does not send", async () => {
    for (const status of INBOUND_PROVIDER_ACCEPTANCE_STATUSES) {
      controls.jobs.push(
        job({
          message_sid: `SM${status}`,
          status,
          outbound_message_sid: `SMout-${status}`,
          sent_at: null,
        })
      );
      await processJob(
        job({
          message_sid: `SM${status}`,
          status,
          outbound_message_sid: `SMout-${status}`,
        })
      );
    }
    expect(controls.sends).toEqual([]);
    expect(controls.jobs.map((row) => [row.status, row.sent_at])).toEqual(
      INBOUND_PROVIDER_ACCEPTANCE_STATUSES.map(() => ["sent", PROVIDER_AT])
    );
  });

  it("repairs the same known-SID statuses from the existing scanner", async () => {
    controls.jobs = INBOUND_PROVIDER_ACCEPTANCE_STATUSES.map((status) =>
      job({
        message_sid: `SMrepair-${status}`,
        status,
        outbound_message_sid: `SMout-${status}`,
        sent_at: null,
      })
    );
    controls.jobs.push(
      job({
        message_sid: "SMleft",
        status: "sent",
        outbound_message_sid: "SMold",
        sent_at: "2019-01-01T00:00:00.000Z",
      })
    );
    const repaired = await repairOutboundSidWithoutSentAt();
    expect(repaired).toBe(INBOUND_PROVIDER_ACCEPTANCE_STATUSES.length);
    expect(controls.sends).toEqual([]);
    const established = controls.jobs.find((row) => row.message_sid === "SMleft");
    expect(established?.sent_at).toBe("2019-01-01T00:00:00.000Z");
    expect(
      controls.jobs
        .filter((row) => row.message_sid !== "SMleft")
        .every((row) => row.status === "sent" && row.sent_at === PROVIDER_AT)
    ).toBe(true);
  });

  it("keeps the first reconciled acceptance time when two workers finalize the same SID", async () => {
    controls.jobs.push(job({ status: "sending", outbound_message_sid: "SMwinner" }));
    const [first, second] = await Promise.all([
      reconcileConfirmedOutboundAcceptance({
        messageSid: "SMin",
        clerkUserId: CLERK,
        outboundMessageSid: "SMwinner",
        acceptedAt: "2020-01-01T00:00:00.000Z",
      }),
      reconcileConfirmedOutboundAcceptance({
        messageSid: "SMin",
        clerkUserId: CLERK,
        outboundMessageSid: "SMwinner",
        acceptedAt: "2024-06-01T00:00:00.000Z",
      }),
    ]);
    expect([first, second].sort()).toEqual(["reconciled", "unchanged"]);
    expect(["2020-01-01T00:00:00.000Z", "2024-06-01T00:00:00.000Z"]).toContain(controls.jobs[0]?.sent_at);
    const established = controls.jobs[0]?.sent_at;
    const later = await reconcileConfirmedOutboundAcceptance({
      messageSid: "SMin",
      clerkUserId: CLERK,
      outboundMessageSid: "SMwinner",
      acceptedAt: "2025-01-01T00:00:00.000Z",
    });
    expect(later).toBe("unchanged");
    expect(controls.jobs[0]?.sent_at).toBe(established);
    expect(controls.questionCalls).toEqual(["SMin"]);
  });

  it("does not invent a timestamp when provider evidence is missing or non-finite", async () => {
    controls.jobs.push(job({ status: "provider_uncertain", outbound_message_sid: "SMwinner" }));
    const missing = await reconcileConfirmedOutboundAcceptance({
      messageSid: "SMin",
      clerkUserId: CLERK,
      outboundMessageSid: "SMwinner",
      acceptedAt: "infinity",
    });
    expect(missing).toBe("unchanged");
    controls.lookup = { result: "accepted", messageStatus: "sent", acceptedAt: null };
    const unavailable = await processJob(
      job({ status: "provider_uncertain", outbound_message_sid: "SMwinner" })
    );
    expect(unavailable).toBeUndefined();
    expect(controls.jobs[0]?.sent_at).toBeNull();
    expect(controls.jobs[0]?.status).toBe("provider_uncertain");
    expect(controls.sends).toEqual([]);
  });

  it("does not turn a question RPC failure into another send", async () => {
    controls.questionError = { message: "timeout" };
    controls.jobs.push(job());
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual(["Did you walk?"]);
    expect(controls.jobs[0]?.status).toBe("sent");
    expect(controls.jobs[0]?.sent_at).toEqual(expect.any(String));
    expect(controls.questionCalls).toEqual(["SMin", "SMin"]);
  });

  it("leaves an uncertain provider result without an invented acceptance time", async () => {
    controls.sendError = new Error("timeout");
    controls.jobs.push(job());
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual([]);
    expect(controls.jobs[0]?.status).toBe("provider_uncertain");
    expect(controls.jobs[0]?.sent_at).toBeNull();
    expect(controls.questionCalls).toEqual([]);
  });

  it("does not send an ordinary reply when membership expires before delivery", async () => {
    controls.metadata = { summittSubscribed: false };
    controls.jobs.push(job());
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual([]);
    expect(controls.jobs[0]?.status).toBe("cancelled");
    expect(controls.jobs[0]?.last_error).toBe("not_subscribed");
  });

  it("retries a membership lookup failure without cancelling the reply", async () => {
    controls.clerkThrows = true;
    controls.jobs.push(job());
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual([]);
    expect(controls.jobs[0]?.status).toBe("reply_ready");
    expect(controls.jobs[0]?.last_error).toBe("membership_lookup_failed");
  });

  it("still sends when the member remains entitled at delivery", async () => {
    controls.metadata = { summittSubscribed: false, summittPlan: "annual" };
    controls.jobs.push(job());
    await commitAndSendInboundCoachReply(job(), CLERK);
    expect(controls.sends).toEqual(["Did you walk?"]);
    expect(controls.jobs[0]?.status).toBe("sent");
  });
});
