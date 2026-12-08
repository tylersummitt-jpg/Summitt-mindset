import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
const from = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc, from },
}));

import {
  LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE,
  LIFETIME_MEMORY_INDEX_BATCH,
  LIFETIME_MEMORY_MAX_EPISODES,
  enqueueMemberMemoryIndex,
  lifetimeSpeakerEmbeddingText,
  memberMemoryUpsertDisposition,
  processMemberMemoryIndexQueue,
  reconcileMissingMemberMemoryIndex,
  retrieveLifetimeMemory,
} from "@/lib/lifetime-memory";

function chain(result: { data: unknown; error: null }) {
  const api = {
    select: () => api,
    eq: () => api,
    gte: () => api,
    order: () => api,
    limit: () => api,
    maybeSingle: async () => result,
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

  it("keeps indexing dormant and does not call the queue while the floor is null", async () => {
    expect(LIFETIME_INCREMENTAL_INDEX_NOT_BEFORE).toBeNull();
    expect(LIFETIME_MEMORY_INDEX_BATCH).toBe(2);
    await expect(enqueueMemberMemoryIndex("user_1", "SM1", new Date().toISOString(), undefined, "outbound")).resolves.toBe(
      false
    );
    await expect(processMemberMemoryIndexQueue(4)).resolves.toEqual({ processed: 0 });
    await expect(reconcileMissingMemberMemoryIndex(4)).resolves.toEqual({ enqueued: 0 });
    expect(rpc).not.toHaveBeenCalled();
    expect(memberMemoryUpsertDisposition("conflict")).toBe("skipped");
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
    expect(search?.[1]).toMatchObject({ p_source_kinds: "both" });
  });

  it("does not add an OpenAI chat call or enqueue before a scheduled send is finalized", () => {
    const send = readFileSync(join(process.cwd(), "src/lib/tyler-text-overview-send.ts"), "utf8");
    const route = readFileSync(join(process.cwd(), "src/app/api/cron/sms-inbound-coach/route.ts"), "utf8");
    const memory = readFileSync(join(process.cwd(), "src/lib/lifetime-memory.ts"), "utf8");
    expect(send).not.toContain("chat.completions.create");
    expect(route).not.toContain("chat.completions.create");
    expect(memory).not.toContain("chat.completions.create");
    expect(send).toContain("enqueueAcceptedScheduledMemory");
    expect(send.indexOf('reason: "accepted_unfinalized"')).toBeLessThan(send.indexOf("enqueueAcceptedScheduledMemory(ready.clerkUserId, sid)"));
    expect(route).toContain('enqueueMemberMemoryIndex(userId, sid, acceptedAt, undefined, "outbound")');
    const enqueueAt = route.indexOf('enqueueMemberMemoryIndex(userId, sid, acceptedAt, undefined, "outbound")');
    expect(route.slice(enqueueAt - 180, enqueueAt)).toContain("try {");
  });
});
