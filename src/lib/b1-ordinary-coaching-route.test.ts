import { beforeEach, describe, expect, it, vi } from "vitest";

const solTurns = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const sends = vi.hoisted(() => [] as string[]);
const state = vi.hoisted(() => ({
  goals: [] as Array<{ id: string }>,
  goalsOk: true as boolean,
  commitment: null as Record<string, unknown> | null,
  job: null as Record<string, unknown> | null,
}));

vi.mock("server-only", () => ({}));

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
        gt() {
          return api;
        },
        gte() {
          return api;
        },
        not() {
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
    rpc() {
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
  return {
    ...actual,
    evaluateOutboundSmsForAccountDeletion: async () => ({ decision: "allowed" }),
  };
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
    readActiveGoals: async () =>
      state.goalsOk
        ? { ok: true, goals: state.goals }
        : { ok: false, error: "database_failure" },
  };
});

vi.mock("@/lib/v2-commitment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment")>();
  return {
    ...actual,
    loadCommitmentById: async () =>
      state.commitment
        ? { ok: true, commitment: state.commitment }
        : { ok: true, commitment: null },
  };
});

vi.mock("@/lib/inbound-sol-relationship-turn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-sol-relationship-turn")>();
  return {
    ...actual,
    runInboundSolRelationshipTurn: async (args: Record<string, unknown>) => {
      solTurns.push(args);
      return {
        shouldSend: false,
        body: null,
        noSendReason: "test_no_send",
        persistResult: { status: "skipped" },
      };
    },
  };
});

vi.mock("@/lib/twilio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/twilio")>();
  return {
    ...actual,
    isTwilioReady: () => false,
    sendSMSChunked: async (args: { body: string }) => {
      sends.push(args.body);
      return { firstSid: "SMshould-not-send", segmentSids: [] };
    },
  };
});

vi.mock("@/lib/sms-meaning-interpreter-shadow", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/sms-meaning-interpreter-shadow")>();
  return {
    ...actual,
    finalizeMeaningInterpreterShadowForInboundJob: async () => undefined,
  };
});

import { processJob } from "@/app/api/cron/sms-inbound-coach/route";

function commitment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    clerk_user_id: "user-1",
    status: "active",
    behavior_statement: "Practice guitar for thirty minutes",
    title: "Guitar",
    success_criteria: null,
    blocker_capture_expires_at: null,
    blocker_capture_after_event: null,
    adaptive_ask_text: null,
    adaptive_ask_active_from: null,
    adaptive_ask_expires_at: null,
    adaptive_proposal_text: null,
    adaptive_proposal_created_at: null,
    adaptive_proposal_expires_at: null,
    accountability_phase: "active_accountability",
    reactivation_entered_at: null,
    reactivation_last_sent_at: null,
    reactivation_entry_reason_code: null,
    refresh_session: null,
    commitment_refresh_last_prompted_at: null,
    pending_resolution_kind: null,
    pending_resolution_created_at: null,
    pending_resolution_expires_at: null,
    pending_resolution_payload: null,
    updated_at: "2026-12-06T12:00:00.000Z",
    started_at: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function job(raw: string) {
  return {
    message_sid: "SMb1",
    clerk_user_id: "user-1",
    from_phone: "+15551212",
    raw_body: raw,
    status: "processing",
    attempt_count: 0,
    next_retry_at: "2026-12-06T18:00:00.000Z",
    reply_body: null,
    sent_at: null,
    last_error: null,
    outbound_message_sid: null,
    created_at: "2026-12-06T18:00:00.000Z",
    member_turn_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    member_turn_lease_until: "2099-01-01T00:00:00.000Z",
  };
}

describe("ordinary coaching reaches SOL", () => {
  beforeEach(() => {
    solTurns.length = 0;
    sends.length = 0;
    state.goalsOk = true;
    state.goals = [];
    state.commitment = null;
    state.job = job("My knee hurts, but I practiced guitar today. Can you text me at 8 AM instead?");
  });

  async function run() {
    await processJob(state.job as never);
  }

  it("uses the direct SOL path at zero, two, and three active goals", async () => {
    const text = String(state.job?.raw_body);
    for (const count of [0, 2, 3]) {
      solTurns.length = 0;
      state.job = job(text);
      state.goals = Array.from({ length: count }, (_, index) => ({ id: `goal-${index + 1}` }));
      state.commitment = count === 0 ? null : commitment("goal-1");
      await run();
      expect(solTurns).toHaveLength(1);
      expect(solTurns[0]?.commitment).toBeNull();
      expect(solTurns[0]?.latestInboundText).toBe(text);
      expect(sends).toHaveLength(0);
    }
  });

  it("keeps one active goal on the ordinary SOL path", async () => {
    state.goals = [{ id: "goal-1" }];
    state.commitment = commitment("goal-1");
    await run();
    expect(solTurns).toHaveLength(1);
    expect((solTurns[0]?.commitment as { id?: string } | null)?.id).toBe("goal-1");
    expect(solTurns[0]?.latestInboundText).toBe(state.job?.raw_body);
    expect(sends).toHaveLength(0);
  });

  it("lets an unknown refresh reply reach SOL without aborting the session", async () => {
    state.goals = [{ id: "goal-1" }];
    state.commitment = commitment("goal-1", {
      refresh_session: {
        session_id: "refresh-1",
        step: "commitment",
        started_at: "2026-12-06T12:00:00.000Z",
        channel: "sms",
        clarifications_remaining: 1,
      },
    });
    state.job = job("My knee hurts, but I practiced guitar today.");
    await run();
    expect(solTurns).toHaveLength(1);
    expect(String(state.job?.last_error ?? "")).not.toContain("aborted_unclear");
    expect(state.commitment?.refresh_session).toMatchObject({ session_id: "refresh-1" });
    expect(sends).toHaveLength(0);
  });

  it("retries a failed goal read instead of treating it as zero goals", async () => {
    state.goalsOk = false;
    await expect(run()).rejects.toThrow("active_goals_database_failure");
    expect(solTurns).toHaveLength(0);
  });
});
