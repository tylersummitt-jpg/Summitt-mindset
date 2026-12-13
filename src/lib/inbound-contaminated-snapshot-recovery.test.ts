import { beforeEach, describe, expect, it, vi } from "vitest";

const recordAccomplishments = vi.hoisted(() => vi.fn(async () => ({ status: "completed", items: [] })));
const writeInboundSolBody = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, body: "A regenerated reply.", capture: { retry_occurred: false } }))
);
const runInboundSolBriefInterpreter = vi.hoisted(() => vi.fn());
const runSolGoalChangeSemanticInterpreter = vi.hoisted(() => vi.fn());
const sends = vi.hoisted(() => [] as string[]);
const lookups = vi.hoisted(() => [] as string[]);

const state = vi.hoisted(() => ({
  job: null as Record<string, unknown> | null,
  receipt: null as { received_at: string; clerk_user_id: string; message_sid: string } | null,
  goals: [{ id: "goal-1" }] as Array<{ id: string }>,
  leaseOk: true,
  stealTokenOnHold: false,
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/v2-accomplishment-persist", () => ({ recordAccomplishments }));

vi.mock("@/lib/inbound-sol-writer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-writer")>();
  return { ...actual, writeInboundSolBody };
});

vi.mock("@/lib/inbound-sol-brief-interpreter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-brief-interpreter")>();
  return { ...actual, runInboundSolBriefInterpreter };
});

vi.mock("@/lib/sol-goal-change-semantic-interpreter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sol-goal-change-semantic-interpreter")>();
  return { ...actual, runSolGoalChangeSemanticInterpreter };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let patch: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        update(next: Record<string, unknown>) {
          patch = next;
          return api;
        },
        insert() {
          return api;
        },
        eq(column: string, value: unknown) {
          filters.push((row) => row[column] === value);
          return api;
        },
        is(column: string, value: unknown) {
          filters.push((row) => (value == null ? row[column] == null : row[column] === value));
          return api;
        },
        in(column: string, values: unknown[]) {
          filters.push((row) => values.includes(row[column]));
          return api;
        },
        not() {
          return api;
        },
        gt() {
          return api;
        },
        gte() {
          return api;
        },
        or() {
          return api;
        },
        order() {
          return api;
        },
        limit() {
          return api;
        },
        maybeSingle() {
          return Promise.resolve(finish(true));
        },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(finish(false)).then(resolve, reject);
        },
      };

      function rowForTable(): Record<string, unknown> | null {
        if (table === "sms_inbound_coach_jobs") return state.job;
        if (table === "sms_inbound_messages") return state.receipt;
        if (table === "sms_identities") {
          return {
            phone_number: "+15551212",
            clerk_user_id: "user-1",
            sms_enabled: true,
            stopped_at: null,
          };
        }
        return null;
      }

      function finish(single: boolean) {
        const row = rowForTable();
        const matched = row && filters.every((filter) => filter(row)) ? row : null;
        if (patch && matched && table === "sms_inbound_coach_jobs" && state.job) {
          Object.assign(state.job, patch);
        }
        return {
          data: single ? matched : matched ? [matched] : [],
          error: null,
          count: matched ? 1 : 0,
        };
      }

      return api;
    },
    rpc(name: string) {
      if (name === "v2_sms_instruction_eligible") return Promise.resolve({ data: "ok", error: null });
      if (name === "v2_hold_inbound_member_turn") {
        if (state.stealTokenOnHold && state.job) {
          state.job.member_turn_token = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        }
        return Promise.resolve({ data: state.leaseOk, error: null });
      }
      if (name === "sms_account_deletion_member_blocked") return Promise.resolve({ data: false, error: null });
      if (name === "v2_save_inbound_accepted_decision") return Promise.resolve({ data: 2, error: null });
      return Promise.resolve({ data: null, error: null });
    },
  },
}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkPublicMetadata: async () => ({
    smsEnabled: true,
    onboardingCompleted: true,
    summittSubscribed: true,
    timezone: "America/New_York",
  }),
}));

vi.mock("@/lib/account-deletion/deletion-guards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-deletion/deletion-guards")>();
  return { ...actual, evaluateOutboundSmsForAccountDeletion: async () => ({ decision: "allowed" }) };
});

vi.mock("@/lib/sms-inbound-split-coalesce", () => ({
  coalesceOlderPendingSplitJobsForClaimedJob: async (args: { raw_body: string }) => ({
    mergedRawBody: args.raw_body,
    cancelledMessageSids: [],
  }),
}));

vi.mock("@/lib/v2-goal-operations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-goal-operations")>();
  return {
    ...actual,
    readActiveGoals: async () => ({ ok: true, goals: state.goals }),
  };
});

