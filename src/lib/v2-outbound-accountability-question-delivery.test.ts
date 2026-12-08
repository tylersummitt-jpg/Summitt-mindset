import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROACTIVE_QUESTION_BODY_SHA256_FULL_KEY,
  PROACTIVE_QUESTION_GOAL_ID_KEY,
} from "@/lib/morning-tto-relationship-packet";
import {
  SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
  SMS_DAILY_PRODUCTION_SEND_SLOT,
} from "@/lib/tyler-text-overview-types";
import { sha256Utf8 } from "@/lib/v2-outbound-accountability-question";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/clerk-rest", () => ({
  getClerkUser: async (id: string) => {
    controls.clerkCalls += 1;
    if (controls.clerkMode === "throw") throw new Error("clerk_down");
    return { id, public_metadata: clerkMetadata() };
  },
  getClerkUserOrNull: async (id: string) => {
    controls.clerkCalls += 1;
    if (controls.clerkMode === "throw") throw new Error("clerk_down");
    return { id, public_metadata: clerkMetadata() };
  },
  listClerkUsersByIds: async () => [],
}));

function clerkMetadata(): Record<string, unknown> {
  if (controls.clerkMode === "monthly") return { summittSubscribed: false, summittPlan: "monthly" };
  if (controls.clerkMode === "unentitled") return { summittSubscribed: false };
  return { summittSubscribed: true, timezone: "America/New_York" };
}

const BODY = "Did you walk?";
const GOAL = "11111111-1111-4111-8111-111111111111";
const CLERK = "user_scheduled_a3";
const DAY = "2026-12-07";

const controls = vi.hoisted(() => ({
  owner: "morning" as "morning" | "evening",
  authorization: { action: "send", body: "Did you walk?" } as {
    action: string;
    body?: string;
    reason?: string;
  },
  reserveBlocked: false,
  questionError: null as { message: string } | null,
  sends: [] as string[],
  finalizeBodies: [] as unknown[],
  questionCalls: 0,
  morningCalls: [] as Array<Record<string, unknown>>,
  memoryCalls: [] as Array<Record<string, unknown>>,
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  clerkMode: "entitled" as "entitled" | "unentitled" | "monthly" | "throw",
  clerkCalls: 0,
}));

function resetTables() {
  controls.tables = {
    sms_identities: [
      {
        clerk_user_id: CLERK,
        phone_number: "+15551212",
        sms_enabled: true,
        stopped_at: null,
      },
    ],
    sms_audience: [
      {
        clerk_user_id: CLERK,
        phone_number: "+15551212",
        sms_enabled: true,
        stopped_at: null,
        timezone: "America/New_York",
        summitt_subscribed: true,
      },
    ],
    sms_daily_drafts: [],
    sms_daily_draft_generations: [],
    sms_send_events: [],
  };
}

