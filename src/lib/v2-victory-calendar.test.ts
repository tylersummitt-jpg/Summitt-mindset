import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  VICTORY_CALENDAR_PATH,
  VICTORY_CALENDAR_SLOT_COUNT,
  VICTORY_CALENDAR_WEEKDAY_COUNT,
  buildScopedVictoryCalendarHref,
  buildVictoryCalendarGrid,
  buildLocatedVictoryCalendarHref,
  buildVictoryCalendarHref,
  formatGoalsDayHeading,
  formatVictoryCalendarDayHeading,
  formatVictoryCalendarLongDate,
  formatVictoryCalendarMonthLabel,
  nextVictoryCalendarMonth,
  parseVictoryCalendarMonthKey,
  previousVictoryCalendarMonth,
  resolveGoalsDay,
  resolveVictoryCalendarPageState,
  resolveVisibleVictoryCalendarMonth,
  victoryCalendarDayAccessibleName,
  type VictoryCalendarSlot,
} from "@/lib/v2-victory-calendar";

const SRC = readFileSync(join(process.cwd(), "src/lib/v2-victory-calendar.ts"), "utf8");

function dayKeys(slots: VictoryCalendarSlot[]): string[] {
  return slots.filter((s): s is Extract<VictoryCalendarSlot, { kind: "day" }> => s.kind === "day")
    .map((s) => s.dateKey);
}

function leadingBlankCount(slots: VictoryCalendarSlot[]): number {
  let n = 0;
  for (const s of slots) {
    if (s.kind !== "blank") break;
    n += 1;
  }
  return n;
}

function trailingBlankCount(slots: VictoryCalendarSlot[]): number {
  let n = 0;
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i]?.kind !== "blank") break;
    n += 1;
  }
  return n;
}

describe("v2-victory-calendar import safety", () => {
  it("is pure and does not import Sol, D2, SMS persist, media writes, or weekly TTO", () => {
    expect(SRC).not.toContain("server-only");
    expect(SRC).not.toContain("supabase");
    expect(SRC).not.toContain("weekly-tto-accountability-events");
    expect(SRC).not.toContain("inbound-win-recognition");
    expect(SRC).not.toContain("inbound-sol-relationship");
    expect(SRC).not.toContain("inbound-mms-d2a");
    expect(SRC).not.toContain("inbound-mms-d2b");
    expect(SRC).not.toContain("inbound-mms-d2c");
    expect(SRC).not.toContain("historical-win-evidence-load");
    expect(SRC).not.toContain("v2-win-persist");
    expect(SRC).not.toContain("v2-win-public-read");
    expect(SRC).not.toContain("victory-media/");
    expect(SRC).not.toContain("@clerk");
  });
});

describe("parseVictoryCalendarMonthKey", () => {
  it("accepts canonical YYYY-MM and rejects malformed months", () => {
    expect(parseVictoryCalendarMonthKey("2026-09")).toBe("2026-09");
    expect(parseVictoryCalendarMonthKey(" 2026-09 ")).toBe("2026-09");
    expect(parseVictoryCalendarMonthKey("2026-9")).toBeNull();
    expect(parseVictoryCalendarMonthKey("2026-13")).toBeNull();
    expect(parseVictoryCalendarMonthKey("2026-00")).toBeNull();
    expect(parseVictoryCalendarMonthKey("September 2026")).toBeNull();
    expect(parseVictoryCalendarMonthKey("2026-09-01")).toBeNull();
    expect(parseVictoryCalendarMonthKey(null)).toBeNull();
  });
});

describe("resolveVisibleVictoryCalendarMonth", () => {
  const current = "2026-09";

  it("uses current month when requested is missing or malformed", () => {
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: undefined, currentMonthKey: current })).toBe(
      "2026-09"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "", currentMonthKey: current })).toBe(
      "2026-09"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2026-13", currentMonthKey: current })).toBe(
      "2026-09"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2026-9", currentMonthKey: current })).toBe(
      "2026-09"
    );
  });

  it("clamps future months to current and keeps historical months", () => {
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2026-10", currentMonthKey: current })).toBe(
      "2026-09"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2099-01", currentMonthKey: current })).toBe(
      "2026-09"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2026-08", currentMonthKey: current })).toBe(
      "2026-08"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2025-12", currentMonthKey: current })).toBe(
      "2025-12"
    );
    expect(resolveVisibleVictoryCalendarMonth({ requestedMonth: "2026-09", currentMonthKey: current })).toBe(
      "2026-09"
    );
  });
});

