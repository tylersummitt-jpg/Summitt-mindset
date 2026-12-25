import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type MockCountResult = { count: number | null; error: { message: string } | null };

const { fromMock, state } = vi.hoisted(() => {
  const state = {
    goalCountResult: { count: 0, error: null } as MockCountResult,
    proudCountResult: { count: 0, error: null } as MockCountResult,
    pageResult: { data: [] as unknown[], error: null as { message: string } | null },
    datedPageResult: null as { data: unknown[]; error: { message: string } | null } | null,
    explicitDayResult: null as { data: unknown[]; error: { message: string } | null } | null,
    timedPageResult: null as { data: unknown[]; error: { message: string } | null } | null,
    lastEqCalls: [] as Array<[string, string]>,
    countEqByKind: {} as Record<string, Array<[string, string]>>,
    lastSelects: [] as string[],
    lastOrders: [] as Array<{ col: string; ascending: boolean }>,
    lastLimit: null as number | null,
    lastOr: null as string | null,
    lastGte: null as { col: string; val: string } | null,
    lastLt: null as { col: string; val: string } | null,
    datedCountResult: null as MockCountResult | null,
    timedCountResult: null as MockCountResult | null,
    datedDataReads: 0,
    failDatedDataReadAfter: null as number | null,
    lastRanges: [] as Array<{ from: number; to: number }>,
    boundCalls: [] as Array<{ op: "gte" | "lt"; col: string; val: string }>,
  };

  const fromMock = vi.fn();
  return { fromMock, state };
});

vi.mock("server-only", () => ({}));

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: {
    from: fromMock,
  },
}));

const enrichMock = vi.hoisted(() =>
  vi.fn(async ({ wins }: { wins: unknown[] }) => wins)
);

vi.mock("@/lib/victory-media/enrich-public-wins-with-media", () => ({
  enrichPublicWinsWithMedia: enrichMock,
}));

import {
  PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS,
  PUBLIC_WIN_SELECT_COLUMNS,
  PUBLIC_WINS_PAGE_LIMIT,
  PUBLIC_WINS_RECENT_LIMIT,
  buildPublicWinsOlderThanOrFilter,
  decodePublicWinsCursor,
  encodePublicWinsCursor,
  loadPublicAllWinsForUser,
  loadPublicVictoryWinsForUser,
  loadPublicVictoryWinsForUserLocalDay,
  loadRetainedGoalWinPresenceForUser,
  GOAL_WIN_MARKER_PAGE_SIZE,
  loadGoalWinMonthMarkersForCommitment,
  loadPublicGoalWinsForCommitmentLocalDay,
  loadVictoryWinMonthMarkersForUser,
  mapV2WinRowToPublicDto,
  quotePostgrestFilterValue,
  sanitizePublicWinSupportingQuote,
  isMemberOwnedWinPresentation,
  publicWinCardDisplayBody,
} from "@/lib/v2-win-public-read";
import { localDayUtcRange, localMonthUtcRange } from "@/lib/timezone";
import { formatVictoryRoomDate } from "@/lib/v2-victory-room-view";

function winRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    occurred_at: "2026-08-01T12:00:00.000Z",
    display_title: "Showed up",
    display_body: "You did the hard thing.",
    supporting_quote: "I got it done",
    sensitivity_caution: false,
    celebration_appropriate: true,
    commitment_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    status: "active",
    updated_at: "2026-08-01T12:05:00.000Z",
    source_type: "sms_inbound",
    user_edited_at: null,
    ...overrides,
  };
}

function installFromMock() {
  fromMock.mockImplementation((table: string) => {
    expect(table).toBe("v2_win");
    const chain: Record<string, unknown> & {
      __isCount?: boolean;
      __winKind?: string;
      __eqCalls?: Array<[string, string]>;
      __localDateNull?: boolean;
      __localDateRange?: boolean;
      __localDateEq?: boolean;
      __wantsCount?: boolean;
      __range?: { from: number; to: number };
    } = {};
    chain.__eqCalls = [];

    chain.select = vi.fn((cols: string, opts?: { count?: string; head?: boolean }) => {
      state.lastSelects.push(cols);
      chain.__isCount = Boolean(opts?.head);
      chain.__wantsCount = opts?.count === "exact";
      return chain;
    });
    chain.eq = vi.fn((col: string, val: string) => {
      state.lastEqCalls.push([col, val]);
      chain.__eqCalls?.push([col, val]);
      if (col === "win_kind") chain.__winKind = val;
      if (col === "occurred_local_date") chain.__localDateEq = true;
      return chain;
    });
    chain.order = vi.fn((col: string, opts?: { ascending?: boolean }) => {
      state.lastOrders.push({ col, ascending: opts?.ascending !== false });
      return chain;
    });
    chain.limit = vi.fn((n: number) => {
      state.lastLimit = n;
      return chain;
    });
    chain.or = vi.fn((filter: string) => {
      state.lastOr = filter;
      return chain;
    });
    chain.is = vi.fn((col: string, val: null) => {
      if (col === "occurred_local_date" && val === null) chain.__localDateNull = true;
      return chain;
    });
    chain.gte = vi.fn((col: string, val: string) => {
      state.lastGte = { col, val };
      state.boundCalls.push({ op: "gte", col, val });
      if (col === "occurred_local_date") chain.__localDateRange = true;
      return chain;
    });
    chain.lt = vi.fn((col: string, val: string) => {
      state.lastLt = { col, val };
      state.boundCalls.push({ op: "lt", col, val });
      return chain;
    });
    chain.range = vi.fn((from: number, to: number) => {
      state.lastRanges.push({ from, to });
      chain.__range = { from, to };
      return chain;
    });
    // Per-chain head + win_kind so Promise.all cannot share one count result.
    const applyRange = (result: { data: unknown[] | null; error: { message: string } | null }) => {
      if (!chain.__range || result.error || !Array.isArray(result.data)) return result;
      return { ...result, data: result.data.slice(chain.__range.from, chain.__range.to + 1) };
    };
    const finishData = (result: { data: unknown[] | null; error: { message: string } | null }) => {
      const fullLength = Array.isArray(result.data) ? result.data.length : null;
      const ranged = applyRange(result);
      if (!chain.__wantsCount || chain.__isCount) return ranged;
      const specified = chain.__localDateRange
        ? state.datedCountResult
        : chain.__localDateNull
          ? state.timedCountResult
          : null;
      if (specified?.error) return { data: null, error: specified.error, count: null };
      return { ...ranged, count: specified ? specified.count : fullLength };
    };

    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      if (chain.__isCount) {
        const kind = chain.__winKind;
        if (kind) state.countEqByKind[kind] = [...(chain.__eqCalls ?? [])];
        const result =
          kind === "goal_win"
            ? state.goalCountResult
            : kind === "proud_moment"
              ? state.proudCountResult
              : { count: null, error: { message: "count query missing win_kind" } };
        return Promise.resolve(result).then(resolve, reject);
      }
      if (chain.__localDateRange) {
        state.datedDataReads += 1;
        if (state.failDatedDataReadAfter != null && state.datedDataReads > state.failDatedDataReadAfter) {
          return Promise.resolve({ data: null, error: { message: "later page failed" }, count: null }).then(resolve, reject);
        }
        return Promise.resolve(finishData(state.datedPageResult ?? { data: [], error: null })).then(resolve, reject);
      }
      if (chain.__localDateEq) {
        return Promise.resolve(state.explicitDayResult ?? { data: [], error: null }).then(resolve, reject);
      }
      if (chain.__localDateNull) {
        return Promise.resolve(finishData(state.timedPageResult ?? state.pageResult)).then(resolve, reject);
      }
      return Promise.resolve(state.pageResult).then(resolve, reject);
    };

    return chain;
  });
}

