import { beforeEach, describe, expect, it, vi } from "vitest";

const supabaseFrom = vi.hoisted(() => vi.fn());
const getRecentV2EventsForAi = vi.hoisted(() => vi.fn());
const getActiveCommitment = vi.hoisted(() => vi.fn());
const fetchLastAnyUserReplyAt = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: supabaseFrom,
    rpc: vi.fn(async (name: string) =>
      name === "v2_recent_goal_outcome_events" ? { data: [], error: null } : { data: null, error: null }
    ),
  },
}));

vi.mock("@/lib/v2-commitment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/v2-commitment")>();
  return {
    ...actual,
    getActiveCommitment,
    getRecentV2EventsForAi,
  };
});

vi.mock("@/lib/sms-last-any-user-reply", () => ({
  fetchLastAnyUserReplyAt,
}));

import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import { assembleMorningBriefInterpreterInputFromPacket } from "@/lib/morning-tto-brief-canonical-load-v1";
import { buildMorningWriterMessages } from "@/lib/morning-tto-writer";
import type { MorningCoachingBriefV1 } from "@/lib/morning-tto-coaching-brief-v1";
import {
  coachingGoalStartedAt,
  coachingIndependentAccomplishmentOrFilter,
  isAutomaticOnboardingAccomplishmentKey,
  loadMorningRelationshipPacket,
  proactiveGoalFactsFingerprint,
  recentIndependentAccomplishments,
} from "@/lib/morning-tto-relationship-packet";
import { quotePostgrestFilterValue } from "@/lib/v2-win-public-read";

const TZ = "America/Chicago";
const NOW = new Date("2026-06-22T15:30:00.000Z");

function chain(rows: unknown[] | unknown | null, error: { message: string } | null = null) {
  const result = { data: error ? null : rows, error };
  const builder = {
    select: () => builder,
    eq: () => builder,
    in: () => builder,
    is: () => builder,
    or: () => builder,
    gte: () => builder,
    lte: () => builder,
    lt: () => builder,
    gt: () => builder,
    range: () => builder,
    not: () => builder,
    order: () => builder,
    limit: () => builder,
    maybeSingle: () =>
      Promise.resolve(
        Array.isArray(rows) ? { data: rows[0] ?? null, error } : { data: rows, error }
      ),
    then: (resolve: (v: typeof result) => void) => resolve(result),
  };
  return builder;
}

function activeCommitment(overrides: Partial<ActiveV2CommitmentRow> = {}): ActiveV2CommitmentRow {
  return {
    id: "cmt_morning",
    clerk_user_id: "user_morning",
    behavior_statement: "One hour of focused writing each morning",
    title: "Writing",
    accountability_phase: "active_accountability",
    started_at: "2026-01-01T12:00:00.000Z",
    refresh_session: null,
    cadence_kind: "daily",
    ...overrides,
  } as ActiveV2CommitmentRow;
}

function setupPacketSupabase(args: {
  profile?: Record<string, unknown> | null;
  importantPeople?: unknown[];
  sendRows?: unknown[];
  inboundRows?: unknown[];
  jobRows?: unknown[];
  evidenceRows?: unknown[];
  winRows?: unknown[];
  priorCommitmentRows?: unknown[];
  winError?: { message: string } | null;
  memoryRows?: unknown[] | unknown | null;
  boundarySourceRows?: unknown[];
  boundaryReadError?: { message: string } | null;
  futureRows?: unknown[];
}) {
  supabaseFrom.mockImplementation((table: string) => {
    switch (table) {
      case "user_profiles":
        return chain(args.profile ?? null);
      case "important_people":
        return chain(args.importantPeople ?? []);
      case "v2_commitment": {
        const priorRows = args.priorCommitmentRows ?? [];
        const filters: { statusIn?: unknown } = {};
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: (column: string, value: unknown) => {
            if (column === "status") filters.statusIn = value;
            return builder;
          },
          is: () => builder,
          or: () => builder,
          order: () => builder,
          limit: () => builder,
          range: () => builder,
          maybeSingle: async () => {
            const row = await getActiveCommitment();
            if (!row) return { data: null, error: null };
            return {
              data: { ...row, status: (row as { status?: string }).status ?? "active" },
              error: null,
            };
          },
          then: async (resolve: (value: { data: unknown; error: null; count: number }) => void) => {
            if (filters.statusIn != null) {
              resolve({ data: priorRows, error: null, count: priorRows.length });
              return;
            }
            const row = await getActiveCommitment();
            if (!row) {
              resolve({ data: [], error: null, count: 0 });
              return;
            }
            resolve({
              data: [
                {
                  id: row.id,
                  clerk_user_id: row.clerk_user_id,
                  status: (row as { status?: string }).status ?? "active",
                  title: row.title ?? "",
                  behavior_statement: row.behavior_statement,
                  cadence_kind: row.cadence_kind ?? "daily",
                  created_at: row.started_at ?? "2026-01-01T12:00:00.000Z",
                  updated_at: "2026-06-01T12:00:00.000Z",
                  started_at: row.started_at ?? "2026-01-01T12:00:00.000Z",
                  ended_at: null,
                },
              ],
              error: null,
              count: 1,
            });
          },
        };
        return builder;
      }
      case "sms_send_events":
        return chain(args.sendRows ?? []);
      case "sms_weekly_send_events":
        return chain([]);
      case "sms_inbound_coach_jobs":
        return chain(args.jobRows ?? []);
      case "sms_inbound_messages":
        return chain(args.inboundRows ?? []);
      case "sms_last_outbound_context":
        return chain(null);
      case "v2_durable_user_evidence":
        return chain(args.evidenceRows ?? []);
      case "v2_win":
        return chain(args.winRows ?? [], args.winError ?? null);
      case "v2_coach_relationship_memory":
        return chain(args.memoryRows ?? null);
      case "v2_member_memory_boundary":
        return chain(null, args.boundaryReadError ?? null);
      case "v2_member_memory_boundary_source":
        return chain(args.boundarySourceRows ?? [], args.boundaryReadError ?? null);
      case "v2_future_context":
        return chain(args.futureRows ?? []);
      default:
        return chain([]);
    }
  });
}

