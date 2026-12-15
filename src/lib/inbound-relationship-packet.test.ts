import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ActiveV2CommitmentRow } from "@/lib/v2-commitment";
import type { RecentExactThread72hMessage } from "@/lib/sms-recent-exact-thread-72h";
import { exactThreadExcludingCurrentTurnSids, loadInboundRelationshipPacket } from "@/lib/inbound-relationship-packet";
import { buildInboundSolInterpreterMessages } from "@/lib/inbound-sol-brief-interpreter";
import { toWriterFacingInboundRelationshipPacket } from "@/lib/inbound-sol-writer";
import {
  coachingIndependentAccomplishmentOrFilter,
  isAutomaticOnboardingAccomplishmentKey,
} from "@/lib/morning-tto-relationship-packet";

vi.mock("server-only", () => ({}));

const supabaseFrom = vi.hoisted(() => vi.fn());
const supabaseRpc = vi.hoisted(() =>
  vi.fn(async (name: string, _args?: Record<string, unknown>): Promise<{ data: unknown; error: { message: string } | null }> => {
    if (name === "v2_coached_goal_cap") return { data: 3, error: null };
    if (name === "v2_recent_goal_outcome_events") return { data: [], error: null };
    return { data: null, error: { message: "unexpected_rpc" } };
  })
);
const buildRecentExactThread72h = vi.hoisted(() => vi.fn());
const loadInboundMmsD1PendingContext = vi.hoisted(() =>
  vi.fn(async () => ({
    candidate_count: 0,
    candidate: null,
    recent_wins: [],
  }))
);
const loadInboundMmsD2cPendingContext = vi.hoisted(() =>
  vi.fn(async () => ({
    candidate_count: 0,
    candidate: null,
    recent_wins: [],
  }))
);

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: supabaseFrom,
    rpc: supabaseRpc,
  },
}));

vi.mock("@/lib/sms-recent-exact-thread-72h", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sms-recent-exact-thread-72h")>();
  return {
    ...actual,
    buildRecentExactThread72h,
  };
});

vi.mock("@/lib/victory-media/inbound-mms-d1-pending-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/victory-media/inbound-mms-d1-pending-context")>();
  return {
    ...actual,
    loadInboundMmsD1PendingContext,
  };
});

vi.mock("@/lib/victory-media/inbound-mms-d2c-pending-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/victory-media/inbound-mms-d2c-pending-context")>();
  return {
    ...actual,
    loadInboundMmsD2cPendingContext,
  };
});

const commitment = {
  id: "c1",
  behavior_statement: "Lift 30 minutes",
  title: "Lift",
} as ActiveV2CommitmentRow;

function filteredRows(rows: Array<Record<string, unknown>>) {
  const filters: Array<(row: Record<string, unknown>) => boolean> = [];
  let cap: number | null = null;
  const api = {
    select() {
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
    in(column: string, values: readonly unknown[]) {
      filters.push((row) => values.includes(row[column]));
      return api;
    },
    or(expression: string) {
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
    gte() {
      return api;
    },
    lte() {
      return api;
    },
    lt() {
      return api;
    },
    gt() {
      return api;
    },
    range() {
      return api;
    },
    not() {
      return api;
    },
    order() {
      return api;
    },
    limit(count: number) {
      cap = count;
      return api;
    },
    maybeSingle() {
      const hits = rows.filter((row) => filters.every((filter) => filter(row)));
      return Promise.resolve({ data: hits[0] ?? null, error: null });
    },
    then(resolve: (value: { data: unknown; error: null; count: number }) => void) {
      const hits = rows.filter((row) => filters.every((filter) => filter(row)));
      resolve({
        data: cap == null ? hits : hits.slice(0, cap),
        error: null,
        count: hits.length,
      });
    },
  };
  return api;
}

function commitmentRow(id: string, statement: string, createdAt: string): ActiveV2CommitmentRow {
  return {
    id,
    clerk_user_id: "user_1",
    status: "active",
    title: statement,
    behavior_statement: statement,
    cadence_kind: "unspecified",
    created_at: createdAt,
    updated_at: createdAt,
    started_at: createdAt,
    member_deleted_at: null,
    overarching_objective: null,
    objective_posture: null,
  } as unknown as ActiveV2CommitmentRow;
}

function winRow(
  id: string,
  commitmentId: string | null,
  fact: string,
  occurredAt: string
): Record<string, unknown> {
  return {
    id,
    clerk_user_id: "user_1",
    commitment_id: commitmentId,
    status: "active",
    occurred_at: occurredAt,
    occurred_local_date: occurredAt.slice(0, 10),
    occurred_time_known: true,
    action_fact: fact,
    display_title: fact,
    win_kind: commitmentId ? "goal_win" : "proud_moment",
  };
}

function eventRow(
  id: string,
  commitmentId: string,
  eventType: string,
  payload: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    commitment_id: commitmentId,
    event_type: eventType,
    occurred_at: "2026-12-06T15:00:00.000Z",
    payload_json: payload,
  };
}

function thenable(data: unknown, error: { message: string } | null = null) {
  const rows = Array.isArray(data) ? data : data == null ? [] : [data];
  const result = {
    data,
    error,
    count: error ? null : rows.length,
  };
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
    maybeSingle: async () => ({
      data: Array.isArray(data) ? data[0] ?? null : data,
      error,
    }),
    then: (resolve: (v: typeof result) => void) => resolve(result),
  };
  return builder;
}

