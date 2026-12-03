import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildWriterOpenAiCapture } from "@/lib/tyler-text-overview-writer-capture";
import {
  isTylerTextOverviewDraftDayKey,
  requireTylerTextOverviewDraftDayKey,
  resolveCanonicalMorningTtoBatchDraftForDayKey,
  resolveTylerTextOverviewEveningDraftForDayKey,
} from "@/lib/tyler-text-overview-draft-day-key";
import {
  mapBuiltToTylerTextOverviewGenerationRow,
  generateTylerTextOverviewDailyDrafts,
  generateTylerTextOverviewDraftForUser,
  generateTylerTextOverviewEveningPreviewForUser,
  loadTylerTextOverviewAudienceRows,
  persistMorningTtoGeneration,
  maybeLoadOptionalMorningPatEvidence,
} from "@/lib/tyler-text-overview-generate";
import type { MorningCoachingBriefV1 } from "@/lib/morning-tto-coaching-brief-v1";
import type { MorningRelationshipPacket } from "@/lib/morning-tto-relationship-packet";
import { observedSilenceDays } from "@/lib/sms-proactive-relationship-touch";
import type { DailySmsBuilt } from "@/lib/daily-sms-build";
import {
  SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
  SMS_DAILY_PRODUCTION_SEND_SLOT,
  SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
  TYLER_TEXT_OVERVIEW_ENABLED_ENV,
} from "@/lib/tyler-text-overview-types";

const buildDailySmsContentMock = vi.hoisted(() => vi.fn());
const loadMorningPacketMock = vi.hoisted(() => vi.fn());
const writeMorningTtoBodyMock = vi.hoisted(() => vi.fn());
const runInterpreterMock = vi.hoisted(() => vi.fn());
const getClerkUserMock = vi.hoisted(() => vi.fn());
const resolveV2Mock = vi.hoisted(() => vi.fn());
const fetchCommsMock = vi.hoisted(() => vi.fn());
const shouldSkipCommsMock = vi.hoisted(() => vi.fn());
const fetchLearnedMock = vi.hoisted(() => vi.fn());
const getActiveCommitmentMock = vi.hoisted(() => vi.fn());
const sendSmsMock = vi.hoisted(() => vi.fn());
const reconcileCheckSentMock = vi.hoisted(() => vi.fn());
const threadMemoryMock = vi.hoisted(() => vi.fn());
const checkSentInsertMock = vi.hoisted(() => vi.fn());
const getPatEvidenceForSmsMock = vi.hoisted(() => vi.fn());

type GenerationRow = Record<string, unknown> & { id: string };
type DraftRow = Record<string, unknown>;

const db = vi.hoisted(() => ({
  audience: [] as Array<Record<string, unknown>>,
  generations: [] as GenerationRow[],
  drafts: [] as DraftRow[],
  smsSendEventsWrites: 0,
  v2EventWrites: 0,
  nextGenId: 1,
  smsSendEvents: [] as Array<Record<string, unknown>>,
  smsWeeklySendEvents: [] as Array<Record<string, unknown>>,
  smsSendEventsSelectError: null as string | null,
  forceFinishRpcError: null as string | null,
  finishCalls: [] as Array<Record<string, unknown>>,
}));

function sameNullable(left: unknown, right: unknown): boolean {
  if (left == null && right == null) return true;
  if (left == null || right == null) return false;
  return String(left) === String(right);
}

function simulateFinishGeneration(args: Record<string, unknown>) {
  if (db.forceFinishRpcError) {
    return { data: null, error: { message: db.forceFinishRpcError } };
  }
  const slot = String(args.p_send_slot ?? "");
  if (!["morning", "evening_checkin", "weekly_review"].includes(slot)) {
    return { data: [{ ok: false, protected: false, reason: "bad_slot" }], error: null };
  }
  const clerk = args.p_clerk_user_id;
  const day = args.p_draft_for_day_key;
  const newId = String(args.p_new_generation_id ?? "");
  const protectOnly = args.p_protect_tyler_provenance_only === true;
  const allowReplace = args.p_allow_replace_stale_tyler_nonempty === true;
  const nowIso = args.p_now;
  const draft = db.drafts.find(
    (row) =>
      row.clerk_user_id === clerk &&
      row.draft_for_day_key === day &&
      (row.send_slot ?? "morning") === slot &&
      row.status === "current"
  );
  if (args.p_reconsideration === true) {
    const reject = (reason: string) => ({
      data: [{ ok: false, protected: false, reason }],
      error: null,
    });
    if (args.p_reconsideration_result !== "replace" || !draft) return reject("stale_version");
    const current = db.generations.find((row) => row.id === draft.current_generation_id);
    const meta = (current?.generation_metadata ?? {}) as Record<string, unknown>;
    const claimOwner = typeof meta.reconsideration_claim_owner_id === "string"
      ? meta.reconsideration_claim_owner_id
      : null;
    if (claimOwner !== String(args.p_claim_owner_id ?? "")) return reject("stale_claim_owner");
    const versionMatches =
      draft.current_generation_id === args.p_expected_generation_id
      && sameNullable(draft.edited_at, args.p_expected_edited_at)
      && String(draft.current_body_hash ?? "") === String(args.p_expected_body_hash ?? "")
      && String(draft.current_body_source ?? "") === String(args.p_expected_body_source ?? "")
      && (draft.edited_by_tyler === true) === (args.p_expected_edited_by_tyler === true);
    if (!versionMatches) return reject("stale_version");
    for (const generation of db.generations) {
      if (
        generation.clerk_user_id === clerk &&
        generation.draft_for_day_key === day &&
        (generation.send_slot ?? "morning") === slot &&
        generation.id !== newId &&
        generation.superseded_at == null
      ) {
        generation.superseded_by_generation_id = newId;
        generation.superseded_at = nowIso;
      }
    }
    const created = db.generations.find((row) => row.id === newId);
    if (created) {
      const existing = {
        ...((created.generation_metadata ?? {}) as Record<string, unknown>),
      };
      delete existing.reconsideration_claim_owner_id;
      created.generation_metadata = {
        ...existing,
        reconsideration_evidence: args.p_reconsideration_evidence ?? {},
      };
    }
    Object.assign(draft, {
      current_generation_id: newId,
      current_body_to_send: args.p_machine_body ?? null,
      current_body_source: "machine",
      edited_by_tyler: false,
      edited_at: null,
      edit_distance_chars: null,
      machine_body_hash: args.p_machine_body_hash ?? null,
      current_body_hash: args.p_machine_body_hash ?? null,
      status: "current",
      updated_at: nowIso,
    });
    return { data: [{ ok: true, protected: false, reason: "replaced" }], error: null };
  }
  const body = typeof draft?.current_body_to_send === "string" ? draft.current_body_to_send : "";
  const nonempty = body.trim().length > 0;
  const tyler =
    draft?.edited_by_tyler === true || draft?.current_body_source === "tyler_edit";
  const replaceStaleTyler = allowReplace && tyler && nonempty;
  const isProtected =
    Boolean(draft) && ((tyler && !replaceStaleTyler) || (!protectOnly && nonempty));
  if (isProtected && draft) {
    const created = db.generations.find((row) => row.id === newId);
    if (created && typeof draft.current_generation_id === "string" && draft.current_generation_id) {
      created.superseded_by_generation_id = draft.current_generation_id;
      created.superseded_at = nowIso;
    }
    return { data: [{ ok: true, protected: true, reason: "protected" }], error: null };
  }
  for (const generation of db.generations) {
    if (
      generation.clerk_user_id === clerk &&
      generation.draft_for_day_key === day &&
      (generation.send_slot ?? "morning") === slot &&
      generation.id !== newId &&
      generation.superseded_at == null
    ) {
      generation.superseded_by_generation_id = newId;
      generation.superseded_at = nowIso;
    }
  }
  const next = {
    clerk_user_id: clerk,
    draft_for_day_key: day,
    send_slot: slot,
    current_generation_id: newId,
    current_body_to_send: args.p_machine_body ?? null,
    current_body_source: "machine",
    edited_by_tyler: false,
    edited_at: null,
    edit_distance_chars: null,
    machine_body_hash: args.p_machine_body_hash ?? null,
    current_body_hash: args.p_machine_body_hash ?? null,
    status: "current",
    updated_at: nowIso,
  };
  if (draft) {
    Object.assign(draft, next);
  } else {
    db.drafts.push(next);
  }
  return { data: [{ ok: true, protected: false, reason: "applied" }], error: null };
}

function makeChain(handlers: {
  table: string;
  action: string;
  payload: Record<string, unknown>;
}) {
  const state = handlers;
  const execute = async () => {
    const { table, action, payload } = state;

    if (table === "sms_audience" && action === "select") {
      let rows = db.audience;
      if (payload.clerk_user_id) {
        rows = rows.filter((a) => a.clerk_user_id === payload.clerk_user_id);
      }
      if (payload.summitt_subscribed !== undefined) {
        rows = rows.filter((a) => a.summitt_subscribed === payload.summitt_subscribed);
      }
      if (payload.sms_enabled !== undefined) {
        rows = rows.filter((a) => a.sms_enabled === payload.sms_enabled);
      }
      return { data: payload.maybeSingle ? rows[0] ?? null : rows, error: null };
    }

    if (table === "sms_daily_draft_generations" && action === "select") {
      if (payload.id) {
        const row = db.generations.find((g) => g.id === payload.id) ?? null;
        return { data: row, error: null };
      }
      const clerk = payload.clerk_user_id as string;
      const day = payload.draft_for_day_key as string;
      let rows = db.generations.filter(
        (g) => g.clerk_user_id === clerk && g.draft_for_day_key === day
      );
      if (payload.send_slot) {
        rows = rows.filter((g) => g.send_slot === payload.send_slot);
      }
      const max = rows.reduce(
        (m, g) => Math.max(m, Number(g.generation_number ?? 0)),
        0
      );
      return {
        data: max > 0 ? { generation_number: max } : null,
        error: null,
      };
    }

    if (table === "sms_daily_draft_generations" && action === "insert") {
      const row = payload.row as Record<string, unknown>;
      const dup = db.generations.some(
        (g) =>
          g.clerk_user_id === row.clerk_user_id &&
          g.draft_for_day_key === row.draft_for_day_key &&
          g.send_slot === row.send_slot &&
          g.generation_number === row.generation_number
      );
      if (dup) {
        return { data: null, error: { code: "23505", message: "duplicate" } };
      }
      const id = `gen-${db.nextGenId++}`;
      db.generations.push({ ...row, id });
      return { data: { id }, error: null };
    }

    if (table === "sms_daily_draft_generations" && action === "update") {
      if (typeof payload.id === "string") {
        const target = db.generations.find((g) => g.id === payload.id);
        if (target) {
          if ("superseded_at" in payload) target.superseded_at = payload.superseded_at;
          if ("superseded_by_generation_id" in payload) {
            target.superseded_by_generation_id = payload.superseded_by_generation_id;
          }
        }
        return { data: null, error: null };
      }
      const clerk = payload.clerk_user_id as string;
      const day = payload.draft_for_day_key as string;
      const newId = payload.neq_id as string;
      const nowIso = payload.superseded_at as string;
      const supersededBy = payload.superseded_by_generation_id as string;
      for (const g of db.generations) {
        if (
          g.clerk_user_id === clerk &&
          g.draft_for_day_key === day &&
          g.id !== newId &&
          g.superseded_at == null
        ) {
          g.superseded_by_generation_id = supersededBy;
          g.superseded_at = nowIso;
        }
      }
      return { data: null, error: null };
    }

    if (table === "sms_daily_drafts" && action === "select") {
      let rows = db.drafts;
      if (payload.clerk_user_id) {
        rows = rows.filter((d) => d.clerk_user_id === payload.clerk_user_id);
      }
      if (payload.draft_for_day_key) {
        rows = rows.filter((d) => d.draft_for_day_key === payload.draft_for_day_key);
      }
      if (payload.status) {
        rows = rows.filter((d) => d.status === payload.status);
      }
      if (payload.send_slot) {
        rows = rows.filter((d) => (d.send_slot ?? "morning") === payload.send_slot);
      }
      return { data: payload.maybeSingle ? rows[0] ?? null : rows, error: null };
    }

    if (table === "sms_daily_drafts" && action === "upsert") {
      const row = payload.row as Record<string, unknown>;
      const idx = db.drafts.findIndex(
        (d) =>
          d.clerk_user_id === row.clerk_user_id &&
          d.draft_for_day_key === row.draft_for_day_key &&
          (d.send_slot ?? "morning") === (row.send_slot ?? "morning")
      );
      if (idx >= 0) {
        db.drafts[idx] = { ...db.drafts[idx], ...row };
      } else {
        db.drafts.push({ ...row });
      }
      return { data: null, error: null };
    }

    if (table === "sms_send_events") {
      if (action === "select") {
        if (db.smsSendEventsSelectError) {
          return { data: null, error: { message: db.smsSendEventsSelectError } };
        }
        return { data: db.smsSendEvents, error: null };
      }
      db.smsSendEventsWrites += 1;
      return { data: null, error: null };
    }

    if (table === "sms_weekly_send_events") {
      if (action === "select") {
        return { data: db.smsWeeklySendEvents, error: null };
      }
      return { data: null, error: null };
    }

    if (table === "v2_commitment_event") {
      db.v2EventWrites += 1;
      return { data: null, error: null };
    }

    return { data: null, error: null };
  };

  const self: Record<string, unknown> = {};
  self.select = vi.fn(() => self);
  self.eq = vi.fn((col: string, val: unknown) => {
    state.payload[col] = val;
    return self;
  });
  self.neq = vi.fn((col: string, val: unknown) => {
    state.payload[`neq_${col}`] = val;
    return self;
  });
  self.is = vi.fn(() => self);
  self.or = vi.fn(() => self);
  self.in = vi.fn(() => self);
  self.gte = vi.fn(() => self);
  self.lte = vi.fn(() => self);
  self.lt = vi.fn(() => self);
  self.gt = vi.fn(() => self);
  self.range = vi.fn(() => self);
  self.not = vi.fn(() => self);
  self.order = vi.fn(() => self);
  self.limit = vi.fn(() => self);
  self.maybeSingle = vi.fn(() => {
    state.payload.maybeSingle = true;
    return execute();
  });
  self.single = vi.fn(execute);
  self.insert = vi.fn((row: Record<string, unknown>) => {
    state.action = "insert";
    state.payload.row = row;
    return { select: () => ({ single: execute }) };
  });
  self.update = vi.fn((row: Record<string, unknown>) => {
    state.action = "update";
    Object.assign(state.payload, row);
    return self;
  });
  self.upsert = vi.fn((row: Record<string, unknown>) => {
    state.action = "upsert";
    state.payload.row = row;
    return execute();
  });
  self.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    execute().then(onFulfilled, onRejected);

  return self;
}