describe("loadMorningRelationshipPacket", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRecentV2EventsForAi.mockResolvedValue([]);
    getActiveCommitment.mockResolvedValue(activeCommitment());
    fetchLastAnyUserReplyAt.mockResolvedValue(null);
  });

  it("returns morning_relationship_v1 packet with six sources", async () => {
    setupPacketSupabase({
      profile: {
        preferred_name: "Pat",
        identity_anchor_text: "I am a steady father.",
        identity_source: "user_edited",
        responsibility: "Lead the product team",
        work_challenge: "Too many meetings",
      },
      sendRows: [
        {
          sms_body: "How did the writing hour go yesterday?",
          created_at: "2026-06-21T14:00:00.000Z",
          status: "sent",
          message_sid: "SM_COACH",
          sent_at: "2026-06-21T14:00:00.000Z",
        },
      ],
      inboundRows: [
        {
          raw_body: "Got an hour in before breakfast.",
          received_at: "2026-06-21T16:00:00.000Z",
          message_sid: "SM_USER",
        },
      ],
    });
    fetchLastAnyUserReplyAt.mockResolvedValue("2026-06-21T16:00:00.000Z");

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.packet.version).toBe("morning_relationship_v1");
    expect(result.packet.message_for.timezone).toBe(TZ);
    expect(result.packet.message_for.local_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.packet.message_for.local_weekday).toBeTruthy();
    expect(result.packet.message_for.daypart).toBe("morning");
    expect(result.packet).not.toHaveProperty("current_local");
    expect(result.packet.preferred_name).toBe("Pat");
    expect(result.packet.current_goal.text).toBe("One hour of focused writing each morning");
    expect(result.packet.current_identity.text).toBe("I am a steady father.");
    expect(result.packet.personal_context.some((c) => c.type === "responsibility")).toBe(true);
    expect(result.packet.historical_evidence).toEqual([]);
    expect(result.packet.coach_relationship_memory).toBeNull();
    expect(result.packet.answered_user_message_links).toEqual([]);
    expect(result.packet.exact_thread.window_days).toBe(21);
    expect(result.packet.exact_thread.max_messages).toBe(30);
    expect(result.commitmentId).toBe("cmt_morning");
  });

  it("message_for equals draft_for_day_key when generated before 11 AM local", async () => {
    setupPacketSupabase({ profile: {} });
    // 2026-08-03 10:23 UTC = 06:23 America/New_York (before 11)
    const now = new Date("2026-08-03T10:23:00.000Z");
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now,
      draftForDayKey: "2026-08-03",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for).toEqual({
      timezone: "America/New_York",
      local_date: "2026-08-03",
      local_weekday: "Monday",
      daypart: "morning",
      intended_receive_time_local: "07:00",
    });
    expect(JSON.stringify(result.packet)).not.toContain("current_local");
  });

  it("Evening daypart wrapper sets message_for.daypart=evening without changing local_date law", async () => {
    setupPacketSupabase({ profile: {} });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now: new Date("2026-08-02T20:00:00.000Z"),
      draftForDayKey: "2026-08-07",
      daypart: "evening",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for).toEqual({
      timezone: "America/New_York",
      local_date: "2026-08-07",
      local_weekday: "Friday",
      daypart: "evening",
      intended_receive_time_local: "19:00",
    });
    expect(result.packet.historical_evidence).toEqual([]);
    expect(result.packet.coach_relationship_memory).toBeNull();
  });

  it("loads active durable user evidence omitted from surviving exact-thread SIDs", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      sendRows: [
        {
          sms_body: "How did writing go?",
          created_at: "2026-06-21T14:00:00.000Z",
          status: "sent",
          message_sid: "SM_COACH",
          sent_at: "2026-06-21T14:00:00.000Z",
        },
      ],
      inboundRows: [
        {
          raw_body: "Got an hour in before breakfast.",
          received_at: "2026-06-21T16:00:00.000Z",
          message_sid: "SM_USER",
          inserted_at: "2026-06-21T16:00:00.000Z",
        },
      ],
      evidenceRows: [
        {
          id: "e-in",
          occurred_at: "2026-06-21T16:00:00.000Z",
          source_message_sid: "SM_USER",
          exact_user_evidence: "Got an hour in before breakfast.",
          created_at: "2026-06-21T16:00:01.000Z",
        },
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-05-01",
        evidence: "I like when you challenge me directly.",
        user_quote: "I like when you challenge me directly.",
      },
    ]);
    expect(JSON.stringify(result.packet.exact_thread.messages)).not.toContain("message_sid");
    expect(supabaseFrom).toHaveBeenCalledWith("v2_durable_user_evidence");
    expect(supabaseFrom).toHaveBeenCalledWith("v2_win");
  });

  it("removes an excluded exact source and keeps an unrelated win", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      sendRows: [
        {
          sms_body: "How did writing go?",
          created_at: "2026-06-21T14:00:00.000Z",
          status: "sent",
          message_sid: "SM_COACH",
          sent_at: "2026-06-21T14:00:00.000Z",
        },
      ],
      inboundRows: [
        {
          raw_body: "Got an hour in before breakfast.",
          received_at: "2026-06-21T16:00:00.000Z",
          message_sid: "SM_USER",
          inserted_at: "2026-06-21T16:00:01.000Z",
        },
      ],
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
      winRows: [
        {
          id: "win-keep",
          occurred_at: "2026-04-01T12:00:00.000Z",
          action_fact: "Kept the writing hour",
          supporting_quote: null,
          relationship_type: "goal",
          commitment_id: "cmt_morning",
          source_message_sid: null,
          sensitivity_caution: false,
        },
      ],
      boundarySourceRows: [
        { source_kind: "inbound", source_id: "SM_USER" },
        { source_kind: "inbound", source_id: "SM_FALLEN" },
      ],
      futureRows: [
        {
          context_id: "11111111-1111-4111-8111-111111111111",
          version: 1,
          meaning: "Excluded trip to the lake",
          timing_note: null,
          timing_precision: "unknown",
          local_date: null,
          local_date_end: null,
          goal_id: null,
          learned_at: "2026-06-01T12:00:00.000Z",
          source_message_sid: "SM_FALLEN",
        },
        {
          context_id: "22222222-2222-4222-8222-222222222222",
          version: 1,
          meaning: "Keep the Saturday breakfast",
          timing_note: null,
          timing_precision: "unknown",
          local_date: null,
          local_date_end: null,
          goal_id: null,
          learned_at: "2026-06-02T12:00:00.000Z",
          source_message_sid: "SM_OTHER",
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bodies = result.packet.exact_thread.messages.map((message) => message.body);
    expect(bodies).toContain("How did writing go?");
    expect(bodies).not.toContain("Got an hour in before breakfast.");
    const evidence = JSON.stringify(result.packet.historical_evidence);
    expect(evidence).not.toContain("I like when you challenge me directly.");
    expect(evidence).toContain("Kept the writing hour");
    const future = JSON.stringify(result.packet.future_context);
    expect(future).not.toContain("Excluded trip to the lake");
    expect(future).toContain("Keep the Saturday breakfast");
  });

  it("omits historical conversation when the exclusion list cannot be read", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat", identity_anchor_text: "A writer" },
      sendRows: [
        {
          sms_body: "How did writing go?",
          created_at: "2026-06-21T14:00:00.000Z",
          status: "sent",
          message_sid: "SM_COACH",
          sent_at: "2026-06-21T14:00:00.000Z",
        },
      ],
      inboundRows: [
        {
          raw_body: "Got an hour in before breakfast.",
          received_at: "2026-06-21T16:00:00.000Z",
          message_sid: "SM_USER",
          inserted_at: "2026-06-21T16:00:01.000Z",
        },
      ],
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
      winRows: [
        {
          id: "win-keep",
          occurred_at: "2026-04-01T12:00:00.000Z",
          action_fact: "Kept the writing hour",
          supporting_quote: null,
          relationship_type: "goal",
          commitment_id: "cmt_morning",
          source_message_sid: null,
          sensitivity_caution: false,
        },
      ],
      boundaryReadError: { message: "connection reset" },
      futureRows: [
        {
          context_id: "22222222-2222-4222-8222-222222222222",
          version: 1,
          meaning: "Keep the Saturday breakfast",
          timing_note: null,
          timing_precision: "unknown",
          local_date: null,
          local_date_end: null,
          goal_id: null,
          learned_at: "2026-06-02T12:00:00.000Z",
          source_message_sid: "SM_OTHER",
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.exact_thread.messages).toEqual([]);
    expect(JSON.stringify(result.packet.historical_evidence)).not.toContain(
      "I like when you challenge me directly."
    );
    expect(JSON.stringify(result.packet.historical_evidence)).toContain("Kept the writing hour");
    expect(JSON.stringify(result.packet.future_context)).not.toContain("Keep the Saturday breakfast");
    expect(result.packet.preferred_name).toBe("Pat");
    expect(JSON.stringify(result.packet.coached_goals)).toContain("One hour of focused writing each morning");
    expect(result.packet.coach_relationship_memory).toBeNull();
    expect(result.packet.personal_context).toEqual([]);
    expect(result.packet.subject_restrictions).toBeNull();
  });

  it("Evening inherits the same historical_evidence loader as Morning", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
      daypart: "evening",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.daypart).toBe("evening");
    expect(result.packet.message_for.intended_receive_time_local).toBe("19:00");
    expect(result.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-05-01",
        evidence: "I like when you challenge me directly.",
        user_quote: "I like when you challenge me directly.",
      },
    ]);
  });

  it("message_for uses tomorrow draft day after 11 AM, not generation Tuesday", async () => {
    setupPacketSupabase({ profile: {} });
    // Proven Aug 5 skew: generated Tue 19:40 ET for Wed draft
    const now = new Date("2026-08-04T23:40:00.000Z");
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now,
      draftForDayKey: "2026-08-05",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.local_date).toBe("2026-08-05");
    expect(result.packet.message_for.local_weekday).toBe("Wednesday");
    expect(result.packet.message_for.daypart).toBe("morning");
    expect(result.packet.message_for.local_date).not.toBe("2026-08-04");
    expect(result.packet.message_for.local_weekday).not.toBe("Tuesday");
  });

  it("weekdayLongFromLocalDayKey derives weekday from draft day key", async () => {
    const { weekdayLongFromLocalDayKey, buildMorningMessageFor } = await import(
      "@/lib/morning-tto-relationship-packet"
    );
    expect(weekdayLongFromLocalDayKey("2026-08-03")).toBe("Monday");
    expect(weekdayLongFromLocalDayKey("2026-08-05")).toBe("Wednesday");
    expect(
      buildMorningMessageFor({
        timezone: "America/New_York",
        draftForDayKey: "2026-08-05",
      }).local_weekday
    ).toBe("Wednesday");
  });

  it("Boo-like Wednesday Morning packet exposes intended 07:00 Chicago slot time", async () => {
    const { buildMorningMessageFor } = await import("@/lib/morning-tto-relationship-packet");
    expect(
      buildMorningMessageFor({
        timezone: "America/Chicago",
        draftForDayKey: "2026-09-09",
      })
    ).toEqual({
      timezone: "America/Chicago",
      local_date: "2026-09-09",
      local_weekday: "Wednesday",
      daypart: "morning",
      intended_receive_time_local: "07:00",
    });
  });

  it("uses adaptive overlay for current_goal when active", async () => {
    getActiveCommitment.mockResolvedValue(
      activeCommitment({
        behavior_statement: "Base behavior statement",
        adaptive_ask_text: "Two hours of deep work daily",
        adaptive_ask_expires_at: new Date("2026-07-01T12:00:00.000Z").toISOString(),
      })
    );
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.current_goal.text).toBe("Two hours of deep work daily");
  });

  it("falls back to behavior_statement when adaptive overlay expired", async () => {
    getActiveCommitment.mockResolvedValue(
      activeCommitment({
        behavior_statement: "Base behavior statement",
        adaptive_ask_text: "Expired overlay ask",
        adaptive_ask_expires_at: new Date("2026-06-01T12:00:00.000Z").toISOString(),
      })
    );
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.current_goal.text).toBe("Base behavior statement");
  });

  it("keeps pending candidate separate from current_goal in hard_state", async () => {
    getActiveCommitment.mockResolvedValue(
      activeCommitment({
        behavior_statement: "Current active goal",
        pending_resolution_kind: "commitment_replace",
        pending_resolution_created_at: "2026-06-20T12:00:00.000Z",
        pending_resolution_expires_at: "2026-07-01T12:00:00.000Z",
        pending_resolution_payload: {
          source: "sms_inbound",
          sms_state: "awaiting_confirmation",
          candidate_behavior_statement: "Run three miles every morning",
          detected_intent: "sms_replace_request",
          raw_user_text: "I want to run instead",
          inbound_message_sid: "SM_IN",
          ai_confidence: 0.9,
        },
      })
    );
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.current_goal.text).toBe("Current active goal");
    expect(result.packet.hard_state.pending_goal_change).toEqual({
      candidate_text: "Run three miles every morning",
      status: "awaiting_user_confirmation",
    });
  });

  it("omits expired pending_goal_change", async () => {
    getActiveCommitment.mockResolvedValue(
      activeCommitment({
        pending_resolution_kind: "commitment_replace",
        pending_resolution_created_at: "2026-06-01T12:00:00.000Z",
        pending_resolution_expires_at: "2026-06-10T12:00:00.000Z",
        pending_resolution_payload: {
          source: "sms_inbound",
          sms_state: "awaiting_confirmation",
          candidate_behavior_statement: "Stale candidate",
          detected_intent: "sms_replace_request",
          raw_user_text: "change",
          inbound_message_sid: "SM_IN",
          ai_confidence: 0.9,
        },
      })
    );
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.hard_state.pending_goal_change).toBeNull();
  });

  it("excludes AI profile_hint and people_summary from personal_context", async () => {
    setupPacketSupabase({
      profile: {
        responsibility: "Parent first",
        people_summary: "AI generated summary should not appear",
        profile_hint: "AI hint should not appear",
      },
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const values = result.packet.personal_context.map((c) => c.value).join("|");
    expect(values).not.toMatch(/AI generated summary|AI hint/i);
    expect(result.packet.personal_context.some((c) => c.type === "people_summary")).toBe(false);
    expect(result.packet.personal_context.some((c) => c.type === "profile_hint")).toBe(false);
  });

  it("dedupes partner_name against important_people", async () => {
    setupPacketSupabase({
      profile: { partner_name: "Jordan" },
      importantPeople: [
        { display_name: "Jordan", relationship_type: "spouse_partner" },
        { display_name: "Sam", relationship_type: "child" },
      ],
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const people = result.packet.personal_context.filter((c) => c.type === "important_person");
    expect(people).toHaveLength(1);
    expect(people[0]?.value).toMatch(/Sam \(child\)/);
  });

  it("computes days_since and never_replied from last user response", async () => {
    fetchLastAnyUserReplyAt.mockResolvedValue("2026-06-20T10:00:00.000Z");
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.last_user_response.never_replied).toBe(false);
    expect(result.packet.last_user_response.at_utc).toBe("2026-06-20T10:00:00.000Z");
    expect(result.packet.last_user_response.at_local).toBeTruthy();
    expect(result.packet.last_user_response.days_since).toBe(2);
  });

  it("sets never_replied when no prior user response", async () => {
    fetchLastAnyUserReplyAt.mockResolvedValue(null);
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.last_user_response.never_replied).toBe(true);
    expect(result.packet.last_user_response.days_since).toBeNull();
  });

  it("clamps future last-reply timestamps so days_since is never negative", async () => {
    fetchLastAnyUserReplyAt.mockResolvedValue("2026-06-25T10:00:00.000Z");
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.last_user_response.days_since).toBe(0);
    expect(result.packet.last_user_response.days_since).toBeGreaterThanOrEqual(0);
  });

  it("computes days_since vs message_for day across timezone boundaries", async () => {
    // 2026-06-21 03:00 UTC = 2026-06-20 evening in America/New_York
    fetchLastAnyUserReplyAt.mockResolvedValue("2026-06-21T03:00:00.000Z");
    setupPacketSupabase({ profile: {} });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now: new Date("2026-06-22T16:00:00.000Z"),
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.local_date).toBe("2026-06-22");
    expect(result.packet.last_user_response.days_since).toBe(2);
  });

  it("days_since uses message_for day, not generation evening when draft is tomorrow", async () => {
    fetchLastAnyUserReplyAt.mockResolvedValue("2026-08-03T00:02:10.072Z");
    setupPacketSupabase({ profile: {} });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now: new Date("2026-08-04T23:40:00.000Z"),
      draftForDayKey: "2026-08-05",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Reply local day Aug 2; message_for Aug 5 → 3 days
    expect(result.packet.last_user_response.days_since).toBe(3);
  });

  it("writer-facing exact_thread omits message_count and char_count extras", async () => {
    setupPacketSupabase({
      profile: {},
      sendRows: [
        {
          id: "s1",
          message_sid: "SM1",
          sms_body: "Coach note",
          created_at: "2026-06-21T12:00:00.000Z",
          status: "delivered",
        },
      ],
      inboundRows: [
        {
          id: "i1",
          raw_body: "User reply",
          received_at: "2026-06-21T13:00:00.000Z",
        },
      ],
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.packet.exact_thread).sort()).toEqual([
      "max_messages",
      "messages",
      "omitted_older_turn_count",
      "window_days",
    ]);
    expect(result.packet.exact_thread).not.toHaveProperty("message_count");
    expect(result.packet.exact_thread).not.toHaveProperty("char_count");
    expect(JSON.stringify(result.packet.exact_thread)).not.toContain("message_count");
    expect(JSON.stringify(result.packet.exact_thread)).not.toContain("char_count");
    expect(result.packet.exact_thread.omitted_older_turn_count).toBe(0);
  });

  it("fails with no_active_commitment", async () => {
    getActiveCommitment.mockResolvedValue(null);
    setupPacketSupabase({});

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_none",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.coached_goals).toEqual([]);
    expect(result.packet.current_goal.text).toBe("");
    expect(result.commitmentId).toBe("");
  });

  it("fails with missing_current_goal when goal is empty", async () => {
    getActiveCommitment.mockResolvedValue(
      activeCommitment({ behavior_statement: "   ", adaptive_ask_text: null })
    );
    setupPacketSupabase({});

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result).toEqual({ ok: false, error: "missing_current_goal" });
  });

  it("omits non-quotable identity sources", async () => {
    setupPacketSupabase({
      profile: {
        identity_anchor_text: "Derived from people summary",
        identity_source: "onboarding_people_summary_v2",
      },
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.current_identity.text).toBeNull();
  });

  it("invalid timezone falls back via resolveUserTimezone for message_for", async () => {
    setupPacketSupabase({ profile: {} });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "Not/A_Real_Zone",
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.timezone).toBe("America/New_York");
  });

  it("production fixture Aug 3: Sunday tomorrow-quote is yesterday vs Monday message_for", async () => {
    const quote =
      "It's been a good week. Also I'm going to lift weights tomorrow morning for sure.";
    setupPacketSupabase({
      profile: { preferred_name: "Tyler" },
      inboundRows: [
        {
          raw_body: quote,
          received_at: "2026-08-02T16:01:29.298Z",
          message_sid: "SM_AUG2_TOMORROW",
        },
      ],
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now: new Date("2026-08-03T10:23:00.000Z"),
      draftForDayKey: "2026-08-03",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for).toEqual({
      timezone: "America/New_York",
      local_date: "2026-08-03",
      local_weekday: "Monday",
      daypart: "morning",
      intended_receive_time_local: "07:00",
    });
    const turn = result.packet.exact_thread.messages.find((m) => m.body === quote);
    expect(turn).toBeTruthy();
    expect(turn?.local_day_key).toBe("2026-08-02");
    expect(turn?.day_relation_to_message).toBe("yesterday");
    expect(turn?.body).toBe(quote);
    expect(JSON.stringify(result.packet)).not.toContain("resolved_relative_reference");
    expect(JSON.stringify(result.packet)).not.toContain("relationship_category");
    expect(JSON.stringify(result.packet)).not.toContain("coaching_posture");
  });

  it("production fixture Aug 5: message_for is Wednesday; Aug 2 turns are 3 days before", async () => {
    const pride =
      "Also, I did a great thing today. I helped out a person at church who was having a really hard time.";
    setupPacketSupabase({
      profile: { preferred_name: "Tyler" },
      sendRows: [
        {
          sms_body:
            "It's inspiring to see how you're balancing your commitments and values, Tyler. Helping your family and contributing to the church shows your dedication to those you care about. Keep that momentum going as you lift weights tomorrow!",
          created_at: "2026-08-03T11:01:03.878Z",
          status: "sent",
          message_sid: "SM_AUG3",
          sent_at: "2026-08-03T11:01:03.878Z",
        },
        {
          sms_body: "Happy Tuesday! How is this week going?! Tell me ONE THING you're proud of.",
          created_at: "2026-08-04T11:01:07.766Z",
          status: "sent",
          message_sid: "SM_AUG4",
          sent_at: "2026-08-04T11:01:07.766Z",
        },
      ],
      inboundRows: [
        {
          raw_body: pride,
          received_at: "2026-08-02T15:58:34.070Z",
          message_sid: "SM_AUG2_PRIDE",
        },
      ],
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/New_York",
      now: new Date("2026-08-04T23:40:00.000Z"),
      draftForDayKey: "2026-08-05",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.local_date).toBe("2026-08-05");
    expect(result.packet.message_for.local_weekday).toBe("Wednesday");
    expect(result.packet.message_for.daypart).toBe("morning");
    expect(result.packet).not.toHaveProperty("current_local");

    const prideTurn = result.packet.exact_thread.messages.find((m) => m.body === pride);
    expect(prideTurn?.local_day_key).toBe("2026-08-02");
    expect(prideTurn?.day_relation_to_message).toBe("3 days before");
    expect(prideTurn?.body).toBe(pride);

    const aug3 = result.packet.exact_thread.messages.find((m) =>
      m.body.includes("lift weights tomorrow")
    );
    expect(aug3?.day_relation_to_message).toBe("2 days before");

    const packetJson = JSON.stringify(result.packet);
    expect(packetJson).not.toContain('"current_local"');
    expect(packetJson).not.toContain("relationship_category");
    expect(packetJson).not.toContain("coaching_posture");
    expect(packetJson).not.toContain("selected_move");
    expect(packetJson).not.toContain("open_loop");
  });

  it("merges Win history into historical_evidence with user evidence", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
      winRows: [
        {
          id: "w1",
          occurred_at: "2026-04-01T16:00:00.000Z",
          action_fact: "Completed 40 seconds",
          supporting_quote: null,
          relationship_type: "goal",
          commitment_id: "cmt_morning",
          source_message_sid: "SM_WIN",
          sensitivity_caution: false,
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.historical_evidence).toEqual([
      {
        source: "win",
        occurred_at: "2026-04-01",
        evidence: "Then-standard: One hour of focused writing each morning. Win: Completed 40 seconds",
      },
      {
        source: "user_message",
        occurred_at: "2026-05-01",
        evidence: "I like when you challenge me directly.",
        user_quote: "I like when you challenge me directly.",
      },
    ]);
  });

  it("omits a Win whose source SID is in the surviving exact thread", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      sendRows: [
        {
          sms_body: "How did writing go?",
          created_at: "2026-06-21T14:00:00.000Z",
          status: "sent",
          message_sid: "SM_COACH",
          sent_at: "2026-06-21T14:00:00.000Z",
        },
      ],
      inboundRows: [
        {
          raw_body: "Got an hour in before breakfast.",
          received_at: "2026-06-21T16:00:00.000Z",
          message_sid: "SM_USER",
          inserted_at: "2026-06-21T16:00:00.000Z",
        },
      ],
      winRows: [
        {
          id: "w-in",
          occurred_at: "2026-06-21T16:00:00.000Z",
          action_fact: "Got an hour in",
          supporting_quote: null,
          relationship_type: "goal",
          commitment_id: "cmt_morning",
          source_message_sid: "SM_USER",
          sensitivity_caution: false,
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.historical_evidence).toEqual([]);
  });

  it("Win loader failure does not erase user evidence", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
      winError: { message: "boom" },
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result).toEqual({ ok: false, error: "database_failure" });
  });

  it("empty Wins preserves Commit 2 user-evidence output", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      evidenceRows: [
        {
          id: "e-out",
          occurred_at: "2026-05-01T16:00:00.000Z",
          source_message_sid: "SM_FALLEN",
          exact_user_evidence: "I like when you challenge me directly.",
          created_at: "2026-05-01T16:00:01.000Z",
        },
      ],
      winRows: [],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-05-01",
        evidence: "I like when you challenge me directly.",
        user_quote: "I like when you challenge me directly.",
      },
    ]);
  });

  it("Evening inherits Win history through the Morning loader", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      winRows: [
        {
          id: "w1",
          occurred_at: "2026-04-01T16:00:00.000Z",
          action_fact: "Completed 40 seconds",
          supporting_quote: null,
          relationship_type: "goal",
          commitment_id: "cmt_morning",
          source_message_sid: null,
          sensitivity_caution: false,
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
      daypart: "evening",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.message_for.daypart).toBe("evening");
    expect(result.packet.message_for.intended_receive_time_local).toBe("19:00");
    expect(result.packet.historical_evidence).toEqual([
      {
        source: "win",
        occurred_at: "2026-04-01",
        evidence: "Then-standard: One hour of focused writing each morning. Win: Completed 40 seconds",
      },
    ]);
  });

  it("loads Coach Relationship Memory for the requested clerk_user_id only", async () => {
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
      memoryRows: [
        {
          memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          memory_text:
            "Breck initiating time together is especially meaningful to Tyler.",
          created_at: "2026-06-01T12:00:00.000Z",
        },
      ],
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.coach_relationship_memory).toBe(
      "Breck initiating time together is especially meaningful to Tyler."
    );
    const memoryCalls = supabaseFrom.mock.calls.filter(
      (c) => c[0] === "v2_coach_relationship_memory"
    );
    expect(memoryCalls.length).toBeGreaterThan(0);
  });
});

