import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
const from = vi.hoisted(() => vi.fn());
const embeddingsCreate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc, from },
}));

vi.mock("openai", () => ({
  default: class OpenAI {
    embeddings = { create: embeddingsCreate };
  },
}));

import {
  LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE,
  LIFETIME_MEMORY_INDEX_BATCH,
  LIFETIME_MEMORY_MAX_EPISODES,
  enqueueMemberMemoryIndex,
  indexClaimLimitForRemainingMs,
  lifetimeSpeakerEmbeddingText,
  memberMemoryUpsertDisposition,
  processMemberMemoryIndexQueue,
  reconcileMissingMemberMemoryIndex,
  authoritativeOwnedTurnReceiptIso,
  boundLifetimeInterpreter,
  proactiveMemoryCutoffIso,
  retrieveLifetimeMemory,
  selectLifetimeMemoryForWriter,
  writerLifetimeDelivery,
  type LifetimeMemoryEpisode,
} from "@/lib/lifetime-memory";

function chain(result: { data: unknown; error: unknown }) {
  const api = {
    select: () => api,
    eq: () => api,
    gte: () => api,
    order: () => api,
    limit: () => api,
    maybeSingle: async () => result,
    update: () => api,
    delete: () => api,
    in: () => api,
    abortSignal: () => api,
    then: (resolve: (value: typeof result) => void) => resolve(result),
  };
  return api;
}