function seedDraft(slot: string) {
  const generationId = `gen-${slot}`;
  controls.tables.sms_daily_draft_generations?.push({
    id: generationId,
    machine_should_send: true,
    machine_no_send_reason: null,
    machine_draft_body: BODY,
    generation_metadata: {
      [PROACTIVE_QUESTION_GOAL_ID_KEY]: GOAL,
      [PROACTIVE_QUESTION_BODY_SHA256_FULL_KEY]: sha256Utf8(BODY),
    },
  });
  controls.tables.sms_daily_drafts?.push({
    id: `draft-${slot}`,
    clerk_user_id: CLERK,
    draft_for_day_key: DAY,
    send_slot: slot,
    status: "current",
    current_generation_id: generationId,
    current_body_to_send: BODY,
    current_body_hash: "hash-1",
    current_body_source: "machine",
    edited_by_tyler: false,
    edited_at: null,
  });
}

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let patch: Record<string, unknown> | null = null;
      const api = {
        select() {
          return api;
        },
        eq(column: string, value: unknown) {
          filters.push((row) => row[column] === value);
          return api;
        },
        neq(column: string, value: unknown) {
          filters.push((row) => row[column] !== value);
          return api;
        },
        in(column: string, values: unknown[]) {
          filters.push((row) => values.includes(row[column]));
          return api;
        },
        is(column: string, value: unknown) {
          filters.push((row) => (value === null ? row[column] == null : row[column] === value));
          return api;
        },
        not(column: string, operator: string, value: unknown) {
          if (operator === "is" && value === null) {
            filters.push((row) => row[column] != null && row[column] !== "");
          }
          return api;
        },
        limit() {
          return api;
        },
        update(next: Record<string, unknown>) {
          patch = next;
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
        const rows = (controls.tables[table] ?? []).filter((row) => filters.every((filter) => filter(row)));
        if (patch) {
          for (const row of rows) Object.assign(row, patch);
        }
        return { data: single ? rows[0] ?? null : rows, error: null };
      }
      return api;
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "tto_reserve_scheduled_daily_delivery") {
        if (controls.reserveBlocked) return { data: [{ outcome: "blocked", reason: "duplicate" }], error: null };
        const id = `event-${String(args.p_send_slot)}`;
        controls.tables.sms_send_events?.push({
          id,
          clerk_user_id: args.p_clerk_user_id,
          day_key: args.p_member_local_date,
          send_slot: args.p_send_slot,
          status: "reserved",
          message_sid: null,
          sms_body: null,
          metadata: { reservation_owner_id: args.p_reservation_owner_id },
        });
        return { data: [{ outcome: "reserved", event_id: id }], error: null };
      }
      if (name === "tto_begin_scheduled_daily_provider_attempt") {
        return { data: [{ outcome: "attempt" }], error: null };
      }
      if (name === "tto_finalize_scheduled_daily_acceptance") {
        controls.finalizeBodies.push(args.p_body);
        const row = controls.tables.sms_send_events?.find((event) => event.id === args.p_event_id);
        if (row) {
          const metadata =
            row.metadata && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : {};
          row.status = "sent";
          row.message_sid = args.p_message_sid;
          row.sms_body = args.p_body;
          row.metadata = { ...metadata, final_body_sent: args.p_body };
        }
        return { data: [{ outcome: "sent" }], error: null };
      }
      if (name === "v2_record_outbound_accountability_question") {
        controls.questionCalls += 1;
        if (controls.questionError) return { data: null, error: controls.questionError };
        return { data: [{ outcome: "recorded", reason: "created" }], error: null };
      }
      if (name === "tto_record_scheduled_post_send_bookkeeping") {
        return { data: [{ outcome: "recorded" }], error: null };
      }
      return { data: null, error: { message: `unexpected ${name}` } };
    },
  },
}));

vi.mock("@/lib/account-deletion/deletion-guards", async () => {
  const actual = await vi.importActual<typeof import("@/lib/account-deletion/deletion-guards")>(
    "@/lib/account-deletion/deletion-guards"
  );
  return {
    ...actual,
    evaluateOutboundSmsForAccountDeletion: async () => ({ decision: "allowed" }),
  };
});

vi.mock("@/lib/has-awaiting-manual-pat-answer", () => ({
  hasAwaitingManualPatAnswer: async () => false,
}));

vi.mock("@/lib/sms-opt-out-review-hold", () => ({
  hasAwaitingSmsOptOutReview: async () => false,
}));

vi.mock("@/lib/v2-sms-comms-preferences", async () => {
  const actual = await vi.importActual<typeof import("@/lib/v2-sms-comms-preferences")>(
    "@/lib/v2-sms-comms-preferences"
  );
  return {
    ...actual,
    readV2UserSmsCommsPreferences: async () => ({
      ok: true,
      row: {
        schedule_timezone: "America/New_York",
        weekly_schedule: null,
        weekly_schedule_invalid: false,
        pause_indefinite: false,
        pause_until: null,
        cadence_override: "daily",
        weekend_send_policy: "all",
      },
    }),
  };
});