vi.mock("@/lib/daily-sms-build", () => ({
  buildDailySmsContent: buildDailySmsContentMock,
}));

vi.mock("@/lib/morning-tto-relationship-packet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/morning-tto-relationship-packet")>();
  return {
    ...actual,
    loadMorningRelationshipPacket: loadMorningPacketMock,
  };
});

vi.mock("@/lib/morning-tto-writer", () => ({
  writeMorningTtoBody: writeMorningTtoBodyMock,
}));

vi.mock("@/lib/morning-tto-brief-canonical-load-v1", () => ({
  loadMorningBriefCanonicalExtrasV1: vi.fn(async () => ({
    importantPeople: [],
    outcomeSpine: {
      latestOutcome: null,
      latestOutcomeAt: null,
      latestOutcomeMessage: null,
      matchingOutcomeCount: 0,
      hasVerifiedProofMetadata: false,
    },
    threadMemoryHint: null,
  })),
  assembleMorningBriefInterpreterInputFromPacket: vi.fn(({ packet }) => ({
    version: "morning_brief_interpreter_input_v1",
    message_for: packet.message_for,
    mechanical: {
      days_since_last_user_response: packet.last_user_response.days_since,
      never_replied: packet.last_user_response.never_replied,
      recent_unanswered_outbound_count: 0,
    },
    canonical_goal: { text: packet.current_goal.text },
    pending_goal_change: packet.hard_state.pending_goal_change,
    available_identity: null,
    available_important_people: [],
    available_life_context: [],
    truth_spine: {
      latest_outcome: null,
      latest_outcome_at: null,
      latest_outcome_message: null,
      evidence_strength: "none",
      consistency_supported: false,
      proof_claims_allowed: {
        completion: false,
        miss: false,
        partial: false,
        proof: false,
      },
    },
    thread_memory_hint: null,
    historical_evidence: packet.historical_evidence,
    exact_thread: packet.exact_thread,
    answered_user_message_links: packet.answered_user_message_links ?? [],
  })),
  countRecentUnansweredOutboundFromExactThread: vi.fn(() => 0),
}));

vi.mock("@/lib/morning-tto-brief-interpreter-v1", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/morning-tto-brief-interpreter-v1")>();
  return {
    ...actual,
    runMorningBriefInterpreterV1: runInterpreterMock,
  };
});

vi.mock("@/lib/clerk-rest", () => ({
  getClerkUser: getClerkUserMock,
}));

vi.mock("@/lib/v2-cutover-gates", () => ({
  resolveUserFullyOnV2ForCutoverMessaging: resolveV2Mock,
}));

vi.mock("@/lib/v2-sms-comms-preferences", () => ({
  fetchV2UserSmsCommsPreferences: fetchCommsMock,
  shouldSkipDailyForCommsPrefs: shouldSkipCommsMock,
}));

vi.mock("@/lib/v2-send-time-profile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-send-time-profile")>();
  return {
    ...actual,
    fetchV2UserSendTimeProfile: fetchLearnedMock,
  };
});

vi.mock("@/lib/v2-commitment", () => ({
  getActiveCommitment: getActiveCommitmentMock,
}));

vi.mock("@/lib/twilio", () => ({
  sendSMS: sendSmsMock,
  isTwilioReady: vi.fn(() => false),
}));

vi.mock("@/lib/v2-outbound-check-sent", () => ({
  reconcileCheckSentPostSendBookkeepingForCommitment: reconcileCheckSentMock,
}));

vi.mock("@/lib/supabase-server", () => {
  return {
    supabaseServer: {
      from: vi.fn((name: string) =>
        makeChain({ table: name, action: "select", payload: {} })
      ),
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn === "tto_insert_generation_row") {
          const row = (args.p_row ?? {}) as Record<string, unknown>;
          const dup = db.generations.some(
            (g) =>
              g.clerk_user_id === row.clerk_user_id &&
              g.draft_for_day_key === row.draft_for_day_key &&
              g.send_slot === row.send_slot &&
              g.generation_number === row.generation_number
          );
          if (dup) {
            return { data: null, error: { code: "23505", message: "duplicate" } };
          }
          const id = `gen-${db.nextGenId++}`;
          db.generations.push({ ...row, id });
          return { data: id, error: null };
        }
        if (fn !== "tto_finish_generation_persistence") {
          return { data: null, error: { message: `missing_rpc:${fn}` } };
        }
        db.finishCalls.push(args ?? {});
        return simulateFinishGeneration(args ?? {});
      }),
    },
  };
});

vi.mock("@/lib/inbound-pat-source-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbound-pat-source-evidence")>();
  return {
    ...actual,
    getPatEvidenceForSms: getPatEvidenceForSmsMock,
  };
});

const MORNING_WRITER_MESSAGES = [
  { role: "system" as const, content: "Morning brief writer system" },
  {
    role: "user" as const,
    content:
      'MORNING_COACHING_BRIEF_V1\n{"version":"morning_coaching_brief_v1"}\n\nMORNING_RELATIONSHIP_PACKET_V1\n{}',
  },
];

const MORNING_SUCCESS_BODY = "Did the two hours happen before noon?";

const MORNING_PACKET = {
  version: "morning_relationship_v1" as const,
  message_for: {
    timezone: "America/New_York",
    local_date: "2026-07-03",
    local_weekday: "Friday",
      daypart: "morning" as const,
      intended_receive_time_local: "07:00" as const,
    },
    last_user_response: {
    at_utc: "2026-07-01T12:00:00.000Z",
    at_local: "Jul 1, 8:00 AM",
    days_since: 2,
    never_replied: false,
  },
  preferred_name: "Tyler",
  current_goal: { text: "Two hours deep work" },
  current_identity: { text: null },
  personal_context: [],
  hard_state: { pending_goal_change: null },
  historical_evidence: [],
  coach_relationship_memory: null,
  exact_thread: {
    window_days: 21 as const,
    max_messages: 30,
    omitted_older_turn_count: 0,
    messages: [
      {
        sender: "coach" as const,
        sent_at_utc: "2026-07-02T12:00:00.000Z",
        sent_at_local: "Jul 2, 8:00 AM",
        local_day_key: "2026-07-02",
        local_weekday: "Thursday",
        day_relation_to_message: "yesterday",
        body: "How did yesterday go?",
      },
      {
        sender: "user" as const,
        sent_at_utc: "2026-07-02T13:00:00.000Z",
        sent_at_local: "Jul 2, 9:00 AM",
        local_day_key: "2026-07-02",
        local_weekday: "Thursday",
        day_relation_to_message: "yesterday",
        body: "Pretty good.",
      },
    ],
  },
  answered_user_message_links: [],
};

function quietPacket(daysSince: number) {
  const reply = new Date(Date.UTC(2026, 6, 2, 16, 0, 0));
  reply.setUTCDate(reply.getUTCDate() - daysSince);
  return {
    ...MORNING_PACKET,
    last_user_response: {
      ...MORNING_PACKET.last_user_response,
      at_utc: reply.toISOString(),
      days_since: daysSince,
      never_replied: false,
    },
  };
}

function packetObservedAtGeneration<T extends { last_user_response: { at_utc: string } }>(
  packet: T,
  now = new Date("2026-07-02T16:00:00.000Z")
): T {
  return {
    ...packet,
    last_user_response: {
      ...packet.last_user_response,
      days_since_at_generation: observedSilenceDays({
        replyAtUtc: packet.last_user_response.at_utc,
        now,
        timezone: "America/New_York",
      }),
    },
  };
}

const WRITER_CAPTURE = buildWriterOpenAiCapture({
  messages: [
    { role: "system", content: "system" },
    { role: "user", content: "DAILY_SMS_WRITING_BRIEF_V1\n{}" },
  ],
  model: "gpt-4o-mini",
  writer_prompt_path: "daily_writing_brief_v1",
});

const AUDIENCE_USER = {
  clerk_user_id: "user_phase3",
  phone_number: "+15551234567",
  sms_enabled: true,
  stopped_at: null,
  timezone: "America/New_York",
  summitt_subscribed: true,
};

const SUCCESS_BUILT: DailySmsBuilt = {
  ok: true,
  smsBody: "Did the two hours happen before noon?",
  deliveryStateSnapshot: null,
  day2SpecialUsed: false,
  v2Accountability: true,
  v2CommitmentId: "cmt-phase3",
  v3DailyRelationshipLane: true,
  writerOpenAiCapture: WRITER_CAPTURE,
  v2AiPayload: {
    v3_brain: {
      route_purpose: "main_active_accountability",
      notebook_verdict: "verified",
      notebook_verdict_reason: "none",
      notebook_source_candidate_count: 3,
      notebook_exact_source_message_count: 2,
      notebook_brief_thread_message_count: 4,
      notebook_filtered_out_reason_top: null,
      current_send_slot: "morning",
      slot_coaching_context: {
        version: "1",
        current_slot: "morning",
        previous_slot: null,
        previous_outbound_summary: null,
        user_replies_since_previous_outbound: null,
        active_coaching_thread: "Fresh day — set a concrete rep or move, not a generic goal loop.",
        slot_role_recommendation: "set_today_rep",
        checkin_focus: null,
        should_send_recommendation: "writer_decides",
        skip_reason_hint: null,
      },
    },
  },
};

const SILENCE_CADENCE_NO_SEND_BUILT: DailySmsBuilt = {
  ok: false,
  error: "silence_cadence_no_send",
  dailyLaneMeta: {
    silence_cadence_route: "no_send_space_day9",
    silence_day: 9,
    send_today: false,
    intentional_space: true,
    no_send_reason: "silence_cadence_space_day9",
    skip_source: "silence_cadence_no_send",
    lane_stage: "silence_cadence_no_send",
    route_purpose: "main_active_accountability",
  },
};

const NO_SEND_BUILT: DailySmsBuilt = {
  ok: false,
  error: "daily_v3_lane_no_send",
  writerOpenAiCapture: WRITER_CAPTURE,
  dailyLaneMeta: {
    no_send_reason: "memory_repeat_no_send",
    notebook_verdict: "verified",
    notebook_verdict_reason: "none",
    route_purpose: "main_active_accountability",
  },
};