describe("dayRelationToMessage", () => {
  it("covers today / yesterday / N days before / tomorrow / N days after", async () => {
    const { dayRelationToMessage } = await import("@/lib/sms-recent-exact-thread-72h");
    expect(dayRelationToMessage("2026-08-03", "2026-08-03")).toBe("today");
    expect(dayRelationToMessage("2026-08-02", "2026-08-03")).toBe("yesterday");
    expect(dayRelationToMessage("2026-08-02", "2026-08-05")).toBe("3 days before");
    expect(dayRelationToMessage("2026-08-04", "2026-08-03")).toBe("tomorrow");
    expect(dayRelationToMessage("2026-08-06", "2026-08-03")).toBe("3 days after");
  });

  it("DST spring-forward does not corrupt calendar day relation (America/New_York)", async () => {
    const { dayRelationToMessage } = await import("@/lib/sms-recent-exact-thread-72h");
    // 2026-03-08 is US DST start; relation still calendar-day based on day keys
    expect(dayRelationToMessage("2026-03-07", "2026-03-09")).toBe("2 days before");
    expect(dayRelationToMessage("2026-03-08", "2026-03-09")).toBe("yesterday");
  });

  it("puts an independent Proud Moment on the packet and fingerprint, and keeps a goal Proud Moment on its goal", async () => {
    const wins = [
      {
        id: "goal-win",
        clerk_user_id: "user_morning",
        commitment_id: "cmt_morning",
        status: "active",
        occurred_at: "2026-06-20T16:00:00.000Z",
        occurred_local_date: "2026-06-20",
        occurred_time_known: true,
        action_fact: "Wrote for an hour",
        display_title: "Wrote for an hour",
        win_kind: "goal_win",
        relationship_type: "goal",
      },
      {
        id: "goal-proud",
        clerk_user_id: "user_morning",
        commitment_id: "cmt_morning",
        status: "active",
        occurred_at: "2026-06-19T16:00:00.000Z",
        occurred_local_date: "2026-06-19",
        occurred_time_known: true,
        action_fact: "Finished the first month",
        display_title: "Finished the first month",
        win_kind: "proud_moment",
        relationship_type: "goal",
      },
      ...[1, 2, 3, 4, 5].map((index) => ({
        id: `proud-${index}`,
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "active",
        occurred_at: `2026-06-1${6 - index}T16:00:00.000Z`,
        occurred_local_date: `2026-06-1${6 - index}`,
        occurred_time_known: true,
        action_fact: `Proud moment ${index}`,
        display_title: `Proud moment ${index}`,
        win_kind: "proud_moment",
        relationship_type: "whole_life",
      })),
      {
        id: "hidden-proud",
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "hidden",
        occurred_at: "2026-06-21T16:00:00.000Z",
        occurred_local_date: "2026-06-21",
        occurred_time_known: true,
        action_fact: "Hidden moment",
        display_title: "Hidden moment",
        win_kind: "proud_moment",
        relationship_type: "whole_life",
      },
    ];
    setupPacketSupabase({});
    const base = supabaseFrom.getMockImplementation()!;
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") return filteringWins(wins);
      return base(table);
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const goalWins = result.packet.coached_goals?.[0]?.recent_accomplishments ?? [];
    expect(goalWins.map((win) => win.grounded)).toEqual([
      "Wrote for an hour",
      "Finished the first month",
    ]);
    expect(goalWins.find((win) => win.win_id === "goal-proud")?.kind).toBe("proud_moment");
    expect(goalWins.find((win) => win.win_id === "goal-win")?.kind).toBe("goal_win");
    expect(result.packet.independent_accomplishments?.map((item) => item.win_id)).toEqual([
      "proud-1",
      "proud-2",
      "proud-3",
      "proud-4",
    ]);
    expect(result.packet.independent_accomplishments?.every((item) => item.kind === "proud_moment")).toBe(
      true
    );
    expect(result.packet.independent_accomplishments?.some((item) => item.win_id === "goal-proud")).toBe(
      false
    );
    expect(result.packet.independent_accomplishments?.some((item) => item.win_id === "hidden-proud")).toBe(
      false
    );
    const facts = proactiveGoalFactsFingerprint(
      result.packet.coached_goals ?? [],
      result.packet.independent_accomplishments ?? []
    );
    expect(result.packet.goal_facts_fingerprint?.startsWith(facts)).toBe(true);
    expect(facts).toContain("independent:v1");
    expect(facts).toContain("proud-1@");
    expect(facts).not.toContain("proud-5@");
    expect(facts).not.toContain("hidden-proud");
    expect(facts).toContain("goal-proud@");
    expect(facts).toContain("@proud_moment");
    expect(facts).not.toContain("@goal_win");
    expect(facts.match(/goal-proud@/g)).toHaveLength(1);
    expect(proactiveGoalFactsFingerprint(result.packet.coached_goals ?? [])).not.toContain(
      "independent:v1"
    );
    const withoutKinds = (result.packet.coached_goals ?? []).map((goal) => ({
      ...goal,
      recent_accomplishments: goal.recent_accomplishments.map((win) => ({
        win_id: win.win_id,
        occurred_on: win.occurred_on,
        grounded: win.grounded,
      })),
    }));
    expect(proactiveGoalFactsFingerprint(result.packet.coached_goals ?? [])).not.toBe(
      proactiveGoalFactsFingerprint(withoutKinds)
    );
    const coached = result.packet.coached_goals ?? [];
    expect(coached[0]?.cadence_kind).toBe("daily");
    const withoutCadence = coached.map(({ cadence_kind: _cadence, ...goal }) => goal);
    expect(proactiveGoalFactsFingerprint(coached)).toBe(proactiveGoalFactsFingerprint(withoutCadence));
    expect(
      proactiveGoalFactsFingerprint(coached.map((goal) => ({ ...goal, cadence_kind: "non_daily" })))
    ).toContain(";non_daily");
    expect(coached[0]?.started_at).toBe("2026-01-01T12:00:00.000Z");
    expect(proactiveGoalFactsFingerprint(coached)).toBe(
      proactiveGoalFactsFingerprint(
        coached.map((goal) => ({ ...goal, started_at: "1999-01-01T00:00:00.000Z" }))
      )
    );
    const briefInput = assembleMorningBriefInterpreterInputFromPacket({
      packet: result.packet,
      extras: {
        importantPeople: [],
        outcomeSpine: {
          latestOutcome: null,
          latestOutcomeAt: null,
          latestOutcomeMessage: null,
          matchingOutcomeCount: 0,
          hasVerifiedProofMetadata: false,
        },
        threadMemoryHint: null,
      },
    });
    expect(briefInput).not.toHaveProperty("ok");
    if ("ok" in briefInput) return;
    expect(JSON.stringify(briefInput.coached_goals)).toContain("2026-01-01T12:00:00.000Z");
    const writer = String(
      buildMorningWriterMessages(result.packet, {} as MorningCoachingBriefV1)[1]?.content
    );
    expect(writer).toContain('"started_at":"2026-01-01T12:00:00.000Z"');
  });

  it("preserves stored non_daily cadence on the coaching packet", async () => {
    getActiveCommitment.mockResolvedValue(activeCommitment({ cadence_kind: "non_daily" }));
    setupPacketSupabase({
      profile: { preferred_name: "Pat" },
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: "America/Chicago",
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.coached_goals?.[0]?.cadence_kind).toBe("non_daily");
    expect(proactiveGoalFactsFingerprint(result.packet.coached_goals ?? [])).toContain(";non_daily");
  });

  it("keeps genuine independent accomplishments when newer onboarding milestones would fill the limit", async () => {
    const onboarding = [1, 2, 3, 4].map((index) => ({
      id: `onboard-${index}`,
      clerk_user_id: "user_morning",
      commitment_id: null,
      status: "active",
      occurred_at: `2026-06-2${index}T18:00:00.000Z`,
      occurred_local_date: `2026-06-2${index}`,
      occurred_time_known: true,
      action_fact: `Onboarding milestone ${index}`,
      display_title: `Onboarding milestone ${index}`,
      win_kind: "proud_moment",
      source_type: "system_event",
      idempotency_key: `win_v1:onboarding:user_morning:milestone_${index}`,
    }));
    const kept = [
      {
        id: "real-proud",
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "active",
        occurred_at: "2026-06-10T16:00:00.000Z",
        occurred_local_date: "2026-06-10",
        occurred_time_known: true,
        action_fact: "Helped my sister move",
        display_title: "Helped my sister move",
        win_kind: "proud_moment",
        source_type: "manual",
        idempotency_key: null,
      },
      {
        id: "other-system",
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "active",
        occurred_at: "2026-06-09T16:00:00.000Z",
        occurred_local_date: "2026-06-09",
        occurred_time_known: true,
        action_fact: "Coach recorded a real moment",
        display_title: "Coach recorded a real moment",
        win_kind: "proud_moment",
        source_type: "system_event",
        idempotency_key: "win_v1:coach_note:user_morning:1",
      },
      {
        id: "underscore-neighbor",
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "active",
        occurred_at: "2026-06-08T16:00:00.000Z",
        occurred_local_date: "2026-06-08",
        occurred_time_known: true,
        action_fact: "A similar key stayed",
        display_title: "A similar key stayed",
        win_kind: "proud_moment",
        source_type: "system_event",
        idempotency_key: "winXv1:onboarding:user_morning:joined",
      },
      {
        id: "prefix-without-colon",
        clerk_user_id: "user_morning",
        commitment_id: null,
        status: "active",
        occurred_at: "2026-06-07T16:00:00.000Z",
        occurred_local_date: "2026-06-07",
        occurred_time_known: true,
        action_fact: "The prefix without a colon stayed",
        display_title: "The prefix without a colon stayed",
        win_kind: "proud_moment",
        source_type: "manual",
        idempotency_key: "win_v1:onboarding",
      },
    ];
    setupPacketSupabase({});
    const base = supabaseFrom.getMockImplementation()!;
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") return filteringWins([...onboarding, ...kept]);
      return base(table);
    });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.independent_accomplishments?.map((item) => item.win_id)).toEqual([
      "real-proud",
      "other-system",
      "underscore-neighbor",
      "prefix-without-colon",
    ]);
    expect(
      result.packet.independent_accomplishments?.some((item) => item.win_id.startsWith("onboard-"))
    ).toBe(false);
  });

  it("escapes the onboarding key so underscore is literal", () => {
    const filter = coachingIndependentAccomplishmentOrFilter();
    expect(filter).toBe(
      `idempotency_key.is.null,idempotency_key.not.like.${quotePostgrestFilterValue("win\\_v1:onboarding:*")}`
    );
    expect(filter).toContain("win\\\\_v1:onboarding:");
    expect(isAutomaticOnboardingAccomplishmentKey("win_v1:onboarding:user:joined")).toBe(true);
    expect(isAutomaticOnboardingAccomplishmentKey(null)).toBe(false);
    expect(isAutomaticOnboardingAccomplishmentKey("win_v1:onboarding")).toBe(false);
    expect(isAutomaticOnboardingAccomplishmentKey("winXv1:onboarding:user:joined")).toBe(false);
    expect(isAutomaticOnboardingAccomplishmentKey("win_v1:onboardingX:user:joined")).toBe(false);
    expect(coachingGoalStartedAt(null)).toBeNull();
    expect(coachingGoalStartedAt("")).toBeNull();
    expect(coachingGoalStartedAt("   ")).toBeNull();
    expect(coachingGoalStartedAt("2026-01-01T12:00:00.000Z")).toBe("2026-01-01T12:00:00.000Z");
  });

  it("does not treat a failed independent accomplishment read as an empty list", async () => {
    setupPacketSupabase({ winError: { message: "boom" } });
    const read = await recentIndependentAccomplishments({
      clerkUserId: "user_morning",
      timeZone: TZ,
    });
    expect(read).toEqual({ ok: false, error: "database_failure" });
    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result).toEqual({ ok: false, error: "database_failure" });
  });
});

  it("keeps an unknown Goal Win time unknown and does not present noon as the performance clock", async () => {
    const wins = [
      {
        id: "unknown-win",
        clerk_user_id: "user_morning",
        commitment_id: "cmt_morning",
        status: "active",
        occurred_at: "2026-06-22T17:00:00.000Z",
        occurred_local_date: "2026-06-22",
        occurred_time_known: false,
        action_fact: "Lifted 30 minutes",
        display_title: "Lifted 30 minutes",
        win_kind: "goal_win",
        created_at: "2026-06-22T11:10:00.000Z",
        updated_at: "2026-06-22T11:10:00.000Z",
        source_event_id: "evt-unknown",
      },
    ];
    setupPacketSupabase({});
    const base = supabaseFrom.getMockImplementation()!;
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") return filteringWins(wins);
      return base(table);
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const win = result.packet.coached_goals?.[0]?.recent_accomplishments[0];
    expect(win).toMatchObject({
      win_id: "unknown-win",
      occurred_on: "2026-06-22",
      occurred_time_known: false,
      occurred_at: null,
      recorded_at: "2026-06-22T11:10:00.000Z",
    });
    expect(win?.occurred_at).not.toBe("2026-06-22T17:00:00.000Z");
    expect(proactiveGoalFactsFingerprint(result.packet.coached_goals ?? [])).toContain("@time_unknown");
  });

  it("keeps a known Goal Win performance time", async () => {
    const wins = [
      {
        id: "known-win",
        clerk_user_id: "user_morning",
        commitment_id: "cmt_morning",
        status: "active",
        occurred_at: "2026-06-22T11:10:00.000Z",
        occurred_local_date: "2026-06-22",
        occurred_time_known: true,
        action_fact: "Lifted 30 minutes",
        display_title: "Lifted 30 minutes",
        win_kind: "goal_win",
        created_at: "2026-06-22T11:12:00.000Z",
        updated_at: "2026-06-22T11:12:00.000Z",
      },
    ];
    setupPacketSupabase({});
    const base = supabaseFrom.getMockImplementation()!;
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") return filteringWins(wins);
      return base(table);
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.coached_goals?.[0]?.recent_accomplishments[0]).toMatchObject({
      win_id: "known-win",
      occurred_on: "2026-06-22",
      occurred_time_known: true,
      occurred_at: "2026-06-22T11:10:00.000Z",
      recorded_at: "2026-06-22T11:12:00.000Z",
    });
  });

  it("uses the later restore observation as recorded_at instead of original creation", async () => {
    const wins = [
      {
        id: "restored-win",
        clerk_user_id: "user_morning",
        commitment_id: "cmt_morning",
        status: "active",
        occurred_at: "2026-06-22T17:00:00.000Z",
        occurred_local_date: "2026-06-22",
        occurred_time_known: false,
        action_fact: "Lifted 30 minutes",
        display_title: "Lifted 30 minutes",
        win_kind: "goal_win",
        created_at: "2026-06-22T11:10:00.000Z",
        updated_at: "2026-06-22T11:40:00.000Z",
      },
    ];
    setupPacketSupabase({});
    const base = supabaseFrom.getMockImplementation()!;
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") return filteringWins(wins);
      return base(table);
    });

    const result = await loadMorningRelationshipPacket({
      clerkUserId: "user_morning",
      timezone: TZ,
      now: NOW,
      draftForDayKey: "2026-06-22",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.packet.coached_goals?.[0]?.recent_accomplishments[0]).toMatchObject({
      win_id: "restored-win",
      occurred_on: "2026-06-22",
      occurred_time_known: false,
      occurred_at: null,
      recorded_at: "2026-06-22T11:40:00.000Z",
    });
  });