describe("previous/next Victory Calendar month", () => {
  it("rolls January ↔ December across years", () => {
    expect(previousVictoryCalendarMonth("2026-01")).toBe("2025-12");
    expect(nextVictoryCalendarMonth("2025-12")).toBe("2026-01");
    expect(previousVictoryCalendarMonth("2026-09")).toBe("2026-08");
    expect(nextVictoryCalendarMonth("2026-09")).toBe("2026-10");
  });

  it("returns null for invalid month keys", () => {
    expect(previousVictoryCalendarMonth("nope")).toBeNull();
    expect(nextVictoryCalendarMonth("2026-13")).toBeNull();
  });
});

describe("formatVictoryCalendarMonthLabel", () => {
  it("formats September 2026 from numeric pieces, not Date(YYYY-MM)", () => {
    expect(formatVictoryCalendarMonthLabel("2026-09")).toBe("September 2026");
    expect(formatVictoryCalendarMonthLabel("2026-01")).toBe("January 2026");
    expect(formatVictoryCalendarMonthLabel("2026-13")).toBeNull();
    expect(SRC).not.toMatch(/new Date\(\s*["'`]/);
  });
});

describe("buildVictoryCalendarGrid", () => {
  it("September 2026: Tuesday start, 30 days, exactly 42 slots, canonical keys", () => {
    const slots = buildVictoryCalendarGrid("2026-09");
    expect(slots).not.toBeNull();
    expect(VICTORY_CALENDAR_SLOT_COUNT).toBe(6 * VICTORY_CALENDAR_WEEKDAY_COUNT);
    expect(slots).toHaveLength(VICTORY_CALENDAR_SLOT_COUNT);
    expect(leadingBlankCount(slots!)).toBe(2);
    expect(trailingBlankCount(slots!)).toBe(10);
    const days = slots!.filter((s) => s.kind === "day");
    expect(days).toHaveLength(30);
    expect(days[0]).toEqual({ kind: "day", dateKey: "2026-09-01", dayOfMonth: 1 });
    expect(days[13]).toEqual({ kind: "day", dateKey: "2026-09-14", dayOfMonth: 14 });
    expect(days[29]).toEqual({ kind: "day", dateKey: "2026-09-30", dayOfMonth: 30 });
    expect(dayKeys(slots!)).toEqual(
      Array.from({ length: 30 }, (_, i) => `2026-09-${String(i + 1).padStart(2, "0")}`)
    );
    expect(slots![0]).toEqual({ kind: "blank" });
    expect(slots![1]).toEqual({ kind: "blank" });
    expect(slots![2]?.kind).toBe("day");
    expect(slots!.every((s) => s.kind === "blank" || /^\d{4}-\d{2}-\d{2}$/.test(s.dateKey))).toBe(
      true
    );
  });

  it("February leap vs common year, 30-day and 31-day months, Sunday-first offsets", () => {
    const leap = buildVictoryCalendarGrid("2024-02");
    expect(leap).toHaveLength(42);
    expect(leadingBlankCount(leap!)).toBe(4);
    expect(leap!.filter((s) => s.kind === "day")).toHaveLength(29);
    expect(trailingBlankCount(leap!)).toBe(9);
    expect(dayKeys(leap!).at(-1)).toBe("2024-02-29");

    const commonFeb = buildVictoryCalendarGrid("2025-02");
    expect(leadingBlankCount(commonFeb!)).toBe(6);
    expect(commonFeb!.filter((s) => s.kind === "day")).toHaveLength(28);
    expect(trailingBlankCount(commonFeb!)).toBe(8);

    const sundayStart = buildVictoryCalendarGrid("2026-02");
    expect(leadingBlankCount(sundayStart!)).toBe(0);
    expect(sundayStart!.filter((s) => s.kind === "day")).toHaveLength(28);
    expect(trailingBlankCount(sundayStart!)).toBe(14);
    expect(sundayStart![0]).toEqual({ kind: "day", dateKey: "2026-02-01", dayOfMonth: 1 });

    const apr = buildVictoryCalendarGrid("2026-04");
    expect(apr!.filter((s) => s.kind === "day")).toHaveLength(30);
    expect(leadingBlankCount(apr!)).toBe(3);

    const jan = buildVictoryCalendarGrid("2026-01");
    expect(jan!.filter((s) => s.kind === "day")).toHaveLength(31);
    expect(leadingBlankCount(jan!)).toBe(4);
  });

  it("does not emit adjacent-month date keys in blank cells", () => {
    const slots = buildVictoryCalendarGrid("2026-09")!;
    for (const s of slots) {
      if (s.kind === "blank") {
        expect(s).toEqual({ kind: "blank" });
        expect(s).not.toHaveProperty("dateKey");
      } else {
        expect(s.dateKey.startsWith("2026-09-")).toBe(true);
      }
    }
  });

  it("returns null for invalid month keys", () => {
    expect(buildVictoryCalendarGrid("2026-13")).toBeNull();
    expect(buildVictoryCalendarGrid("")).toBeNull();
  });
});

function resolvedFromHref(href: string, todayKey: string) {
  const url = new URL(href, "https://summitt.test");
  return resolveVictoryCalendarPageState({
    requestedMonth: url.searchParams.get("month"),
    requestedDay: url.searchParams.get("day"),
    requestedGoalsDay: url.searchParams.get("goalsDay"),
    todayKey,
  });
}

describe("resolveVictoryCalendarPageState", () => {
  const todayKey = "2026-09-01";

  it("selects today for both sections when no date parameters are present", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: undefined,
        requestedDay: undefined,
        todayKey,
      })
    ).toEqual({ monthKey: "2026-09", selectedDay: "2026-09-01" });
  });

  it("keeps a historical month and the selected day in that month", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-08",
        requestedDay: "2026-08-12",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-08-12" });
  });

  it("keeps a selected day that is outside the browsed month", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-08",
        requestedDay: "2026-09-01",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-09-01" });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-09",
        requestedDay: "2026-08-12",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-09", selectedDay: "2026-08-12" });
  });

  it("derives the browsed month from a historical day when month is missing", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: undefined,
        requestedDay: "2026-08-20",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-08-20" });
  });

  it("uses a legacy goalsDay bookmark and lets a valid day win a conflict", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: undefined,
        requestedDay: undefined,
        requestedGoalsDay: "2026-08-20",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-08-20" });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-08",
        requestedDay: "2026-08-12",
        requestedGoalsDay: "2026-08-01",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-08-12" });
  });

  it("uses the legacy fallback when day is invalid or future, then today", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-07",
        requestedDay: "not-a-day",
        requestedGoalsDay: "2026-08-02",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-07", selectedDay: "2026-08-02" });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: undefined,
        requestedDay: "2099-01-15",
        requestedGoalsDay: "2026-08-12",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-08", selectedDay: "2026-08-12" });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2099-01",
        requestedDay: "2099-01-15",
        requestedGoalsDay: "2099-01-01",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-09", selectedDay: todayKey });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2026-13",
        requestedDay: "2026-02-30",
        todayKey,
      })
    ).toEqual({ monthKey: "2026-09", selectedDay: todayKey });
  });

  it("crosses a year boundary without moving the selected day", () => {
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: "2025-12",
        requestedDay: "2026-01-15",
        todayKey: "2026-01-15",
      })
    ).toEqual({ monthKey: "2025-12", selectedDay: "2026-01-15" });
    expect(
      resolveVictoryCalendarPageState({
        requestedMonth: undefined,
        requestedDay: "2025-12-31",
        todayKey: "2026-01-15",
      })
    ).toEqual({ monthKey: "2025-12", selectedDay: "2025-12-31" });
  });
});