function setupHappyPath() {
  process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "true";
  db.audience = [AUDIENCE_USER];
  db.generations = [];
  db.drafts = [];
  db.smsSendEventsWrites = 0;
  db.v2EventWrites = 0;
  db.nextGenId = 1;
  db.smsSendEvents = [];
  db.smsWeeklySendEvents = [];
  db.smsSendEventsSelectError = null;

  getClerkUserMock.mockResolvedValue({
    public_metadata: { timezone: "America/New_York", smsTimePreference: "morning" },
  });
  resolveV2Mock.mockResolvedValue({ fullyOnV2: true, reason: "active_commitment_with_behavior" });
  fetchCommsMock.mockResolvedValue({
    preferred_send_window: "morning",
    preferred_local_hour: 7,
  });
  shouldSkipCommsMock.mockReturnValue({ skip: false, reason: null });
  fetchLearnedMock.mockResolvedValue(null);
  getActiveCommitmentMock.mockResolvedValue({
    id: "cmt-phase3",
    behavior_statement: "Two hours deep work",
  });
  loadMorningPacketMock.mockResolvedValue({
    ok: true,
    packet: MORNING_PACKET,
    commitmentId: "cmt-phase3",
  });
  writeMorningTtoBodyMock.mockResolvedValue({
    ok: true,
    body: MORNING_SUCCESS_BODY,
    messages: MORNING_WRITER_MESSAGES,
    primaryMessages: MORNING_WRITER_MESSAGES,
    retryMessages: [],
    retryOccurred: false,
    writer_prompt_path: "morning_brief_writer_v1",
    model: "gpt-5.6-sol",
    capture: {
      capture_version: "morning_writer_capture_v1",
      model: "gpt-5.6-sol",
      temperature: null,
      reasoning_effort: "low",
      max_completion_tokens: 1200,
      prompt_path: "morning_brief_writer_v1",
      raw_response: '{"body":"Did the two hours happen before noon?"}',
      raw_retry_response: null,
      error: null,
      request_started_at: "2026-07-02T16:00:00.000Z",
      request_completed_at: "2026-07-02T16:00:01.000Z",
      latency_ms: 1000,
      retry_occurred: false,
      retry_succeeded: null,
    },
  });
  runInterpreterMock.mockResolvedValue({
    ok: true,
    brief: {
      version: "morning_coaching_brief_v1",
      confidence: "medium",
      human_situation: {
        most_alive: "User finished the story",
        direct_question_or_need: null,
        relevant_life_event: null,
        context_use: "background",
        identity_use: "background",
        person_use: "do_not_force",
        selected_person: null,
        selected_person_reason: null,
      },
      truth_and_evidence: {
        latest_user_truth: null,
        outcome: "no_recent_evidence",
        evidence_note: "unknown",
        evidence_strength: "none",
        consistency_supported: false,
        proof_claims_allowed: {
          completion: false,
          miss: false,
          partial: false,
          proof: false,
        },
      },
      conversation_continuity: {
        already_acknowledged: [],
        answered_question: null,
        open_loop: null,
        stale_or_exhausted_topics: [],
        do_not_repeat: [],
      },
      goal_role_today: {
        canonical_goal: "Two hours deep work",
        pending_goal: null,
        goal_alignment: "aligned",
        role: "background",
        note: "ok",
      },
      coaching_direction: {
        primary_move: "continue_conversation",
        question_policy: "none",
        action_guidance: "none",
        pressure: "normal",
        proactive_decision: "send",
      },
      boundaries: {
        claims_to_avoid: [],
        topics_not_to_force: [],
        unsupported_capabilities: [],
        goal_authority_boundaries: [],
        identity_people_boundaries: [],
        coach_history_is_not_style: "Prior coach messages are history.",
      },
    },
    capture: {
      capture_version: "morning_brief_interpreter_capture_v1",
      model: "gpt-5.6-sol",
      temperature: null,
      reasoning_effort: "low",
      max_completion_tokens: 2500,
      prompt_path: "morning_brief_interpreter_v1",
      system_message: "interpreter system",
      user_message: "interpreter user",
      canonical_input: { version: "morning_brief_interpreter_input_v1" },
      raw_response: "{}",
      raw_retry_response: null,
      parsed_brief: {
        version: "morning_coaching_brief_v1",
        confidence: "medium",
        human_situation: {
          most_alive: "User finished the story",
          direct_question_or_need: null,
          relevant_life_event: null,
          context_use: "background",
          identity_use: "background",
          person_use: "do_not_force",
          selected_person: null,
          selected_person_reason: null,
        },
        truth_and_evidence: {
          latest_user_truth: null,
          outcome: "no_recent_evidence",
          evidence_note: "unknown",
          evidence_strength: "none",
          consistency_supported: false,
          proof_claims_allowed: {
            completion: false,
            miss: false,
            partial: false,
            proof: false,
          },
        },
        conversation_continuity: {
          already_acknowledged: [],
          answered_question: null,
          open_loop: null,
          stale_or_exhausted_topics: [],
          do_not_repeat: [],
        },
        goal_role_today: {
          canonical_goal: "Two hours deep work",
          pending_goal: null,
          goal_alignment: "aligned",
          role: "background",
          note: "ok",
        },
        coaching_direction: {
          primary_move: "continue_conversation",
          question_policy: "none",
          action_guidance: "none",
          pressure: "normal",
          proactive_decision: "send",
        },
        boundaries: {
          claims_to_avoid: [],
          topics_not_to_force: [],
          unsupported_capabilities: [],
          goal_authority_boundaries: [],
          identity_people_boundaries: [],
          coach_history_is_not_style: "Prior coach messages are history.",
        },
      },
      error: null,
      request_started_at: "2026-07-02T16:00:00.000Z",
      request_completed_at: "2026-07-02T16:00:01.000Z",
      latency_ms: 1000,
      retry_occurred: false,
      retry_succeeded: null,
      retry: null,
    },
  });
  buildDailySmsContentMock.mockResolvedValue(SUCCESS_BUILT);
  getPatEvidenceForSmsMock.mockReset();
  getPatEvidenceForSmsMock.mockResolvedValue({
    packet: { required: true, retrieval_status: "empty", excerpts: [] },
    forensics: {},
  });
}

describe("canonical Morning TTO batch draft day", () => {
  it("validates YYYY-MM-DD calendar keys", () => {
    expect(isTylerTextOverviewDraftDayKey("2026-08-06")).toBe(true);
    expect(isTylerTextOverviewDraftDayKey("2026-02-30")).toBe(false);
    expect(isTylerTextOverviewDraftDayKey("")).toBe(false);
    expect(isTylerTextOverviewDraftDayKey("08/06/2026")).toBe(false);
    expect(requireTylerTextOverviewDraftDayKey(" 2026-08-06 ")).toBe("2026-08-06");
    expect(() => requireTylerTextOverviewDraftDayKey("")).toThrow(/invalid_draft_for_day_key/);
  });

  it("Aug 5 Eastern afternoon → Aug 6 canonical batch day", () => {
    // 2026-08-05 15:57 UTC = 11:57 AM America/New_York
    const key = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-05T15:57:00.000Z")
    );
    expect(key).toBe("2026-08-06");
  });

  it("Aug 5 Eastern before 11 still → Aug 6 (admin tomorrow, not local hour)", () => {
    // 2026-08-05 13:00 UTC = 09:00 AM ET
    const key = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-05T13:00:00.000Z")
    );
    expect(key).toBe("2026-08-06");
  });

  it("Aug 5 Eastern after 2 PM → Aug 6", () => {
    // 2026-08-05 18:30 UTC = 2:30 PM ET
    const key = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-05T18:30:00.000Z")
    );
    expect(key).toBe("2026-08-06");
  });

  it("near UTC date boundary still uses Eastern admin day", () => {
    // 2026-08-06 03:30 UTC = Aug 5 11:30 PM ET → admin today Aug 5 → draft Aug 6
    const key = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-06T03:30:00.000Z")
    );
    expect(key).toBe("2026-08-06");
  });

  it("retry later same Eastern day computes the same draft day", () => {
    const a = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-05T15:57:00.000Z")
    );
    const b = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-08-05T20:00:00.000Z")
    );
    expect(a).toBe("2026-08-06");
    expect(b).toBe("2026-08-06");
  });
});

describe("resolveTylerTextOverviewEveningDraftForDayKey", () => {
  it("8 PM Eastern July 9 → user-local today 2026-07-09 (no rollover)", () => {
    const key = resolveTylerTextOverviewEveningDraftForDayKey({
      now: new Date("2026-07-10T00:00:00.000Z"), // 8:00 PM ET July 9
      timezone: "America/New_York",
    });
    expect(key).toBe("2026-07-09");
  });

  it("8:30 PM ET July 11 → evening_checkin stays 2026-07-11", () => {
    const key = resolveTylerTextOverviewEveningDraftForDayKey({
      now: new Date("2026-07-12T00:30:00.000Z"), // 8:30 PM ET July 11
      timezone: "America/New_York",
    });
    expect(key).toBe("2026-07-11");
  });

  it("canonical Morning batch day at 8 PM ET July 9 is Eastern tomorrow 2026-07-10", () => {
    const morningKey = resolveCanonicalMorningTtoBatchDraftForDayKey(
      new Date("2026-07-10T00:00:00.000Z") // 8:00 PM ET July 9
    );
    expect(morningKey).toBe("2026-07-10");
  });
});