vi.mock("@/lib/v2-commitment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment")>();
  return {
    ...actual,
    loadCommitmentById: async () => ({
      ok: true,
      commitment: {
        id: "goal-1",
        clerk_user_id: "user-1",
        status: "active",
        behavior_statement: "Lift 30 minutes",
        title: "Lift",
        success_criteria: null,
        blocker_capture_expires_at: null,
        blocker_capture_after_event: null,
        accountability_phase: "active_accountability",
        updated_at: "2026-06-01T00:00:00.000Z",
        started_at: "2026-06-01T00:00:00.000Z",
      },
    }),
  };
});

vi.mock("@/lib/twilio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/twilio")>();
  return {
    ...actual,
    isTwilioReady: () => true,
    sendSMSChunked: async (args: { body: string }) => {
      sends.push(args.body);
      return { firstSid: "SMnew", segmentSids: ["SMnew"] };
    },
    lookupTwilioMessageAcceptance: async (sid: string) => {
      lookups.push(sid);
      if (sid === "SMknown") {
        return { result: "accepted", acceptedAt: "2026-06-15T16:00:00.000Z", messageStatus: "sent" };
      }
      return { result: "unknown", messageStatus: "accepted" };
    },
  };
});

vi.mock("@/lib/inbound-relationship-packet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-relationship-packet")>();
  return {
    ...actual,
    loadInboundRelationshipPacket: async () => ({
      ok: true,
      receivedAt: new Date("2026-06-15T15:00:00.000Z"),
      packet: {
        version: "inbound_relationship_v1",
        message_for: {
          timezone: "America/Chicago",
          local_date: "2026-06-15",
          local_weekday: "Monday",
          daypart: "inbound",
          current_local_time: "10:00",
        },
        preferred_name: null,
        current_goal: { text: "Lift 30 minutes" },
        coached_goals: [],
        saved_goals: { goals: [] },
        historical_evidence: [],
        exact_thread: { messages: [] },
        hard_state: {},
        pending_media_context: { candidate_count: 0, candidate: null, recent_wins: [] },
      },
    }),
  };
});

import { defaultGatedDecision } from "@/lib/v2-ai-inbound";
import { runInboundSolRelationshipTurn } from "@/lib/inbound-sol-relationship-turn";
import { processJob } from "@/app/api/cron/sms-inbound-coach/route";

function episode(at: string, id: string) {
  return {
    evidence_id: id,
    occurred_at: at,
    recently_discussed: false,
    future_context_id: null,
    future_context_version: null,
    omitted_earlier_count: 0,
    omitted_later_count: 0,
    turns: [
      {
        speaker: "member" as const,
        occurred_at: at,
        body: "A stored memory.",
        source_id: id,
      },
    ],
    later_member_statements: [],
  };
}

function decision(args: {
  occurredAt: string;
  reply?: string | null;
  accomplishmentAlreadyApplied?: boolean;
}) {
  return {
    version: "inbound_sol_decision_v1",
    goal_change: null,
    goal_interpretation: { goal_change: { intent: "none", operations: [] } },
    goal_request_id: "11111111-1111-4111-8111-111111111111",
    accomplishment_ids: ["22222222-2222-4222-8222-222222222222"],
    consequences_applied: args.accomplishmentAlreadyApplied
      ? ["22222222-2222-4222-8222-222222222222"]
      : [],
    revision: 1,
    brief: {
      version: "morning_coaching_brief_v1",
      coaching_direction: { primary_move: "celebrate" },
      goal_role_today: { role: "central" },
      human_situation: { most_alive: "Finished the lift" },
      conversation_continuity: { answered_question: null },
      inbound: {
        pending_photo_relation: { relation: "none" },
        answer_priority: "normal",
        coaching_after_answer: "no",
        requires_pat_personal_knowledge: "unknown",
        user_is_correcting_coach: false,
        durable_user_evidence: null,
        coach_relationship_memory_changes: null,
        memory_boundary: null,
        likely_all_proactive_sms_stop: "no",
        accomplishments: [
          {
            kind: "goal_win",
            goal_id: "goal-1",
            attribution: "independent",
            existing_win_id: null,
            outcome: "completed",
            confidence: "high",
            evidence: "Finished from the later memory.",
            grounded_action: "Finished from the later memory.",
            question_text: null,
            question_source_message_sid: null,
            question_asked_at: null,
            recognition_mode: "user_identified",
            display_title: null,
            display_body: null,
            supporting_quote: null,
            why_meaningful: null,
          },
        ],
      },
    },
    lifetime_evidence_snapshot: {
      episodes: [episode(args.occurredAt, "inbound:SMmemory")],
    },
    outbound_reply: args.reply
      ? {
          body: args.reply,
          question_goal_id: null,
          photo_requested: false,
          candidate_photo_win_id: null,
          lifetime_evidence_ids: ["inbound:SMmemory"],
        }
      : null,
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    message_sid: "SMturn",
    clerk_user_id: "user-1",
    from_phone: "+15551212",
    raw_body: "Yes, that was me.",
    status: "processing",
    attempt_count: 0,
    next_retry_at: "2026-06-15T15:00:00.000Z",
    reply_body: null,
    sent_at: null,
    last_error: null,
    outbound_message_sid: null,
    created_at: "2026-06-15T15:05:00.000Z",
    updated_at: "2026-06-15T15:05:00.000Z",
    member_turn_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    member_turn_lease_until: "2099-01-01T00:00:00.000Z",
    accepted_coaching_decision: decision({ occurredAt: "2026-06-20T15:00:00.000Z" }),
    ...overrides,
  };
}

