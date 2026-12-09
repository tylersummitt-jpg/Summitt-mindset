import { beforeEach, describe, expect, it, vi } from "vitest";

const from = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from },
}));

import { LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE } from "@/lib/lifetime-memory";
import { JOURNEY_MEMORY_INDEX_FLOOR_MS } from "@/lib/retention-journey";
import {
  draftRecordsRestrictedSource,
  omitExcludedAnsweredLinks,
  omitExcludedInboundSourceRows,
  omitExcludedThreadMessages,
  readLifetimeSourceExclusions,
  withoutNamedExactSources,
} from "@/lib/lifetime-source-exclusions";
import { reconsiderationInputsChanged } from "@/lib/tto-scheduled-generate";

function builder(result: { data: unknown; error: { message: string; code?: string } | null }) {
  const api = {
    select: () => api,
    eq: () => api,
    maybeSingle: async () => result,
    then: (resolve: (value: typeof result) => void) => resolve(result),
  };
  return api;
}

describe("lifetime exclusion reads fail closed", () => {
  beforeEach(() => {
    from.mockReset();
  });

  it("activates ongoing indexing at the approved cutover", () => {
    expect(LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE).toBe("2026-12-08T15:39:22.000Z");
    expect(JOURNEY_MEMORY_INDEX_FLOOR_MS).toBe(Date.parse("2026-12-08T15:39:22.000Z"));
  });

  it("does not treat a failed boundary read as an empty restriction list", async () => {
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary") {
        return builder({ data: null, error: { message: "connection reset", code: "57014" } });
      }
      return builder({ data: [], error: null });
    });
    await expect(readLifetimeSourceExclusions("user_1")).resolves.toEqual({ status: "unavailable" });
  });

  it("does not treat a failed source-list read as permission to use every source", async () => {
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary_source") {
        return builder({ data: null, error: { message: "boom" } });
      }
      return builder({ data: null, error: null });
    });
    const exclusions = await readLifetimeSourceExclusions("user_1");
    expect(exclusions.status).toBe("unavailable");
    expect(
      draftRecordsRestrictedSource({
        metadata: { lifetime_evidence_ids_used: ["inbound:SM_SECRET"] },
        exclusions,
      })
    ).toBe(false);
    const historical = [{ sender: "user" as const, source_id: "SM_SECRET", body: "still ordinary coaching" }];
    const current = [{ sender: "user" as const, source_id: "SM_NOW", body: "Please don't bring that up" }];
    expect(omitExcludedThreadMessages([...historical, ...current], exclusions)).toEqual([]);
    expect(
      omitExcludedThreadMessages([...historical, ...current], exclusions, { keepSourceIds: ["SM_NOW"] })
    ).toEqual(current);
    expect(
      omitExcludedAnsweredLinks(
        [{ inbound_message_sid: "SM_SECRET", outbound_message_sid: "SM_COACH" }],
        exclusions
      )
    ).toEqual([]);
    expect(
      omitExcludedInboundSourceRows(
        [
          { source_message_sid: "SM_SECRET", evidence: "secret fact" },
          { source_message_sid: null, evidence: "Kept the writing hour" },
        ],
        exclusions
      )
    ).toEqual([{ source_message_sid: null, evidence: "Kept the writing hour" }]);
  });

  it("keeps historical conversation when the exclusion list is confirmed empty", async () => {
    from.mockImplementation(() => builder({ data: [], error: null }));
    const exclusions = await readLifetimeSourceExclusions("user_1");
    expect(exclusions.status).toBe("ready");
    const thread = [{ sender: "user" as const, source_id: "SM_KEEP", body: "Keep this sentence" }];
    expect(omitExcludedThreadMessages(thread, exclusions)).toEqual(thread);
    expect(
      omitExcludedAnsweredLinks(
        [{ inbound_message_sid: "SM_KEEP", outbound_message_sid: "SM_COACH" }],
        exclusions
      )
    ).toHaveLength(1);
  });

  it("removes a source named on this turn and keeps the current message", () => {
    const stripped = withoutNamedExactSources({
      messages: [
        { sender: "user" as const, source_id: "SM_OLD", body: "We talked about the lake house." },
        { sender: "user" as const, source_id: "SM_NOW", body: "Please don't remember the lake house." },
      ],
      historicalEvidence: [
        {
          source: "user_message",
          evidence: "We talked about the lake house.",
          user_quote: "We talked about the lake house.",
        },
        { source: "user_message", evidence: "The older lake story" },
        { source: "v2_win", evidence: "Kept the writing hour" },
        { source: "user_message", evidence: "Unrelated durable fact" },
      ],
      episodes: [
        {
          evidence_id: "inbound:SM_EPISODE",
          turns: [{ body: "The older lake story" }],
        },
      ],
      sourceIds: ["inbound:SM_OLD", "inbound:SM_EPISODE"],
      keepSourceIds: ["SM_NOW"],
    });
    expect(stripped.messages.map((message) => message.body)).toEqual([
      "Please don't remember the lake house.",
    ]);
    expect(stripped.historicalEvidence.map((item) => item.evidence)).toEqual([
      "Kept the writing hour",
      "Unrelated durable fact",
    ]);
  });

  it("treats a missing boundary relation as unconfirmed", async () => {
    from.mockImplementation(() => {
      throw new Error("relation v2_member_memory_boundary does not exist");
    });
    await expect(readLifetimeSourceExclusions("user_1")).resolves.toEqual({ status: "unavailable" });
  });

  it("matches a recorded evidence id and a raw considered source id", async () => {
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary_source") {
        return builder({
          data: [
            { source_kind: "inbound", source_id: "SM_SECRET" },
            { source_kind: "outbound", source_id: "SM_COACH" },
          ],
          error: null,
        });
      }
      return builder({ data: { withhold_retrieval: false }, error: null });
    });
    const exclusions = await readLifetimeSourceExclusions("user_1");
    expect(
      draftRecordsRestrictedSource({
        metadata: {
          lifetime_memory_for_writer: { episodes: [{ evidence_id: "inbound:SM_SECRET" }] },
        },
        exclusions,
      })
    ).toBe(true);
    expect(
      draftRecordsRestrictedSource({
        metadata: { input_evidence: { considered_source_ids: ["SM_COACH"] } },
        exclusions,
      })
    ).toBe(true);
    expect(
      draftRecordsRestrictedSource({
        metadata: { input_evidence: { considered_source_ids: ["SM_OTHER"] } },
        exclusions,
      })
    ).toBe(false);
  });
});