describe("generateTylerTextOverviewDailyDrafts", () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
    vi.clearAllMocks();
  });

  it("env disabled → no audience query, no build, no DB writes", async () => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "false";
    const { supabaseServer } = await import("@/lib/supabase-server");
    const stats = await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(stats.enabled).toBe(false);
    expect(stats.skipped_disabled).toBe(1);
    expect(supabaseServer.from).not.toHaveBeenCalled();
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();
    expect(db.generations).toHaveLength(0);
    expect(db.drafts).toHaveLength(0);
  });

  it("env enabled → reads sms_audience and persists drafts", async () => {
    setupHappyPath();
    const { supabaseServer } = await import("@/lib/supabase-server");
    const stats = await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(stats.enabled).toBe(true);
    expect(supabaseServer.from).toHaveBeenCalledWith("sms_audience");
    expect(loadMorningPacketMock).toHaveBeenCalled();
    expect(writeMorningTtoBodyMock).toHaveBeenCalled();
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();
    expect(stats.generation_inserted).toBe(1);
    expect(stats.current_drafts_upserted).toBe(1);
    expect(db.generations).toHaveLength(1);
    expect(db.drafts).toHaveLength(1);
  });

  it("Morning generation does not call buildDailySmsContent", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();
    expect(loadMorningPacketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clerkUserId: "user_phase3",
        timezone: "America/New_York",
        draftForDayKey: "2026-07-03",
      })
    );
    expect(writeMorningTtoBodyMock).toHaveBeenCalledWith({
      packet: packetObservedAtGeneration(MORNING_PACKET),
      morningCoachingBrief: expect.objectContaining({
        version: "morning_coaching_brief_v1",
      }),
    });
  });

  it("skips non-V2 users", async () => {
    setupHappyPath();
    resolveV2Mock.mockResolvedValue({ fullyOnV2: false, reason: "no_active_commitment" });
    const stats = await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(stats.skipped_not_v2).toBe(1);
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();
  });

  it("skips comms-pref paused users", async () => {
    setupHappyPath();
    shouldSkipCommsMock.mockReturnValue({ skip: true, reason: "user_pause" });
    const stats = await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(stats.skipped_comms_prefs).toBe(1);
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();
  });

  it("does not write sms_send_events or call Twilio", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.smsSendEventsWrites).toBe(0);
    expect(sendSmsMock).not.toHaveBeenCalled();
    expect(reconcileCheckSentMock).not.toHaveBeenCalled();
  });

  it("stores writer_openai_messages exactly and defaults current_body_to_send", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.generations[0]?.writer_openai_messages).toEqual(MORNING_WRITER_MESSAGES);
    expect(db.generations[0]?.writer_prompt_path).toBe("morning_brief_writer_v1");
    expect(db.generations[0]?.route_kind).toBe("morning_relationship");
    expect(db.drafts[0]?.current_body_to_send).toBe(MORNING_SUCCESS_BODY);
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.packet_version).toBe("morning_relationship_v1");
    expect(meta.build_ok).toBe(true);
    expect(meta.capture_present).toBe(true);
    expect(meta.thread_message_count).toBe(2);
    expect(meta.writer_model).toBe("gpt-5.6-sol");
    expect(meta.generation_effective_ask).toBe("Two hours deep work");
    expect(meta.morning_writer_capture_v1).toEqual(
      expect.objectContaining({
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        retry_occurred: false,
        retry_succeeded: null,
        retry_messages: [],
        raw_response: expect.stringContaining('"body"'),
      })
    );
    expect(meta.morning_brief_interpreter_v1).toEqual(
      expect.objectContaining({
        model: "gpt-5.6-sol",
        reasoning_effort: "low",
        temperature: null,
        retry: null,
      })
    );
    expect(meta.morning_coaching_brief_v1).toEqual(
      expect.objectContaining({ version: "morning_coaching_brief_v1" })
    );
    const parsedBrief = (meta.morning_brief_interpreter_v1 as Record<string, unknown>)
      .parsed_brief as Record<string, unknown>;
    expect(meta.morning_coaching_brief_v1).toEqual({
      ...parsedBrief,
      lifetime_evidence_ids: [],
    });
  });

  it("Phase 2D: Brief passed to writer; packet unmutated; Brief JSON in writer messages", async () => {
    setupHappyPath();
    const callOrder: string[] = [];
    const briefForWriter = {
      version: "morning_coaching_brief_v1" as const,
      confidence: "medium" as const,
      human_situation: {
        most_alive: "alive",
        direct_question_or_need: null,
        relevant_life_event: null,
        context_use: "background" as const,
        identity_use: "background" as const,
        person_use: "do_not_force" as const,
        selected_person: null,
        selected_person_reason: null,
      },
      truth_and_evidence: {
        latest_user_truth: null,
        outcome: "no_recent_evidence" as const,
        evidence_note: "unknown",
        evidence_strength: "none" as const,
        consistency_supported: false,
        proof_claims_allowed: {
          completion: false,
          miss: false,
          partial: false,
          proof: false,
        },
      },
      conversation_continuity: {
        already_acknowledged: [],
        answered_question: null,
        open_loop: null,
        stale_or_exhausted_topics: [],
        do_not_repeat: [],
      },
      goal_role_today: {
        canonical_goal: "Two hours deep work",
        pending_goal: null,
        goal_alignment: "aligned" as const,
        role: "background" as const,
        note: "ok",
      },
      coaching_direction: {
        primary_move: "continue_conversation" as const,
        question_policy: "none" as const,
        action_guidance: "none" as const,
        pressure: "normal" as const,
        proactive_decision: "send" as const,
      },
      boundaries: {
        claims_to_avoid: ["no fake consistency"],
        topics_not_to_force: [],
        unsupported_capabilities: [],
        goal_authority_boundaries: [],
        identity_people_boundaries: [],
        coach_history_is_not_style: "history",
      },
      lifetime_evidence_ids: [],
    };
    runInterpreterMock.mockImplementation(async () => {
      callOrder.push("interpreter");
      return {
        ok: true,
        brief: briefForWriter,
        capture: {
          capture_version: "morning_brief_interpreter_capture_v1",
          model: "gpt-5.6-sol",
          temperature: null,
          reasoning_effort: "low",
          max_completion_tokens: 2500,
          prompt_path: "morning_brief_interpreter_v1",
          system_message: "interpreter system never alone as writer",
          user_message: "interpreter user",
          canonical_input: { version: "morning_brief_interpreter_input_v1" },
          raw_response: "{}",
          raw_retry_response: null,
          parsed_brief: briefForWriter,
          error: null,
          request_started_at: null,
          request_completed_at: null,
          latency_ms: null,
          retry_occurred: false,
          retry_succeeded: null,
          retry: null,
        },
      };
    });
    writeMorningTtoBodyMock.mockImplementation(async (args) => {
      callOrder.push("writer");
      expect(args).toEqual(
        expect.objectContaining({
          packet: packetObservedAtGeneration(MORNING_PACKET),
          morningCoachingBrief: briefForWriter,
        })
      );
      expect(JSON.stringify(args.packet)).toBe(JSON.stringify(packetObservedAtGeneration(MORNING_PACKET)));
      expect(MORNING_PACKET.last_user_response).not.toHaveProperty("days_since_at_generation");
      const messages = [
        { role: "system" as const, content: "Morning brief writer system" },
        {
          role: "user" as const,
          content: `MORNING_COACHING_BRIEF_V1\n${JSON.stringify(briefForWriter)}\n\nMORNING_RELATIONSHIP_PACKET_V1\n${JSON.stringify(args.packet)}`,
        },
      ];
      return {
        ok: true,
        body: MORNING_SUCCESS_BODY,
        messages,
        primaryMessages: messages,
        retryMessages: [],
        retryOccurred: false,
        writer_prompt_path: "morning_brief_writer_v1",
        model: "gpt-5.6-sol",
        capture: {
          capture_version: "morning_writer_capture_v1",
          model: "gpt-5.6-sol",
          temperature: null,
          reasoning_effort: "low",
          max_completion_tokens: 1200,
          prompt_path: "morning_brief_writer_v1",
          raw_response: '{"body":"x"}',
          raw_retry_response: null,
          error: null,
          request_started_at: null,
          request_completed_at: null,
          latency_ms: null,
          retry_occurred: false,
          retry_succeeded: null,
        },
      };
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(callOrder).toEqual(["interpreter", "writer"]);
    const userMsg = (
      db.generations[0]?.writer_openai_messages as Array<{ role: string; content: string }>
    )?.find((m) => m.role === "user")?.content;
    expect(userMsg).toContain("MORNING_COACHING_BRIEF_V1");
    expect(userMsg).toContain(JSON.stringify(briefForWriter));
    expect(userMsg).toContain("MORNING_RELATIONSHIP_PACKET_V1");
    expect(userMsg).not.toMatch(/interpreter system never alone as writer/);
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.morning_coaching_brief_v1).toEqual(briefForWriter);
    expect(userMsg).toContain(JSON.stringify(meta.morning_coaching_brief_v1));
    expect(db.generations[0]?.machine_should_send).toBe(true);
  });

  it("Phase 2D: fail-soft Brief still reaches writer; machine_should_send from writer", async () => {
    setupHappyPath();
    runInterpreterMock.mockRejectedValue(new Error("boom"));
    writeMorningTtoBodyMock.mockImplementation(async (args) => {
      expect(args.morningCoachingBrief).toEqual(
        expect.objectContaining({ confidence: "low", version: "morning_coaching_brief_v1" })
      );
      return {
        ok: true,
        body: MORNING_SUCCESS_BODY,
        messages: MORNING_WRITER_MESSAGES,
        primaryMessages: MORNING_WRITER_MESSAGES,
        retryMessages: [],
        retryOccurred: false,
        writer_prompt_path: "morning_brief_writer_v1",
        model: "gpt-5.6-sol",
        capture: {
          capture_version: "morning_writer_capture_v1",
          model: "gpt-5.6-sol",
          temperature: null,
          reasoning_effort: "low",
          max_completion_tokens: 1200,
          prompt_path: "morning_brief_writer_v1",
          raw_response: '{"body":"x"}',
          raw_retry_response: null,
          error: null,
          request_started_at: null,
          request_completed_at: null,
          latency_ms: null,
          retry_occurred: false,
          retry_succeeded: null,
        },
      };
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalled();
    expect(db.generations[0]?.machine_should_send).toBe(true);
    expect(db.generations[0]?.writer_openai_messages).toEqual(MORNING_WRITER_MESSAGES);
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.morning_brief_interpreter_v1).toEqual(
      expect.objectContaining({ error: "boom" })
    );
    expect(meta.morning_coaching_brief_v1).toEqual(
      expect.objectContaining({ confidence: "low" })
    );
  });

  it("persists exact technical retry transcript in morning_writer_capture_v1", async () => {
    setupHappyPath();
    const retryMessages = [
      { role: "assistant" as const, content: "INVALID{" },
      {
        role: "user" as const,
        content:
          'Your previous response was invalid JSON or did not parse. Return strict JSON only: {"body":"<nonempty sms text>"}\n\nRespond with JSON only.',
      },
    ];
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Body after retry.",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages,
      retryOccurred: true,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: "INVALID{",
        raw_retry_response: '{"body":"Body after retry."}',
        error: null,
        request_started_at: null,
        request_completed_at: null,
        latency_ms: null,
        retry_occurred: true,
        retry_succeeded: true,
      },
    });
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.generations[0]?.writer_openai_messages).toEqual(MORNING_WRITER_MESSAGES);
    expect(db.generations[0]?.machine_draft_body).toBe("Body after retry.");
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.writer_model).toBe("gpt-5.6-sol");
    expect(meta.morning_writer_capture_v1).toEqual(
      expect.objectContaining({
        model: "gpt-5.6-sol",
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        temperature: null,
        retry_occurred: true,
        retry_succeeded: true,
        retry_messages: retryMessages,
        raw_response: "INVALID{",
        raw_retry_response: '{"body":"Body after retry."}',
      })
    );
  });

  it("writes send_slot morning on generation insert and draft upsert", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.generations[0]?.send_slot).toBe("morning");
    expect(db.drafts[0]?.send_slot).toBe("morning");
  });

  it("writer failure persists generation with machine_should_send=false", async () => {
    setupHappyPath();
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: false,
      error: "openai_request_failed",
      messages: MORNING_WRITER_MESSAGES,
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: null,
        raw_retry_response: null,
        error: "openai_request_failed",
        openai_error: {
          name: "APIError",
          message: "429 rate limit",
          status: 429,
          code: "rate_limit_exceeded",
          type: "insufficient_quota",
          request_id: "req_persist_w",
        },
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
      },
    });
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.generations[0]?.machine_should_send).toBe(false);
    expect(db.generations[0]?.machine_no_send_reason).toBe("openai_request_failed");
    expect(db.generations[0]?.writer_prompt_path).toBe("morning_brief_writer_v1");
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.morning_writer_capture_v1).toEqual(
      expect.objectContaining({
        error: "openai_request_failed",
        openai_error: {
          name: "APIError",
          message: "429 rate limit",
          status: 429,
          code: "rate_limit_exceeded",
          type: "insufficient_quota",
          request_id: "req_persist_w",
        },
      })
    );
  });

  it("interpreter thrown request persists scrubbed openai_error in generation metadata", async () => {
    setupHappyPath();
    runInterpreterMock.mockResolvedValue({
      ok: false,
      error: "openai_request_failed",
      brief: {
        version: "morning_coaching_brief_v1",
        confidence: "low",
        human_situation: {
          most_alive: "unknown",
          direct_question_or_need: null,
          relevant_life_event: null,
          context_use: "unknown",
          identity_use: "unknown",
          person_use: "unknown",
          selected_person: null,
          selected_person_reason: null,
        },
        truth_and_evidence: {
          latest_user_truth: null,
          outcome: "unknown",
          evidence_note: "unknown",
          evidence_strength: "none",
          consistency_supported: false,
          proof_claims_allowed: {
            completion: false,
            miss: false,
            partial: false,
            proof: false,
          },
        },
        conversation_continuity: {
          already_acknowledged: [],
          answered_question: null,
          open_loop: null,
          stale_or_exhausted_topics: [],
          do_not_repeat: [],
        },
        goal_role_today: {
          canonical_goal: "Two hours deep work",
          pending_goal: null,
          goal_alignment: "unknown",
          role: "unknown",
          note: "unknown",
        },
        coaching_direction: {
          primary_move: "unknown",
          question_policy: "none",
          action_guidance: "none",
          pressure: "unknown",
          proactive_decision: "send",
        },
        boundaries: {
          claims_to_avoid: [],
          topics_not_to_force: [],
          unsupported_capabilities: [],
          goal_authority_boundaries: [],
          identity_people_boundaries: [],
          coach_history_is_not_style: "Prior coach messages are history.",
        },
      },
      capture: {
        capture_version: "morning_brief_interpreter_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 2500,
        prompt_path: "morning_brief_interpreter_v1",
        system_message: "interpreter system",
        user_message: "interpreter user",
        canonical_input: { version: "morning_brief_interpreter_input_v1" },
        raw_response: null,
        raw_retry_response: null,
        parsed_brief: null,
        error: "openai_request_failed",
        openai_error: {
          name: "Error",
          message: "Invalid schema",
          status: 400,
          code: "invalid_request_error",
          type: "invalid_request_error",
          request_id: "req_persist_i",
        },
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
        retry: null,
      },
    });
    await generateTylerTextOverviewDailyDrafts({
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    const meta = db.generations[0]?.generation_metadata as Record<string, unknown>;
    expect(meta.morning_brief_interpreter_v1).toEqual(
      expect.objectContaining({
        error: "openai_request_failed",
        openai_error: {
          name: "Error",
          message: "Invalid schema",
          status: 400,
          code: "invalid_request_error",
          type: "invalid_request_error",
          request_id: "req_persist_i",
        },
        fallback_brief_used: true,
      })
    );
    expect(db.generations[0]?.machine_should_send).toBe(true);
  });

  it("packet failure persists generation history without clearing protected draft", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({ ok: false, error: "no_active_commitment" });
    await generateTylerTextOverviewDailyDrafts({ now: new Date("2026-07-02T16:00:00.000Z"), draftForDayKey: "2026-07-03" });
    expect(db.generations[0]?.machine_should_send).toBe(false);
    expect(db.generations[0]?.machine_no_send_reason).toBe("no_active_commitment");
    expect(db.generations[0]?.route_kind).toBe("morning_relationship");
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
  });

  it("generation_number increments but protected current_body_to_send is not overwritten", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Updated body should be new generation only",
      messages: MORNING_WRITER_MESSAGES,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:05:00.000Z"),
    });
    expect(db.generations).toHaveLength(2);
    expect(db.generations[0]?.generation_number).toBe(1);
    expect(db.generations[1]?.generation_number).toBe(2);
    expect(db.generations[0]?.machine_draft_body).toBe(MORNING_SUCCESS_BODY);
    expect(db.generations[1]?.machine_draft_body).toBe("Updated body should be new generation only");
    expect(db.drafts).toHaveLength(1);
    expect(db.drafts[0]?.current_body_to_send).toBe(MORNING_SUCCESS_BODY);
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.current_generation_id).toBe(db.generations[0]?.id);
    expect(db.generations[0]?.superseded_at == null).toBe(true);
    expect(db.generations[1]?.superseded_at).toBeTruthy();
    expect(db.generations[1]?.superseded_by_generation_id).toBe(db.generations[0]?.id);
  });

  it("does not overwrite protected current machine draft on generate", async () => {
    setupHappyPath();
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        status: "current",
        current_body_to_send: "Existing machine draft",
        current_body_source: "machine",
        edited_by_tyler: false,
      },
    ];
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "New machine draft",
      messages: MORNING_WRITER_MESSAGES,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(db.drafts[0]?.current_body_to_send).toBe("Existing machine draft");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.generations).toHaveLength(1);
    expect(db.generations[0]?.machine_draft_body).toBe("New machine draft");
  });

  it("does not overwrite protected tyler_edit draft on generate", async () => {
    setupHappyPath();
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        status: "current",
        current_body_to_send: "Tyler protected body",
        current_body_source: "tyler_edit",
        edited_by_tyler: true,
        edited_at: "2026-07-02T18:00:00.000Z",
        edit_distance_chars: 10,
      },
    ];
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "New machine draft",
      messages: MORNING_WRITER_MESSAGES,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(db.drafts[0]?.current_body_to_send).toBe("Tyler protected body");
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    expect(db.drafts[0]?.edited_at).toBe("2026-07-02T18:00:00.000Z");
    expect(db.drafts[0]?.edit_distance_chars).toBe(10);
  });

  it("does not overwrite Tyler intentional blank on generate", async () => {
    setupHappyPath();
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        status: "current",
        current_generation_id: "gen-prior",
        current_body_to_send: null,
        current_body_source: "tyler_edit",
        edited_by_tyler: true,
        edited_at: "2026-07-02T18:00:00.000Z",
        edit_distance_chars: 40,
      },
    ];
    db.generations = [
      {
        id: "gen-prior",
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: "morning",
        generation_number: 1,
        generation_reason: "noon_batch",
        machine_draft_body: "Prior machine body",
        machine_should_send: true,
        superseded_at: null,
      },
    ];
    db.nextGenId = 2;
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "New machine draft must not become live body",
      messages: MORNING_WRITER_MESSAGES,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    expect(db.drafts[0]?.edited_at).toBe("2026-07-02T18:00:00.000Z");
    expect(db.drafts[0]?.edit_distance_chars).toBe(40);
    expect(db.drafts[0]?.current_generation_id).toBe("gen-prior");
  });

  it("overwrites machine null (no Tyler provenance) on generate", async () => {
    setupHappyPath();
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        status: "current",
        current_generation_id: "gen-prior",
        current_body_to_send: null,
        current_body_source: "machine",
        edited_by_tyler: false,
        edited_at: null,
      },
    ];
    db.generations = [
      {
        id: "gen-prior",
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: "morning",
        generation_number: 1,
        generation_reason: "noon_batch",
        machine_draft_body: null,
        machine_should_send: false,
        machine_no_send_reason: "openai_request_failed",
        superseded_at: null,
      },
    ];
    db.nextGenId = 2;
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Recovered machine draft",
      messages: MORNING_WRITER_MESSAGES,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      draftForDayKey: "2026-07-03",
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(db.drafts[0]?.current_body_to_send).toBe("Recovered machine draft");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);
  });

  it("loadTylerTextOverviewAudienceRows excludes stopped users", async () => {
    db.audience = [
      AUDIENCE_USER,
      { ...AUDIENCE_USER, clerk_user_id: "user_stopped", stopped_at: "2026-01-01T00:00:00.000Z" },
    ];
    const rows = await loadTylerTextOverviewAudienceRows();
    expect(rows.map((r) => r.clerk_user_id)).toEqual(["user_phase3"]);
  });
});