async function turn() {
  return runInboundSolRelationshipTurn({
    clerkUserId: "user-1",
    timezone: "America/Chicago",
    commitment: null,
    latestInboundText: "Yes, that was me.",
    messageSid: "SMturn",
    recentEventsNewestFirst: [],
    gatedDecision: defaultGatedDecision("user_yes", "test"),
    classifierEventType: "user_yes",
    classifierNormalizedHint: null,
    exclusiveLaneOwnsTurn: false,
    pendingConfirmationConflict: false,
    memberTurnToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    currentTurnMessageSids: ["SMturn"],
    applyGoalChanges: true,
  });
}

describe("contaminated lifetime snapshot recovery", () => {
  beforeEach(() => {
    recordAccomplishments.mockClear();
    writeInboundSolBody.mockClear();
    runInboundSolBriefInterpreter.mockClear();
    runSolGoalChangeSemanticInterpreter.mockClear();
    sends.length = 0;
    lookups.length = 0;
    state.receipt = {
      received_at: "2026-06-15T15:00:00.000Z",
      clerk_user_id: "user-1",
      message_sid: "SMturn",
    };
    state.goals = [{ id: "goal-1" }];
    state.leaseOk = true;
    state.stealTokenOnHold = false;
    state.job = job();
  });

  it("keeps a snapshot that is entirely before the receipt on the ordinary path", async () => {
    state.job = job({
      accepted_coaching_decision: decision({ occurredAt: "2026-06-01T15:00:00.000Z" }),
    });
    const result = await turn();
    expect(result.shouldSend).toBe(true);
    expect(result.noSendReason).not.toBe("lifetime_snapshot_out_of_bound");
    expect(recordAccomplishments).toHaveBeenCalled();
    expect(writeInboundSolBody).toHaveBeenCalled();
    expect(runSolGoalChangeSemanticInterpreter).not.toHaveBeenCalled();
  });

  it("holds an unsent contaminated snapshot before a new accomplishment or reply", async () => {
    const result = await turn();
    expect(result.shouldSend).toBe(false);
    expect(result.noSendReason).toBe("lifetime_snapshot_out_of_bound");
    expect(recordAccomplishments).not.toHaveBeenCalled();
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(runInboundSolBriefInterpreter).not.toHaveBeenCalled();
    expect(runSolGoalChangeSemanticInterpreter).not.toHaveBeenCalled();
    expect(state.job?.accepted_coaching_decision).toMatchObject({
      revision: 1,
    });
  });

  it("does not replay or reverse an accomplishment already recorded from that snapshot", async () => {
    state.job = job({
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        accomplishmentAlreadyApplied: true,
      }),
    });
    const result = await turn();
    expect(result.noSendReason).toBe("lifetime_snapshot_out_of_bound");
    expect(recordAccomplishments).not.toHaveBeenCalled();
  });

  it("does not reuse a stored unsent reply that was written from the contaminated snapshot", async () => {
    state.job = job({
      reply_body: "The later memory says you finished.",
      status: "reply_ready",
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        reply: "The later memory says you finished.",
      }),
    });
    const result = await turn();
    expect(result.shouldSend).toBe(false);
    expect(result.body).toBeNull();
    expect(writeInboundSolBody).not.toHaveBeenCalled();
  });

  it("retries an unverified stored snapshot without calling it proven contamination", async () => {
    state.receipt = null;
    state.job = job({
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        reply: "Stored before the receipt could be read.",
      }),
    });
    await expect(turn()).rejects.toThrow("stored_snapshot_receipt_unreadable");
    expect(recordAccomplishments).not.toHaveBeenCalled();
    expect(writeInboundSolBody).not.toHaveBeenCalled();
  });

  it("continues ordinary coaching when a missing receipt has no stored historical snapshot", async () => {
    state.receipt = null;
    const stored = decision({ occurredAt: "2026-06-20T15:00:00.000Z" });
    state.job = job({
      accepted_coaching_decision: {
        ...stored,
        brief: null,
        lifetime_evidence_snapshot: null,
        outbound_reply: null,
      },
    });
    let error: unknown = null;
    try {
      await turn();
    } catch (caught) {
      error = caught;
    }
    expect(String(error ?? "")).not.toContain("stored_snapshot_receipt_unreadable");
    expect(String(error ?? "")).not.toContain("lifetime_snapshot_out_of_bound");
    expect(runInboundSolBriefInterpreter).toHaveBeenCalled();
  });
});

