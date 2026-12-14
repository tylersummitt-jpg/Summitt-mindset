/**
 * Public website eligibility. Marketing permission is not website permission.
 * This function never receives or returns a Clerk id.
 */

export type PublicStoryRow = {
  id: string;
  quote: string;
  displayName: string | null;
  anonymousAttribution: boolean;
  approved: boolean;
  websitePermission: boolean;
  consentedAt: string | null;
  consentVersion: string | null;
  withdrawnAt: string | null;
};

export type PublicStory = {
  id: string;
  quote: string;
  attribution: string;
};

export const PUBLIC_STORIES_PAGE_SIZE = 24;
export const PUBLIC_STORIES_MAX_PAGE = 1000;

/** Page 1 is the unpaged /stories URL. Non-numeric and out-of-range values stay on a real page. */
export function publicStoryPage(value: unknown): number {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return 1;
  const page = Number(raw);
  if (!Number.isSafeInteger(page) || page < 1) return 1;
  return Math.min(page, PUBLIC_STORIES_MAX_PAGE);
}

export function publicStoryOffset(page: number): number {
  return (publicStoryPage(String(page)) - 1) * PUBLIC_STORIES_PAGE_SIZE;
}

export function publicStoryFromRow(row: PublicStoryRow): PublicStory | null {
  if (row.approved !== true) return null;
  if (row.websitePermission !== true) return null;
  if (row.withdrawnAt) return null;
  if (!row.consentedAt || !row.consentVersion?.trim()) return null;
  const quote = typeof row.quote === "string" ? row.quote : "";
  if (quote.trim().length < 1 || quote.length > 1000) return null;
  if (row.anonymousAttribution === true) {
    if (row.displayName) return null;
    return { id: row.id, quote, attribution: "Anonymous" };
  }
  const name = typeof row.displayName === "string" ? row.displayName.trim() : "";
  if (!name) return null;
  return { id: row.id, quote, attribution: name };
}
