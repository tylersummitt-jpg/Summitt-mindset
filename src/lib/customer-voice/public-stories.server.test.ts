import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    rows: [] as Array<Record<string, unknown>>,
    readError: null as { message: string } | null,
  };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: () => ({
      select: () => {
        const query: Record<string, (...args: unknown[]) => unknown> = {};
        const record = (method: string) => (...args: unknown[]) => {
          state.calls.push({ method, args });
          return query;
        };
        query.eq = record("eq");
        query.is = record("is");
        query.not = record("not");
        query.order = record("order");
        query.range = (...args: unknown[]) => {
          state.calls.push({ method: "range", args });
          return Promise.resolve({
            data: state.readError ? null : state.rows,
            error: state.readError,
          });
        };
        return query;
      },
    }),
  },
}));

import { loadPublicStories } from "./public-stories.server";

function story(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    quote: `Story ${id}`,
    display_name: `Member ${id}`,
    anonymous_attribution: false,
    approved: true,
    website_permission: true,
    consented_at: "2026-12-01T00:00:00.000Z",
    consent_version: "customer_voice_story_v1",
    withdrawn_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("loadPublicStories", () => {
  beforeEach(() => {
    state.calls.length = 0;
    state.rows = [];
    state.readError = null;
  });

  it("returns the first 24 and a next page when a 25th eligible story exists", async () => {
    state.rows = Array.from({ length: 25 }, (_, index) => story(String(index + 1)));
    const first = await loadPublicStories(24, 0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.stories).toHaveLength(24);
    expect(first.stories[0]?.id).toBe("1");
    expect(first.stories.some((item) => item.id === "25")).toBe(false);
    expect(first.hasMore).toBe(true);
    expect(state.calls.find((call) => call.method === "range")?.args).toEqual([0, 24]);

    state.calls.length = 0;
    state.rows = [story("25")];
    const second = await loadPublicStories(24, 24);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.stories.map((item) => item.id)).toEqual(["25"]);
    expect(second.hasMore).toBe(false);
    expect(state.calls.find((call) => call.method === "range")?.args).toEqual([24, 48]);
  });

  it("keeps the public filters and drops a row that is not website-eligible", async () => {
    state.rows = [
      story("public"),
      story("marketing", { website_permission: false, display_name: "Marketing Only" }),
      story("withdrawn", { withdrawn_at: "2026-12-02T00:00:00.000Z" }),
      story("unapproved", { approved: false }),
    ];
    const loaded = await loadPublicStories(24, 0);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.stories.map((item) => item.id)).toEqual(["public"]);
    expect(state.calls.filter((call) => call.method === "eq").map((call) => call.args)).toEqual([
      ["approved", true],
      ["website_permission", true],
    ]);
    expect(state.calls.some((call) => call.method === "is" && call.args[0] === "withdrawn_at")).toBe(true);
  });

  it("does not turn a failed read into an empty public list", async () => {
    state.readError = { message: "down" };
    const loaded = await loadPublicStories(2);
    expect(loaded.ok).toBe(false);
  });
});