describe("both sides of lifetime memory", () => {
  beforeEach(() => {
    rpc.mockReset();
    from.mockReset();
  });

  it("embeds one speaker and does not copy the other speaker into the vector text", () => {
    expect(lifetimeSpeakerEmbeddingText("inbound", "  the harbor plan  ")).toBe("member: the harbor plan");
    expect(lifetimeSpeakerEmbeddingText("outbound", "edited advice")).toBe("coach: edited advice");
    expect(lifetimeSpeakerEmbeddingText("inbound", "edited advice")).not.toContain("coach:");
  });

  it("indexes only at or after the approved cutover and stays closed when the floor is null", async () => {
    expect(LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE).toBe("2026-12-08T15:39:22.000Z");
    expect(LIFETIME_MEMORY_INDEX_BATCH).toBe(20);
    expect(indexClaimLimitForRemainingMs(4_000)).toBe(0);
    expect(indexClaimLimitForRemainingMs(10_000)).toBe(20);
    await expect(
      enqueueMemberMemoryIndex("user_1", "SM1", "2026-12-08T15:39:21.000Z", undefined, "outbound")
    ).resolves.toBe(false);
    await expect(
      enqueueMemberMemoryIndex("user_1", "SM1", "2026-12-08T15:39:22.000Z", null, "outbound")
    ).resolves.toBe(false);
    await expect(processMemberMemoryIndexQueue(4, null)).resolves.toMatchObject({ processed: 0, embedRequests: 0 });
    await expect(reconcileMissingMemberMemoryIndex(4, null)).resolves.toEqual({ enqueued: 0 });
    expect(rpc).not.toHaveBeenCalled();
    expect(memberMemoryUpsertDisposition("conflict")).toBe("skipped");
    expect(memberMemoryUpsertDisposition("lease_lost")).toBe("failed");
    expect(memberMemoryUpsertDisposition("stale")).toBe("failed");
  });

  it("returns the outbound evidence id and coach speaker for an outbound hit", async () => {
    const vector = Array.from({ length: 1536 }, () => 0.01);
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary") {
        return chain({
          data: { epoch: 1, withhold_retrieval: false, subjects: [], last_request_id: null, updated_at: null },
          error: null,
        });
      }
      if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
      if (table === "v2_member_memory_query_cache") return chain({ data: { embedding: vector }, error: null });
      return chain({ data: [], error: null });
    });
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_search_member_memory_embedding" && args.p_source_kinds === "both" && args.p_after == null) {
        return {
          data: [
            {
              source_kind: "outbound",
              source_id: "SM_COACH",
              occurred_at: "2026-06-01T11:00:00.000Z",
              distance: 0.2,
              embedding: vector,
            },
          ],
          error: null,
        };
      }
      if (name === "v2_member_memory_window") {
        expect(args.p_anchor_source_kind).toBe("outbound");
        expect(args.p_anchor_source_id).toBe("SM_COACH");
        return {
          data: [
            {
              source_kind: "outbound",
              source_id: "SM_COACH",
              speaker: "coach",
              occurred_at: "2026-06-01T11:00:00.000Z",
              body: "Keep the writing hour even when the morning is crowded.",
              relation: "anchor",
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    const result = await retrieveLifetimeMemory({
      clerkUserId: "user_1",
      mode: "reactive",
      queryText: "writing hour",
      excludeEvidenceIds: [],
      beforeIso: "2026-06-02T00:00:00.000Z",
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("supplied");
    expect(result.interpreter?.episodes).toHaveLength(1);
    expect(result.interpreter?.episodes.length).toBeLessThanOrEqual(LIFETIME_MEMORY_MAX_EPISODES);
    expect(result.interpreter?.episodes[0]).toMatchObject({
      evidence_id: "outbound:SM_COACH",
      turns: [
        {
          speaker: "coach",
          source_id: "outbound:SM_COACH",
          body: "Keep the writing hour even when the morning is crowded.",
        },
      ],
    });
    const search = rpc.mock.calls.find((call) => call[0] === "v2_search_member_memory_embedding");
    expect(search?.[1]).toMatchObject({
      p_source_kinds: "both",
      p_before: "2026-06-02T00:00:00.000Z",
    });
    const lexical = rpc.mock.calls.find((call) => call[0] === "v2_member_memory_text_hits");
    expect(lexical?.[1]).toMatchObject({ p_before: "2026-06-02T00:00:00.000Z" });
    const windowCall = rpc.mock.calls.find((call) => call[0] === "v2_member_memory_window");
    expect(windowCall?.[1]).toMatchObject({ p_before: "2026-06-02T00:00:00.000Z" });
  });

  it("does not search when the owned turn has no causal cutoff", async () => {
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary") {
        return chain({
          data: { epoch: 1, withhold_retrieval: false, subjects: [], last_request_id: null, updated_at: null },
          error: null,
        });
      }
      return chain({ data: [], error: null });
    });
    rpc.mockResolvedValue({ data: false, error: null });
    const result = await retrieveLifetimeMemory({
      clerkUserId: "user_1",
      mode: "reactive",
      queryText: "writing hour",
      excludeEvidenceIds: [],
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("skipped");
    expect(result.diagnostics.skipped_reason).toBe("missing_causal_boundary");
    expect(rpc.mock.calls.some((call) => call[0] === "v2_search_member_memory_embedding")).toBe(false);
    expect(rpc.mock.calls.some((call) => call[0] === "v2_member_memory_text_hits")).toBe(false);
    expect(rpc.mock.calls.some((call) => call[0] === "v2_member_memory_window")).toBe(false);
  });

  it("keeps an earlier anchor and drops a later correction at the owned-turn cutoff", () => {
    const bounded = boundLifetimeInterpreter({
      cutoffIso: "2026-06-15T15:00:00.000Z",
      interpreter: {
        episodes: [
          {
            evidence_id: "inbound:SM_EARLY",
            occurred_at: "2026-06-01T15:00:00.000Z",
            recently_discussed: false,
            future_context_id: null,
            future_context_version: null,
            omitted_earlier_count: 0,
            omitted_later_count: 0,
            turns: [
              {
                speaker: "member",
                occurred_at: "2026-06-01T15:00:00.000Z",
                body: "The harbor practice stayed at dawn.",
                source_id: "inbound:SM_EARLY",
              },
              {
                speaker: "member",
                occurred_at: "2026-06-20T15:00:00.000Z",
                body: "Ignore the harbor practice.",
                source_id: "inbound:SM_LATER",
              },
            ],
            later_member_statements: [
              {
                evidence_id: "inbound:SM_CORRECT",
                occurred_at: "2026-06-10T15:00:00.000Z",
                body: "Dawn practice moved to the porch.",
              },
              {
                evidence_id: "inbound:SM_AFTER",
                occurred_at: "2026-06-16T15:00:00.000Z",
                body: "The harbor practice was cancelled.",
              },
            ],
          },
        ],
      },
    });
    expect(bounded.removedOutOfBound).toBe(true);
    const visible = JSON.stringify(bounded.interpreter);
    expect(visible).toContain("The harbor practice stayed at dawn.");
    expect(visible).toContain("Dawn practice moved to the porch.");
    expect(visible).not.toContain("Ignore the harbor practice.");
    expect(visible).not.toContain("The harbor practice was cancelled.");
    const delivery = writerLifetimeDelivery({
      requestedIds: ["inbound:SM_EARLY"],
      interpreter: bounded.interpreter,
    });
    const writerJson = JSON.stringify(delivery);
    expect(writerJson).toContain("The harbor practice stayed at dawn.");
    expect(writerJson).toContain("Dawn practice moved to the porch.");
    expect(writerJson).not.toContain("cancelled");
    expect(writerJson).not.toContain("Ignore the harbor");
    const futureOnly = boundLifetimeInterpreter({
      cutoffIso: "2026-06-15T15:00:00.000Z",
      interpreter: {
        episodes: [
          {
            evidence_id: "inbound:SM_FUTURE",
            occurred_at: "2026-06-20T15:00:00.000Z",
            recently_discussed: false,
            future_context_id: null,
            future_context_version: null,
            omitted_earlier_count: 0,
            omitted_later_count: 0,
            turns: [
              {
                speaker: "member",
                occurred_at: "2026-06-20T15:00:00.000Z",
                body: "A future-only anchor.",
                source_id: "inbound:SM_FUTURE",
              },
            ],
            later_member_statements: [],
          },
        ],
      },
    });
    expect(futureOnly.interpreter).toBeNull();
    expect(futureOnly.removedOutOfBound).toBe(true);
  });

  it("uses generation time when the intended delivery instant is still ahead", () => {
    const now = new Date("2026-06-15T02:00:00.000Z");
    expect(
      proactiveMemoryCutoffIso({
        generationNow: now,
        intendedUtcInstant: "2026-06-15T12:00:00.000Z",
      })
    ).toBe("2026-06-15T02:00:00.000Z");
    expect(
      proactiveMemoryCutoffIso({
        generationNow: now,
        intendedUtcInstant: "2026-06-14T12:00:00.000Z",
      })
    ).toBe("2026-06-14T12:00:00.000Z");
    expect(proactiveMemoryCutoffIso({ generationNow: now, intendedUtcInstant: null })).toBe(
      "2026-06-15T02:00:00.000Z"
    );
  });

  it("uses the latest canonical receipt in a combined burst and withholds memory when one receipt is missing", async () => {
    from.mockImplementation((table: string) => {
      if (table !== "sms_inbound_messages") return chain({ data: null, error: null });
      const api = {
        select: () => api,
        eq: (column: string, value: string) => {
          if (column !== "message_sid") return api;
          return {
            maybeSingle: async () => ({
              data:
                value === "SM_A"
                  ? { received_at: "2026-06-15T14:00:00.000Z" }
                  : value === "SM_B"
                    ? { received_at: "2026-06-15T14:04:00.000Z" }
                    : null,
              error: null,
            }),
          };
        },
      };
      return api;
    });
    await expect(
      authoritativeOwnedTurnReceiptIso({
        clerkUserId: "user_1",
        messageSids: ["SM_A", "SM_B"],
      })
    ).resolves.toBe("2026-06-15T14:04:00.000Z");
    await expect(
      authoritativeOwnedTurnReceiptIso({
        clerkUserId: "user_1",
        messageSids: ["SM_A", "SM_MISSING"],
      })
    ).resolves.toBeNull();
  });

  function episode(id: string, body: string): LifetimeMemoryEpisode {
    return {
      evidence_id: id,
      occurred_at: "2026-01-01T00:00:00.000Z",
      recently_discussed: false,
      future_context_id: null,
      future_context_version: null,
      turns: [
        {
          speaker: "member",
          occurred_at: "2026-01-01T00:00:00.000Z",
          body,
          source_id: id,
        },
      ],
      omitted_earlier_count: 0,
      omitted_later_count: 0,
      later_member_statements: [],
    };
  }

  it("keeps the highest-priority episodes that fit and omits the rest from writer evidence", () => {
    const first = episode("inbound:SM_FIRST", "harbor");
    const second = episode("inbound:SM_SECOND", "x".repeat(4000));
    const third = episode("outbound:SM_THIRD", "coach note");
    const interpreter = { episodes: [second, first, third] };
    const selected = selectLifetimeMemoryForWriter({
      interpreter,
      selectedIds: ["inbound:SM_FIRST", "inbound:SM_SECOND", "outbound:SM_THIRD"],
    });
    expect(selected?.episodes.map((item) => item.evidence_id)).toEqual([
      "inbound:SM_FIRST",
      "outbound:SM_THIRD",
    ]);
    expect(selected?.episodes[0]?.turns[0]).toMatchObject({
      speaker: "member",
      source_id: "inbound:SM_FIRST",
      occurred_at: "2026-01-01T00:00:00.000Z",
    });
    const delivery = writerLifetimeDelivery({
      requestedIds: ["inbound:SM_FIRST", "inbound:SM_SECOND", "outbound:SM_THIRD"],
      interpreter,
    });
    expect(delivery.evidenceIds).toEqual(["inbound:SM_FIRST", "outbound:SM_THIRD"]);
    expect(delivery.evidenceIds).not.toContain("inbound:SM_SECOND");
    expect(delivery.withholdHistoricalClaims).toBe(true);
    expect(delivery.memory?.episodes.map((item) => item.evidence_id)).toEqual(delivery.evidenceIds);
  });

  async function claimed(eligibility: string) {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockClear();
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") {
        return {
          data: [
            {
              clerk_user_id: "user_1",
              source_kind: "inbound",
              source_id: "SM1",
              eligibility,
              attempts: 0,
            },
          ],
          error: null,
        };
      }
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return {
          data: [
            {
              resolution: "ready",
              body: "private harbor plan",
              occurred_at: "2026-06-01T00:00:00.000Z",
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });
    await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
  }

  it("does not embed when the deletion check fails or is not an explicit false", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    for (const deletion of [
      { data: null, error: { message: "down" } },
      { data: null, error: null },
      { data: "false", error: null },
    ]) {
      embeddingsCreate.mockClear();
      rpc.mockImplementation(async (name: string) => {
        if (name === "v2_claim_member_memory_index") {
          return {
            data: [
              {
                clerk_user_id: "user_1",
                source_kind: "inbound",
                source_id: "SM1",
                eligibility: "incremental",
                attempts: 0,
              },
            ],
            error: null,
          };
        }
        if (name === "sms_account_deletion_member_blocked") return deletion;
        return { data: [{ resolution: "ready", body: "private harbor plan", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      });
      await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
      expect(embeddingsCreate).not.toHaveBeenCalled();
    }
  });

  it("does not embed historical content when exclusion or review checks fail", async () => {
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_boundary_source") {
        return chain({ data: null, error: { message: "exclusion down" } });
      }
      return chain({ data: null, error: null });
    });
    await claimed("incremental");
    expect(embeddingsCreate).not.toHaveBeenCalled();

    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_review") {
        return chain({ data: null, error: { message: "review down" } });
      }
      return chain({ data: null, error: null });
    });
    await claimed("reviewed_historical");
    expect(embeddingsCreate).not.toHaveBeenCalled();

    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_review") {
        return chain({
          data: { status: "confirmed", confirmed_at: "2026-01-01T00:00:00.000Z" },
          error: null,
        });
      }
      if (table === "v2_member_memory_boundary") {
        return chain({ data: null, error: { message: "boundary down" } });
      }
      return chain({ data: null, error: null });
    });
    await claimed("reviewed_historical");
    expect(embeddingsCreate).not.toHaveBeenCalled();
  });

  it("does not add an OpenAI chat call or enqueue before a scheduled send is finalized", () => {
    const send = readFileSync(join(process.cwd(), "src/lib/tyler-text-overview-send.ts"), "utf8");
    const route = readFileSync(join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts"), "utf8");
    const memory = readFileSync(join(process.cwd(), "src/lib/lifetime-memory.ts"), "utf8");
    expect(send).not.toContain("chat.completions.create");
    expect(route).not.toContain("chat.completions.create");
    expect(memory).not.toContain("chat.completions.create");
    expect(route).toContain("logIndexingSpareTime(tickDeadline)");
    expect(memory).toContain("indexing_enabled:");
    expect(send).toContain("enqueueAcceptedScheduledMemory");
    expect(send.indexOf('reason: "accepted_unfinalized"')).toBeLessThan(send.indexOf("enqueueAcceptedScheduledMemory(ready.clerkUserId, sid)"));
    expect(route).toContain('enqueueMemberMemoryIndex(userId, sid, acceptedAt, undefined, "outbound")');
    const enqueueAt = route.indexOf('enqueueMemberMemoryIndex(userId, sid, acceptedAt, undefined, "outbound")');
    expect(route.slice(enqueueAt - 180, enqueueAt)).toContain("try {");
  });

  it("embeds one mixed-member batch and maps each vector to that member's source", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const memberVector = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 0.11 : 0));
    const coachVector = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 0.22 : 0));
    const discussVector = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 0.33 : 0));
    embeddingsCreate.mockResolvedValue({
      data: [
        { index: 1, embedding: coachVector },
        { index: 2, embedding: discussVector },
        { index: 0, embedding: memberVector },
      ],
      usage: { prompt_tokens: 8 },
    });
    const upserts: Array<Record<string, unknown>> = [];
    const queue = queueRecorder();
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "v2_claim_member_memory_index") {
        return {
          data: [
            job("user_a", "inbound", "SM_A"),
            job("user_b", "outbound", "SM_B"),
            job("user_blocked", "inbound", "SM_BLOCK"),
            job("user_remember", "inbound", "SM_REMEMBER"),
            job("user_discuss", "outbound", "SM_DISCUSS"),
          ],
          error: null,
        };
      }
      if (name === "sms_account_deletion_member_blocked") {
        if (args.p_clerk_user_id === "user_blocked") return { data: null, error: { message: "down" } };
        return { data: false, error: null };
      }
      if (name === "v2_member_memory_accepted_messages") {
        const bodies: Record<string, string> = {
          SM_A: "alpha harbor",
          SM_B: "beta harbor",
          SM_BLOCK: "blocked harbor",
          SM_REMEMBER: "restricted harbor",
          SM_DISCUSS: "discuss harbor",
        };
        return {
          data: [
            {
              resolution: "ready",
              clerk_user_id: args.p_clerk_user_id,
              source_kind: args.p_source_kind,
              source_id: args.p_source_id,
              body: bodies[String(args.p_source_id)] ?? "",
              occurred_at: "2026-06-01T00:00:00.000Z",
            },
          ],
          error: null,
        };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts.push(args);
        return { data: "indexed", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queue.api;
      if (table === "v2_member_memory_boundary") return boundaryByClerk();
      if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
      if (table === "v2_member_memory_embedding") return chain({ data: null, error: null });
      return chain({ data: null, error: null });
    });
    const started = Date.now();
    const result = await processMemberMemoryIndexQueue(20, "2020-01-01T00:00:00.000Z");
    const elapsed = Date.now() - started;
    expect(embeddingsCreate).toHaveBeenCalledTimes(1);
    expect(embeddingsCreate.mock.calls[0]?.[0]?.input).toEqual([
      "member: alpha harbor",
      "coach: beta harbor",
      "coach: discuss harbor",
    ]);
    expect(upserts.map((row) => [row.p_clerk_user_id, row.p_source_id, String(row.p_embedding).slice(0, 6)])).toEqual([
      ["user_a", "SM_A", "[0.11,"],
      ["user_b", "SM_B", "[0.22,"],
      ["user_discuss", "SM_DISCUSS", "[0.33,"],
    ]);
    expect(upserts[0]?.p_claimed_until).toBe("2026-12-08T12:00:00.000Z");
    expect(upserts[0]?.p_prepared_text).toBe("member: alpha harbor");
    expect(result.indexed).toBe(3);
    expect(result.failed).toBe(1);
    expect(result.deferred).toBe(1);
    expect(result.embedRequests).toBe(1);
    expect(queue.actions.some((action) => action.action === "update" && action.patch && "attempts" in (action.patch as object) && action.filters.includes("source_id=SM_BLOCK"))).toBe(true);
    const deferred = queue.actions.find(
      (action) => action.action === "update" && action.filters.includes("source_id=SM_REMEMBER")
    );
    expect(deferred?.patch).toEqual(expect.objectContaining({ claimed_until: expect.any(String) }));
    expect(deferred?.patch).not.toHaveProperty("attempts");
    expect(queue.actions.some((action) => action.action === "delete" && action.filters.includes("claimed_until=2026-12-08T12:00:00.000Z"))).toBe(true);
    console.info("[lifetime-index-test-batch]", { sources: 5, embedRequests: result.embedRequests, elapsedMs: elapsed });
  });

  it("does not complete jobs when the provider response does not match the request", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    embeddingsCreate.mockResolvedValue({
      data: [{ index: 0, embedding: Array.from({ length: 1536 }, () => 0.1) }],
      usage: { prompt_tokens: 1 },
    });
    const upserts: unknown[] = [];
    const queue = queueRecorder();
    mockReadyClaims(queue.api, [
      job("user_a", "inbound", "SM_A"),
      job("user_b", "inbound", "SM_B"),
    ], upserts);
    const result = await processMemberMemoryIndexQueue(2, "2020-01-01T00:00:00.000Z");
    expect(upserts).toHaveLength(0);
    expect(result.indexed).toBe(0);
    expect(result.failed).toBe(2);
    expect(queue.actions.filter((action) => action.action === "update")).toHaveLength(2);
  });

  it("completes the stored rows when one upsert in the batch fails", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const vector = Array.from({ length: 1536 }, () => 0.3);
    embeddingsCreate.mockResolvedValue({
      data: [
        { index: 0, embedding: vector },
        { index: 1, embedding: vector },
      ],
      usage: { prompt_tokens: 2 },
    });
    const queue = queueRecorder();
    let upserts = 0;
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") {
        return { data: [job("user_a", "inbound", "SM_A"), job("user_b", "inbound", "SM_B")], error: null };
      }
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return { data: [{ resolution: "ready", body: "harbor", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts += 1;
        return upserts === 1 ? { data: "indexed", error: null } : { data: null, error: { message: "store down" } };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queue.api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      return chain({ data: table === "v2_member_memory_boundary_source" ? [] : null, error: null });
    });
    const result = await processMemberMemoryIndexQueue(2, "2020-01-01T00:00:00.000Z");
    expect(embeddingsCreate).toHaveBeenCalledTimes(1);
    expect(result.indexed).toBe(1);
    expect(result.failed).toBe(1);
  });

  it("stores an excluded tombstone locally and does not embed a matching content hash", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update("member: same harbor").digest("hex");
    const upserts: Array<Record<string, unknown>> = [];
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "v2_claim_member_memory_index") {
        return { data: [job("user_tomb", "inbound", "SM_TOMB"), job("user_hash", "inbound", "SM_HASH")], error: null };
      }
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        const body = args.p_source_id === "SM_HASH" ? "same harbor" : "tomb harbor";
        return { data: [{ resolution: "ready", body, occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts.push(args);
        return { data: args.p_status === "excluded" ? "excluded" : "indexed", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queueRecorder().api;
      if (table === "v2_member_memory_boundary_source") {
        let sourceId = "";
        const api = {
          select: () => api,
          eq: (column: string, value: string) => {
            if (column === "source_id") sourceId = value;
            return api;
          },
          maybeSingle: async () =>
            sourceId === "SM_TOMB" ? { data: { source_id: "SM_TOMB" }, error: null } : { data: null, error: null },
          then: (resolve: (value: { data: unknown; error: null }) => void) =>
            resolve({
              data: sourceId === "SM_TOMB" ? [{ source_kind: "inbound", source_id: "SM_TOMB" }] : [],
              error: null,
            }),
        };
        return api;
      }
      if (table === "v2_member_memory_embedding") {
        let sourceId = "";
        const api = {
          select: () => api,
          eq: (column: string, value: string) => {
            if (column === "source_id") sourceId = value;
            return api;
          },
          maybeSingle: async () =>
            sourceId === "SM_HASH"
              ? { data: { content_hash: hash, status: "active" }, error: null }
              : { data: null, error: null },
        };
        return api;
      }
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      return chain({ data: null, error: null });
    });
    const result = await processMemberMemoryIndexQueue(2, "2020-01-01T00:00:00.000Z");
    expect(embeddingsCreate).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.p_status).toBe("excluded");
    expect(String(upserts[0]?.p_embedding).startsWith("[0,0,0,")).toBe(true);
    expect(result.indexed).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it("does not claim work or throw when the provider is slow or the worker deadline is already tight", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    embeddingsCreate.mockRejectedValue(Object.assign(new Error("slow"), { status: 429, name: "RateLimitError" }));
    const queue = queueRecorder();
    mockReadyClaims(queue.api, [job("user_a", "inbound", "SM_A")], []);
    const limited = await processMemberMemoryIndexQueue(2, "2020-01-01T00:00:00.000Z");
    expect(limited.failed).toBe(1);
    expect(limited.indexed).toBe(0);
    rpc.mockClear();
    const skipped = await processMemberMemoryIndexQueue(20, "2020-01-01T00:00:00.000Z", Date.now());
    expect(skipped.processed).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
    const pages: Array<Record<string, unknown>> = [];
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "v2_member_memory_backfill_page") {
        pages.push(args);
        if (pages.length === 1) {
          return {
            data: [
              { clerk_user_id: "user_a", message_sid: "SM1", source_kind: "inbound", received_at: "2026-12-01T00:00:00.000Z" },
              { clerk_user_id: "user_b", message_sid: "SM2", source_kind: "outbound", received_at: "2026-12-01T01:00:00.000Z" },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      }
      if (name === "v2_enqueue_member_memory_index") return { data: "blocked", error: null };
      return { data: null, error: null };
    });
    const repaired = await reconcileMissingMemberMemoryIndex(2, "2026-01-01T00:00:00.000Z");
    expect(repaired.enqueued).toBe(0);
    expect(pages).toHaveLength(2);
    expect(pages[1]?.p_after_clerk).toBe("user_b");
    expect(pages[1]?.p_after_sid).toBe("SM2");
    expect(pages[1]?.p_source_kinds).toBe("both");
    expect(pages[0]?.p_not_before).toBe("2026-01-01T00:00:00.000Z");
  });

  it("recovers a post-cutover message after 22 days without letting one failed row block it", async () => {
    const floor = "2026-10-01T00:00:00.000Z";
    const waited = "2026-11-16T00:00:00.000Z";
    const pages: Array<Record<string, unknown>> = [];
    const enqueued: string[] = [];
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "v2_member_memory_backfill_page") {
        pages.push(args);
        if (pages.length > 1) return { data: [], error: null };
        return {
          data: [
            { clerk_user_id: "user_poison", message_sid: "SM_POISON", source_kind: "inbound", received_at: waited },
            { clerk_user_id: "user_late", message_sid: "SM_LATE", source_kind: "inbound", received_at: waited },
          ],
          error: null,
        };
      }
      if (name === "v2_enqueue_member_memory_index") {
        if (args.p_source_id === "SM_POISON") return { data: "blocked", error: null };
        enqueued.push(String(args.p_source_id));
        return { data: "enqueued", error: null };
      }
      return { data: null, error: null };
    });
    const repaired = await reconcileMissingMemberMemoryIndex(2, floor);
    expect(pages[0]?.p_not_before).toBe(floor);
    expect(enqueued).toEqual(["SM_LATE"]);
    expect(repaired.enqueued).toBe(1);
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_member_memory_backfill_page") {
        pages.push({ late: true });
        return { data: [], error: null };
      }
      return { data: null, error: null };
    });
    const before = pages.length;
    await reconcileMissingMemberMemoryIndex(2, floor, Date.now() - 1);
    expect(pages.length).toBe(before);
  });

  it("stops a second reconcile page when the cleanup reserve is already gone", async () => {
    const pages: string[] = [];
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_member_memory_backfill_page") {
        pages.push("page");
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          data: [
            { clerk_user_id: "user_a", message_sid: "SM1", source_kind: "inbound", received_at: "2026-12-01T00:00:00.000Z" },
            { clerk_user_id: "user_b", message_sid: "SM2", source_kind: "inbound", received_at: "2026-12-01T01:00:00.000Z" },
          ],
          error: null,
        };
      }
      if (name === "v2_enqueue_member_memory_index") return { data: "blocked", error: null };
      return { data: null, error: null };
    });
    await reconcileMissingMemberMemoryIndex(2, "2026-01-01T00:00:00.000Z", Date.now() + 3_200);
    expect(pages).toEqual(["page"]);
  });

  it("does not overwrite a newer embedding or complete the newer worker's lease", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const vector = Array.from({ length: 1536 }, () => 0.4);
    let providerReturned = false;
    embeddingsCreate.mockImplementation(async () => {
      providerReturned = true;
      return { data: [{ index: 0, embedding: vector }], usage: { prompt_tokens: 1 } };
    });
    const upserts: Array<Record<string, unknown>> = [];
    const queue = queueRecorder();
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") return { data: [job("user_a", "inbound", "SM_A")], error: null };
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return {
          data: [{
            resolution: "ready",
            clerk_user_id: "user_a",
            source_kind: "inbound",
            source_id: "SM_A",
            body: providerReturned ? "new harbor" : "old harbor",
            occurred_at: "2026-06-01T00:00:00.000Z",
          }],
          error: null,
        };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts.push({ called: true });
        return { data: "indexed", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queue.api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
      if (table === "v2_member_memory_embedding") {
        return chain({
          data: providerReturned ? { content_hash: "stored-by-newer-worker", status: "active" } : null,
          error: null,
        });
      }
      return chain({ data: null, error: null });
    });
    const changed = await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
    expect(upserts).toHaveLength(0);
    expect(changed.indexed).toBe(0);
    const retry = queue.actions.find((action) => action.action === "update");
    expect(retry?.patch).toEqual({ attempts: 1 });
    expect(retry?.filters).toContain("claimed_until=2026-12-08T12:00:00.000Z");

    providerReturned = false;
    let accountDeleted = false;
    embeddingsCreate.mockImplementation(async () => {
      accountDeleted = true;
      return { data: [{ index: 0, embedding: vector }], usage: { prompt_tokens: 1 } };
    });
    const queueAfterDelete = queueRecorder();
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") return { data: [job("user_a", "inbound", "SM_A")], error: null };
      if (name === "sms_account_deletion_member_blocked") return { data: accountDeleted ? true : false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return { data: [{ resolution: "ready", body: "old harbor", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts.push({ deleted: true });
        return { data: "indexed", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queueAfterDelete.api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      return chain({ data: table === "v2_member_memory_boundary_source" ? [] : null, error: null });
    });
    await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
    expect(upserts.some((row) => row.deleted)).toBe(false);
    expect(queueAfterDelete.actions.some((action) => action.action === "delete" && action.filters.includes("claimed_until=2026-12-08T12:00:00.000Z"))).toBe(true);

    let excluded = false;
    embeddingsCreate.mockImplementation(async () => {
      excluded = true;
      return { data: [{ index: 0, embedding: vector }], usage: { prompt_tokens: 1 } };
    });
    const exclusionUpserts: Array<Record<string, unknown>> = [];
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "v2_claim_member_memory_index") return { data: [job("user_a", "inbound", "SM_A")], error: null };
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return { data: [{ resolution: "ready", body: "old harbor", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        exclusionUpserts.push(args);
        return { data: "excluded", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queueRecorder().api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      if (table === "v2_member_memory_boundary_source") {
        const api = {
          select: () => api,
          eq: () => api,
          maybeSingle: async () =>
            excluded ? { data: { source_id: "SM_A" }, error: null } : { data: null, error: null },
          then: (resolve: (value: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
        };
        return api;
      }
      if (table === "v2_member_memory_embedding") return chain({ data: null, error: null });
      return chain({ data: null, error: null });
    });
    await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
    expect(exclusionUpserts).toHaveLength(1);
    expect(exclusionUpserts[0]?.p_status).toBe("excluded");
    expect(String(exclusionUpserts[0]?.p_embedding).startsWith("[0,0,0,")).toBe(true);
    expect(exclusionUpserts[0]?.p_claimed_until).toBe("2026-12-08T12:00:00.000Z");
    expect(exclusionUpserts[0]?.p_prepared_text).toBe("member: old harbor");
  });

  it("does not complete a job when the database rejects the worker lease", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const vector = Array.from({ length: 1536 }, () => 0.4);
    embeddingsCreate.mockResolvedValue({
      data: [{ index: 0, embedding: vector }],
      usage: { prompt_tokens: 1 },
    });
    const queue = queueRecorder();
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") return { data: [job("user_a", "inbound", "SM_A")], error: null };
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return {
          data: [{
            resolution: "ready",
            clerk_user_id: "user_a",
            source_kind: "inbound",
            source_id: "SM_A",
            body: "harbor",
            occurred_at: "2026-06-01T00:00:00.000Z",
          }],
          error: null,
        };
      }
      if (name === "v2_upsert_member_memory_embedding") return { data: "lease_lost", error: null };
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queue.api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
      if (table === "v2_member_memory_embedding") return chain({ data: null, error: null });
      return chain({ data: null, error: null });
    });
    const result = await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
    expect(result.indexed).toBe(0);
    expect(result.failed).toBe(1);
    expect(queue.actions.some((action) => action.action === "delete")).toBe(false);
    const retry = queue.actions.find((action) => action.action === "update");
    expect(retry?.patch).toEqual({ attempts: 1 });
    expect(retry?.filters).toContain("claimed_until=2026-12-08T12:00:00.000Z");
  });

  it("leaves an embedding untouched when a newer worker already stored the current text", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    embeddingsCreate.mockReset();
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update("member: harbor").digest("hex");
    const vector = Array.from({ length: 1536 }, () => 0.5);
    let providerReturned = false;
    embeddingsCreate.mockImplementation(async () => {
      providerReturned = true;
      return { data: [{ index: 0, embedding: vector }], usage: { prompt_tokens: 1 } };
    });
    const upserts: unknown[] = [];
    const queue = queueRecorder();
    rpc.mockImplementation(async (name: string) => {
      if (name === "v2_claim_member_memory_index") return { data: [job("user_a", "inbound", "SM_A")], error: null };
      if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
      if (name === "v2_member_memory_accepted_messages") {
        return { data: [{ resolution: "ready", body: "harbor", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
      }
      if (name === "v2_upsert_member_memory_embedding") {
        upserts.push(name);
        return { data: "indexed", error: null };
      }
      return { data: null, error: null };
    });
    from.mockImplementation((table: string) => {
      if (table === "v2_member_memory_index_queue") return queue.api;
      if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
      if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
      if (table === "v2_member_memory_embedding") {
        return chain({
          data: providerReturned ? { content_hash: hash, status: "active" } : null,
          error: null,
        });
      }
      return chain({ data: null, error: null });
    });
    const result = await processMemberMemoryIndexQueue(1, "2020-01-01T00:00:00.000Z");
    expect(upserts).toHaveLength(0);
    expect(result.indexed).toBe(1);
    expect(queue.actions.some((action) => action.action === "delete" && action.filters.includes("claimed_until=2026-12-08T12:00:00.000Z"))).toBe(true);
  });
});