describe("sanitizePublicWinSupportingQuote", () => {
  it("omits blank, sensitive, and non-celebratory quotes", () => {
    expect(
      sanitizePublicWinSupportingQuote({
        supportingQuote: "  ",
        sensitivityCaution: false,
        celebrationAppropriate: true,
      })
    ).toBeNull();
    expect(
      sanitizePublicWinSupportingQuote({
        supportingQuote: "ok",
        sensitivityCaution: true,
        celebrationAppropriate: true,
      })
    ).toBeNull();
    expect(
      sanitizePublicWinSupportingQuote({
        supportingQuote: "ok",
        sensitivityCaution: false,
        celebrationAppropriate: false,
      })
    ).toBeNull();
    expect(
      sanitizePublicWinSupportingQuote({
        supportingQuote: "  I did it  ",
        sensitivityCaution: false,
        celebrationAppropriate: true,
      })
    ).toBe("I did it");
  });
});

describe("mapV2WinRowToPublicDto", () => {
  it("maps approved fields, hides unedited system body, and omits sensitive quote", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        sensitivity_caution: true,
        supporting_quote: "private",
        commitment_id: null,
      }) as never
    );
    expect(dto).toEqual({
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      occurredAt: "2026-08-01T12:00:00.000Z",
      displayTitle: "Showed up",
      displayBody: "",
      supportingQuote: null,
      celebrationAppropriate: true,
      commitmentId: null,
      updatedAt: "2026-08-01T12:05:00.000Z",
      occurredOn: null,
      sourceType: "sms_inbound",
      userEditedAt: null,
      winKind: null,
    });
    expect(dto).not.toHaveProperty("model_confidence");
    expect(dto).not.toHaveProperty("idempotency_key");
    expect(dto).not.toHaveProperty("source_message_sid");
    expect(dto).not.toHaveProperty("hidden_reason");
    expect(dto).not.toHaveProperty("action_fact");
    expect(dto).not.toHaveProperty("display_body_is_archival_detail");
    expect(dto).not.toHaveProperty("displayBodyIsArchivalDetail");
    expect(PUBLIC_WIN_SELECT_COLUMNS).toContain("updated_at");
    expect(PUBLIC_WIN_SELECT_COLUMNS).toContain("source_type");
    expect(PUBLIC_WIN_SELECT_COLUMNS).toContain("user_edited_at");
    expect(PUBLIC_WIN_SELECT_COLUMNS).toContain("win_kind");
    expect(PUBLIC_WIN_SELECT_COLUMNS).toContain("display_body_is_archival_detail");
    expect(PUBLIC_WIN_SELECT_COLUMNS).not.toContain("source_message");
    expect(PUBLIC_WIN_SELECT_COLUMNS).not.toContain("hidden_reason");
    expect(PUBLIC_WIN_SELECT_COLUMNS).not.toContain("action_fact");
  });

  it("does not present a date-only local noon as a known occurrence time", () => {
    const unknownDay = mapV2WinRowToPublicDto(
      winRow({
        occurred_time_known: false,
        occurred_local_date: null,
        occurred_at: "2026-11-30T16:00:00.000Z",
      }) as never
    );
    expect(unknownDay.occurredAt).toBe("");
    expect(formatVictoryRoomDate(unknownDay.occurredAt, "America/New_York")).toBe("");

    const noon = "2026-11-27T16:00:00.000Z";
    const dated = mapV2WinRowToPublicDto(
      winRow({
        occurred_time_known: false,
        occurred_local_date: "2026-11-27",
        occurred_at: noon,
      }) as never
    );
    const label = formatVictoryRoomDate(dated.occurredAt, "America/New_York");
    expect(label).toBe("Nov 27, 2026");
    expect(label).not.toMatch(/\d:\d|AM|PM/);
  });

  it("maps exact win_kind values and fail-closes unexpected or missing values", () => {
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "goal_win" }) as never).winKind).toBe(
      "goal_win"
    );
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "proud_moment" }) as never).winKind).toBe(
      "proud_moment"
    );
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: null }) as never).winKind).toBeNull();
    expect(mapV2WinRowToPublicDto(winRow() as never).winKind).toBeNull();
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "mixed" }) as never).winKind).toBeNull();
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "trophy" }) as never).winKind).toBeNull();
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "GOAL_WIN" }) as never).winKind).toBeNull();
    expect(mapV2WinRowToPublicDto(winRow({ win_kind: "" }) as never).winKind).toBeNull();
  });

  it("includes whole-life and commitment-linked rows", () => {
    expect(mapV2WinRowToPublicDto(winRow({ commitment_id: null }) as never).commitmentId).toBeNull();
    expect(
      mapV2WinRowToPublicDto(winRow({ commitment_id: "c1" }) as never).commitmentId
    ).toBe("c1");
  });

  it("A. hides recognition-style system body and keeps sanitized quote", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Consistent Weight Lifting",
        display_body: "Tyler, you lifted weights again today, showing your commitment.",
        supporting_quote: "I lifted weights again today!",
        source_type: "sms_inbound",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayTitle).toBe("Consistent Weight Lifting");
    expect(dto.displayBody).toBe("");
    expect(dto.supportingQuote).toBe("I lifted weights again today!");
  });

  it("B. hides Sol life Win duplicate body and keeps rich inbound quote", () => {
    const quote =
      "Swimming with them. I put my phone away and was completely in the moment with them.";
    const title = "Put his phone away while swimming and gave his kids his full attention.";
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: title,
        display_body: title,
        supporting_quote: quote,
        source_type: "sms_inbound",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayTitle).toBe(title);
    expect(dto.displayBody).toBe("");
    expect(dto.supportingQuote).toBe(quote);
  });

  it("C. hides structural accountability duplicate body when quote is null", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Lift weights for 30 minutes a day.",
        display_body: "Lift weights for 30 minutes a day.",
        supporting_quote: null,
        source_type: "sms_inbound",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayTitle).toBe("Lift weights for 30 minutes a day.");
    expect(dto.displayBody).toBe("");
    expect(dto.supportingQuote).toBeNull();
  });

  it("preserves manual member-authored body even when it equals title", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Family Vacation",
        display_body: "Took the kids to the beach.",
        supporting_quote: null,
        celebration_appropriate: false,
        source_type: "manual",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayTitle).toBe("Family Vacation");
    expect(dto.displayBody).toBe("Took the kids to the beach.");
    expect(dto.supportingQuote).toBeNull();
  });

  it("preserves manual body when body equals title and celebration is quiet", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Done",
        display_body: "Done",
        supporting_quote: null,
        celebration_appropriate: false,
        source_type: "manual",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayBody).toBe("Done");
  });

  it("preserves edited system Win body via user_edited_at, not body/title difference", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Lifted weights with Brooke",
        display_body: "We actually made it to the gym together.",
        supporting_quote: null,
        source_type: "sms_inbound",
        user_edited_at: "2026-08-20T15:00:00.000Z",
      }) as never
    );
    expect(dto.displayTitle).toBe("Lifted weights with Brooke");
    expect(dto.displayBody).toBe("We actually made it to the gym together.");
    expect(dto.userEditedAt).toBe("2026-08-20T15:00:00.000Z");
  });

  it("does not infer edit ownership from celebration_appropriate or body/title mismatch", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Consistent Weight Lifting",
        display_body: "Tyler, you lifted weights again today.",
        celebration_appropriate: false,
        source_type: "sms_inbound",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayBody).toBe("");
    expect(isMemberOwnedWinPresentation({ sourceType: "sms_inbound", userEditedAt: null })).toBe(
      false
    );
  });

  it("unedited SMS shows body only when display_body_is_archival_detail is true", () => {
    const hidden = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Rocky Caught His First Fish",
        display_body: "You confirmed completing today's commitment.",
        supporting_quote: "Rocky caught his first fish!",
        source_type: "sms_inbound",
        user_edited_at: null,
        display_body_is_archival_detail: false,
        win_kind: "proud_moment",
      }) as never
    );
    expect(hidden.displayTitle).toBe("Rocky Caught His First Fish");
    expect(hidden.displayBody).toBe("");
    expect(hidden.supportingQuote).toBe("Rocky caught his first fish!");
    expect(hidden.winKind).toBe("proud_moment");
    expect(hidden).not.toHaveProperty("display_body_is_archival_detail");

    const shown = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Rocky Caught His First Fish",
        display_body: "He used a Spider-Man pole and released a bluegill.",
        supporting_quote: "Rocky caught his first fish!",
        source_type: "sms_inbound",
        user_edited_at: null,
        display_body_is_archival_detail: true,
        win_kind: "proud_moment",
      }) as never
    );
    expect(shown.displayTitle).toBe("Rocky Caught His First Fish");
    expect(shown.displayBody).toBe("He used a Spider-Man pole and released a bluegill.");
    expect(shown.supportingQuote).toBe("Rocky caught his first fish!");
    expect(shown.winKind).toBe("proud_moment");
  });

  it("manual and user-edited SMS show stored body even when archival marker is false", () => {
    const manual = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Family Vacation",
        display_body: "Took the kids to the beach.",
        source_type: "manual",
        user_edited_at: null,
        display_body_is_archival_detail: false,
      }) as never
    );
    expect(manual.displayBody).toBe("Took the kids to the beach.");

    const edited = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Lifted weights with Brooke",
        display_body: "We actually made it to the gym together.",
        source_type: "sms_inbound",
        user_edited_at: "2026-08-20T15:00:00.000Z",
        display_body_is_archival_detail: false,
      }) as never
    );
    expect(edited.displayBody).toBe("We actually made it to the gym together.");
  });

  it("historical-style unedited SMS without marker stays hidden", () => {
    const dto = mapV2WinRowToPublicDto(
      winRow({
        display_title: "Lift weights for 30 minutes a day.",
        display_body: "Lift weights for 30 minutes a day.",
        source_type: "sms_inbound",
        user_edited_at: null,
      }) as never
    );
    expect(dto.displayBody).toBe("");
  });
});