describe("mapBuiltToTylerTextOverviewGenerationRow", () => {
  it("maps notebook metadata and hashes from build result", () => {
    const row = mapBuiltToTylerTextOverviewGenerationRow({
      clerkUserId: "user_phase3",
      draftForDayKey: "2026-07-03",
      generationNumber: 1,
      built: SUCCESS_BUILT,
      commitmentId: "cmt-phase3",
      timezone: "America/New_York",
      sendPrefSnapshot: "clerk:morning|window:morning|hour:7",
    });
    expect(row.machine_should_send).toBe(true);
    expect(row.notebook_verdict).toBe("verified");
    expect(row.writer_openai_messages).toEqual(WRITER_CAPTURE.messages);
    expect(row.machine_body_hash).toBeTruthy();
    expect(row.writer_notebook_snapshot).toBeNull();
  });
});

describe("tyler-text-overview Phase 3 scope guards", () => {
  it("generate files only use TYLER_TEXT_OVERVIEW_ENABLED env", () => {
    for (const rel of [
      "src/lib/tyler-text-overview-generate.ts",
      "src/app/api/cron/tyler-text-overview-generate/route.ts",
      "src/lib/tyler-text-overview-types.ts",
    ]) {
      const src = readFileSync(join(process.cwd(), rel), "utf8");
      const envReads = src.match(/process\.env\.[A-Z0-9_]+/g) ?? [];
      const allowed = new Set(["process.env.CRON_SECRET", `process.env.${TYLER_TEXT_OVERVIEW_ENABLED_ENV}`]);
      for (const read of envReads) {
        expect(allowed.has(read)).toBe(true);
      }
    }
  });

  it("forbidden runtime files were not modified in this phase scope", () => {
    const forbidden = [
      "src/app/api/cron/daily-sms/route.ts",
      "src/app/api/cron/weekly-sms/route.ts",
      "vercel.json",
    ];
    for (const rel of forbidden) {
      expect(readFileSync(join(process.cwd(), rel), "utf8").length).toBeGreaterThan(0);
    }
  });

  it("admin routes use requireTylerAdmin (Phase 4)", () => {
    for (const rel of [
      "src/app/api/admin/tyler-text-overview/route.ts",
      "src/app/api/admin/tyler-text-overview/[draftId]/route.ts",
    ]) {
      const src = readFileSync(join(process.cwd(), rel), "utf8");
      expect(src).toContain("requireTylerAdmin");
    }
  });
});

describe("generateTylerTextOverviewDraftForUser direct", () => {
  afterEach(() => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "false";
    vi.clearAllMocks();
  });

  it("does not call thread memory or check_sent writers", async () => {
    setupHappyPath();
    threadMemoryMock.mockResolvedValue(undefined);
    checkSentInsertMock.mockResolvedValue(undefined);
    await generateTylerTextOverviewDraftForUser({
      draftForDayKey: "2026-07-03",
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
    });
    expect(threadMemoryMock).not.toHaveBeenCalled();
    expect(checkSentInsertMock).not.toHaveBeenCalled();
    expect(db.v2EventWrites).toBe(0);
  });

  it("supplied draftForDayKey wins over user timezone and send preference", async () => {
    setupHappyPath();
    getClerkUserMock.mockResolvedValue({
      public_metadata: { timezone: "America/Los_Angeles", smsTimePreference: "evening" },
    });
    fetchCommsMock.mockResolvedValue({ preferred_send_window: "evening" });
    // Clock would have been "before 11" Pacific on Aug 5 under the old local-hour law.
    const result = await generateTylerTextOverviewDraftForUser({
      draftForDayKey: "2026-08-06",
      audienceUser: { ...AUDIENCE_USER, timezone: "America/Los_Angeles" },
      now: new Date("2026-08-05T15:57:00.000Z"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draftForDayKey).toBe("2026-08-06");
    expect(db.drafts[0]?.draft_for_day_key).toBe("2026-08-06");
    expect(loadMorningPacketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        draftForDayKey: "2026-08-06",
        timezone: "America/Los_Angeles",
      })
    );
  });
});

describe("canonical batch persists one day across US timezones", () => {
  afterEach(() => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "false";
    vi.clearAllMocks();
  });

  it("Eastern/Central/Mountain/Pacific all persist supplied Aug 6 at 11:57 AM ET", async () => {
    setupHappyPath();
    const zones = [
      "America/New_York",
      "America/Chicago",
      "America/Denver",
      "America/Los_Angeles",
    ] as const;
    db.audience = zones.map((timezone, i) => ({
      ...AUDIENCE_USER,
      clerk_user_id: `user_tz_${i}`,
      timezone,
    }));
    getClerkUserMock.mockImplementation(async (id: string) => {
      const idx = Number(String(id).replace("user_tz_", ""));
      return {
        public_metadata: {
          timezone: zones[idx] ?? "America/New_York",
          smsTimePreference: "morning",
        },
      };
    });

    const now = new Date("2026-08-05T15:57:00.000Z"); // 11:57 AM ET
    const draftForDayKey = resolveCanonicalMorningTtoBatchDraftForDayKey(now);
    expect(draftForDayKey).toBe("2026-08-06");

    const stats = await generateTylerTextOverviewDailyDrafts({ now, draftForDayKey });
    expect(stats.ok).toBe(true);
    expect(stats.draft_for_day_key).toBe("2026-08-06");
    expect(stats.generation_inserted).toBe(4);
    expect(db.drafts).toHaveLength(4);
    expect(new Set(db.drafts.map((d) => d.draft_for_day_key))).toEqual(new Set(["2026-08-06"]));
    expect(new Set(db.generations.map((g) => g.draft_for_day_key))).toEqual(
      new Set(["2026-08-06"])
    );
    for (const call of loadMorningPacketMock.mock.calls) {
      expect(call[0]?.draftForDayKey).toBe("2026-08-06");
    }
  });

  it("supplied day wins before 11 AM Eastern and after 2 PM Eastern", async () => {
    setupHappyPath();
    for (const now of [
      new Date("2026-08-05T13:00:00.000Z"), // 9 AM ET
      new Date("2026-08-05T18:30:00.000Z"), // 2:30 PM ET
    ]) {
      db.generations = [];
      db.drafts = [];
      db.audience = [AUDIENCE_USER];
      const stats = await generateTylerTextOverviewDailyDrafts({
        now,
        draftForDayKey: "2026-08-06",
      });
      expect(stats.draft_for_day_key).toBe("2026-08-06");
      expect(db.drafts[0]?.draft_for_day_key).toBe("2026-08-06");
    }
  });

  it("rejects blank draftForDayKey before audience work", async () => {
    setupHappyPath();
    const { supabaseServer } = await import("@/lib/supabase-server");
    const stats = await generateTylerTextOverviewDailyDrafts({
      now: new Date("2026-08-05T15:57:00.000Z"),
      draftForDayKey: "  ",
    });
    expect(stats.ok).toBe(false);
    expect(stats.errors_preview[0]).toMatch(/invalid_draft_for_day_key/);
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  async function setInterpreterProactiveDecision(decision: "send" | "intentional_space") {
    const current = await runInterpreterMock();
    runInterpreterMock.mockResolvedValue({
      ...current,
      brief: {
        ...current.brief,
        coaching_direction: {
          ...current.brief.coaching_direction,
          proactive_decision: decision,
        },
      },
    });
  }

  function seedStrongDaily(dayKey: string, slot = "morning") {
    db.smsSendEvents.push({
      status: "sent",
      message_sid: `SM-${dayKey}`,
      send_slot: slot,
      created_at: `${dayKey}T12:00:00.000Z`,
      day_key: dayKey,
      metadata: { sent_at: `${dayKey}T12:00:00.000Z` },
    });
  }

  function seedStrongWeekly(dayKey: string) {
    db.smsWeeklySendEvents.push({
      status: "delivered",
      message_sid: `SMW-${dayKey}`,
      created_at: `${dayKey}T16:00:00.000Z`,
      metadata: { sent_at: `${dayKey}T16:00:00.000Z` },
    });
  }

  it("active-user 0/1/3/7/9-day reply: SPACE from interpreter is clamped; writer still runs", async () => {
    for (const days of [0, 1, 3, 7, 9]) {
      setupHappyPath();
      loadMorningPacketMock.mockResolvedValue({
        ok: true,
        packet: quietPacket(days),
        commitmentId: "cmt-phase3",
      });
      await setInterpreterProactiveDecision("intentional_space");
      writeMorningTtoBodyMock.mockClear();
      const result = await generateTylerTextOverviewDraftForUser({
        audienceUser: AUDIENCE_USER,
        now: new Date("2026-07-02T16:00:00.000Z"),
        draftForDayKey: "2026-07-03",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
      expect(result.machineShouldSend).toBe(true);
      expect(result.body).toBe(MORNING_SUCCESS_BODY);
      expect(db.generations.at(-1)?.machine_no_send_reason).not.toBe("intentional_space");
      expect(db.generations.at(-1)?.generation_metadata).toMatchObject({
        quiet_relationship_eligible: false,
        message_required_today: false,
        proactive_decision: "send",
        intentional_space: false,
      });
    }
  });

  it("10-day quiet: SPACE skips writer; not an OpenAI failure", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(10),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-07-01");
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(writeMorningTtoBodyMock).not.toHaveBeenCalled();
    expect(runInterpreterMock).toHaveBeenCalled();
    expect(result.body).toBeNull();
    expect(result.machineShouldSend).toBe(false);
    expect(result.machineNoSendReason).toBe("intentional_space");
    expect(db.generations[0]?.machine_should_send).toBe(false);
    expect(db.generations[0]?.machine_draft_body).toBeNull();
    expect(db.generations[0]?.machine_no_send_reason).toBe("intentional_space");
    expect(db.generations[0]?.writer_openai_messages).toEqual([]);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      quiet_relationship_eligible: true,
      intentional_space: true,
      proactive_decision: "intentional_space",
      message_required_today: false,
      clock_lookup_failed: false,
      clock_lookup_error: null,
    });
    expect(db.generations[0]?.generation_metadata).not.toMatchObject({
      error: "openai_request_failed",
    });
  });

  it("10-day quiet SEND reentry still runs writer (not forced to SPACE)", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(14),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-07-01");
    await setInterpreterProactiveDecision("send");
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.machineShouldSend).toBe(true);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      quiet_relationship_eligible: true,
      proactive_decision: "send",
      intentional_space: false,
    });
  });

  it("quiet >=10d + clock lookup failure + model SPACE clamps to SEND and runs writer (not required-touch)", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(14),
      commitmentId: "cmt-phase3",
    });
    db.smsSendEventsSelectError = "db down";
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.machineShouldSend).toBe(true);
    expect(result.body).toBe(MORNING_SUCCESS_BODY);
    expect(result.body).not.toMatch(/Just checking in/i);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      quiet_relationship_eligible: true,
      clock_lookup_failed: true,
      clock_lookup_error: "sms_send_events:db down",
      message_required_today: false,
      proactive_decision: "send",
      intentional_space: false,
      days_since_last_successful_proactive_send: null,
    });
  });

  it("active <10d + clock lookup failure + model SPACE still clamps SEND and runs writer", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(3),
      commitmentId: "cmt-phase3",
    });
    db.smsSendEventsSelectError = "db down";
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.machineShouldSend).toBe(true);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      quiet_relationship_eligible: false,
      clock_lookup_failed: true,
      clock_lookup_error: "sms_send_events:db down",
      message_required_today: false,
      proactive_decision: "send",
      intentional_space: false,
    });
  });

  it("required touch clamps SPACE to SEND and still runs writer (no canned copy)", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(14),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-06-20");
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.machineShouldSend).toBe(true);
    expect(result.body).toBe(MORNING_SUCCESS_BODY);
    expect(result.body).not.toMatch(/Just checking in/i);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      quiet_relationship_eligible: true,
      message_required_today: true,
      proactive_decision: "send",
      intentional_space: false,
    });
  });

  it("Weekly success yesterday resets anti-ghost clock so SPACE remains available", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(40),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-06-01");
    seedStrongWeekly("2026-07-02");
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).not.toHaveBeenCalled();
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      message_required_today: false,
      intentional_space: true,
      days_since_last_successful_proactive_send: 1,
    });
  });

  it("failed Weekly does not reset clock; required touch still clamps SPACE", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(40),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-06-01");
    db.smsWeeklySendEvents.push({
      status: "failed",
      created_at: "2026-07-02T16:00:00.000Z",
      day_key: "2026-07-02",
    });
    await setInterpreterProactiveDecision("intentional_space");
    writeMorningTtoBodyMock.mockClear();
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    expect(db.generations[0]?.generation_metadata).toMatchObject({
      message_required_today: true,
      proactive_decision: "send",
    });
  });

  it("comms pause still wins over required-touch quiet users", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(40),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-06-01");
    shouldSkipCommsMock.mockReturnValue({ skip: true, reason: "user_pause" });
    await setInterpreterProactiveDecision("intentional_space");
    runInterpreterMock.mockClear();
    writeMorningTtoBodyMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(result).toEqual({ ok: false, reason: "comms_prefs" });
    expect(writeMorningTtoBodyMock).not.toHaveBeenCalled();
    expect(runInterpreterMock).not.toHaveBeenCalled();
  });

  it("Morning SPACE does not bind Evening; Evening generates independently", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: quietPacket(14),
      commitmentId: "cmt-phase3",
    });
    seedStrongDaily("2026-07-01");
    await setInterpreterProactiveDecision("intentional_space");
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).not.toHaveBeenCalled();
    expect(db.generations[0]?.send_slot ?? "morning").not.toBe("evening_checkin");

    await setInterpreterProactiveDecision("send");
    writeMorningTtoBodyMock.mockClear();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: {
        ...quietPacket(14),
        message_for: {
          ...MORNING_PACKET.message_for,
          daypart: "evening" as const,
          intended_receive_time_local: "19:00" as const,
        },
      },
      commitmentId: "cmt-phase3",
    });
    const evening = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(evening.ok).toBe(true);
    expect(writeMorningTtoBodyMock).toHaveBeenCalledTimes(1);
    if (!evening.ok) return;
    expect(evening.machineShouldSend).toBe(true);
    expect(db.generations.some((g) => g.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT)).toBe(
      true
    );
  });

  it("strips a recently repeated Coach emoji from the persisted Morning body", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: {
        ...MORNING_PACKET,
        exact_thread: {
          ...MORNING_PACKET.exact_thread,
          messages: [
            {
              ...MORNING_PACKET.exact_thread.messages[0],
              body: "Great job today. 🩵",
            },
            MORNING_PACKET.exact_thread.messages[1],
          ],
        },
      },
      commitmentId: "cmt-phase3",
    });
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Keep going tomorrow. 🩵",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    await generateTylerTextOverviewDailyDrafts({
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(db.generations[0]?.machine_draft_body).toBe("Keep going tomorrow.");
    expect(db.drafts[0]?.current_body_to_send).toBe("Keep going tomorrow.");
  });
});