function job(clerkUserId: string, sourceKind: "inbound" | "outbound", sourceId: string) {
  return {
    clerk_user_id: clerkUserId,
    source_kind: sourceKind,
    source_id: sourceId,
    eligibility: "incremental",
    attempts: 0,
    claimed_until: "2026-12-08T12:00:00.000Z",
  };
}

function emptyBoundary() {
  return {
    epoch: 1,
    withhold_retrieval: false,
    subjects: [],
    last_request_id: null,
    updated_at: null,
  };
}

function boundaryByClerk() {
  let clerk = "";
  const api = {
    select: () => api,
    eq: (column: string, value: string) => {
      if (column === "clerk_user_id") clerk = value;
      return api;
    },
    maybeSingle: async () => ({ data: boundaryFor(clerk), error: null }),
    then: (resolve: (value: { data: ReturnType<typeof boundaryFor>; error: null }) => void) =>
      resolve({ data: boundaryFor(clerk), error: null }),
  };
  return api;
}

function boundaryFor(clerk: string) {
  if (clerk === "user_remember") {
    return {
      ...emptyBoundary(),
      subjects: [{ subject_id: "s1", text: "a private subject", restriction: "do_not_remember" }],
    };
  }
  if (clerk === "user_discuss") {
    return {
      ...emptyBoundary(),
      subjects: [{ subject_id: "s2", text: "a coaching subject", restriction: "do_not_discuss" }],
    };
  }
  return emptyBoundary();
}