describe("publicWinCardDisplayBody owner-mode", () => {
  it("treats sms_inbound + null user_edited_at as unedited system", () => {
    expect(
      publicWinCardDisplayBody({
        displayBody: "Tyler, you lifted weights again today.",
        sourceType: "sms_inbound",
        userEditedAt: null,
      })
    ).toBe("");
    expect(
      isMemberOwnedWinPresentation({ sourceType: "sms_inbound", userEditedAt: null })
    ).toBe(false);
  });

  it("shows unedited SMS body only when archival-detail marker is exactly true", () => {
    expect(
      publicWinCardDisplayBody({
        displayBody: "He used a Spider-Man pole and released a bluegill.",
        sourceType: "sms_inbound",
        userEditedAt: null,
        displayBodyIsArchivalDetail: true,
      })
    ).toBe("He used a Spider-Man pole and released a bluegill.");
    expect(
      publicWinCardDisplayBody({
        displayBody: "He used a Spider-Man pole and released a bluegill.",
        sourceType: "sms_inbound",
        userEditedAt: null,
        displayBodyIsArchivalDetail: false,
      })
    ).toBe("");
  });

  it("treats missing or invalid archival-detail marker as false", () => {
    expect(
      publicWinCardDisplayBody({
        displayBody: "You confirmed completing today's commitment.",
        sourceType: "sms_inbound",
        userEditedAt: null,
      })
    ).toBe("");
    expect(
      publicWinCardDisplayBody({
        displayBody: "You confirmed completing today's commitment.",
        sourceType: "sms_inbound",
        userEditedAt: null,
        displayBodyIsArchivalDetail: null,
      })
    ).toBe("");
    expect(
      publicWinCardDisplayBody({
        displayBody: "You confirmed completing today's commitment.",
        sourceType: "sms_inbound",
        userEditedAt: null,
        displayBodyIsArchivalDetail: "true" as never,
      })
    ).toBe("");
  });

  it("treats source_type manual as member-authored even without user_edited_at", () => {
    expect(
      publicWinCardDisplayBody({
        displayBody: "Took the kids to the beach.",
        sourceType: "manual",
        userEditedAt: null,
      })
    ).toBe("Took the kids to the beach.");
    expect(isMemberOwnedWinPresentation({ sourceType: "manual", userEditedAt: null })).toBe(true);
    expect(
      publicWinCardDisplayBody({
        displayBody: "Took the kids to the beach.",
        sourceType: "manual",
        userEditedAt: null,
        displayBodyIsArchivalDetail: false,
      })
    ).toBe("Took the kids to the beach.");
  });

  it("treats sms_inbound + user_edited_at as member-authored", () => {
    expect(
      publicWinCardDisplayBody({
        displayBody: "We actually made it to the gym together.",
        sourceType: "sms_inbound",
        userEditedAt: "2026-08-20T15:00:00.000Z",
      })
    ).toBe("We actually made it to the gym together.");
    expect(
      isMemberOwnedWinPresentation({
        sourceType: "sms_inbound",
        userEditedAt: "2026-08-20T15:00:00.000Z",
      })
    ).toBe(true);
    expect(
      publicWinCardDisplayBody({
        displayBody: "We actually made it to the gym together.",
        sourceType: "sms_inbound",
        userEditedAt: "2026-08-20T15:00:00.000Z",
        displayBodyIsArchivalDetail: false,
      })
    ).toBe("We actually made it to the gym together.");
  });
});

describe("quotePostgrestFilterValue", () => {
  it("double-quotes values and escapes quotes and backslashes", () => {
    expect(quotePostgrestFilterValue("plain")).toBe('"plain"');
    expect(quotePostgrestFilterValue('say "hi"')).toBe('"say \\"hi\\""');
    expect(quotePostgrestFilterValue("a\\b")).toBe('"a\\\\b"');
  });
});