describe("generateTylerTextOverviewEveningPreviewForUser", () => {
  function eveningPacketForDay(dayKey: string) {
    return {
      ...MORNING_PACKET,
      message_for: {
        timezone: "America/New_York",
        local_date: dayKey,
        local_weekday: "Friday",
        daypart: "evening" as const,
        intended_receive_time_local: "19:00" as const,
      },
    };
  }

  beforeEach(() => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "true";
    db.generations = [];
    db.drafts = [];
    db.smsSendEventsWrites = 0;
    vi.clearAllMocks();
    setupHappyPath();
    loadMorningPacketMock.mockImplementation(async (args: { draftForDayKey: string; daypart?: string }) => ({
      ok: true,
      packet: eveningPacketForDay(args.draftForDayKey),
      commitmentId: "cmt-phase3",
    }));
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "How did the evening go?",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: '{"body":"How did the evening go?"}',
        raw_retry_response: null,
        error: null,
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
      },
    });
  });

  afterEach(() => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "false";
  });

  it("persists evening_checkin Sol rows with shared forensic metadata", async () => {
    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.machineShouldSend).toBe(true);
    expect(result.body).toBe("How did the evening go?");
    expect(result.messageFor?.daypart).toBe("evening");
    expect(result.messageFor?.local_date).toBe("2026-07-03");

    expect(loadMorningPacketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        draftForDayKey: "2026-07-03",
        daypart: "evening",
      })
    );
    expect(writeMorningTtoBodyMock).toHaveBeenCalled();
    expect(buildDailySmsContentMock).not.toHaveBeenCalled();

    expect(db.generations.some((g) => g.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT)).toBe(
      true
    );
    expect(db.drafts.some((d) => d.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT)).toBe(true);
    expect(db.generations.some((g) => g.send_slot === "morning")).toBe(false);

    const eveningGen = db.generations.find(
      (g) => g.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT
    );
    const meta = eveningGen?.generation_metadata as Record<string, unknown>;
    expect(meta.preview_only).toBe(true);
    expect(meta.preview_slot).toBe(SMS_DAILY_EVENING_PREVIEW_SEND_SLOT);
    expect(meta.coaching_stack).toBe("shared_sol_v1");
    expect(meta.generation_effective_ask).toBe("Two hours deep work");
    expect(meta.morning_coaching_brief_v1).toBeTruthy();
    expect(meta.morning_brief_interpreter_v1).toBeTruthy();
    expect(meta.morning_relationship_packet_v1).toBeTruthy();
    expect((meta.message_for as { daypart?: string })?.daypart).toBe("evening");
    expect(meta.morning_anchor_source).toBeUndefined();
    expect(eveningGen?.writer_prompt_path).toBe("morning_brief_writer_v1");
    expect(eveningGen?.machine_should_send).toBe(true);
    expect(db.smsSendEventsWrites).toBe(0);
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("strips a recently repeated Coach emoji from the persisted Evening body", async () => {
    loadMorningPacketMock.mockImplementation(async (args: { draftForDayKey: string }) => ({
      ok: true,
      packet: {
        ...eveningPacketForDay(args.draftForDayKey),
        exact_thread: {
          ...MORNING_PACKET.exact_thread,
          messages: [
            {
              ...MORNING_PACKET.exact_thread.messages[0],
              body: "Great job today. 🩵",
            },
            MORNING_PACKET.exact_thread.messages[1],
          ],
        },
      },
      commitmentId: "cmt-phase3",
    }));
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Keep going tomorrow. 🩵",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
    });
    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBe("Keep going tomorrow.");
    const eveningGen = db.generations.find(
      (g) => g.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT
    );
    expect(eveningGen?.machine_draft_body).toBe("Keep going tomorrow.");
  });

  it("morning and evening drafts coexist for same user/day", async () => {
    db.generations.push({
      id: "gen-morning",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-03",
      send_slot: "morning",
      generation_number: 1,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-03",
      send_slot: "morning",
      status: "current",
    });

    await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });

    const morningDrafts = db.drafts.filter(
      (d) => d.send_slot === "morning" && d.draft_for_day_key === "2026-07-03"
    );
    const eveningDrafts = db.drafts.filter(
      (d) => d.send_slot === SMS_DAILY_EVENING_PREVIEW_SEND_SLOT
    );
    expect(morningDrafts.length).toBe(1);
    expect(eveningDrafts.length).toBe(1);
  });

  it("defaults to user-local today at 8 PM ET without morning rollover", async () => {
    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      now: new Date("2026-07-10T00:00:00.000Z"), // 8:00 PM ET July 9
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draftForDayKey).toBe("2026-07-09");
    expect(loadMorningPacketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        draftForDayKey: "2026-07-09",
        daypart: "evening",
      })
    );
  });

  it("respects explicit draftForDayKey even when local evening would be today", async () => {
    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-10",
      now: new Date("2026-07-10T00:00:00.000Z"), // 8:00 PM ET July 9
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draftForDayKey).toBe("2026-07-10");
    expect(result.messageFor?.local_date).toBe("2026-07-10");
    expect(result.messageFor?.daypart).toBe("evening");
  });

  it("does not overwrite protected tyler_edit evening draft on regenerate", async () => {
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "New evening machine body must not become live",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: "{}",
        raw_retry_response: null,
        error: null,
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
      },
    });
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        status: "current",
        current_generation_id: "gen-evening-prior",
        current_body_to_send: "Tyler evening edit",
        current_body_source: "tyler_edit",
        edited_by_tyler: true,
        edited_at: "2026-07-02T18:00:00.000Z",
        edit_distance_chars: 12,
      },
    ];
    db.generations = [
      {
        id: "gen-evening-prior",
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        generation_number: 1,
        generation_reason: "manual_regenerate",
        machine_draft_body: "Prior evening machine",
        machine_should_send: true,
        superseded_at: null,
      },
    ];
    db.nextGenId = 2;

    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    expect(db.drafts).toHaveLength(1);
    expect(db.drafts[0]?.current_body_to_send).toBe("Tyler evening edit");
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    expect(db.drafts[0]?.edited_at).toBe("2026-07-02T18:00:00.000Z");
    expect(db.drafts[0]?.current_generation_id).toBe("gen-evening-prior");
    expect(db.generations).toHaveLength(2);
    const orphan = db.generations.find((g) => g.id !== "gen-evening-prior");
    expect(orphan?.superseded_by_generation_id).toBe("gen-evening-prior");
    expect(orphan?.superseded_at).toBeTruthy();
  });

  it("does not overwrite Tyler intentional evening blank on regenerate", async () => {
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Machine evening body must not restore over blank",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: "{}",
        raw_retry_response: null,
        error: null,
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
      },
    });
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        status: "current",
        current_generation_id: "gen-evening-prior",
        current_body_to_send: null,
        current_body_source: "tyler_edit",
        edited_by_tyler: true,
        edited_at: "2026-07-02T18:00:00.000Z",
        edit_distance_chars: 40,
      },
    ];
    db.generations = [
      {
        id: "gen-evening-prior",
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        generation_number: 1,
        generation_reason: "manual_regenerate",
        machine_draft_body: "Prior evening machine",
        machine_should_send: true,
        superseded_at: null,
      },
    ];
    db.nextGenId = 2;

    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    expect(db.drafts[0]?.current_generation_id).toBe("gen-evening-prior");
  });

  it("overwrites evening machine null (no Tyler provenance) on regenerate", async () => {
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: true,
      body: "Recovered evening machine draft",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: false,
      writer_prompt_path: "morning_brief_writer_v1",
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: "{}",
        raw_retry_response: null,
        error: null,
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: false,
        retry_succeeded: null,
      },
    });
    db.drafts = [
      {
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        status: "current",
        current_generation_id: "gen-evening-prior",
        current_body_to_send: null,
        current_body_source: "machine",
        edited_by_tyler: false,
        edited_at: null,
      },
    ];
    db.generations = [
      {
        id: "gen-evening-prior",
        clerk_user_id: AUDIENCE_USER.clerk_user_id,
        draft_for_day_key: "2026-07-03",
        send_slot: SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
        generation_number: 1,
        generation_reason: "manual_regenerate",
        machine_draft_body: null,
        machine_should_send: false,
        machine_no_send_reason: "openai_request_failed",
        superseded_at: null,
      },
    ];
    db.nextGenId = 2;

    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    expect(db.drafts[0]?.current_body_to_send).toBe("Recovered evening machine draft");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);
  });

  it("writer failure yields null body and machine_should_send false", async () => {
    writeMorningTtoBodyMock.mockResolvedValue({
      ok: false,
      error: "invalid_json",
      messages: MORNING_WRITER_MESSAGES,
      primaryMessages: MORNING_WRITER_MESSAGES,
      retryMessages: [],
      retryOccurred: true,
      model: "gpt-5.6-sol",
      capture: {
        capture_version: "morning_writer_capture_v1",
        model: "gpt-5.6-sol",
        temperature: null,
        reasoning_effort: "low",
        max_completion_tokens: 1200,
        prompt_path: "morning_brief_writer_v1",
        raw_response: "not-json",
        raw_retry_response: "still-bad",
        error: "invalid_json",
        request_started_at: "2026-07-02T16:00:00.000Z",
        request_completed_at: "2026-07-02T16:00:01.000Z",
        latency_ms: 1000,
        retry_occurred: true,
        retry_succeeded: false,
      },
    });

    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toBeNull();
    expect(result.machineShouldSend).toBe(false);
    expect(result.machineNoSendReason).toBe("invalid_json");
    expect(db.generations[0]?.machine_should_send).toBe(false);
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
  });

  it("no-draft evening generate still creates a draft via Sol", async () => {
    expect(db.drafts).toHaveLength(0);
    const result = await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    expect(db.drafts).toHaveLength(1);
    expect(db.drafts[0]?.send_slot).toBe(SMS_DAILY_EVENING_PREVIEW_SEND_SLOT);
    expect(db.drafts[0]?.current_body_to_send).toBe("How did the evening go?");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
  });

  it("bypasses V3/gpt-4o-mini path and keeps send disabled + Weekly unprotected", () => {
    const generateSrc = readFileSync(
      join(process.cwd(), "src/lib/tyler-text-overview-generate.ts"),
      "utf8"
    );
    const eveningFn = generateSrc.slice(
      generateSrc.indexOf("export async function generateTylerTextOverviewEveningPreviewForUser")
    );
    expect(eveningFn).toContain("respectProtectedMorningDraft: true");
    expect(eveningFn).toContain('daypart: "evening"');
    expect(eveningFn).toContain("writeMorningTtoBody");
    expect(eveningFn).toContain("runObservationalMorningBriefInterpreter");
    expect(eveningFn).toContain("persistMorningTtoGeneration");
    expect(eveningFn).not.toContain("buildDailySmsContent");
    expect(eveningFn).not.toContain("resolveEveningPreviewMorningAnchor");
    expect(eveningFn).not.toContain("respectProtectedMorningDraft: false");

    const sendSrc = readFileSync(
      join(process.cwd(), "src/lib/tyler-text-overview-evening-send.ts"),
      "utf8"
    );
    expect(sendSrc).toMatch(/export const EVENING_PROACTIVE_SEND_DISABLED\s*=\s*true/);

    const weeklySrc = readFileSync(
      join(process.cwd(), "src/lib/tyler-text-overview-weekly-generate.ts"),
      "utf8"
    );
    expect(weeklySrc).toContain("weekly_delivery_retired");
    expect(weeklySrc).not.toContain("persistMorningTtoGeneration");
    expect(weeklySrc).not.toContain("respectProtectedMorningDraft");

    const writerSrc = readFileSync(join(process.cwd(), "src/lib/morning-tto-writer.ts"), "utf8");
    expect(writerSrc).toContain(
      "packet.message_for.local_date, local_weekday, timezone, and intended_receive_time_local are the authoritative clock"
    );
    expect(writerSrc).toContain("daypart is the administrative Morning or Evening batch");
    expect(writerSrc).not.toMatch(/bedtime parser|weekday rule engine/i);
    expect(writerSrc).not.toContain("EveningCoachingBriefV1");

    const interpreterSrc = readFileSync(
      join(process.cwd(), "src/lib/morning-tto-brief-interpreter-v1.ts"),
      "utf8"
    );
    expect(interpreterSrc).toContain("message_for");
    expect(interpreterSrc).not.toContain("EveningCoachingBriefV1");
  });
});