describe("buildVictoryCalendarHref", () => {
  const todayKey = "2026-12-15";

  it("uses the bare path for today in the current month and never writes goalsDay", () => {
    const href = buildVictoryCalendarHref({
      monthKey: "2026-12",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: todayKey,
    });
    expect(href).toBe(VICTORY_CALENDAR_PATH);
    expect(href).not.toContain("goalsDay");
    expect(resolvedFromHref(href, todayKey)).toEqual({
      monthKey: "2026-12",
      selectedDay: todayKey,
    });
  });

  it("selecting a historical day synchronizes both sections, including a different month", () => {
    const sameMonth = buildVictoryCalendarHref({
      monthKey: "2026-12",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: "2026-12-14",
    });
    expect(sameMonth).toBe("/dashboard/victory-room?month=2026-12&day=2026-12-14");
    expect(resolvedFromHref(sameMonth, todayKey)).toEqual({
      monthKey: "2026-12",
      selectedDay: "2026-12-14",
    });

    const otherMonth = buildVictoryCalendarHref({
      monthKey: "2026-10",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: "2026-10-01",
    });
    expect(resolvedFromHref(otherMonth, todayKey)).toEqual({
      monthKey: "2026-10",
      selectedDay: "2026-10-01",
    });
  });

  it("browsing a month preserves the selected day, including today", () => {
    const historical = buildVictoryCalendarHref({
      monthKey: "2026-10",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: "2026-12-14",
    });
    expect(historical).toBe("/dashboard/victory-room?month=2026-10&day=2026-12-14");
    expect(resolvedFromHref(historical, todayKey)).toEqual({
      monthKey: "2026-10",
      selectedDay: "2026-12-14",
    });

    const todayElsewhere = buildVictoryCalendarHref({
      monthKey: "2026-10",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: todayKey,
    });
    expect(todayElsewhere).toBe(`/dashboard/victory-room?month=2026-10&day=${todayKey}`);
    expect(resolvedFromHref(todayElsewhere, todayKey)).toEqual({
      monthKey: "2026-10",
      selectedDay: todayKey,
    });
  });

  it("returns to today from Back to This Month without dropping a historical day", () => {
    const back = buildVictoryCalendarHref({
      monthKey: "2026-12",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: "2026-10-01",
    });
    expect(resolvedFromHref(back, todayKey)).toEqual({
      monthKey: "2026-12",
      selectedDay: "2026-10-01",
    });
    const cleared = buildVictoryCalendarHref({
      monthKey: "2026-12",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: todayKey,
    });
    expect(cleared).toBe(VICTORY_CALENDAR_PATH);
    expect(resolvedFromHref(cleared, todayKey)?.selectedDay).toBe(todayKey);
  });

  it("rejects a future day and a future month instead of navigating there", () => {
    const href = buildVictoryCalendarHref({
      monthKey: "2027-01",
      currentMonthKey: "2026-12",
      todayKey,
      dayKey: "2027-01-04",
    });
    expect(href).toBe(VICTORY_CALENDAR_PATH);
    expect(resolvedFromHref(href, todayKey)?.selectedDay).toBe(todayKey);
  });
});