vi.mock("@/lib/sms-proactive-schedule", async () => {
  const actual = await vi.importActual<typeof import("@/lib/sms-proactive-schedule")>(
    "@/lib/sms-proactive-schedule"
  );
  return {
    ...actual,
    resolveProactiveSchedule: () => ({
      kind: "scheduled",
      memberLocalDate: "2026-12-07",
      selectedLocalMinute: 420,
      effectiveLocalMinute: 420,
      timeZone: "America/New_York",
      timeZoneSource: "schedule_timezone",
      utcInstant: "2026-12-07T12:00:00.000Z",
      easternDate: "2026-12-07",
      easternMinute: 420,
      owner: controls.owner,
      batchDate: "2026-12-07",
    }),
  };
});

vi.mock("@/lib/daily-sms-scheduling", async () => {
  const actual = await vi.importActual<typeof import("@/lib/daily-sms-scheduling")>(
    "@/lib/daily-sms-scheduling"
  );
  return {
    ...actual,
    evaluateScheduledDeliveryGrace: () => ({ due: true }),
  };
});

vi.mock("@/lib/tto-scheduled-generate", async () => {
  const actual = await vi.importActual<typeof import("@/lib/tto-scheduled-generate")>(
    "@/lib/tto-scheduled-generate"
  );
  return {
    ...actual,
    cadenceDecisionForMemberDate: async () => "eligible",
    readScheduledGenerationBatch: async () => ({ ok: true, batch: null }),
    crossOwnerActionForCandidate: () => ({ transfer: false, moveBack: false }),
    loadOneScheduledConversation: async () => ({ retrieval: "missing" }),
    scheduledDailyBodyAuthorization: () => controls.authorization,
  };
});

vi.mock("@/lib/morning-tto-relationship-packet", async () => {
  const actual = await vi.importActual<typeof import("@/lib/morning-tto-relationship-packet")>(
    "@/lib/morning-tto-relationship-packet"
  );
  return {
    ...actual,
    readProactiveCoachedGoals: async () => ({
      ok: true,
      fingerprint: "",
      goals: [{ goal_id: "11111111-1111-4111-8111-111111111111" }],
    }),
  };
});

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

vi.mock("@/lib/twilio", async () => {
  const actual = await vi.importActual<typeof import("@/lib/twilio")>("@/lib/twilio");
  return {
    ...actual,
    isTwilioReady: () => true,
    sendSMS: async (args: { body: string; beforeCreate?: () => Promise<void> }) => {
      if (args.beforeCreate) await args.beforeCreate();
      controls.sends.push(args.body);
      return { sid: "SMsched" };
    },
  };
});

vi.mock("@/lib/morning-tto-post-send-bookkeeping", () => ({
  runMorningTtoPostSendBookkeeping: async (args: Record<string, unknown>) => {
    controls.morningCalls.push(args);
  },
}));

vi.mock("@/lib/v2-commitment-sms-thread-memory", () => ({
  upsertCommitmentSmsThreadMemoryFromOutbound: async (args: Record<string, unknown>) => {
    controls.memoryCalls.push(args);
    return { ok: true };
  },
}));

import { deliverScheduledDailyCoaching } from "@/lib/tyler-text-overview-send";