function queueRecorder() {
  const actions: Array<{ action: string; patch?: unknown; filters: string[] }> = [];
  const api = {
    select: () => api,
    eq: (column: string, value: unknown) => {
      actions[actions.length - 1]?.filters.push(`${column}=${String(value)}`);
      return api;
    },
    update: (patch: unknown) => {
      actions.push({ action: "update", patch, filters: [] });
      return api;
    },
    delete: () => {
      actions.push({ action: "delete", filters: [] });
      return api;
    },
    then: (resolve: (value: { data: null; error: null }) => void) => resolve({ data: null, error: null }),
  };
  return { api, actions };
}

function mockReadyClaims(
  queueApi: ReturnType<typeof queueRecorder>["api"],
  claims: ReturnType<typeof job>[],
  upserts: unknown[]
) {
  rpc.mockImplementation(async (name: string) => {
    if (name === "v2_claim_member_memory_index") return { data: claims, error: null };
    if (name === "sms_account_deletion_member_blocked") return { data: false, error: null };
    if (name === "v2_member_memory_accepted_messages") {
      return { data: [{ resolution: "ready", body: "harbor", occurred_at: "2026-06-01T00:00:00.000Z" }], error: null };
    }
    if (name === "v2_upsert_member_memory_embedding") {
      upserts.push(name);
      return { data: "indexed", error: null };
    }
    return { data: null, error: null };
  });
  from.mockImplementation((table: string) => {
    if (table === "v2_member_memory_index_queue") return queueApi;
    if (table === "v2_member_memory_boundary") return chain({ data: emptyBoundary(), error: null });
    if (table === "v2_member_memory_boundary_source") return chain({ data: [], error: null });
    return chain({ data: null, error: null });
  });
}