describe("public wins cursor helpers", () => {
  it("round-trips cursor encoding", () => {
    const raw = encodePublicWinsCursor({
      occurredAt: "2026-08-01T12:00:00.000Z",
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    });
    expect(decodePublicWinsCursor(raw)).toEqual({
      occurredAt: "2026-08-01T12:00:00.000Z",
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    });
    expect(decodePublicWinsCursor("not-valid")).toBeNull();
    expect(decodePublicWinsCursor("")).toBeNull();
    expect(decodePublicWinsCursor(undefined)).toBeNull();
  });

  it("builds older-than or filter with double-quoted ISO timestamp and UUID", () => {
    const occurredAt = "2026-08-01T12:00:00.000Z";
    const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const filter = buildPublicWinsOlderThanOrFilter({ occurredAt, id });

    expect(filter).toBe(
      `occurred_at.lt."${occurredAt}",and(occurred_at.eq."${occurredAt}",id.lt."${id}")`
    );
    expect(filter).toContain(`occurred_at.lt."${occurredAt}"`);
    expect(filter).toContain(`occurred_at.eq."${occurredAt}"`);
    expect(filter).toContain(`id.lt."${id}"`);
    // Unquoted embedding must not appear (reserved . / : in ISO).
    expect(filter).not.toContain(`occurred_at.lt.${occurredAt},`);
  });

  it("preserves milliseconds and +00:00 offset without stripping reserved characters", () => {
    const occurredAt = "2026-08-01T12:00:00.123+00:00";
    const id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const filter = buildPublicWinsOlderThanOrFilter({ occurredAt, id });
    expect(filter).toContain(`"${occurredAt}"`);
    expect(filter).toContain(".123+00:00");
    expect(filter).not.toMatch(/occurred_at\.lt\.[^"]/);
  });

  it("uses id.lt as secondary boundary for equal timestamps (tuple logic)", () => {
    const occurredAt = "2026-08-01T12:00:00.000Z";
    const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const filter = buildPublicWinsOlderThanOrFilter({ occurredAt, id });
    expect(filter).toMatch(
      /^occurred_at\.lt\."[^"]+",and\(occurred_at\.eq\."[^"]+",id\.lt\."[^"]+"\)$/
    );
    expect(filter).toContain(`and(occurred_at.eq."${occurredAt}",id.lt."${id}")`);
  });

  it("escapes quote and backslash characters in filter values", () => {
    const occurredAt = '2026-08-01T12:00:00.000Z"evil';
    const id = 'id-with\\"slash'; // characters: id-with \ " slash
    const filter = buildPublicWinsOlderThanOrFilter({ occurredAt, id });
    expect(filter).toContain(`occurred_at.lt.${quotePostgrestFilterValue(occurredAt)}`);
    expect(filter).toContain(`id.lt.${quotePostgrestFilterValue(id)}`);
    expect(quotePostgrestFilterValue(occurredAt)).toBe('"2026-08-01T12:00:00.000Z\\"evil"');
    expect(quotePostgrestFilterValue(id)).toBe('"id-with\\\\\\"slash"');
  });
});

describe("loadPublicVictoryWinsForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichMock.mockImplementation(async ({ wins }: { wins: unknown[] }) => wins);
    state.lastEqCalls = [];
    state.countEqByKind = {};
    state.lastOrders = [];
    state.lastLimit = null;
    state.lastOr = null;
    state.lastSelects = [];
    state.lastGte = null;
    state.lastLt = null;
    state.goalCountResult = { count: 2, error: null };
    state.proudCountResult = { count: 0, error: null };
    state.pageResult = {
      data: [
        winRow({
          id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
          occurred_at: "2026-08-02T12:00:00.000Z",
          commitment_id: null,
          display_title: "Whole life",
        }),
        winRow({
          id: "dddddddd-dddd-dddd-dddd-dddddddddddd",
          occurred_at: "2026-08-01T12:00:00.000Z",
          display_title: "Goal linked",
        }),
      ],
      error: null,
    };
    installFromMock();
  });

  it("requires clerk user id", async () => {
    await expect(loadPublicVictoryWinsForUser({ clerkUserId: "  " })).rejects.toThrow(
      /v2_win_public_read_requires_clerk_user_id/
    );
  });

  it("filters by clerk_user_id and active status, bounds recent to 7, parallel count", async () => {
    const result = await loadPublicVictoryWinsForUser({
      clerkUserId: "user_1",
      recentLimit: PUBLIC_WINS_RECENT_LIMIT,
    });

    expect(result.summaryCounts).toEqual({
      totalActiveWins: 2,
      totalActiveGoalWins: 2,
      totalActiveProudMoments: 0,
    });
    expect(result.recentWins).toHaveLength(2);
    expect(result.recentWins[0]?.displayTitle).toBe("Whole life");
    expect(result.recentWins[0]?.commitmentId).toBeNull();
    expect(result.recentWins[0]?.displayBody).toBe("");
    expect(result.recentWins[1]?.commitmentId).toBe("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");

    expect(state.lastSelects).toContain(PUBLIC_WIN_SELECT_COLUMNS);
    expect(state.lastSelects.join("|")).not.toMatch(
      /model_confidence|idempotency|source_message|schema_version|action_fact|why_meaningful/
    );
    expect(state.lastEqCalls).toEqual(
      expect.arrayContaining([
        ["clerk_user_id", "user_1"],
        ["status", "active"],
      ])
    );
    expect(state.lastOrders).toEqual([
      { col: "occurred_at", ascending: false },
      { col: "id", ascending: false },
    ]);
    expect(state.lastLimit).toBe(PUBLIC_WINS_RECENT_LIMIT);
    expect(fromMock).toHaveBeenCalledWith("v2_win");
  });

  it("enriches after canonical wins; media failure does not change win list", async () => {
    enrichMock.mockImplementation(async ({ wins }: { wins: Array<{ id: string }> }) =>
      wins.map((w, i) =>
        i === 0
          ? {
              ...w,
              media: {
                id: "m1",
                cardUrl: "https://signed.example/card.jpg",
                width: 100,
                height: 80,
              },
            }
          : w
      )
    );

    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(enrichMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      wins: expect.arrayContaining([
        expect.objectContaining({ id: "cccccccc-cccc-cccc-cccc-cccccccccccc" }),
        expect.objectContaining({ id: "dddddddd-dddd-dddd-dddd-dddddddddddd" }),
      ]),
    });
    expect(result.recentWins[0]?.media?.cardUrl).toBe("https://signed.example/card.jpg");
    expect(result.recentWins[0]?.displayBody).toBe("");
    expect(result.recentWins[0]?.id).toBe("cccccccc-cccc-cccc-cccc-cccccccccccc");
    expect(result.recentWins).toHaveLength(2);
    expect(result.summaryCounts).toEqual({
      totalActiveWins: 2,
      totalActiveGoalWins: 2,
      totalActiveProudMoments: 0,
    });
  });

  it("derives total from goal=2 and proud=3", async () => {
    state.goalCountResult = { count: 2, error: null };
    state.proudCountResult = { count: 3, error: null };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).toEqual({
      totalActiveWins: 5,
      totalActiveGoalWins: 2,
      totalActiveProudMoments: 3,
    });
    expect(result.recentWins).toHaveLength(2);
  });

  it("returns a real-zero summary object when both kinds are zero", async () => {
    state.goalCountResult = { count: 0, error: null };
    state.proudCountResult = { count: 0, error: null };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).not.toBeNull();
    expect(result.summaryCounts).toEqual({
      totalActiveWins: 0,
      totalActiveGoalWins: 0,
      totalActiveProudMoments: 0,
    });
  });

  it("goal-only derives total from goal wins", async () => {
    state.goalCountResult = { count: 4, error: null };
    state.proudCountResult = { count: 0, error: null };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).toEqual({
      totalActiveWins: 4,
      totalActiveGoalWins: 4,
      totalActiveProudMoments: 0,
    });
  });

  it("proud-only derives total from proud moments", async () => {
    state.goalCountResult = { count: 0, error: null };
    state.proudCountResult = { count: 7, error: null };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).toEqual({
      totalActiveWins: 7,
      totalActiveGoalWins: 0,
      totalActiveProudMoments: 7,
    });
  });

  it("goal count error yields null summary and still returns recent wins", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    state.goalCountResult = { count: null, error: { message: "goal boom" } };
    state.proudCountResult = { count: 3, error: null };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).toBeNull();
    expect(result.recentWins).toHaveLength(2);
    errSpy.mockRestore();
  });

  it("proud count error yields null summary and still returns recent wins", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    state.goalCountResult = { count: 2, error: null };
    state.proudCountResult = { count: null, error: { message: "proud boom" } };
    const result = await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });
    expect(result.summaryCounts).toBeNull();
    expect(result.recentWins).toHaveLength(2);
    errSpy.mockRestore();
  });

  it("counts only by clerk, active status, and win_kind — not relationship or source", async () => {
    state.goalCountResult = { count: 1, error: null };
    state.proudCountResult = { count: 1, error: null };
    await loadPublicVictoryWinsForUser({ clerkUserId: "user_1" });

    expect(state.countEqByKind.goal_win).toEqual([
      ["clerk_user_id", "user_1"],
      ["status", "active"],
      ["win_kind", "goal_win"],
    ]);
    expect(state.countEqByKind.proud_moment).toEqual([
      ["clerk_user_id", "user_1"],
      ["status", "active"],
      ["win_kind", "proud_moment"],
    ]);

    const countEqFlat = [
      ...(state.countEqByKind.goal_win ?? []),
      ...(state.countEqByKind.proud_moment ?? []),
    ];
    expect(countEqFlat.map(([col]) => col)).not.toContain("relationship_type");
    expect(countEqFlat.map(([col]) => col)).not.toContain("source_type");
  });
});