describe("worker recovery around a contaminated snapshot", () => {
  beforeEach(() => {
    recordAccomplishments.mockClear();
    writeInboundSolBody.mockClear();
    sends.length = 0;
    lookups.length = 0;
    state.receipt = {
      received_at: "2026-06-15T15:00:00.000Z",
      clerk_user_id: "user-1",
      message_sid: "SMturn",
    };
    state.goals = [{ id: "goal-1" }];
    state.leaseOk = true;
    state.stealTokenOnHold = false;
  });

  it("moves an ordinary contaminated processing job to manual review without sending", async () => {
    state.job = job();
    await processJob(state.job as never);
    expect(state.job?.status).toBe("needs_manual_review");
    expect(state.job?.reply_body).toBeNull();
    expect(String(state.job?.last_error)).toContain("lifetime_snapshot_out_of_bound");
    expect(state.job?.sent_at).toBeNull();
    expect(state.job?.outbound_message_sid).toBeNull();
    expect(sends).toEqual([]);
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(recordAccomplishments).not.toHaveBeenCalled();
    const stored = state.job?.accepted_coaching_decision as { revision?: number };
    expect(stored.revision).toBe(1);
  });

  it("does not send a reply_ready body that came from the contaminated snapshot", async () => {
    state.job = job({
      status: "reply_ready",
      reply_body: "The later memory says you finished.",
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        reply: "The later memory says you finished.",
      }),
    });
    await processJob(state.job as never);
    expect(state.job?.status).toBe("needs_manual_review");
    expect(state.job?.reply_body).toBeNull();
    expect(sends).toEqual([]);
  });

  it("reconciles a known provider SID without entering the snapshot hold or sending again", async () => {
    state.job = job({
      status: "provider_uncertain",
      outbound_message_sid: "SMknown",
      reply_body: "Already accepted by the provider.",
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        reply: "Already accepted by the provider.",
      }),
    });
    await processJob(state.job as never);
    expect(lookups).toEqual(["SMknown"]);
    expect(sends).toEqual([]);
    expect(state.job?.status).toBe("sent");
    expect(state.job?.sent_at).toBe("2026-06-15T16:00:00.000Z");
    expect(writeInboundSolBody).not.toHaveBeenCalled();
    expect(recordAccomplishments).not.toHaveBeenCalled();
  });

  it("does not persist a hold after the lease is no longer this worker's", async () => {
    state.job = job();
    state.leaseOk = false;
    await expect(processJob(state.job as never)).rejects.toThrow("inbound_turn_lost");
    expect(state.job?.status).toBe("processing");
    expect(state.job?.reply_body).toBeNull();
    expect(sends).toEqual([]);
  });

  it("does not report a hold when the token no longer matches the stored row", async () => {
    state.job = job();
    state.stealTokenOnHold = true;
    await expect(processJob(state.job as never)).rejects.toThrow("contaminated_snapshot_hold_not_persisted");
    expect(state.job?.status).toBe("processing");
    expect(state.job?.member_turn_token).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(sends).toEqual([]);
    expect(recordAccomplishments).not.toHaveBeenCalled();
  });

  it("retries an unverified stored snapshot instead of sending its stored body", async () => {
    state.receipt = null;
    state.job = job({
      reply_body: "Stored before the receipt could be read.",
      accepted_coaching_decision: decision({
        occurredAt: "2026-06-20T15:00:00.000Z",
        reply: "Stored before the receipt could be read.",
      }),
    });
    await expect(processJob(state.job as never)).rejects.toThrow("stored_snapshot_receipt_unreadable");
    expect(state.job?.status).toBe("processing");
    expect(sends).toEqual([]);
    expect(recordAccomplishments).not.toHaveBeenCalled();
    expect(writeInboundSolBody).not.toHaveBeenCalled();
  });

  it("leaves uncertain delivery unchanged when the provider result is not acceptance", async () => {
    state.job = job({
      status: "provider_uncertain",
      outbound_message_sid: "SMuncertain",
      reply_body: "Maybe delivered.",
    });
    await processJob(state.job as never);
    expect(lookups).toEqual(["SMuncertain"]);
    expect(sends).toEqual([]);
    expect(state.job?.status).toBe("provider_uncertain");
    expect(state.job?.sent_at).toBeNull();
    expect(writeInboundSolBody).not.toHaveBeenCalled();
  });
});