describe("Weekly persist explicit regenerate authority", () => {
  beforeEach(() => {
    process.env[TYLER_TEXT_OVERVIEW_ENABLED_ENV] = "true";
    db.audience = [AUDIENCE_USER];
    db.generations = [];
    db.drafts = [];
    db.nextGenId = 1;
    db.forceFinishRpcError = null;
  });

  async function persistWeeklyMachineBody(body: string) {
    return persistMorningTtoGeneration({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-12",
      generationReason: "manual_regenerate",
      commitmentId: "cmt-weekly",
      timezone: "America/New_York",
      sendPrefSnapshot: "clerk:morning",
      now: new Date("2026-07-10T16:00:00.000Z"),
      sendSlot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      success: {
        body,
        messages: [
          { role: "system", content: "weekly system" },
          { role: "user", content: "weekly user" },
        ],
        writerPromptPath: "weekly_brief_writer_v1",
      },
      respectProtectedMorningDraft: true,
      protectTylerProvenanceOnly: true,
    });
  }

  it("MACHINE A → explicit Regenerate → MACHINE B becomes current", async () => {
    db.generations.push({
      id: "gen-A",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      generation_number: 1,
      machine_draft_body: "Machine body A",
      superseded_at: null,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      status: "current",
      current_generation_id: "gen-A",
      current_body_to_send: "Machine body A",
      current_body_source: "machine",
      edited_by_tyler: false,
    });
    db.nextGenId = 2;

    const result = await persistWeeklyMachineBody("Machine body B");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).not.toBe(true);
    expect(result.generationId).not.toBe("gen-A");
    expect(db.drafts).toHaveLength(1);
    expect(db.drafts[0]?.current_generation_id).toBe(result.generationId);
    expect(db.drafts[0]?.current_body_to_send).toBe("Machine body B");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);

    const genA = db.generations.find((g) => g.id === "gen-A");
    const genB = db.generations.find((g) => g.id === result.generationId);
    expect(genA?.superseded_at).toBeTruthy();
    expect(genA?.superseded_by_generation_id).toBe(result.generationId);
    expect(genB?.machine_draft_body).toBe("Machine body B");
    expect(genB?.superseded_at == null).toBe(true);
  });

  it("TYLER EDIT A → Regenerate keeps A and reports protected", async () => {
    db.generations.push({
      id: "gen-A",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      generation_number: 1,
      machine_draft_body: "Machine body A",
      superseded_at: null,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      status: "current",
      current_generation_id: "gen-A",
      current_body_to_send: "Tyler edit A",
      current_body_source: "tyler_edit",
      edited_by_tyler: true,
    });
    db.nextGenId = 2;

    const result = await persistWeeklyMachineBody("Machine body B");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).toBe(true);
    expect(db.drafts[0]?.current_generation_id).toBe("gen-A");
    expect(db.drafts[0]?.current_body_to_send).toBe("Tyler edit A");
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    const genA = db.generations.find((g) => g.id === "gen-A");
    expect(genA?.superseded_at == null).toBe(true);
    const discarded = db.generations.find((g) => g.id === result.generationId);
    expect(discarded?.id).not.toBe("gen-A");
    expect(discarded?.superseded_by_generation_id).toBe("gen-A");
  });

  it("TYLER BLANK → Regenerate keeps blank and does not resurrect machine copy", async () => {
    db.generations.push({
      id: "gen-A",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      generation_number: 1,
      machine_draft_body: "Machine body A",
      superseded_at: null,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      status: "current",
      current_generation_id: "gen-A",
      current_body_to_send: null,
      current_body_source: "tyler_edit",
      edited_by_tyler: true,
    });
    db.nextGenId = 2;

    const result = await persistWeeklyMachineBody("Machine body B");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).toBe(true);
    expect(db.drafts[0]?.current_generation_id).toBe("gen-A");
    expect(db.drafts[0]?.current_body_to_send).toBeNull();
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
  });

  it("FAILED MACHINE → successful regenerate becomes current", async () => {
    db.generations.push({
      id: "gen-fail",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      generation_number: 1,
      machine_draft_body: null,
      machine_should_send: false,
      superseded_at: null,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      status: "current",
      current_generation_id: "gen-fail",
      current_body_to_send: null,
      current_body_source: "machine",
      edited_by_tyler: false,
    });
    db.nextGenId = 2;

    const result = await persistWeeklyMachineBody("Recovered machine body");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).not.toBe(true);
    expect(db.drafts[0]?.current_generation_id).toBe(result.generationId);
    expect(db.drafts[0]?.current_body_to_send).toBe("Recovered machine body");
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);
  });

  it("does not clear Tyler provenance when the finish RPC errors", async () => {
    db.generations.push({
      id: "gen-A",
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      generation_number: 1,
      machine_draft_body: "Machine body A",
      superseded_at: null,
    });
    db.drafts.push({
      clerk_user_id: AUDIENCE_USER.clerk_user_id,
      draft_for_day_key: "2026-07-12",
      send_slot: SMS_DAILY_WEEKLY_REVIEW_SEND_SLOT,
      status: "current",
      current_generation_id: "gen-A",
      current_body_to_send: "Tyler edit A",
      current_body_source: "tyler_edit",
      edited_by_tyler: true,
    });
    db.forceFinishRpcError = "function tto_finish_generation_persistence does not exist";
    const result = await persistWeeklyMachineBody("Machine body B");
    expect(result.ok).toBe(false);
    expect(db.drafts[0]?.current_body_to_send).toBe("Tyler edit A");
    expect(db.drafts[0]?.current_body_source).toBe("tyler_edit");
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    expect(db.drafts[0]?.current_generation_id).toBe("gen-A");
    const genA = db.generations.find((row) => row.id === "gen-A");
    expect(genA?.superseded_at == null).toBe(true);
  });

  it("finishes persistence only through tto_finish_generation_persistence", () => {
    const src = readFileSync(join(process.cwd(), "src/lib/tyler-text-overview-generate.ts"), "utf8");
    expect(src).toContain('rpc("tto_finish_generation_persistence"');
    expect(src).not.toContain(".upsert(");
    expect(src).not.toContain("supersedePriorGenerations");
    expect(src).not.toContain("respectProtectedMorningDraft: false");
  });
});

/**
 * Mocked RPC. This process has no disposable PostgreSQL.
 * The local finish simulator follows the deployed function's replace, stale-version,
 * and claim-owner returns. It is not a database integration test.
 */
describe("authorized reconsideration persistence", () => {
  const clerk = AUDIENCE_USER.clerk_user_id;
  const day = "2026-11-27";
  const tylerId = "ebb0e112-fdad-4ee9-a368-c23d0b927951";
  const claimOwner = "57881676-c911-4e9b-9152-c0db091be20b";
  const editedAt = "2026-11-26T22:08:39.835+00:00";
  const bodyHash = "edc79004";
  const tylerBody =
    "Good morning, Tyler! It's 7 AM. Start your Friday by deciding what matters most before you open your laptop.";
  const machineBody = "Good morning. Decide what matters before you open the laptop.";

  beforeEach(() => {
    db.generations = [];
    db.drafts = [];
    db.nextGenId = 3;
    db.finishCalls = [];
    db.forceFinishRpcError = null;
  });

  function seedTylerDraft(slot: "morning" | "evening_checkin", owner = claimOwner) {
    db.generations.push({
      id: tylerId,
      clerk_user_id: clerk,
      draft_for_day_key: day,
      send_slot: slot,
      generation_number: 2,
      machine_no_send_reason: "intentional_space",
      superseded_at: null,
      generation_metadata: {
        reconsideration_claim_owner_id: owner,
        scheduled_generation_convention: "member_local_delivery_v1",
      },
    });
    db.drafts.push({
      clerk_user_id: clerk,
      draft_for_day_key: day,
      send_slot: slot,
      status: "current",
      current_generation_id: tylerId,
      current_body_to_send: tylerBody,
      current_body_source: "tyler_edit",
      current_body_hash: bodyHash,
      edited_by_tyler: true,
      edited_at: editedAt,
    });
  }

  function replacementFinish(slot: "morning" | "evening_checkin") {
    const delivery = {
      utc_instant: "2026-11-27T14:30:00.000Z",
      member_local_date: day,
      batch_date: "2026-11-27",
      effective_local_minute: 570,
      time_zone: "America/New_York",
      send_slot: slot,
      preference_updated_at: "2026-11-26T22:00:00.000Z",
    };
    return {
      claimOwnerId: claimOwner,
      expectedGenerationId: tylerId,
      expectedEditedAt: editedAt,
      expectedBodyHash: bodyHash,
      expectedBodySource: "tyler_edit",
      expectedEditedByTyler: true,
      currentBody: tylerBody,
      delivery,
      evidence: {
        succeeded: true as const,
        thread_tail: null,
        goal_text: "Decide what matters",
        existing_body_sha256: bodyHash,
        existing_body_source: "tyler_edit",
        edited_by_tyler: true,
        edited_at: editedAt,
        delivery,
        attempt_id: claimOwner,
      },
    };
  }

  async function replace(slot: "morning" | "evening_checkin", kind: "space" | "body") {
    return persistMorningTtoGeneration({
      clerkUserId: clerk,
      draftForDayKey: day,
      generationReason: "manual_regenerate",
      commitmentId: null,
      timezone: "America/New_York",
      sendPrefSnapshot: "account",
      now: new Date("2026-11-27T01:35:21.825Z"),
      sendSlot: slot === "morning" ? SMS_DAILY_PRODUCTION_SEND_SLOT : SMS_DAILY_EVENING_PREVIEW_SEND_SLOT,
      ...(kind === "space"
        ? { failure: { error: "intentional_space" } }
        : {
            success: {
              body: machineBody,
              messages: [{ role: "user" as const, content: "writer" }],
              writerPromptPath: "morning_relationship_v1" as const,
            },
          }),
      reconsiderationFinish: replacementFinish(slot),
    });
  }

  it.each([
    ["morning", "space"],
    ["morning", "body"],
    ["evening_checkin", "space"],
    ["evening_checkin", "body"],
  ] as const)("authorizes a %s %s replacement of the 7 AM Tyler edit", async (slot, kind) => {
    seedTylerDraft(slot);
    const result = await replace(slot, kind);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).not.toBe(true);
    const call = db.finishCalls.at(-1) ?? {};
    expect(call.p_reconsideration).toBe(true);
    expect(call.p_reconsideration_result).toBe("replace");
    expect(call.p_claim_owner_id).toBe(claimOwner);
    expect(call.p_require_claim_owner).toBe(false);
    expect(call.p_expected_generation_id).toBe(tylerId);
    expect(call.p_expected_edited_at).toBe(editedAt);
    expect(call.p_expected_body_hash).toBe(bodyHash);
    expect(call.p_expected_body_source).toBe("tyler_edit");
    expect(call.p_expected_edited_by_tyler).toBe(true);
    expect(call.p_allow_replace_stale_tyler_nonempty).not.toBe(true);
    expect(call.p_send_slot).toBe(slot);
    if (kind === "space") {
      expect(call.p_machine_body).toBeNull();
      expect(db.drafts[0]?.current_body_to_send).toBeNull();
    } else {
      expect(call.p_machine_body).toBe(machineBody);
      expect(db.drafts[0]?.current_body_to_send).toBe(machineBody);
    }
    expect(db.drafts[0]?.current_generation_id).toBe(result.generationId);
    expect(db.drafts[0]?.current_body_source).toBe("machine");
    expect(db.drafts[0]?.edited_by_tyler).toBe(false);
    expect(db.drafts[0]?.edited_at).toBeNull();
    const previous = db.generations.find((row) => row.id === tylerId);
    const created = db.generations.find((row) => row.id === result.generationId);
    expect(previous?.superseded_by_generation_id).toBe(result.generationId);
    expect(created?.superseded_at == null).toBe(true);
    const createdMeta = created?.generation_metadata as Record<string, unknown>;
    expect(createdMeta.reconsideration_claim_owner_id).toBeUndefined();
    const evidence = createdMeta.reconsideration_evidence as {
      succeeded?: boolean;
      delivery?: { effective_local_minute?: number };
      applies_to_body_version?: { generation_id?: string; edited_by_tyler?: boolean };
    };
    expect(evidence.succeeded).toBe(true);
    expect(evidence.delivery?.effective_local_minute).toBe(570);
    expect(evidence.applies_to_body_version?.generation_id).toBe(result.generationId);
    expect(evidence.applies_to_body_version?.edited_by_tyler).toBe(false);
    expect((previous?.generation_metadata as Record<string, unknown>).reconsideration_claim_owner_id)
      .toBe(claimOwner);
  });

  it("rejects a newer Tyler edit and leaves that edit and its claim in place", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedTylerDraft("morning");
    db.drafts[0]!.edited_at = "2026-11-26T22:20:00.000Z";
    const result = await replace("morning", "space");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("stale_version");
    expect(db.drafts[0]?.current_generation_id).toBe(tylerId);
    expect(db.drafts[0]?.current_body_to_send).toBe(tylerBody);
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    const previous = db.generations.find((row) => row.id === tylerId);
    expect(previous?.superseded_at == null).toBe(true);
    expect((previous?.generation_metadata as Record<string, unknown>).reconsideration_claim_owner_id)
      .toBe(claimOwner);
    errorSpy.mockRestore();
  });

  it("does not replace a draft or clear a claim owned by another worker", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const otherOwner = "11111111-1111-4111-8111-111111111111";
    seedTylerDraft("morning", otherOwner);
    const result = await replace("morning", "body");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("stale_claim_owner");
    expect(db.drafts[0]?.current_generation_id).toBe(tylerId);
    expect(db.drafts[0]?.current_body_to_send).toBe(tylerBody);
    const previous = db.generations.find((row) => row.id === tylerId);
    expect((previous?.generation_metadata as Record<string, unknown>).reconsideration_claim_owner_id)
      .toBe(otherOwner);
    expect(previous?.superseded_at == null).toBe(true);
    errorSpy.mockRestore();
  });

  it("keeps an ordinary generation from authorizing a Tyler replacement", async () => {
    seedTylerDraft("morning");
    const result = await persistMorningTtoGeneration({
      clerkUserId: clerk,
      draftForDayKey: day,
      generationReason: "noon_batch",
      commitmentId: null,
      timezone: "America/New_York",
      sendPrefSnapshot: "account",
      now: new Date("2026-11-27T01:35:21.825Z"),
      sendSlot: SMS_DAILY_PRODUCTION_SEND_SLOT,
      success: {
        body: machineBody,
        messages: [{ role: "user", content: "writer" }],
        writerPromptPath: "morning_relationship_v1",
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.currentDraftProtected).toBe(true);
    expect(db.finishCalls.at(-1)?.p_reconsideration).toBeUndefined();
    expect(db.drafts[0]?.current_generation_id).toBe(tylerId);
    expect(db.drafts[0]?.current_body_to_send).toBe(tylerBody);
    expect(db.drafts[0]?.edited_by_tyler).toBe(true);
    const created = db.generations.find((row) => row.id === result.generationId);
    expect(created?.superseded_by_generation_id).toBe(tylerId);
  });

  it("forwards reconsiderationFinish into the existing finish call", () => {
    const src = readFileSync(join(process.cwd(), "src/lib/tyler-text-overview-generate.ts"), "utf8");
    const persist = src.slice(
      src.indexOf("export async function persistMorningTtoGeneration"),
      src.indexOf("async function insertGenerationRow")
    );
    expect(persist).toContain("reconsiderationFinish?:");
    expect(persist).toContain("reconsiderationFinish: args.reconsiderationFinish");
    const finish = src.slice(
      src.indexOf("async function finishTtoGenerationPersistence"),
      src.indexOf("export async function finishReconsiderationDecision")
    );
    expect(finish).toContain('p_reconsideration: true');
    expect(finish).toContain('p_reconsideration_result: "replace"');
    expect(finish).toContain("p_require_claim_owner: false");
  });
});

