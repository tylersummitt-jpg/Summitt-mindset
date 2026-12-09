import { describe, expect, it } from "vitest";

import {
  filmInstrumentLines,
  INSTRUMENT_READ_GROUPS,
  instrumentCapacityWarning,
  invoicePaidEventTypes,
  lateFailureEventTypes,
  paymentInstrumentLines,
  preferenceInstrumentLines,
  type InstrumentRead,
} from "@/lib/retention-instrument";

const NOW = Date.parse("2027-02-01T00:00:00.000Z");

function read(events: InstrumentRead["events"]): InstrumentRead {
  return {
    status: "ready",
    note: "ready",
    events,
    filmTitles: { film_a: "The Summit" },
  };
}

describe("retention instrument report", () => {
  it("keeps a playback position separate from watched-every-second and from the capped visit count", () => {
    const lines = filmInstrumentLines(
      read([
        {
          clerkUserId: "member",
          atMs: Date.parse("2026-12-20T00:00:00.000Z"),
          eventType: "film_room_progress",
          payload: { filmId: "film_a", milestone: "reached_75" },
        },
        {
          clerkUserId: "member",
          atMs: Date.parse("2026-12-20T00:00:00.000Z"),
          eventType: "film_room_progress",
          payload: { filmId: "film_a", milestone: "ended" },
        },
      ]),
      [{ clerkUserId: "member", atMs: Date.parse("2026-12-20T00:00:00.000Z"), filmId: "film_a" }],
      [
        {
          clerkUserId: "member",
          startMs: Date.parse("2026-12-01T00:00:00.000Z"),
          endMs: null,
          endKnown: true,
          open: true,
          reason: null,
        },
      ],
      NOW
    ).join("\n");
    expect(lines).toContain("The Summit (film_a)");
    expect(lines).toContain("not proof that every preceding second was watched");
    expect(lines).toContain("Still subscribed 30 days after the first recorded completion: 1 of 1");
  });

  it("associates recovery with the same invoice and does not call an ordinary renewal a recovery", () => {
    const lines = paymentInstrumentLines(
      read([
        {
          clerkUserId: "member",
          atMs: Date.parse("2026-12-10T00:00:00.000Z"),
          eventType: "payment_failed",
          payload: { invoice_id: "in_failed" },
        },
        {
          clerkUserId: "member",
          atMs: Date.parse("2026-12-12T00:00:00.000Z"),
          eventType: "payment_recovered",
          payload: { invoice_id: "in_failed" },
        },
        {
          clerkUserId: "other",
          atMs: Date.parse("2026-12-11T00:00:00.000Z"),
          eventType: "payment_failed",
          payload: { invoice_id: "in_open" },
        },
        {
          clerkUserId: "annual",
          atMs: Date.parse("2026-12-15T00:00:00.000Z"),
          eventType: "annual_renewal",
          payload: { invoice_id: "in_year" },
        },
      ]),
      [
        {
          clerkUserId: "member",
          startMs: Date.parse("2026-01-01T00:00:00.000Z"),
          endMs: null,
          endKnown: true,
          open: true,
          reason: null,
        },
        {
          clerkUserId: "other",
          startMs: Date.parse("2026-01-01T00:00:00.000Z"),
          endMs: Date.parse("2026-12-20T00:00:00.000Z"),
          endKnown: true,
          open: false,
          reason: "payment_failed",
        },
      ]
    ).join("\n");
    expect(lines).toContain("Recovered on the same invoice 1");
    expect(lines).toContain("Unrecovered where the membership ended for payment failure 1");
    expect(lines).toContain("Annual renewal payments 1");
    expect(lines).toContain("A monthly renewal with no failure is neither");
  });

  it("counts a failed annual renewal that later pays as both recovery and renewal", () => {
    expect(INSTRUMENT_READ_GROUPS.reduce((sum, group) => sum + group.pages, 0)).toBe(8);
    expect(instrumentCapacityWarning(2, 749)).toBeNull();
    expect(instrumentCapacityWarning(2, 750)).toContain("750");
    expect(instrumentCapacityWarning(1, 374)).toBeNull();
    expect(instrumentCapacityWarning(1, 375)).toContain("375");
    expect(
      invoicePaidEventTypes({ priorFailure: true, billingReason: "subscription_cycle", interval: "year" })
    ).toEqual(["payment_recovered", "annual_renewal"]);
    expect(
      invoicePaidEventTypes({ priorFailure: false, billingReason: "subscription_cycle", interval: "month" })
    ).toEqual([]);
    expect(
      invoicePaidEventTypes({ priorFailure: false, billingReason: "subscription_cycle", interval: "year" })
    ).toEqual(["annual_renewal"]);
    expect(lateFailureEventTypes({ settled: true, annualCycle: true })).toEqual([
      "payment_recovered",
      "annual_renewal",
      "payment_failed",
    ]);
    expect(lateFailureEventTypes({ settled: false, annualCycle: false })).toEqual(["payment_failed"]);
  });

  it("does not treat a missing instrument read as zero preference changes", () => {
    const lines = preferenceInstrumentLines(null, [], [], NOW).join("\n");
    expect(lines).toContain("not in this calculation");
    expect(lines).toContain("That is not zero");
  });
});