describe("Victory Calendar day labels", () => {
  it("formats long date, selected heading, and accessible names", () => {
    expect(formatVictoryCalendarLongDate("2026-09-14")).toBe("September 14, 2026");
    expect(formatVictoryCalendarDayHeading("2026-09-14")).toBe("September 14");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-14",
        winCount: 1,
        isToday: false,
      })
    ).toBe("September 14, 2026, 1 Victory");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-14",
        winCount: 1,
        isToday: false,
        hasGoalWin: false,
        hasProudMoment: false,
      })
    ).toBe("September 14, 2026, 1 Victory");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-21",
        winCount: 1,
        isToday: false,
        hasGoalWin: true,
      })
    ).toBe("September 21, 2026, 1 Goal Win");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-21",
        winCount: 1,
        isToday: false,
        hasProudMoment: true,
      })
    ).toBe("September 21, 2026, 1 Proud Moment");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-14",
        winCount: 2,
        isToday: false,
      })
    ).toBe("September 14, 2026, 2 Victories");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-21",
        winCount: 3,
        isToday: false,
        hasGoalWin: true,
        hasProudMoment: true,
      })
    ).toBe("September 21, 2026, 3 Victories");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-15",
        winCount: 0,
        isToday: false,
      })
    ).toBe("September 15, 2026, no Victories");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-01",
        winCount: 0,
        isToday: true,
      })
    ).toBe("Today, September 1, 2026, no Victories");
    expect(
      victoryCalendarDayAccessibleName({
        dateKey: "2026-09-01",
        winCount: 1,
        isToday: true,
        hasGoalWin: true,
      })
    ).toBe("Today, September 1, 2026, 1 Goal Win");
  });
});

