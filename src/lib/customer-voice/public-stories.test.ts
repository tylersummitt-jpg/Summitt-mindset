import { describe, expect, it } from "vitest";
import {
  PUBLIC_STORIES_MAX_PAGE,
  PUBLIC_STORIES_PAGE_SIZE,
  publicStoryFromRow,
  publicStoryOffset,
  publicStoryPage,
  type PublicStoryRow,
} from "./public-stories";
import { invitationResponseRate, type InvitationCountRow } from "./invitation-performance";

const eligible: PublicStoryRow = {
  id: "story-1",
  quote: "I kept the morning.",
  displayName: "Jordan",
  anonymousAttribution: false,
  approved: true,
  websitePermission: true,
  consentedAt: "2026-12-13T00:00:00.000Z",
  consentVersion: "customer_voice_story_v1",
  withdrawnAt: null,
};

describe("public story eligibility", () => {
  it("returns the authorized quote and name", () => {
    expect(publicStoryFromRow(eligible)).toEqual({
      id: "story-1",
      quote: "I kept the morning.",
      attribution: "Jordan",
    });
  });

  it("uses anonymous attribution without inventing a name", () => {
    expect(
      publicStoryFromRow({ ...eligible, displayName: null, anonymousAttribution: true })
    ).toEqual({
      id: "story-1",
      quote: "I kept the morning.",
      attribution: "Anonymous",
    });
  });

  it("excludes unapproved, marketing-only, withdrawn, and private rows", () => {
    expect(publicStoryFromRow({ ...eligible, approved: false })).toBeNull();
    expect(publicStoryFromRow({ ...eligible, websitePermission: false })).toBeNull();
    expect(publicStoryFromRow({ ...eligible, withdrawnAt: "2026-12-14T00:00:00.000Z" })).toBeNull();
    expect(publicStoryFromRow({ ...eligible, consentedAt: null })).toBeNull();
    expect(publicStoryFromRow({ ...eligible, consentVersion: "  " })).toBeNull();
    expect(publicStoryFromRow({ ...eligible, quote: "   " })).toBeNull();
  });
});

describe("public story pages", () => {
  it("pages forward by 24 and keeps an invalid page on the first page", () => {
    expect(PUBLIC_STORIES_PAGE_SIZE).toBe(24);
    expect(publicStoryPage(undefined)).toBe(1);
    expect(publicStoryPage("0")).toBe(1);
    expect(publicStoryPage("-3")).toBe(1);
    expect(publicStoryPage("page-two")).toBe(1);
    expect(publicStoryPage("2")).toBe(2);
    expect(publicStoryOffset(1)).toBe(0);
    expect(publicStoryOffset(2)).toBe(24);
    expect(publicStoryOffset(3)).toBe(48);
  });

  it("caps an extreme page instead of requesting an unbounded offset", () => {
    expect(publicStoryPage("5000")).toBe(PUBLIC_STORIES_MAX_PAGE);
    expect(publicStoryOffset(PUBLIC_STORIES_MAX_PAGE)).toBe((PUBLIC_STORIES_MAX_PAGE - 1) * 24);
  });
});

describe("invitation response rate", () => {
  const counts: InvitationCountRow = {
    uniqueMembers: 10,
    reservedCount: 4,
    presentedStatusCount: 1,
    presentedAcknowledgedCount: 6,
    respondedCount: 3,
    respondedAfterPresentationCount: 2,
    dismissedCount: 1,
    declinedCount: 1,
    expiredStatusCount: 0,
    openPastExpiryCount: 1,
  };

  it("uses acknowledged presentations, not reservations or every subscriber", () => {
    expect(invitationResponseRate(counts)).toEqual({
      responses: 2,
      presentations: 6,
      rate: 2 / 6,
    });
  });

  it("does not invent a rate when nothing was presented", () => {
    expect(
      invitationResponseRate({ ...counts, presentedAcknowledgedCount: 0, respondedAfterPresentationCount: 0 })
        .rate
    ).toBeNull();
  });
});