describe("a restricted draft is regenerated", () => {
  const delivery = {
    utc_instant: "2026-08-06T11:00:00.000Z",
    member_local_date: "2026-08-06",
    batch_date: "2026-08-06",
    effective_local_minute: 420,
    time_zone: "America/Chicago",
    send_slot: "morning",
  };
  const base = {
    considered: {
      attempt_id: "attempt",
      succeeded: true,
      considered_source_ids: ["SM-known"],
      thread_tail: null,
      goal_text: "Walk",
      existing_body_sha256: null,
      existing_body_source: "machine",
      edited_by_tyler: false,
      edited_at: null,
      delivery,
    },
    failedAttempt: null,
    discovered: [],
    retrieval: "ok" as const,
    goalText: "Walk",
    goalReadOk: true,
    delivery: {
      utcInstant: delivery.utc_instant,
      effectiveLocalMinute: 420,
      timeZone: "America/Chicago",
    },
    deliveryReadOk: true,
    scheduleChangedSinceSuccess: false,
    scheduleChangedSinceFailure: false,
    retryAfter: null,
    now: new Date("2026-08-06T12:00:00.000Z"),
  };

  it("leaves an unchanged draft alone until a recorded source is excluded", () => {
    expect(reconsiderationInputsChanged(base)).toBe("unchanged");
    expect(reconsiderationInputsChanged({ ...base, restrictedDraftSource: true })).toBe("changed");
    expect(reconsiderationInputsChanged({ ...base, exclusionReadFailed: true })).toBe("unresolved");
    expect(
      reconsiderationInputsChanged({ ...base, exclusionReadFailed: true, memoryBoundaryEpoch: 1 })
    ).toBe("changed");
  });
});