describe("My Goals day selection", () => {
  it("formats the shared selected day and does not keep a second date authority", () => {
    expect(resolveGoalsDay({ requestedDay: "2026-12-12", todayKey: "2026-12-14" })).toBe("2026-12-12");
    expect(resolveGoalsDay({ requestedDay: "2026-12-15", todayKey: "2026-12-14" })).toBe("2026-12-14");
    expect(resolveGoalsDay({ requestedDay: "0000-01-01", todayKey: "2026-12-14" })).toBe("2026-12-14");
    expect(resolveGoalsDay({ requestedDay: "2026-02-30", todayKey: "2026-12-14" })).toBe("2026-12-14");
    expect(formatGoalsDayHeading("2026-12-14", "2026-12-14")).toBe("Today, Monday, December 14");
    expect(formatGoalsDayHeading("2026-12-12", "2026-12-14")).toBe("Saturday, December 12");
    const href = buildVictoryCalendarHref({
      monthKey: "2026-09",
      currentMonthKey: "2026-12",
      todayKey: "2026-12-14",
      dayKey: "2026-12-12",
    });
    expect(href).toBe("/dashboard/victory-room?month=2026-09&day=2026-12-12");
    expect(href).not.toContain("goalsDay");
    expect(resolvedFromHref(href, "2026-12-14")).toEqual({
      monthKey: "2026-09",
      selectedDay: "2026-12-12",
    });
  });

  it("builds a goal calendar href without replacing the originating Victory Room day", () => {
    const navigation = {
      path: "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001",
      monthParam: "winsMonth",
      dayParam: "winsDay",
      preserve: { month: "2026-07", day: "2026-07-04" },
    };
    expect(
      buildScopedVictoryCalendarHref({
        navigation,
        monthKey: "2026-12",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-14",
        dayKey: "2026-12-14",
      })
    ).toBe("/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001?month=2026-07&day=2026-07-04");
    expect(
      buildScopedVictoryCalendarHref({
        navigation,
        monthKey: "2026-03",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-14",
        dayKey: "2026-03-01",
      })
    ).toBe(
      "/dashboard/victory-room/goals/00000000-0000-4000-8000-000000000001?month=2026-07&day=2026-07-04&winsMonth=2026-03&winsDay=2026-03-01"
    );
    expect(
      buildScopedVictoryCalendarHref({
        navigation: { ...navigation, path: "https://example.test" },
        monthKey: "2026-03",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-14",
        dayKey: "2026-03-01",
      })
    ).toBeNull();
    expect(
      buildScopedVictoryCalendarHref({
        navigation: { ...navigation, monthParam: "month" },
        monthKey: "2026-03",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-14",
        dayKey: "2026-03-01",
      })
    ).toBeNull();
    expect(buildVictoryCalendarHref({
      monthKey: "2026-09",
      currentMonthKey: "2026-12",
      todayKey: "2026-12-14",
      dayKey: "2026-12-12",
    })).toBe("/dashboard/victory-room?month=2026-09&day=2026-12-12");
  });
});

describe("buildLocatedVictoryCalendarHref", () => {
  it("keeps Manage My Goals on its own day and month and blocks a future day", () => {
    expect(
      buildLocatedVictoryCalendarHref({
        path: "/dashboard/victory-room/goals",
        monthKey: "2026-12",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-16",
        dayKey: "2026-12-12",
      }),
    ).toBe("/dashboard/victory-room/goals?month=2026-12&day=2026-12-12");
    expect(
      buildLocatedVictoryCalendarHref({
        path: "/dashboard/victory-room/goals",
        monthKey: "2026-12",
        currentMonthKey: "2026-12",
        todayKey: "2026-12-16",
        dayKey: "2026-12-20",
      }),
    ).toBe("/dashboard/victory-room/goals");
  });
});