function threadMsg(
  overrides: Partial<RecentExactThread72hMessage> &
    Pick<RecentExactThread72hMessage, "role" | "body" | "at" | "message_sid">
): RecentExactThread72hMessage {
  return {
    at_local: "2026-08-18 11:00",
    at_local_timezone: "America/Chicago",
    local_day_key: "2026-08-18",
    message_kind: overrides.role === "user" ? "inbound" : "outbound",
    source_table: overrides.role === "user" ? "sms_inbound_messages" : "sms_send_events",
    delivery_status: overrides.role === "user" ? "sent" : "sent",
    is_exact_body: true,
    ...overrides,
  };
}

describe("inbound relationship packet", () => {
  beforeEach(() => {
    supabaseFrom.mockReset();
    supabaseRpc.mockReset();
    supabaseRpc.mockImplementation(async (name: string) => {
      if (name === "v2_coached_goal_cap") return { data: 3, error: null };
      if (name === "v2_recent_goal_outcome_events") return { data: [], error: null };
      return { data: null, error: { message: "unexpected_rpc" } };
    });
    loadInboundMmsD1PendingContext.mockReset();
    loadInboundMmsD1PendingContext.mockResolvedValue({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    loadInboundMmsD2cPendingContext.mockReset();
    loadInboundMmsD2cPendingContext.mockResolvedValue({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_durable_user_evidence") {
        const result = { data: [], error: null };
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof result) => void) => resolve(result),
        };
        return builder;
      }
      if (table === "v2_commitment" || table === "v2_win") {
        return thenable([]);
      }
      if (table === "v2_coach_relationship_memory") {
        return thenable([]);
      }
      return thenable([]);
    });
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMangel",
          body: "Need a 5 passenger SUV",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 1,
      had_preview_messages: false,
      had_system_no_send: false,
    });
  });

  it("loads packet with inbound daypart and latest inbound fields", async () => {
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.message_for.daypart).toBe("inbound");
    expect(loaded.packet.message_for.current_local_time).toBe("11:30");
    expect(String(buildInboundSolInterpreterMessages(loaded.packet)[1]?.content)).toContain(
      '"current_local_time":"11:30"'
    );
    expect(loaded.packet.latest_inbound_text).toBe("Need a 5 passenger SUV");
    expect(loaded.packet.latest_inbound_message_sid).toBe("SMangel");
    expect(loaded.packet.preferred_name).toBe("Angel");
    expect(loaded.packet.historical_evidence).toEqual([]);
    expect(loaded.packet.exact_thread.window_days).toBe(21);
    expect(loaded.packet.hard_state.open_coach_question).toBeNull();
    expect(loaded.packet.pending_media_context).toEqual({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    expect(loadInboundMmsD2cPendingContext).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      currentMessageSid: "SMangel",
      now: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loadInboundMmsD1PendingContext).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      currentMessageSid: "SMangel",
      now: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(buildRecentExactThread72h).toHaveBeenCalled();
  });

  it("drops an excluded inbound source from the thread and durable evidence", async () => {
    const previous = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary") return thenable([]);
      if (table === "v2_member_memory_boundary_source") {
        return thenable([{ source_kind: "inbound", source_id: "SM_DROP" }]);
      }
      if (table === "v2_durable_user_evidence") {
        return thenable([
          {
            id: "e-drop",
            occurred_at: "2026-07-01T16:00:00.000Z",
            source_message_sid: "SM_DROP",
            exact_user_evidence: "Secret excluded fact",
            created_at: "2026-07-01T16:00:01.000Z",
          },
          {
            id: "e-keep",
            occurred_at: "2026-07-02T16:00:00.000Z",
            source_message_sid: "SM_KEEP_EVIDENCE",
            exact_user_evidence: "Unrelated durable fact",
            created_at: "2026-07-02T16:00:01.000Z",
          },
        ]);
      }
      return previous?.(table);
    });
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-17T16:00:00.000Z",
          message_sid: "SM_KEEP",
          body: "Keep this sentence",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T15:00:00.000Z",
          message_sid: "SM_DROP",
          body: "Drop this sentence",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const bodies = loaded.packet.exact_thread.messages.map((message) => message.body);
    expect(bodies).toContain("Keep this sentence");
    expect(bodies).not.toContain("Drop this sentence");
    const evidence = JSON.stringify(loaded.packet.historical_evidence);
    expect(evidence).toContain("Unrelated durable fact");
    expect(evidence).not.toContain("Secret excluded fact");
  });

  it("keeps the current message and drops historical text when exclusions cannot be read", async () => {
    const previous = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  preferred_name: "Angel",
                  identity_anchor_text: "A steady father",
                  identity_source: "user_edited",
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "v2_member_memory_boundary" || table === "v2_member_memory_boundary_source") {
        return thenable(null, { message: "connection reset" });
      }
      if (table === "v2_durable_user_evidence") {
        return thenable([
          {
            id: "e-secret",
            occurred_at: "2026-07-01T16:00:00.000Z",
            source_message_sid: "SM_SECRET",
            exact_user_evidence: "Secret excluded fact",
            created_at: "2026-07-01T16:00:01.000Z",
          },
        ]);
      }
      return previous?.(table);
    });
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-17T16:00:00.000Z",
          message_sid: "SM_SECRET",
          body: "Secret history",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T16:30:00.000Z",
          message_sid: "SMangel",
          body: "Need a 5 passenger SUV",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.latest_inbound_text).toBe("Need a 5 passenger SUV");
    expect(JSON.stringify(loaded.packet.exact_thread.messages)).not.toContain("Secret history");
    expect(JSON.stringify(loaded.packet.historical_evidence)).not.toContain("Secret excluded fact");
    expect(loaded.packet.preferred_name).toBe("Angel");
    expect(loaded.packet.current_identity.text).toBe("A steady father");
    expect(loaded.packet.coach_relationship_memory).toBeNull();
    expect(loaded.packet.personal_context).toEqual([]);
    expect(loaded.packet.subject_restrictions).toBeNull();
  });

  it("exposes member-local current_local_time from the inbound receive clock", async () => {
    const evening = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-19T01:43:00.000Z"),
    });
    expect(evening.ok).toBe(true);
    if (!evening.ok) return;
    expect(evening.packet.message_for.current_local_time).toBe("20:43");
    expect(evening.packet.message_for).not.toHaveProperty("intended_receive_time_local");
  });

  it("loads durable user evidence not present in surviving exact-thread SIDs", async () => {
    const evidenceResult = {
      data: [
        {
          id: "e1",
          occurred_at: "2026-08-01T16:00:00.000Z",
          source_message_sid: "SMhist",
          exact_user_evidence: "Don't sugarcoat it.",
          created_at: "2026-08-01T16:00:01.000Z",
        },
        {
          id: "e2",
          occurred_at: "2026-08-10T16:00:00.000Z",
          source_message_sid: "SMold",
          exact_user_evidence: "Being present with my kids matters more.",
          created_at: "2026-08-10T16:00:01.000Z",
        },
      ],
      error: null,
    };
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_durable_user_evidence") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof evidenceResult) => void) => resolve(evidenceResult),
        };
        return builder;
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });
    buildRecentExactThread72h.mockClear();
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-10T16:00:00.000Z",
          message_sid: "SMold",
          body: "Being present with my kids matters more.",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMangel",
          body: "Need a 5 passenger SUV",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(buildRecentExactThread72h).toHaveBeenCalledTimes(1);
    expect(loaded.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-08-01",
        evidence: "Don't sugarcoat it.",
        user_quote: "Don't sugarcoat it.",
      },
    ]);
    expect(loaded.packet.exact_thread.messages.some((m) => m.body.includes("Need a 5"))).toBe(
      false
    );
    expect(JSON.stringify(loaded.packet.exact_thread.messages)).not.toContain("message_sid");
  });

  it("message eliminated by exact-thread cap is eligible for historical_evidence", async () => {
    const messages: RecentExactThread72hMessage[] = [];
    for (let i = 0; i < 31; i++) {
      messages.push(
        threadMsg({
          role: "user",
          at: new Date(Date.parse("2026-08-18T16:00:00.000Z") - (31 - i) * 60_000).toISOString(),
          message_sid: `SM_${i}`,
          body: `Older inbound ${i}`,
        })
      );
    }
    const evidenceResult = {
      data: [
        {
          id: "dropped",
          occurred_at: messages[0]!.at,
          source_message_sid: "SM_0",
          exact_user_evidence: "Older inbound 0",
          created_at: messages[0]!.at,
        },
      ],
      error: null,
    };
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_durable_user_evidence") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof evidenceResult) => void) => resolve(evidenceResult),
        };
        return builder;
      }
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });
    buildRecentExactThread72h.mockResolvedValue({
      messages,
      window_hours: 21 * 24,
      message_count: messages.length,
      had_preview_messages: false,
      had_system_no_send: false,
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.exact_thread.messages).toHaveLength(30);
    expect(loaded.packet.exact_thread.messages[0]?.body).not.toBe("Older inbound 0");
    expect(loaded.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-08-18",
        evidence: "Older inbound 0",
        user_quote: "Older inbound 0",
      },
    ]);
  });

  it("pending_user clarification outranks D1 unresolved photos", async () => {
    const question = "What made this one a win for you?";
    loadInboundMmsD2cPendingContext.mockResolvedValue({
      candidate_count: 1,
      candidate: {
        job_id: "aaaaaaaa-1111-4111-8111-111111111111",
        age_seconds: 2400,
        message_sid: "SMdddddddddddddddddddddddddddddddd",
        normalized_ready: true,
        awaiting_user: true,
        clarification_body: question,
      },
      recent_wins: [],
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "I took Lakelyn to her first dance class.",
      latestInboundMessageSid: "SMlake",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.pending_media_context.candidate?.awaiting_user).toBe(true);
    expect(loaded.packet.pending_media_context.candidate?.clarification_body).toBe(
      question
    );
    expect(loadInboundMmsD1PendingContext).not.toHaveBeenCalled();
  });

  it("D2c lookup failure does not fall through to D1", async () => {
    loadInboundMmsD2cPendingContext.mockResolvedValue("error");
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.pending_media_context).toEqual({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    expect(loadInboundMmsD1PendingContext).not.toHaveBeenCalled();
  });

  it("D2c deletion-guard throw (mocked as error) does not load D1", async () => {
    loadInboundMmsD2cPendingContext.mockRejectedValue(new Error("deletion_lookup_failed"));
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Taking Lakelyn to dance class.",
      latestInboundMessageSid: "SMlake",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.pending_media_context).toEqual({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    expect(loadInboundMmsD1PendingContext).not.toHaveBeenCalled();
  });

  it("two pending_user jobs do not fall through to D1", async () => {
    loadInboundMmsD2cPendingContext.mockResolvedValue({
      candidate_count: 2,
      candidate: null,
      recent_wins: [],
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Taking Lakelyn to dance class.",
      latestInboundMessageSid: "SMlake",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.pending_media_context.candidate_count).toBe(2);
    expect(loaded.packet.pending_media_context.candidate).toBeNull();
    expect(loadInboundMmsD1PendingContext).not.toHaveBeenCalled();
  });

  it("reserved-unsent (successful zero D2c) may load D1; sent clarification does not", async () => {
    loadInboundMmsD2cPendingContext.mockResolvedValue({
      candidate_count: 0,
      candidate: null,
      recent_wins: [],
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Taking Lakelyn to dance class.",
      latestInboundMessageSid: "SMlake",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loadInboundMmsD1PendingContext).toHaveBeenCalled();
    expect(loaded.packet.pending_media_context.candidate?.awaiting_user).not.toBe(true);
    expect(loaded.packet.pending_media_context.candidate?.clarification_body).toBeUndefined();
  });

  it("D2c pending fact does not require sms_last_outbound_context or a fake transcript row", async () => {
    const question = "What made this one a win for you?";
    loadInboundMmsD2cPendingContext.mockResolvedValue({
      candidate_count: 1,
      candidate: {
        job_id: "aaaaaaaa-1111-4111-8111-111111111111",
        age_seconds: 2400,
        message_sid: "SMdddddddddddddddddddddddddddddddd",
        normalized_ready: true,
        awaiting_user: true,
        clarification_body: question,
      },
      recent_wins: [],
    });
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          body: "Need a 5 passenger SUV",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMangel",
        }),
      ],
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "I took Lakelyn to her first dance class.",
      latestInboundMessageSid: "SMlake",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.pending_media_context.candidate?.clarification_body).toBe(
      question
    );
    expect(JSON.stringify(loaded.packet.exact_thread.messages)).not.toContain(question);
    const tables = supabaseFrom.mock.calls.map((c) => c[0]);
    expect(tables).not.toContain("sms_last_outbound_context");
  });

  it("reads open_coach_question from thread memory without deciding whether newest U answers it", async () => {
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  open_question_text: "What story will you dictate today?",
                  open_question_expected_answer_type: "open_reflection",
                  open_question_pending: true,
                  open_question_asked_at: "2026-08-17T12:00:00.000Z",
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "v2_durable_user_evidence") {
        const result = { data: [], error: null };
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof result) => void) => resolve(result),
        };
        return builder;
      }
      if (table === "v2_commitment") {
        return thenable([
          {
            id: "c1",
            clerk_user_id: "user_1",
            status: "active",
            title: "Lift",
            behavior_statement: "Lift 30 minutes",
            cadence_kind: "daily",
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-06-01T00:00:00.000Z",
            started_at: "2026-01-01T00:00:00.000Z",
            ended_at: null,
          },
        ]);
      }
      if (table === "v2_win") return thenable([]);
      return thenable([]);
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "My brother is in town this week",
      latestInboundMessageSid: "SMfresh",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
      currentTurnMessageSids: ["SMfresh"],
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.hard_state.open_coach_question).toEqual({
      text: "What story will you dictate today?",
      expected_answer_type: "open_reflection",
      pending: true,
      asked_at: "2026-08-17T12:00:00.000Z",
      source_message_sid: null,
    });
    expect(loaded.packet.latest_inbound_text).toBe("My brother is in town this week");
  });

  it("single U: current SID absent from exact thread, latest U correct", async () => {
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "coach",
          at: "2026-08-18T15:00:00.000Z",
          message_sid: "SMcoach",
          body: "Did you lift?",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMnow",
          body: "Done before lunch",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Done before lunch",
      latestInboundMessageSid: "SMnow",
      receivedAt: new Date("2026-08-18T16:00:00.000Z"),
      currentTurnMessageSids: ["SMnow"],
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.latest_inbound_text).toBe("Done before lunch");
    expect(loaded.packet.exact_thread.messages.every((m) => m.body !== "Done before lunch")).toBe(
      true
    );
    expect(loaded.packet.exact_thread.messages.some((m) => m.body === "Did you lift?")).toBe(true);
  });

  it("coalesced U1/U2/U3: all current SIDs absent; latest preserves order/newlines", async () => {
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-18T15:50:00.000Z",
          message_sid: "SM1",
          body: "First",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T15:51:00.000Z",
          message_sid: "SM2",
          body: "Second",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T15:52:00.000Z",
          message_sid: "SM3",
          body: "Third",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 3,
      had_preview_messages: false,
      had_system_no_send: false,
    });

    const latest = "First\nSecond\nThird";
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: latest,
      latestInboundMessageSid: "SM3",
      receivedAt: new Date("2026-08-18T15:52:00.000Z"),
      currentTurnMessageSids: ["SM1", "SM2", "SM3"],
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.latest_inbound_text).toBe(latest);
    expect(loaded.packet.exact_thread.messages).toHaveLength(0);
  });

  it("identical historical/current body: historical different SID remains", async () => {
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-17T16:00:00.000Z",
          message_sid: "SMold",
          body: "Need a 5 passenger SUV",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMnow",
          body: "Need a 5 passenger SUV",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMnow",
      receivedAt: new Date("2026-08-18T16:00:00.000Z"),
      currentTurnMessageSids: ["SMnow"],
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.exact_thread.messages).toHaveLength(1);
    expect(loaded.packet.exact_thread.messages[0]?.body).toBe("Need a 5 passenger SUV");
    expect(loaded.packet.latest_inbound_text).toBe("Need a 5 passenger SUV");
  });

  it("11:59 receive / midnight process uses receive local date", async () => {
    const receivedAt = new Date("2026-08-19T04:59:00.000Z");
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Done",
      latestInboundMessageSid: "SMlate",
      receivedAt,
      now: new Date("2026-08-19T05:05:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.message_for.local_date).toBe("2026-08-18");
    expect(loaded.receivedAt.toISOString()).toBe(receivedAt.toISOString());
  });

  it("retry next day keeps original receive day", async () => {
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Done",
      latestInboundMessageSid: "SMretry",
      receivedAt: new Date("2026-08-19T04:59:00.000Z"),
      now: new Date("2026-08-20T16:00:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.message_for.local_date).toBe("2026-08-18");
  });

  it("keeps the coaching date and supplies the delivery-zone date near midnight", async () => {
    const previous = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_user_sms_comms_preferences") {
        return thenable({
          clerk_user_id: "user_1",
          schedule_timezone: "America/Los_Angeles",
          weekly_schedule: {
            monday: 480,
            tuesday: 480,
            wednesday: 480,
            thursday: 480,
            friday: 480,
            saturday: null,
            sunday: null,
          },
          pause_indefinite: false,
        });
      }
      return previous?.(table);
    });
    const receivedAt = new Date("2026-12-05T07:30:00.000Z");
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      clerkTimezone: "America/Chicago",
      commitment,
      latestInboundText: "Pause until tomorrow",
      latestInboundMessageSid: "SMzone",
      receivedAt,
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.message_for.local_date).toBe("2026-12-05");
    expect(loaded.packet.message_for.timezone).toBe("America/Chicago");
    expect(loaded.packet.text_schedule_now.timezone).toBe("America/Los_Angeles");
    expect(loaded.packet.text_schedule_now.local_date).toBe("2026-12-04");
    expect(loaded.packet.text_schedule_now.zone_local_dates["America/Los_Angeles"]).toBe("2026-12-04");
    expect(loaded.packet.text_schedule_now.zone_local_dates["America/Chicago"]).toBe("2026-12-05");
  });

  it("merges Win history into historical_evidence with user evidence", async () => {
    const evidenceResult = {
      data: [
        {
          id: "e1",
          occurred_at: "2026-08-01T16:00:00.000Z",
          source_message_sid: "SMhist",
          exact_user_evidence: "Don't sugarcoat it.",
          created_at: "2026-08-01T16:00:01.000Z",
        },
      ],
      error: null,
    };
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_durable_user_evidence") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof evidenceResult) => void) => resolve(evidenceResult),
        };
        return builder;
      }
      if (table === "v2_win") {
        return thenable([
          {
            id: "w1",
            occurred_at: "2026-07-01T16:00:00.000Z",
            action_fact: "Completed 40 seconds",
            supporting_quote: null,
            relationship_type: "goal",
            commitment_id: "c1",
            source_message_sid: "SMwin",
            sensitivity_caution: false,
          },
        ]);
      }
      if (table === "v2_commitment") return thenable([]);
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.historical_evidence).toEqual([
      {
        source: "win",
        occurred_at: "2026-07-01",
        evidence: "Then-standard: Lift 30 minutes. Win: Completed 40 seconds",
      },
      {
        source: "user_message",
        occurred_at: "2026-08-01",
        evidence: "Don't sugarcoat it.",
        user_quote: "Don't sugarcoat it.",
      },
    ]);
  });

  it("omits a Win whose source SID is in the surviving exact thread", async () => {
    buildRecentExactThread72h.mockResolvedValue({
      messages: [
        threadMsg({
          role: "user",
          at: "2026-08-17T16:00:00.000Z",
          message_sid: "SM_WIN_IN",
          body: "Got the session in",
        }),
        threadMsg({
          role: "user",
          at: "2026-08-18T16:00:00.000Z",
          message_sid: "SMangel",
          body: "Need a 5 passenger SUV",
        }),
      ],
      window_hours: 21 * 24,
      message_count: 2,
      had_preview_messages: false,
      had_system_no_send: false,
    });
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_win") {
        return thenable([
          {
            id: "w-in",
            occurred_at: "2026-08-17T16:00:00.000Z",
            action_fact: "Got the session in",
            supporting_quote: null,
            relationship_type: "goal",
            commitment_id: "c1",
            source_message_sid: "SM_WIN_IN",
            sensitivity_caution: false,
          },
        ]);
      }
      if (table === "v2_commitment") return thenable([]);
      if (table === "v2_durable_user_evidence") return thenable([]);
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.historical_evidence).toEqual([]);
  });

  it("Win loader failure does not erase user evidence", async () => {
    const evidenceResult = {
      data: [
        {
          id: "e1",
          occurred_at: "2026-08-01T16:00:00.000Z",
          source_message_sid: "SMhist",
          exact_user_evidence: "Don't sugarcoat it.",
          created_at: "2026-08-01T16:00:01.000Z",
        },
      ],
      error: null,
    };
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_durable_user_evidence") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof evidenceResult) => void) => resolve(evidenceResult),
        };
        return builder;
      }
      if (table === "v2_win") return thenable(null, { message: "boom" });
      if (table === "v2_commitment") return thenable([]);
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded).toEqual({ ok: false, error: "recent_accomplishments_unreadable" });
  });

  it("empty Wins preserves Commit 2 user-evidence output", async () => {
    const evidenceResult = {
      data: [
        {
          id: "e1",
          occurred_at: "2026-08-01T16:00:00.000Z",
          source_message_sid: "SMhist",
          exact_user_evidence: "Don't sugarcoat it.",
          created_at: "2026-08-01T16:00:01.000Z",
        },
      ],
      error: null,
    };
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_durable_user_evidence") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          then: (resolve: (v: typeof evidenceResult) => void) => resolve(evidenceResult),
        };
        return builder;
      }
      if (table === "v2_win") return thenable([]);
      if (table === "v2_commitment") return thenable([]);
      if (table === "user_profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { preferred_name: "Angel", identity_anchor_text: null },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "important_people") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "v2_commitment_sms_thread_memory") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "sms_inbound_messages") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "v2_commitment" || table === "v2_win") return thenable([]);
      return thenable([]);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.historical_evidence).toEqual([
      {
        source: "user_message",
        occurred_at: "2026-08-01",
        evidence: "Don't sugarcoat it.",
        user_quote: "Don't sugarcoat it.",
      },
    ]);
  });

  it("loads Coach Relationship Memory items and rendered projection for the requested clerk_user_id only", async () => {
    const previous = supabaseFrom.getMockImplementation();
    const eqs: string[] = [];
    const orders: Array<[string, { ascending: boolean }]> = [];
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_coach_relationship_memory") {
        const rows = [
          {
            memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            memory_text:
              "Quiet one-on-one time with Brooke matters more than elaborate plans.",
            created_at: "2026-08-01T12:00:00.000Z",
          },
        ];
        const result = { data: rows, error: null };
        const builder = {
          select: (cols: string) => {
            expect(cols).toBe("memory_id, memory_text, created_at, updated_at");
            return builder;
          },
          eq: (col: string, val: string) => {
            eqs.push(`${col}:${val}`);
            return builder;
          },
          order: (col: string, opts: { ascending: boolean }) => {
            orders.push([col, opts]);
            return builder;
          },
          then: (resolve: (v: typeof result) => void) => resolve(result),
        };
        return builder;
      }
      return previous!(table);
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.coach_relationship_memory).toBe(
      "Quiet one-on-one time with Brooke matters more than elaborate plans."
    );
    expect(loaded.packet.coach_relationship_memory_items).toEqual([
      {
        memory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        text: "Quiet one-on-one time with Brooke matters more than elaborate plans.",
      },
    ]);
    expect(eqs).toEqual(["clerk_user_id:user_1"]);
    expect(orders).toEqual([
      ["created_at", { ascending: true }],
      ["memory_id", { ascending: true }],
    ]);
  });

  it("does not fall back to another user's Coach Relationship Memory", async () => {
    const previous = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_coach_relationship_memory") {
        const result = { data: [], error: null };
        const builder = {
          select: () => builder,
          eq: (_col: string, val: string) => {
            expect(val).toBe("user_1");
            return builder;
          },
          order: () => builder,
          then: (resolve: (v: typeof result) => void) => resolve(result),
        };
        return builder;
      }
      return previous!(table);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment,
      latestInboundText: "Need a 5 passenger SUV",
      latestInboundMessageSid: "SMangel",
      receivedAt: new Date("2026-08-18T16:30:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.coach_relationship_memory).toBeNull();
    expect(loaded.packet.coach_relationship_memory_items).toEqual([]);
  });

  it("keeps each active goal's wins, outcomes, and question when one goal is busier", async () => {
    const newest = commitmentRow("goal-run", "Run three times a week", "2026-12-06T00:00:00.000Z");
    const quiet = commitmentRow("goal-guitar", "Practice guitar", "2026-11-01T00:00:00.000Z");
    quiet.adaptive_ask_text = "Play guitar for ten minutes";
    quiet.adaptive_ask_expires_at = "2099-01-01T00:00:00.000Z";
    quiet.overarching_objective = "Play a song I wrote";
    quiet.objective_posture = "established";
    newest.overarching_objective = "Finish a 5K";
    newest.objective_posture = "established";
    const wins = [
      ...[6, 5, 4, 3, 2, 1].map((day) =>
        winRow(`run-${day}`, "goal-run", `Ran day ${day}`, `2026-12-0${day}T15:00:00.000Z`)
      ),
      winRow("guitar-2", "goal-guitar", "Practiced the chorus", "2026-12-05T15:00:00.000Z"),
      winRow("guitar-1", "goal-guitar", "Practiced the verse", "2026-12-03T15:00:00.000Z"),
      winRow("proud-1", null, "Helped my sister move", "2026-12-04T15:00:00.000Z"),
    ];
    const events = [
      eventRow("ask-run", "goal-run", "check_sent", { marker: "run" }),
      eventRow("ask-guitar", "goal-guitar", "check_sent", { marker: "guitar" }),
      eventRow("miss-guitar", "goal-guitar", "user_no", { marker: "guitar-miss" }),
    ];
    const memory = [
      {
        commitment_id: "goal-guitar",
        clerk_user_id: "user_1",
        open_question_text: "Did you practice guitar?",
        open_question_pending: true,
        open_question_asked_at: "2026-12-06T12:00:00.000Z",
        open_question_source_message_sid: "SMguitar",
        last_5_coach_questions: [],
        last_5_user_answers: [],
        do_not_repeat_phrases: [],
        recent_frustration_corrections: [],
      },
    ];
    supabaseRpc.mockImplementation(async (name: string, args?: { p_commitment_id?: string }) => {
      if (name === "v2_coached_goal_cap") return { data: 3, error: null };
      if (name === "v2_recent_goal_outcome_events" && args?.p_commitment_id === "goal-guitar") {
        return {
          data: [{ id: "miss-guitar", event_type: "user_no", occurred_at: "2026-12-06T15:00:00.000Z" }],
          error: null,
        };
      }
      if (name === "v2_recent_goal_outcome_events") return { data: [], error: null };
      return { data: null, error: { message: "unexpected_rpc" } };
    });
    const original = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_commitment") return filteredRows([newest, quiet]);
      if (table === "v2_win") return filteredRows(wins);
      if (table === "v2_commitment_event") return filteredRows(events);
      if (table === "v2_commitment_sms_thread_memory") return filteredRows(memory);
      return original?.(table);
    });

    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: null,
      latestInboundText: "How are both goals going?",
      latestInboundMessageSid: "SMboth",
      receivedAt: new Date("2026-12-07T16:00:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.current_goal.text).toBe("");
    expect(loaded.packet.preferred_name).toBe("Angel");
    expect(loaded.packet.current_identity).toEqual({ text: null });
    expect(loaded.packet.personal_context).toEqual([]);
    const run = loaded.packet.coached_goals.find((goal) => goal.goal_id === "goal-run");
    const guitar = loaded.packet.coached_goals.find((goal) => goal.goal_id === "goal-guitar");
    expect(run?.recent_wins.map((win) => win.grounded)).toEqual([
      "Ran day 6",
      "Ran day 5",
      "Ran day 4",
      "Ran day 3",
    ]);
    expect(run?.recent_outcomes).toEqual([]);
    expect(run?.open_question).toBeNull();
    expect(run?.overarching_objective).toBe("Finish a 5K");
    expect(guitar?.recent_wins.map((win) => win.grounded)).toEqual([
      "Practiced the chorus",
      "Practiced the verse",
    ]);
    expect(guitar?.recent_outcomes?.map((outcome) => outcome.event_type)).toEqual(["user_no"]);
    expect(guitar?.open_question?.text).toBe("Did you practice guitar?");
    expect(guitar?.effective_ask).toBe("Play guitar for ten minutes");
    expect(guitar?.overarching_objective).toBe("Play a song I wrote");
    expect(loaded.packet.recent_accomplishments.some((win) => win.goal_id == null && win.grounded.includes("sister"))).toBe(true);
    const thread = buildRecentExactThread72h.mock.calls.at(-1)?.[0];
    expect(thread.commitmentId).toBeNull();
    expect(thread.preloadedCheckSentEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ payload_json: { marker: "run" } }),
        expect.objectContaining({ payload_json: { marker: "guitar" } }),
      ])
    );
  });

  it("keeps one active goal as the compatibility hint and still loads its outcomes", async () => {
    const only = commitmentRow("goal-only", "Walk twenty minutes", "2026-12-01T00:00:00.000Z");
    const wins = [
      ...[4, 3, 2, 1].map((day) =>
        winRow(`walk-${day}`, "goal-only", `Walked day ${day}`, `2026-12-0${day}T15:00:00.000Z`)
      ),
      winRow("proud-only", null, "Called my dad", "2026-12-02T15:00:00.000Z"),
    ];
    supabaseRpc.mockImplementation(async (name: string, args?: { p_commitment_id?: string }) => {
      if (name === "v2_coached_goal_cap") return { data: 3, error: null };
      if (name === "v2_recent_goal_outcome_events" && args?.p_commitment_id === "goal-only") {
        return {
          data: [{ id: "yes-only", event_type: "user_yes", occurred_at: "2026-12-06T15:00:00.000Z" }],
          error: null,
        };
      }
      if (name === "v2_recent_goal_outcome_events") return { data: [], error: null };
      return { data: null, error: { message: "unexpected_rpc" } };
    });
    const original = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_commitment") return filteredRows([only]);
      if (table === "v2_win") return filteredRows(wins);
      if (table === "v2_commitment_event") {
        return filteredRows([eventRow("yes-only", "goal-only", "user_yes", { marker: "only" })]);
      }
      return original?.(table);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: only as ActiveV2CommitmentRow,
      latestInboundText: "I walked.",
      latestInboundMessageSid: "SMone",
      receivedAt: new Date("2026-12-07T16:00:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.current_goal.text).toBe("Walk twenty minutes");
    expect(loaded.packet.coached_goals[0]?.started_at).toBe("2026-12-01T00:00:00.000Z");
    expect(String(buildInboundSolInterpreterMessages(loaded.packet)[1]?.content)).toContain(
      '"started_at":"2026-12-01T00:00:00.000Z"'
    );
    expect(JSON.stringify(toWriterFacingInboundRelationshipPacket(loaded.packet))).toContain(
      '"started_at":"2026-12-01T00:00:00.000Z"'
    );
    expect(loaded.packet.coached_goals[0]?.recent_wins).toHaveLength(4);
    expect(loaded.packet.coached_goals[0]?.recent_outcomes?.map((outcome) => outcome.event_type)).toEqual([
      "user_yes",
    ]);
    expect(loaded.packet.recent_accomplishments.some((win) => win.grounded.includes("dad"))).toBe(true);
    const thread = buildRecentExactThread72h.mock.calls.at(-1)?.[0];
    expect(thread.commitmentId).toBe("goal-only");
    expect(thread.preloadedCheckSentEvents).toBeUndefined();
  });

  it("keeps one goal's wins when newer proud moments would fill a shared pool", async () => {
    const only = commitmentRow("goal-only", "Walk twenty minutes", "2026-12-01T00:00:00.000Z");
    const wins = [
      ...Array.from({ length: 12 }, (_, index) =>
        winRow(
          `proud-${index + 1}`,
          null,
          `Proud moment ${index + 1}`,
          `2026-12-06T${String(index).padStart(2, "0")}:00:00.000Z`
        )
      ),
      winRow("walk-new", "goal-only", "Walked Tuesday", "2026-11-20T15:00:00.000Z"),
      winRow("walk-old", "goal-only", "Walked Monday", "2026-11-18T15:00:00.000Z"),
      {
        ...winRow("goal-proud", "goal-only", "Finished the first month", "2026-11-19T15:00:00.000Z"),
        win_kind: "proud_moment",
      },
    ];
    const original = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_commitment") return filteredRows([only]);
      if (table === "v2_win") return filteredRows(wins);
      if (table === "v2_commitment_event") return filteredRows([]);
      return original?.(table);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: only,
      latestInboundText: "Checking in.",
      latestInboundMessageSid: "SMcrowd",
      receivedAt: new Date("2026-12-07T16:00:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.packet.current_goal.text).toBe("Walk twenty minutes");
    expect(loaded.packet.coached_goals[0]?.recent_wins.map((win) => win.grounded)).toEqual([
      "Walked Tuesday",
      "Walked Monday",
      "Finished the first month",
    ]);
    expect(
      loaded.packet.coached_goals[0]?.recent_wins.find((win) => win.grounded === "Finished the first month")
        ?.kind
    ).toBe("proud_moment");
    expect(
      loaded.packet.coached_goals[0]?.recent_wins
        .filter((win) => win.grounded.startsWith("Walked"))
        .every((win) => win.kind === "goal_win")
    ).toBe(true);
    expect(loaded.packet.recent_accomplishments.filter((win) => win.goal_id == null)).toHaveLength(12);
    expect(loaded.packet.recent_accomplishments.some((win) => win.grounded === "Finished the first month")).toBe(
      true
    );
    const ids = loaded.packet.recent_accomplishments.map((win) => win.win_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("drops automatic onboarding milestones before the independent accomplishment limit", async () => {
    const only = commitmentRow("goal-only", "Walk twenty minutes", "2026-12-01T00:00:00.000Z");
    const milestones = Array.from({ length: 12 }, (_, index) => ({
      ...winRow(
        `onboard-${index + 1}`,
        null,
        `Onboarding ${index + 1}`,
        `2026-12-06T${String(index).padStart(2, "0")}:30:00.000Z`
      ),
      source_type: "system_event",
      idempotency_key: `win_v1:onboarding:user_1:step_${index + 1}`,
    }));
    const genuine = [
      {
        ...winRow("sister", null, "Helped my sister move", "2026-11-01T15:00:00.000Z"),
        idempotency_key: null,
        source_type: "manual",
      },
      {
        ...winRow("coach-note", null, "A non-onboarding system moment", "2026-11-02T15:00:00.000Z"),
        idempotency_key: "win_v1:coach_note:user_1:1",
        source_type: "system_event",
      },
      {
        ...winRow("wild", null, "A wildcard neighbor stayed", "2026-11-03T15:00:00.000Z"),
        idempotency_key: "winXv1:onboarding:user_1:joined",
        source_type: "system_event",
      },
    ];
    const original = supabaseFrom.getMockImplementation();
    supabaseFrom.mockImplementation((table: string) => {
      if (table === "v2_commitment") return filteredRows([only]);
      if (table === "v2_win") return filteredRows([...milestones, ...genuine]);
      if (table === "v2_commitment_event") return filteredRows([]);
      return original?.(table);
    });
    const loaded = await loadInboundRelationshipPacket({
      clerkUserId: "user_1",
      timezone: "America/Chicago",
      commitment: only,
      latestInboundText: "Checking in.",
      latestInboundMessageSid: "SMfilter",
      receivedAt: new Date("2026-12-07T16:00:00.000Z"),
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const independent = loaded.packet.recent_accomplishments.filter((win) => win.goal_id == null);
    expect(independent.map((win) => win.win_id)).toEqual(["sister", "coach-note", "wild"]);
    expect(independent.some((win) => win.grounded.startsWith("Onboarding"))).toBe(false);
  });
});

describe("exactThreadExcludingCurrentTurnSids", () => {
  it("drops current user SIDs and keeps older identical body from another SID", () => {
    const messages = [
      { role: "user" as const, message_sid: "SMold", body: "same" },
      { role: "user" as const, message_sid: "SM1", body: "same" },
      { role: "user" as const, message_sid: "SM2", body: "same" },
      { role: "coach" as const, message_sid: "SMcoach", body: "ok" },
    ];
    const kept = exactThreadExcludingCurrentTurnSids(messages, ["SM1", "SM2"]);
    expect(kept.map((m) => m.message_sid)).toEqual(["SMold", "SMcoach"]);
  });
});