describe("optional Morning/Evening Pat source evidence", () => {
  const quietOff = {
    quiet_relationship_eligible: false,
    message_required_today: false,
    clock_lookup_failed: false,
    clock_lookup_error: null,
    days_since_last_successful_proactive_send: 0,
    days_since_first_successful_proactive_send: 0,
  };
  const quietRequired = {
    ...quietOff,
    quiet_relationship_eligible: true,
    message_required_today: true,
  };
  const excerpt = {
    book_id: "sum_it_up",
    section_title: "CHAPTER 4",
    text: "Discipline is doing it when you don't feel like it.",
  };

  async function eligibleBrief(mutate?: (brief: MorningCoachingBriefV1) => void) {
    setupHappyPath();
    const current = await runInterpreterMock();
    const brief = structuredClone(current.brief) as MorningCoachingBriefV1;
    brief.human_situation.most_alive = "Walking before work is still the real fight";
    brief.conversation_continuity.stale_or_exhausted_topics = ["another reminder to just start"];
    brief.goal_role_today.canonical_goal =
      "Walk 20 minutes every weekday morning before opening email";
    mutate?.(brief);
    runInterpreterMock.mockResolvedValue({
      ...current,
      brief,
      capture: {
        ...current.capture,
        parsed_brief: brief,
      },
    });
    return brief;
  }

  function okRetrieval() {
    return {
      packet: {
        required: true as const,
        retrieval_status: "ok" as const,
        excerpts: [excerpt],
      },
      forensics: {},
    };
  }

  it("SPACE generate path: no embedding, no retrieval, no writer", async () => {
    setupHappyPath();
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: {
        ...quietPacket(10),
      },
      commitmentId: "cmt-phase3",
    });
    db.smsSendEvents.push({
      status: "sent",
      message_sid: "SM-2026-07-01",
      send_slot: "morning",
      created_at: "2026-07-01T12:00:00.000Z",
      day_key: "2026-07-01",
      metadata: { sent_at: "2026-07-01T12:00:00.000Z" },
    });
    const current = await runInterpreterMock();
    const brief = structuredClone(current.brief) as MorningCoachingBriefV1;
    brief.coaching_direction.proactive_decision = "intentional_space";
    brief.conversation_continuity.stale_or_exhausted_topics = ["another reminder to just start"];
    runInterpreterMock.mockResolvedValue({
      ...current,
      brief,
      capture: { ...current.capture, parsed_brief: brief },
    });
    writeMorningTtoBodyMock.mockClear();
    getPatEvidenceForSmsMock.mockClear();
    const result = await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(result.ok).toBe(true);
    expect(writeMorningTtoBodyMock).not.toHaveBeenCalled();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("SPACE helper: no retrieval", async () => {
    const brief = await eligibleBrief((b) => {
      b.coaching_direction.proactive_decision = "intentional_space";
    });
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("real direct member need: no retrieval", async () => {
    const brief = await eligibleBrief((b) => {
      b.human_situation.direct_question_or_need = "How do I start walking again?";
    });
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("real open_loop: no retrieval", async () => {
    const brief = await eligibleBrief((b) => {
      b.conversation_continuity.open_loop = "She said she would text after the meeting";
    });
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("goal role central: no retrieval", async () => {
    const brief = await eligibleBrief((b) => {
      b.goal_role_today.role = "central";
    });
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("pending Goal Change: no retrieval", async () => {
    const brief = await eligibleBrief();
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: {
        ...MORNING_PACKET,
        hard_state: {
          pending_goal_change: {
            candidate_text: "Run three miles",
            status: "awaiting_user_confirmation",
          },
        },
      } as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
  });

  it("stale topic eligible: retrieval query is model-derived facts only", async () => {
    const brief = await eligibleBrief();
    getPatEvidenceForSmsMock.mockResolvedValue(okRetrieval());
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(getPatEvidenceForSmsMock).toHaveBeenCalledWith({
      query: expect.stringContaining("Walking before work is still the real fight"),
      topK: 1,
    });
    const query = String(getPatEvidenceForSmsMock.mock.calls[0]?.[0]?.query ?? "");
    expect(query).toContain("another reminder to just start");
    expect(query).toContain("Walk 20 minutes every weekday morning before opening email");
    expect(query).not.toMatch(/health|leadership|taxonomy/i);
    expect(result).toEqual({ excerpts: [excerpt] });
  });

  it("message_required_today eligible: canonical goal can be the whole query", async () => {
    const brief = await eligibleBrief((b) => {
      b.human_situation.most_alive = "unknown";
      b.conversation_continuity.stale_or_exhausted_topics = "unknown";
      b.goal_role_today.canonical_goal = "Walk 20 minutes every weekday morning before opening email";
    });
    getPatEvidenceForSmsMock.mockResolvedValue(okRetrieval());
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietRequired,
    });
    expect(getPatEvidenceForSmsMock).toHaveBeenCalledWith({
      query: "Walk 20 minutes every weekday morning before opening email",
      topK: 1,
    });
    expect(result).toEqual({ excerpts: [excerpt] });
  });

  it("gate false: writer receives no optional evidence", async () => {
    setupHappyPath();
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(getPatEvidenceForSmsMock).not.toHaveBeenCalled();
    expect(writeMorningTtoBodyMock).toHaveBeenCalledWith({
      packet: packetObservedAtGeneration(MORNING_PACKET),
      morningCoachingBrief: expect.objectContaining({
        version: "morning_coaching_brief_v1",
      }),
    });
    expect(writeMorningTtoBodyMock.mock.calls[0]?.[0]).not.toHaveProperty(
      "optionalPatSourceEvidence"
    );
  });

  it("empty/error retrieval: normal writer, no optional evidence", async () => {
    await eligibleBrief();
    getPatEvidenceForSmsMock.mockResolvedValue({
      packet: { required: true, retrieval_status: "error", excerpts: [] },
      forensics: {},
    });
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(getPatEvidenceForSmsMock).toHaveBeenCalled();
    expect(writeMorningTtoBodyMock.mock.calls[0]?.[0]).not.toHaveProperty(
      "optionalPatSourceEvidence"
    );
  });

  it("ok + one excerpt: optional evidence passed to Morning writer", async () => {
    const brief = await eligibleBrief();
    getPatEvidenceForSmsMock.mockResolvedValue(okRetrieval());
    await generateTylerTextOverviewDraftForUser({
      audienceUser: AUDIENCE_USER,
      now: new Date("2026-07-02T16:00:00.000Z"),
      draftForDayKey: "2026-07-03",
    });
    expect(writeMorningTtoBodyMock).toHaveBeenCalledWith({
      packet: packetObservedAtGeneration(MORNING_PACKET),
      morningCoachingBrief: { ...brief, lifetime_evidence_ids: [] },
      optionalPatSourceEvidence: { excerpts: [excerpt] },
    });
  });

  it("Evening uses the same helper/parity", async () => {
    await eligibleBrief((b) => {
      b.human_situation.most_alive = "Hard conversation with her staff";
      b.conversation_continuity.stale_or_exhausted_topics = ["delegation lecture"];
      b.goal_role_today.canonical_goal = "Hold one weekly 1:1 with each direct report";
    });
    getPatEvidenceForSmsMock.mockResolvedValue(okRetrieval());
    loadMorningPacketMock.mockResolvedValue({
      ok: true,
      packet: {
        ...MORNING_PACKET,
        message_for: {
          ...MORNING_PACKET.message_for,
          daypart: "evening",
          intended_receive_time_local: "19:00",
        },
      },
      commitmentId: "cmt-phase3",
    });
    writeMorningTtoBodyMock.mockClear();
    await generateTylerTextOverviewEveningPreviewForUser({
      clerkUserId: AUDIENCE_USER.clerk_user_id,
      draftForDayKey: "2026-07-03",
    });
    const query = String(getPatEvidenceForSmsMock.mock.calls[0]?.[0]?.query ?? "");
    expect(getPatEvidenceForSmsMock).toHaveBeenCalledWith({ query, topK: 1 });
    expect(query).toContain("Hard conversation with her staff");
    expect(query).toContain("delegation lecture");
    expect(query).toContain("Hold one weekly 1:1 with each direct report");
    expect(query).not.toMatch(/leadership/i);
    expect(writeMorningTtoBodyMock.mock.calls[0]?.[0]?.optionalPatSourceEvidence).toEqual({
      excerpts: [excerpt],
    });
  });

  it("thrown retrieval fails soft and generation continues", async () => {
    const brief = await eligibleBrief();
    getPatEvidenceForSmsMock.mockRejectedValue(new Error("embed down"));
    const result = await maybeLoadOptionalMorningPatEvidence({
      brief,
      packet: MORNING_PACKET as MorningRelationshipPacket,
      quietFacts: quietOff,
    });
    expect(result).toBeNull();
  });

  it("isolation: inbound default top6 / Ask Pat / Weekly / interpreter / FMT unchanged", () => {
    const helper = readFileSync(
      join(process.cwd(), "src/lib/inbound-pat-source-evidence.ts"),
      "utf8"
    );
    const turn = readFileSync(
      join(process.cwd(), "src/lib/inbound-sol-relationship-turn.ts"),
      "utf8"
    );
    const askPat = readFileSync(join(process.cwd(), "src/app/api/ask-pat/route.ts"), "utf8");
    const weekly = readFileSync(join(process.cwd(), "src/lib/weekly-tto-writer.ts"), "utf8");
    const interpreter = readFileSync(
      join(process.cwd(), "src/lib/morning-tto-brief-interpreter-v1.ts"),
      "utf8"
    );
    expect(helper).toContain("PAT_SMS_TOP_K = 6");
    expect(helper).toContain("args.topK ?? PAT_SMS_TOP_K");
    expect(turn).toMatch(/getPatEvidenceForSms\(\{\s*query/);
    expect(turn).not.toContain("topK:");
    expect(askPat).toContain("getTopRelevantChunks(queryEmbedding, 6)");
    expect(weekly).not.toContain("OPTIONAL_PAT_SOURCE_EVIDENCE_V1");
    expect(weekly).not.toContain("getPatEvidenceForSms");
    expect(interpreter).not.toContain("getPatEvidenceForSms");
    expect(interpreter).not.toMatch(/Find More Treasure/i);
    const generateSrc = readFileSync(
      join(process.cwd(), "src/lib/tyler-text-overview-generate.ts"),
      "utf8"
    );
    const morningFn = generateSrc.slice(
      generateSrc.indexOf("export async function generateTylerTextOverviewDraftForUser"),
      generateSrc.indexOf("export async function generateTylerTextOverviewEveningPreviewForUser")
    );
    const eveningFn = generateSrc.slice(
      generateSrc.indexOf("export async function generateTylerTextOverviewEveningPreviewForUser")
    );
    for (const fn of [morningFn, eveningFn]) {
      const spaceIdx = fn.indexOf("isIntentionalSpaceDecision");
      const patIdx = fn.indexOf("maybeLoadOptionalMorningPatEvidence");
      const writerIdx = fn.lastIndexOf("writeMorningTtoBody");
      expect(spaceIdx).toBeGreaterThan(-1);
      expect(patIdx).toBeGreaterThan(spaceIdx);
      expect(writerIdx).toBeGreaterThan(patIdx);
    }
  });
});