describe("scheduled acceptance through the live delivery path", () => {
  beforeEach(() => {
    controls.owner = "morning";
    controls.authorization = { action: "send", body: BODY };
    controls.reserveBlocked = false;
    controls.questionError = null;
    controls.sends = [];
    controls.finalizeBodies = [];
    controls.questionCalls = 0;
    controls.morningCalls = [];
    controls.memoryCalls = [];
    controls.clerkMode = "entitled";
    controls.clerkCalls = 0;
    resetTables();
  });

  it("accepts a Morning question once and records it after finalization", async () => {
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "sent", reason: "SMsched" });
    expect(controls.sends).toEqual([BODY]);
    expect(controls.finalizeBodies).toEqual([BODY]);
    expect(controls.morningCalls).toEqual([
      expect.objectContaining({
        commitmentId: GOAL,
        recordOpenQuestion: false,
        sentBody: BODY,
        messageSid: "SMsched",
      }),
    ]);
    expect(controls.questionCalls).toBe(1);
    const event = controls.tables.sms_send_events?.[0];
    expect(event?.metadata).toEqual(
      expect.objectContaining({
        question_goal_id: GOAL,
        question_body_sha256: sha256Utf8(BODY),
        final_body_sent: BODY,
      })
    );
  });

  it("accepts an Evening question once without opening question memory in bookkeeping", async () => {
    controls.owner = "evening";
    seedDraft(SMS_DAILY_EVENING_PREVIEW_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "sent", reason: "SMsched" });
    expect(controls.sends).toEqual([BODY]);
    expect(controls.morningCalls).toHaveLength(0);
    expect(controls.memoryCalls).toEqual([
      expect.objectContaining({
        recordOpenQuestion: false,
        clearBindingOpenQuestion: false,
        source: "daily_sms",
        messageSid: "SMsched",
      }),
    ]);
    expect(controls.questionCalls).toBe(1);
  });

  it("keeps an accepted Morning send when the question RPC fails", async () => {
    controls.questionError = { message: "timeout" };
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "sent", reason: "SMsched" });
    expect(controls.sends).toEqual([BODY]);
    expect(controls.questionCalls).toBe(2);
  });

  it("finalizes an unfinalized acceptance with the ready body when the stored body is blank", async () => {
    controls.reserveBlocked = true;
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    controls.tables.sms_send_events?.push({
      id: "event-unfinalized",
      clerk_user_id: CLERK,
      day_key: DAY,
      send_slot: SMS_DAILY_PRODUCTION_SEND_SLOT,
      status: "reserved",
      message_sid: "SMalready",
      sms_body: "   ",
      metadata: {
        reservation_owner_id: "owner-recovered",
        question_goal_id: GOAL,
        question_body_sha256: sha256Utf8(BODY),
        acceptance_recorded_at: "2026-12-07T12:00:00.000Z",
      },
    });
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "sent", reason: "SMalready" });
    expect(controls.sends).toEqual([]);
    expect(controls.finalizeBodies).toEqual([BODY]);
    expect(controls.questionCalls).toBe(1);
  });

  it("retries the question for an already sent occurrence without sending again", async () => {
    controls.authorization = { action: "hold", reason: "occurrence_sent" };
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    controls.tables.sms_send_events?.push({
      id: "event-sent",
      clerk_user_id: CLERK,
      day_key: DAY,
      send_slot: SMS_DAILY_PRODUCTION_SEND_SLOT,
      status: "sent",
      message_sid: "SMsent",
      sms_body: BODY,
      metadata: {
        question_goal_id: GOAL,
        question_body_sha256: sha256Utf8(BODY),
      },
    });
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "missed", reason: "occurrence_sent" });
    expect(controls.sends).toEqual([]);
    expect(controls.questionCalls).toBe(1);
  });

  it("does not send when the Clerk projection is unentitled even if the replica is true", async () => {
    controls.clerkMode = "unentitled";
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "blocked", reason: "membership_ineligible" });
    expect(controls.sends).toEqual([]);
    expect(controls.tables.sms_audience?.[0]?.summitt_subscribed).toBe(true);
  });

  it("keeps a plan-only entitled member eligible for delivery", async () => {
    controls.clerkMode = "monthly";
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "sent", reason: "SMsched" });
    expect(controls.sends).toEqual([BODY]);
  });

  it("retries a Clerk lookup failure without treating it as cancellation", async () => {
    controls.clerkMode = "throw";
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "unresolved", reason: "membership_unresolved" });
    expect(controls.sends).toEqual([]);
    expect(controls.tables.sms_audience?.[0]?.summitt_subscribed).toBe(true);
  });

  it("still blocks a false replica without asking Clerk to authorize it", async () => {
    controls.tables.sms_audience![0]!.summitt_subscribed = false;
    seedDraft(SMS_DAILY_PRODUCTION_SEND_SLOT);
    const result = await deliverScheduledDailyCoaching({
      clerkUserId: CLERK,
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
    });
    expect(result).toEqual({ outcome: "blocked", reason: "membership_ineligible" });
    expect(controls.clerkCalls).toBe(0);
    expect(controls.sends).toEqual([]);
  });
});
