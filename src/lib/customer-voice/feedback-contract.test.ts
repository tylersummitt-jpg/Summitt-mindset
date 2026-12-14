import { describe, expect, it } from "vitest";
import {
  parsePrivateFeedbackSubmission,
  parseStorySubmission,
  parseWithdrawalScope,
} from "./feedback-contract";

const askPat = {
  source: "app",
  moment: "ask_pat_helpfulness",
  type: "friction",
  dayNumber: null,
  rating: 1,
  message: null,
  sharePermission: false,
};

describe("private feedback contract", () => {
  it("accepts a legacy Ask Pat request that has no idempotency key", () => {
    const parsed = parsePrivateFeedbackSubmission(askPat);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.idempotencyKey).toBeNull();
    expect(parsed.value.legacyAskPat).toBe(true);
    expect(parsed.value.dayNumber).toBeNull();
  });

  it("keeps two different Ask Pat answers as two submissions", () => {
    const helpful = parsePrivateFeedbackSubmission(askPat);
    const unhelpful = parsePrivateFeedbackSubmission({ ...askPat, rating: 0 });
    expect(helpful.ok && unhelpful.ok).toBe(true);
    if (!helpful.ok || !unhelpful.ok) return;
    expect(helpful.value.rating).toBe(1);
    expect(unhelpful.value.rating).toBe(0);
  });

  it("rejects a testimonial seed and a share flag", () => {
    expect(
      parsePrivateFeedbackSubmission({ ...askPat, type: "testimonial_seed", message: "A story" }).ok
    ).toBe(false);
    expect(parsePrivateFeedbackSubmission({ ...askPat, sharePermission: true }).ok).toBe(false);
  });

  it("requires an idempotency key for a new collection moment", () => {
    const missing = parsePrivateFeedbackSubmission({
      source: "app",
      moment: "voluntary_private_feedback",
      type: "friction",
      message: "Clearer goals",
    });
    expect(missing.ok).toBe(false);
    const parsed = parsePrivateFeedbackSubmission({
      source: "app",
      moment: "voluntary_private_feedback",
      type: "friction",
      message: "Clearer goals",
      idempotencyKey: "voice-key-1",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.dayNumber).toBeNull();
  });

  it("does not treat a client day number as known age on a new moment", () => {
    const parsed = parsePrivateFeedbackSubmission({
      source: "app",
      moment: "early_private_feedback",
      type: "friction",
      rating: 4,
      message: "The first week was hard.",
      dayNumber: 17,
      idempotencyKey: "voice-key-2",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.dayNumber).toBeNull();
  });

  it("stores an early rating without requiring a written answer", () => {
    const parsed = parsePrivateFeedbackSubmission({
      source: "app",
      moment: "early_private_feedback",
      type: "friction",
      rating: 5,
      message: "  ",
      idempotencyKey: "early-key-1",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.rating).toBe(5);
    expect(parsed.value.reasonCode).toBe("excellent");
    expect(parsed.value.message).toBeNull();
  });

  it("rejects an early response that has no scale choice", () => {
    expect(
      parsePrivateFeedbackSubmission({
        source: "app",
        moment: "early_private_feedback",
        type: "friction",
        message: "A note without a rating",
        idempotencyKey: "early-key-2",
      }).ok
    ).toBe(false);
  });

  it("still requires written text for the other private moments", () => {
    expect(
      parsePrivateFeedbackSubmission({
        source: "app",
        moment: "long_term_private_feedback",
        type: "friction",
        rating: 5,
        message: "The texts",
        idempotencyKey: "long-key-1",
      }).ok
    ).toBe(false);
    const parsed = parsePrivateFeedbackSubmission({
      source: "app",
      moment: "long_term_private_feedback",
      type: "friction",
      message: "The texts",
      idempotencyKey: "long-key-1",
    });
    expect(parsed.ok).toBe(true);
  });

  it("rejects an overlong private message instead of truncating it", () => {
    const parsed = parsePrivateFeedbackSubmission({
      ...askPat,
      moment: "ask_pat_missing",
      rating: 0,
      message: "x".repeat(2001),
    });
    expect(parsed.ok).toBe(false);
  });
});

describe("story consent contract", () => {
  it("preserves the exact quote and keeps permissions independent", () => {
    const parsed = parseStorySubmission({
      quote: "  I kept the   hard day.  ",
      displayName: "  Pat Member  ",
      websitePermission: true,
      marketingPermission: false,
      idempotencyKey: "story-key-1",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.quote).toBe("I kept the   hard day.");
    expect(parsed.value.displayName).toBe("Pat Member");
    expect(parsed.value.websitePermission).toBe(true);
    expect(parsed.value.marketingPermission).toBe(false);
  });

  it("rejects a story over 1000 characters", () => {
    expect(
      parseStorySubmission({
        quote: "a".repeat(1001),
        displayName: "Pat",
        websitePermission: true,
        marketingPermission: false,
        idempotencyKey: "story-key-2",
      }).ok
    ).toBe(false);
  });

  it("allows neither permission without a display name", () => {
    const parsed = parseStorySubmission({
      quote: "Private note",
      websitePermission: false,
      marketingPermission: false,
      idempotencyKey: "story-key-3",
    });
    expect(parsed.ok).toBe(true);
  });

  it("requires a display name or an explicit anonymous choice when either permission is selected", () => {
    expect(
      parseStorySubmission({
        quote: "Public note",
        websitePermission: false,
        marketingPermission: true,
        idempotencyKey: "story-key-4",
      }).ok
    ).toBe(false);
    const anonymous = parseStorySubmission({
      quote: "Public note",
      websitePermission: true,
      marketingPermission: false,
      anonymousAttribution: true,
      idempotencyKey: "story-key-5",
    });
    expect(anonymous.ok).toBe(true);
    if (!anonymous.ok) return;
    expect(anonymous.value.displayName).toBeNull();
    expect(anonymous.value.anonymousAttribution).toBe(true);
    expect(
      parseStorySubmission({
        quote: "Public note",
        displayName: "Jordan",
        websitePermission: true,
        marketingPermission: false,
        anonymousAttribution: true,
        idempotencyKey: "story-key-6",
      }).ok
    ).toBe(false);
  });

  it("accepts only the three withdrawal scopes", () => {
    expect(parseWithdrawalScope("all")).toBe("all");
    expect(parseWithdrawalScope("website")).toBe("website");
    expect(parseWithdrawalScope("marketing")).toBe("marketing");
    expect(parseWithdrawalScope("email")).toBeNull();
    expect(parseWithdrawalScope(true)).toBeNull();
  });
});
