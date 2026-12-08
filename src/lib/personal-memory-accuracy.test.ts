import { describe, expect, it } from "vitest";
import { relationshipMemoryReceiptFromCounts } from "@/lib/coach-relationship-memory";
import {
  boundaryForgetsNewCapture,
  boundaryRequestIsMaterial,
  parseMemoryBoundaryRequest,
} from "@/lib/lifetime-memory";

describe("personal memory accuracy helpers", () => {
  it("does not treat a discuss-only subject as a reason to drop a new fact", () => {
    const request = parseMemoryBoundaryRequest({
      action: "do_not_discuss",
      source_ids: [],
      withhold_historical_retrieval: false,
      subject_changes: {
        add: [{ text: "the divorce", restriction: "do_not_discuss" }],
        lift: [],
        set_restriction: [],
      },
      lift_withhold: false,
    });
    expect(boundaryRequestIsMaterial(request)).toBe(true);
    expect(boundaryForgetsNewCapture(request)).toBe(false);
  });

  it("drops new capture for a do-not-remember subject and not for a mention", () => {
    const remember = parseMemoryBoundaryRequest({
      action: "do_not_discuss",
      source_ids: [],
      withhold_historical_retrieval: false,
      subject_changes: {
        add: [{ text: "the divorce", restriction: "do_not_remember" }],
        lift: [],
        set_restriction: [],
      },
    });
    expect(boundaryForgetsNewCapture(remember)).toBe(true);
    const mention = parseMemoryBoundaryRequest({
      action: "do_not_discuss",
      source_ids: [],
      withhold_historical_retrieval: false,
    });
    expect(boundaryRequestIsMaterial(mention)).toBe(false);
    expect(relationshipMemoryReceiptFromCounts({ addCount: 0, updateCount: 0, deleteCount: 0 })).toBe(
      "none"
    );
  });

  it("rejects a malformed subject change instead of storing it", () => {
    expect(
      parseMemoryBoundaryRequest({
        action: "do_not_discuss",
        source_ids: [],
        withhold_historical_retrieval: false,
        subject_changes: { add: [{ text: "the divorce" }] },
      })
    ).toBeNull();
  });
});