describe("loadPublicAllWinsForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichMock.mockImplementation(async ({ wins }: { wins: unknown[] }) => wins);
    state.lastEqCalls = [];
    state.lastOrders = [];
    state.lastLimit = null;
    state.lastOr = null;
    state.lastSelects = [];
    state.lastGte = null;
    state.lastLt = null;
    state.pageResult = {
      data: Array.from({ length: PUBLIC_WINS_PAGE_LIMIT + 1 }, (_, i) =>
        winRow({
          id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          occurred_at: `2026-07-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
        })
      ),
      error: null,
    };
    installFromMock();
  });

  it("pages with limit+1 and returns nextCursor when more exist", async () => {
    const result = await loadPublicAllWinsForUser({ clerkUserId: "user_1" });
    expect(result.wins).toHaveLength(PUBLIC_WINS_PAGE_LIMIT);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBeTruthy();
    expect(state.lastLimit).toBe(PUBLIC_WINS_PAGE_LIMIT + 1);
    expect(state.lastEqCalls).toEqual(
      expect.arrayContaining([
        ["clerk_user_id", "user_1"],
        ["status", "active"],
      ])
    );

    const cursor = decodePublicWinsCursor(result.nextCursor);
    expect(cursor?.id).toBe(result.wins[result.wins.length - 1]?.id);

    state.pageResult = { data: [winRow({ id: "older-1" })], error: null };
    const page2 = await loadPublicAllWinsForUser({
      clerkUserId: "user_1",
      cursorRaw: result.nextCursor,
    });
    expect(cursor).not.toBeNull();
    expect(state.lastOr).toBe(
      `occurred_at.lt."${cursor!.occurredAt}",and(occurred_at.eq."${cursor!.occurredAt}",id.lt."${cursor!.id}")`
    );
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });

  it("enriches page wins only; preserves pagination when enrichment adds media", async () => {
    enrichMock.mockImplementation(async ({ wins }: { wins: unknown[] }) =>
      (wins as Array<Record<string, unknown>>).map((w) => ({
        ...w,
        media: { id: "m", cardUrl: "https://signed/x", width: 1, height: 1 },
      }))
    );
    const result = await loadPublicAllWinsForUser({ clerkUserId: "user_1" });
    expect(result.wins).toHaveLength(PUBLIC_WINS_PAGE_LIMIT);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBeTruthy();
    expect(result.wins[0]?.media?.cardUrl).toBe("https://signed/x");
    expect(enrichMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      wins: expect.any(Array),
    });
    expect(enrichMock.mock.calls[0]?.[0]?.wins).toHaveLength(PUBLIC_WINS_PAGE_LIMIT);
  });

  it("malformed cursor is ignored and still clerk/active-scoped", async () => {
    state.pageResult = {
      data: [winRow({ id: "only-1" })],
      error: null,
    };
    const view = await loadPublicAllWinsForUser({
      clerkUserId: "user_1",
      cursorRaw: "not-a-valid-cursor",
    });
    expect(view.wins).toHaveLength(1);
    expect(state.lastOr).toBeNull();
    expect(state.lastEqCalls).toEqual(
      expect.arrayContaining([
        ["clerk_user_id", "user_1"],
        ["status", "active"],
      ])
    );
  });
});

const PUBLIC_READ_SRC = readFileSync(join(process.cwd(), "src/lib/v2-win-public-read.ts"), "utf8");

function resetPublicReadQueryCapture() {
  vi.clearAllMocks();
  enrichMock.mockImplementation(async ({ wins }: { wins: unknown[] }) => wins);
  state.lastEqCalls = [];
  state.lastOrders = [];
  state.lastLimit = null;
  state.lastOr = null;
  state.lastSelects = [];
  state.lastGte = null;
  state.lastLt = null;
  state.datedCountResult = null;
  state.timedCountResult = null;
  state.datedDataReads = 0;
  state.failDatedDataReadAfter = null;
  state.lastRanges = [];
  state.boundCalls = [];
  state.pageResult = { data: [], error: null };
  state.datedPageResult = null;
  state.explicitDayResult = null;
  state.timedPageResult = null;
}

describe("loadVictoryWinMonthMarkersForUser", () => {
  beforeEach(() => {
    resetPublicReadQueryCapture();
    installFromMock();
  });

  it("queries clerk_user_id + active + local month range, selects id, occurred_at, win_kind, no media, no row cap", async () => {
    const range = localMonthUtcRange("2026-09", "America/New_York")!;
    state.pageResult = {
      data: [
        { id: "a", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" },
        { id: "b", occurred_at: "2026-09-15T02:00:00.000Z", win_kind: "proud_moment" },
        { id: "c", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "goal_win" },
      ],
      error: null,
    };

    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });

    expect(fromMock).toHaveBeenCalledWith("v2_win");
    expect(state.lastSelects).toEqual([
      PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS,
      PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS,
    ]);
    expect(PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS).toBe(
      "id, occurred_at, occurred_local_date, win_kind"
    );
    expect(state.lastEqCalls).toEqual([
      ["clerk_user_id", "user_1"],
      ["status", "active"],
      ["clerk_user_id", "user_1"],
      ["status", "active"],
    ]);
    expect(state.lastGte).toEqual({ col: "occurred_at", val: range.startUtcIso });
    expect(state.lastLt).toEqual({ col: "occurred_at", val: range.endUtcIso });
    expect(state.lastLimit).toBeNull();
    expect(enrichMock).not.toHaveBeenCalled();
    expect(result.markers["2026-09-14"]).toEqual({
      count: 3,
      hasGoalWin: true,
      hasProudMoment: true,
    });
    expect(Object.keys(result.markers)).toEqual(["2026-09-14"]);
  });

  it("counts an explicit local date on that day and not on the occurred_at day", async () => {
    state.pageResult = { data: [], error: null };
    state.datedPageResult = {
      data: [
        {
          id: "dated",
          occurred_at: "2026-09-14T16:00:00.000Z",
          occurred_local_date: "2026-09-16",
          win_kind: "goal_win",
        },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-16": { count: 1, hasGoalWin: true, hasProudMoment: false },
    });
    expect(result.markers["2026-09-14"]).toBeUndefined();
  });

  it("returns no markers when the query returns no rows", async () => {
    state.pageResult = { data: [], error: null };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({});
    expect(fromMock).toHaveBeenCalled();
  });

  it("one goal_win is count 1 with hasGoalWin", async () => {
    state.pageResult = {
      data: [{ id: "g1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" }],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 1, hasGoalWin: true, hasProudMoment: false },
    });
  });

  it("one proud_moment is count 1 with hasProudMoment", async () => {
    state.pageResult = {
      data: [{ id: "p1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "proud_moment" }],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 1, hasGoalWin: false, hasProudMoment: true },
    });
  });

  it("two goal wins are count 2 with hasGoalWin only", async () => {
    state.pageResult = {
      data: [
        { id: "g1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" },
        { id: "g2", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "goal_win" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 2, hasGoalWin: true, hasProudMoment: false },
    });
  });

  it("two proud moments are count 2 with hasProudMoment only", async () => {
    state.pageResult = {
      data: [
        { id: "p1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "proud_moment" },
        { id: "p2", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "proud_moment" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 2, hasGoalWin: false, hasProudMoment: true },
    });
  });

  it("goal then proud is count 2 with both flags", async () => {
    state.pageResult = {
      data: [
        { id: "g1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" },
        { id: "p1", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "proud_moment" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 2, hasGoalWin: true, hasProudMoment: true },
    });
  });

  it("proud then goal is the same mixed result", async () => {
    state.pageResult = {
      data: [
        { id: "p1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "proud_moment" },
        { id: "g1", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "goal_win" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 2, hasGoalWin: true, hasProudMoment: true },
    });
  });

  it("unknown-only rows keep both flags false", async () => {
    state.pageResult = {
      data: [
        { id: "bad", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "not_a_kind" },
        { id: "missing", occurred_at: "2026-09-13T16:00:00.000Z" },
        { id: "nulled", occurred_at: "2026-09-12T16:00:00.000Z", win_kind: null },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers["2026-09-14"]).toEqual({
      count: 1,
      hasGoalWin: false,
      hasProudMoment: false,
    });
    expect(result.markers["2026-09-13"]).toEqual({
      count: 1,
      hasGoalWin: false,
      hasProudMoment: false,
    });
    expect(result.markers["2026-09-12"]).toEqual({
      count: 1,
      hasGoalWin: false,
      hasProudMoment: false,
    });
  });

  it("proud + unknown keeps hasProudMoment and does not infer the unknown as Proud extra kind", async () => {
    state.pageResult = {
      data: [
        { id: "p1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "proud_moment" },
        { id: "bad", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "not_a_kind" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers["2026-09-14"]).toEqual({
      count: 2,
      hasGoalWin: false,
      hasProudMoment: true,
    });
  });

  it("goal + unknown keeps hasGoalWin", async () => {
    state.pageResult = {
      data: [
        { id: "g1", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" },
        { id: "bad", occurred_at: "2026-09-14T20:00:00.000Z", win_kind: "not_a_kind" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers["2026-09-14"]).toEqual({
      count: 2,
      hasGoalWin: true,
      hasProudMoment: false,
    });
  });

  it("groups two UTC calendar dates onto one member-local day", async () => {
    state.pageResult = {
      data: [
        { id: "utc-sep-14", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" },
        { id: "utc-sep-15-still-local-14", occurred_at: "2026-09-15T02:00:00.000Z", win_kind: "proud_moment" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 2, hasGoalWin: true, hasProudMoment: true },
    });
  });

  it("skips malformed occurred_at and does not count that row", async () => {
    state.pageResult = {
      data: [
        { id: "bad-date", occurred_at: "not-a-date", win_kind: "goal_win" },
        { id: "ok", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "proud_moment" },
      ],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result.markers).toEqual({
      "2026-09-14": { count: 1, hasGoalWin: false, hasProudMoment: true },
    });
  });

  it("does not count hidden rows because the query is status=active only", async () => {
    state.pageResult = {
      data: [{ id: "only-active-returned", occurred_at: "2026-09-14T16:00:00.000Z", win_kind: "goal_win" }],
      error: null,
    };
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(state.lastEqCalls).toContainEqual(["status", "active"]);
    expect(result.markers["2026-09-14"]).toEqual({
      count: 1,
      hasGoalWin: true,
      hasProudMoment: false,
    });
  });

  it("fail-closed: invalid month does not query the database", async () => {
    const result = await loadVictoryWinMonthMarkersForUser({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      monthKey: "2026-13",
    });
    expect(result).toEqual({ markers: {} });
    expect(fromMock).not.toHaveBeenCalled();
    expect(enrichMock).not.toHaveBeenCalled();
  });

  it("requires clerk user id like the home loader", async () => {
    await expect(
      loadVictoryWinMonthMarkersForUser({
        clerkUserId: "  ",
        timeZone: "America/New_York",
        monthKey: "2026-09",
      })
    ).rejects.toThrow(/v2_win_public_read_requires_clerk_user_id/);
    expect(fromMock).not.toHaveBeenCalled();
  });
});

describe("loadPublicVictoryWinsForUserLocalDay", () => {
  beforeEach(() => {
    resetPublicReadQueryCapture();
    installFromMock();
  });

  it("scopes owner + active + local day range, maps DTO, hides unedited system body, enriches media, orders desc", async () => {
    const range = localDayUtcRange("2026-09-14", "America/New_York")!;
    state.pageResult = {
      data: [
        winRow({
          id: "newer",
          occurred_at: "2026-09-14T20:00:00.000Z",
          display_title: "Later win",
          display_body: "Tyler, you did the thing.",
          source_type: "sms_inbound",
          user_edited_at: null,
        }),
        winRow({
          id: "older",
          occurred_at: "2026-09-14T16:00:00.000Z",
          display_title: "Earlier win",
          display_body: "Member wrote this.",
          source_type: "manual",
          user_edited_at: null,
          supporting_quote: null,
          celebration_appropriate: false,
        }),
      ],
      error: null,
    };
    enrichMock.mockImplementation(async ({ wins }: { wins: unknown[] }) =>
      (wins as Array<{ id: string }>).map((w) =>
        w.id === "newer"
          ? {
              ...w,
              media: { id: "m1", cardUrl: "https://signed.example/card.jpg", width: 10, height: 8 },
            }
          : w
      )
    );

    const wins = await loadPublicVictoryWinsForUserLocalDay({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      dayKey: "2026-09-14",
    });

    expect(state.lastSelects).toEqual([PUBLIC_WIN_SELECT_COLUMNS, PUBLIC_WIN_SELECT_COLUMNS]);
    expect(state.lastEqCalls).toEqual([
      ["clerk_user_id", "user_1"],
      ["status", "active"],
      ["occurred_local_date", "2026-09-14"],
      ["clerk_user_id", "user_1"],
      ["status", "active"],
    ]);
    expect(state.lastGte).toEqual({ col: "occurred_at", val: range.startUtcIso });
    expect(state.lastLt).toEqual({ col: "occurred_at", val: range.endUtcIso });
    expect(state.lastOrders).toEqual([
      { col: "occurred_at", ascending: false },
      { col: "id", ascending: false },
      { col: "occurred_at", ascending: false },
      { col: "id", ascending: false },
    ]);
    expect(state.lastLimit).toBe(PUBLIC_WINS_PAGE_LIMIT);
    expect(enrichMock).toHaveBeenCalledTimes(1);
    expect(enrichMock).toHaveBeenCalledWith({
      clerkUserId: "user_1",
      wins: expect.any(Array),
    });
    expect(wins).toHaveLength(2);
    expect(wins[0]?.id).toBe("newer");
    expect(wins[0]?.displayBody).toBe("");
    expect(wins[0]?.media?.cardUrl).toBe("https://signed.example/card.jpg");
    expect(wins[1]?.id).toBe("older");
    expect(wins[1]?.displayBody).toBe("Member wrote this.");
    expect(wins[0]).not.toHaveProperty("action_fact");
    expect(wins[0]).not.toHaveProperty("source_message");
    expect(PUBLIC_WIN_SELECT_COLUMNS).not.toContain("action_fact");
    expect(PUBLIC_WIN_SELECT_COLUMNS).not.toContain("source_message");
  });

  it("uses an explicit local date for that day and occurred_at only when the local date is absent", async () => {
    const shared = winRow({
      id: "shared",
      occurred_at: "2026-09-14T18:00:00.000Z",
      occurred_local_date: "2026-09-14",
      display_title: "Shared",
      display_body: "Member wrote this.",
      source_type: "manual",
    });
    state.explicitDayResult = {
      data: [
        shared,
        winRow({
          id: "dated-only",
          occurred_at: "2026-09-15T03:00:00.000Z",
          occurred_local_date: "2026-09-14",
          display_title: "Stored day",
          display_body: "Member wrote the stored day.",
          source_type: "manual",
        }),
      ],
      error: null,
    };
    state.timedPageResult = {
      data: [
        shared,
        winRow({
          id: "timed-only",
          occurred_at: "2026-09-14T16:00:00.000Z",
          occurred_local_date: null,
          display_title: "Timestamp day",
          display_body: "Member wrote the timestamp day.",
          source_type: "manual",
        }),
      ],
      error: null,
    };

    const wins = await loadPublicVictoryWinsForUserLocalDay({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      dayKey: "2026-09-14",
    });

    expect(wins.map((win) => win.id)).toEqual(["dated-only", "shared", "timed-only"]);
  });

  it("fail-closed: invalid day does not query or enrich", async () => {
    const wins = await loadPublicVictoryWinsForUserLocalDay({
      clerkUserId: "user_1",
      timeZone: "America/New_York",
      dayKey: "2026-02-30",
    });
    expect(wins).toEqual([]);
    expect(fromMock).not.toHaveBeenCalled();
    expect(enrichMock).not.toHaveBeenCalled();
  });

  it("requires clerk user id", async () => {
    await expect(
      loadPublicVictoryWinsForUserLocalDay({
        clerkUserId: "",
        timeZone: "UTC",
        dayKey: "2026-09-14",
      })
    ).rejects.toThrow(/v2_win_public_read_requires_clerk_user_id/);
  });
});

describe("Victory Calendar public-read source policy", () => {
  it("does not import Sol, D2, weekly TTO, SMS persist, or media write pipelines", () => {
    expect(PUBLIC_READ_SRC).not.toContain("weekly-tto-accountability-events");
    expect(PUBLIC_READ_SRC).not.toContain("inbound-win-recognition");
    expect(PUBLIC_READ_SRC).not.toContain("inbound-sol-relationship");
    expect(PUBLIC_READ_SRC).not.toContain("inbound-mms-d2a");
    expect(PUBLIC_READ_SRC).not.toContain("inbound-mms-d2b");
    expect(PUBLIC_READ_SRC).not.toContain("inbound-mms-d2c");
    expect(PUBLIC_READ_SRC).not.toContain("historical-win-evidence-load");
    expect(PUBLIC_READ_SRC).not.toContain("v2-win-persist");
    expect(PUBLIC_READ_SRC).not.toContain("victory-media/upload");
    expect(PUBLIC_READ_SRC).toContain("loadVictoryWinMonthMarkersForUser");
    expect(PUBLIC_READ_SRC).toContain("loadPublicVictoryWinsForUserLocalDay");
    expect(PUBLIC_READ_SRC).toContain("PUBLIC_WINS_RECENT_LIMIT = 7");
    expect(PUBLIC_READ_SRC).toContain('eq("clerk_user_id"');
    expect(PUBLIC_READ_SRC).toContain('eq("status", "active")');
    expect(PUBLIC_READ_SRC).toContain('eq("occurred_local_date", args.dayKey)');
    expect(PUBLIC_READ_SRC).toContain('.is("occurred_local_date", null)');
    expect(PUBLIC_READ_SRC).toContain('gte("occurred_local_date"');
    expect(PUBLIC_READ_SRC).toContain("loadGoalWinCommitmentIdsOnLocalDay");
  });
});

const GOAL_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_GOAL_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function markerRow(id: string, day: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    occurred_at: `${day}T16:00:00.000Z`,
    occurred_local_date: day,
    win_kind: "goal_win",
    ...overrides,
  };
}

describe("loadGoalWinMonthMarkersForCommitment", () => {
  beforeEach(() => {
    resetPublicReadQueryCapture();
    installFromMock();
    state.datedCountResult = { count: 0, error: null };
    state.timedCountResult = { count: 0, error: null };
    state.datedPageResult = { data: [], error: null };
    state.timedPageResult = { data: [], error: null };
  });

  it("filters both branches by member, exact goal, active goal wins, before the page", async () => {
    state.datedCountResult = { count: 1, error: null };
    state.datedPageResult = { data: [markerRow("dated", "2026-09-16")], error: null };
    state.timedCountResult = { count: 1, error: null };
    state.timedPageResult = {
      data: [markerRow("timed", "2026-09-12", { occurred_local_date: null, occurred_at: "2026-09-12T16:00:00.000Z" })],
      error: null,
    };
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result?.markers).toEqual({
      "2026-09-16": { count: 1, hasGoalWin: true, hasProudMoment: false },
      "2026-09-12": { count: 1, hasGoalWin: true, hasProudMoment: false },
    });
    expect(state.lastEqCalls).toEqual(
      expect.arrayContaining([
        ["clerk_user_id", "user_1"],
        ["commitment_id", GOAL_ID],
        ["status", "active"],
        ["win_kind", "goal_win"],
      ])
    );
    expect(state.lastEqCalls.some((call) => call[0] === "commitment_id" && call[1] === OTHER_GOAL_ID)).toBe(false);
    expect(state.lastSelects.every((cols) => cols === PUBLIC_WIN_MONTH_MARKER_SELECT_COLUMNS)).toBe(true);
    expect(state.lastLimit).toBeNull();
    expect(state.lastRanges[0]).toEqual({ from: 0, to: GOAL_WIN_MARKER_PAGE_SIZE - 1 });
    expect(enrichMock).not.toHaveBeenCalled();
  });

  it("keeps an explicit local day when occurred_at falls on another day", async () => {
    state.datedCountResult = { count: 1, error: null };
    state.datedPageResult = {
      data: [markerRow("dated", "2026-09-16", { occurred_at: "2026-08-14T16:00:00.000Z" })],
      error: null,
    };
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result?.markers["2026-09-16"]?.count).toBe(1);
    expect(result?.markers["2026-08-14"]).toBeUndefined();
  });

  it("uses the member-local month range for undated rows, including a DST month", async () => {
    const range = localMonthUtcRange("2026-03", "America/Los_Angeles")!;
    state.timedCountResult = { count: 2, error: null };
    state.timedPageResult = {
      data: [
        markerRow("before", "2026-02-28", { occurred_local_date: null, occurred_at: "2026-03-01T07:30:00.000Z" }),
        markerRow("on-day", "2026-03-01", { occurred_local_date: null, occurred_at: "2026-03-01T08:30:00.000Z" }),
      ],
      error: null,
    };
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/Los_Angeles",
      monthKey: "2026-03",
    });
    expect(range.startUtcIso).not.toBe("2026-03-01T00:00:00.000Z");
    expect(state.boundCalls).toEqual(
      expect.arrayContaining([
        { op: "gte", col: "occurred_at", val: range.startUtcIso },
        { op: "lt", col: "occurred_at", val: range.endUtcIso },
      ])
    );
    expect(result?.markers).toEqual({
      "2026-03-01": { count: 1, hasGoalWin: true, hasProudMoment: false },
    });
  });

  it("keeps December 31 in December and does not mark January 1 there", async () => {
    state.datedCountResult = { count: 2, error: null };
    state.datedPageResult = {
      data: [markerRow("dec", "2026-12-31"), markerRow("jan", "2027-01-01")],
      error: null,
    };
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/New_York",
      monthKey: "2026-12",
    });
    expect(state.boundCalls).toEqual(
      expect.arrayContaining([{ op: "lt", col: "occurred_local_date", val: "2027-01-01" }])
    );
    expect(result?.markers).toEqual({
      "2026-12-31": { count: 1, hasGoalWin: true, hasProudMoment: false },
    });
  });

  it("combines a later page into one day marker and does not stop at 50", async () => {
    const rows = Array.from({ length: GOAL_WIN_MARKER_PAGE_SIZE + 20 }, (_, index) =>
      markerRow(
        `row-${index}`,
        index < GOAL_WIN_MARKER_PAGE_SIZE ? "2026-09-01" : "2026-09-28"
      )
    );
    state.datedCountResult = { count: rows.length, error: null };
    state.datedPageResult = { data: rows, error: null };
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result?.markers).toEqual({
      "2026-09-01": { count: GOAL_WIN_MARKER_PAGE_SIZE, hasGoalWin: true, hasProudMoment: false },
      "2026-09-28": { count: 20, hasGoalWin: true, hasProudMoment: false },
    });
    expect(state.lastRanges).toEqual(
      expect.arrayContaining([
        { from: 0, to: GOAL_WIN_MARKER_PAGE_SIZE - 1 },
        { from: GOAL_WIN_MARKER_PAGE_SIZE, to: GOAL_WIN_MARKER_PAGE_SIZE * 2 - 1 },
      ])
    );
    expect(state.lastLimit).toBeNull();
  });

  it("does not present the first page when a later page fails", async () => {
    const rows = Array.from({ length: GOAL_WIN_MARKER_PAGE_SIZE + 5 }, (_, index) => markerRow(`row-${index}`, "2026-09-04"));
    state.datedCountResult = { count: rows.length, error: null };
    state.datedPageResult = { data: rows, error: null };
    state.failDatedDataReadAfter = 1;
    await expect(
      loadGoalWinMonthMarkersForCommitment({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        monthKey: "2026-09",
      })
    ).resolves.toBeNull();
  });

  it("does not present a short page as the whole month", async () => {
    state.datedCountResult = { count: GOAL_WIN_MARKER_PAGE_SIZE + 10, error: null };
    state.datedPageResult = {
      data: Array.from({ length: GOAL_WIN_MARKER_PAGE_SIZE }, (_, index) => markerRow(`row-${index}`, "2026-09-04")),
      error: null,
    };
    await expect(
      loadGoalWinMonthMarkersForCommitment({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        monthKey: "2026-09",
      })
    ).resolves.toBeNull();
  });

  it("rejects a leaked Proud Moment instead of marking the goal calendar", async () => {
    state.datedCountResult = { count: 1, error: null };
    state.datedPageResult = { data: [markerRow("proud", "2026-09-04", { win_kind: "proud_moment" })], error: null };
    await expect(
      loadGoalWinMonthMarkersForCommitment({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        monthKey: "2026-09",
      })
    ).resolves.toBeNull();
  });

  it("returns an empty month when both branches are successfully empty", async () => {
    const result = await loadGoalWinMonthMarkersForCommitment({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/New_York",
      monthKey: "2026-09",
    });
    expect(result).toEqual({ markers: {} });
  });

  it("returns null when a branch count fails", async () => {
    state.datedCountResult = { count: null, error: { message: "count failed" } };
    await expect(
      loadGoalWinMonthMarkersForCommitment({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        monthKey: "2026-09",
      })
    ).resolves.toBeNull();
  });
});

describe("loadPublicGoalWinsForCommitmentLocalDay", () => {
  beforeEach(() => {
    resetPublicReadQueryCapture();
    installFromMock();
  });

  it("returns only this goal's active goal wins from both day branches", async () => {
    const range = localDayUtcRange("2026-09-14", "America/Chicago")!;
    state.explicitDayResult = {
      data: [
        winRow({ id: "dated", commitment_id: GOAL_ID, win_kind: "goal_win", occurred_local_date: "2026-09-14" }),
        winRow({ id: "other-goal", commitment_id: OTHER_GOAL_ID, win_kind: "goal_win", occurred_local_date: "2026-09-14" }),
        winRow({ id: "proud", commitment_id: GOAL_ID, win_kind: "proud_moment", occurred_local_date: "2026-09-14" }),
      ],
      error: null,
    };
    state.timedPageResult = {
      data: [
        winRow({
          id: "timed",
          commitment_id: GOAL_ID,
          win_kind: "goal_win",
          occurred_local_date: null,
          occurred_at: "2026-09-14T18:00:00.000Z",
        }),
      ],
      error: null,
    };
    const wins = await loadPublicGoalWinsForCommitmentLocalDay({
      clerkUserId: "user_1",
      commitmentId: GOAL_ID,
      timeZone: "America/Chicago",
      dayKey: "2026-09-14",
    });
    expect(wins?.map((win) => win.id).sort()).toEqual(["dated", "timed"]);
    expect(state.lastEqCalls).toEqual(
      expect.arrayContaining([
        ["clerk_user_id", "user_1"],
        ["commitment_id", GOAL_ID],
        ["status", "active"],
        ["win_kind", "goal_win"],
        ["occurred_local_date", "2026-09-14"],
      ])
    );
    expect(state.lastGte).toEqual({ col: "occurred_at", val: range.startUtcIso });
    expect(state.lastLimit).toBe(PUBLIC_WINS_PAGE_LIMIT);
  });

  it("returns null when either day branch fails", async () => {
    state.explicitDayResult = { data: [], error: { message: "dated failed" } };
    state.timedPageResult = { data: [winRow({ id: "timed", commitment_id: GOAL_ID, win_kind: "goal_win" })], error: null };
    await expect(
      loadPublicGoalWinsForCommitmentLocalDay({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        dayKey: "2026-09-14",
      })
    ).resolves.toBeNull();
  });

  it("returns an empty day when both branches succeed with no rows", async () => {
    state.explicitDayResult = { data: [], error: null };
    state.timedPageResult = { data: [], error: null };
    await expect(
      loadPublicGoalWinsForCommitmentLocalDay({
        clerkUserId: "user_1",
        commitmentId: GOAL_ID,
        timeZone: "America/New_York",
        dayKey: "2026-09-14",
      })
    ).resolves.toEqual([]);
  });
});

describe("loadRetainedGoalWinPresenceForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.lastEqCalls = [];
    state.lastSelects = [];
    state.lastLimit = null;
    state.pageResult = { data: [], error: null };
    installFromMock();
  });

  it("requires clerk user id", async () => {
    await expect(loadRetainedGoalWinPresenceForUser("  ")).rejects.toThrow(
      /v2_win_public_read_requires_clerk_user_id/
    );
  });

  it("distinguishes zero, one, and multiple retained Goal Wins with a two-row bound", async () => {
    await expect(loadRetainedGoalWinPresenceForUser("user_1")).resolves.toBe("none");
    expect(state.lastSelects).toEqual(["id"]);
    expect(state.lastLimit).toBe(2);
    expect(state.lastEqCalls).toEqual([
      ["clerk_user_id", "user_1"],
      ["win_kind", "goal_win"],
    ]);
    expect(state.lastEqCalls).not.toContainEqual(["status", "active"]);
    expect(state.lastEqCalls).not.toContainEqual(["win_kind", "proud_moment"]);

    state.pageResult = { data: [{ id: "win-1", status: "hidden" }], error: null };
    await expect(loadRetainedGoalWinPresenceForUser("user_1")).resolves.toBe("one");

    state.pageResult = {
      data: [
        { id: "win-1", status: "hidden" },
        { id: "win-2", status: "active" },
      ],
      error: null,
    };
    await expect(loadRetainedGoalWinPresenceForUser("user_1")).resolves.toBe("multiple");
  });

  it("returns null when historical evidence is unavailable", async () => {
    state.pageResult = { data: [], error: { message: "read failed" } };
    await expect(loadRetainedGoalWinPresenceForUser("user_1")).resolves.toBeNull();
  });
});
