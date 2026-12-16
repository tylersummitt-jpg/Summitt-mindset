import { afterEach, describe, expect, it, vi } from "vitest";
import { postGoalOperation } from "@/components/manage-goal-request";

function response(status: number, body: unknown, jsonFails = false) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (jsonFails) throw new Error("not json");
      return body;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("postGoalOperation classification", () => {
  it("keeps transport and unrecognized responses unresolved", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("offline");
    }));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });

    for (const status of [502, 504, 503]) {
      vi.stubGlobal("fetch", vi.fn(async () => response(status, { ok: false, error: "gateway", code: "upstream" })));
      expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });
    }

    vi.stubGlobal("fetch", vi.fn(async () => response(200, null, true)));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });

    vi.stubGlobal("fetch", vi.fn(async () => response(200, { updatedAt: "2026-12-16T00:00:00.000Z" })));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });

    vi.stubGlobal("fetch", vi.fn(async () => response(409, { ok: false, error: "That goal could not be saved.", code: "not_saved" })));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });

    vi.stubGlobal("fetch", vi.fn(async () => response(409, { ok: false, error: "That goal could not be saved.", code: "idempotency_conflict" })));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });

    vi.stubGlobal("fetch", vi.fn(async () => response(200, { ok: false, code: "recorded", error: "That goal was already saved." })));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({ status: "ambiguous" });
  });

  it("accepts a real success and recognized no-write outcomes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(200, { ok: true, updatedAt: "2026-12-16T00:00:00.000001Z" })));
    expect(await postGoalOperation({ operation: "create_active" })).toEqual({
      status: "saved",
      updatedAt: "2026-12-16T00:00:00.000001Z",
    });

    vi.stubGlobal("fetch", vi.fn(async () => response(409, { ok: false, error: "Choose which goal to pause.", code: "needs_outgoing" })));
    expect(await postGoalOperation({ operation: "create_active" })).toMatchObject({ status: "rejected", code: "needs_outgoing" });

    vi.stubGlobal("fetch", vi.fn(async () => response(409, { ok: false, error: "This goal changed. Refresh and try again.", code: "stale" })));
    expect(await postGoalOperation({ operation: "refine" })).toMatchObject({ status: "rejected", code: "stale" });

    vi.stubGlobal("fetch", vi.fn(async () => response(400, { ok: false, error: "That goal could not be saved." })));
    expect(await postGoalOperation({ operation: "create_active" })).toMatchObject({ status: "rejected", code: "rejected" });

    vi.stubGlobal("fetch", vi.fn(async () => response(401, { ok: false, error: "Please sign in again." })));
    expect(await postGoalOperation({ operation: "pause" })).toMatchObject({ status: "rejected" });

    vi.stubGlobal("fetch", vi.fn(async () => response(403, { ok: false, error: "An active membership is required." })));
    expect(await postGoalOperation({ operation: "pause" })).toMatchObject({ status: "rejected" });
  });
});