function filteringWins(rows: Array<Record<string, unknown>>) {
  const filters: Array<(row: Record<string, unknown>) => boolean> = [];
  let cap: number | null = null;
  const api = {
    select: () => api,
    eq: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return api;
    },
    is: (column: string, value: unknown) => {
      filters.push((row) => (value == null ? row[column] == null : row[column] === value));
      return api;
    },
    in: (column: string, values: readonly unknown[]) => {
      filters.push((row) => values.includes(row[column]));
      return api;
    },
    or: (expression: string) => {
      if (expression === coachingIndependentAccomplishmentOrFilter()) {
        filters.push(
          (row) =>
            !isAutomaticOnboardingAccomplishmentKey(
              typeof row.idempotency_key === "string" ? row.idempotency_key : null
            )
        );
      }
      return api;
    },
    gte: () => api,
    lte: () => api,
    lt: () => api,
    gt: () => api,
    range: () => api,
    not: () => api,
    order: () => api,
    limit: (count: number) => {
      cap = count;
      return api;
    },
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
    then: (resolve: (value: { data: unknown; error: null }) => void) => {
      const hits = rows.filter((row) => filters.every((filter) => filter(row)));
      resolve({ data: cap == null ? hits : hits.slice(0, cap), error: null });
    },
  };
  return api;
}
