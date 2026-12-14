import "server-only";

import { unstable_noStore as noStore } from "next/cache";
import { supabaseServer } from "@/lib/supabase-server";
import {
  PUBLIC_STORIES_MAX_PAGE,
  PUBLIC_STORIES_PAGE_SIZE,
  publicStoryFromRow,
  type PublicStory,
} from "./public-stories";

const PUBLIC_COLUMNS =
  "id, quote, display_name, anonymous_attribution, approved, website_permission, consented_at, consent_version, withdrawn_at, created_at";

export type PublicStoryLoad =
  | { ok: true; stories: PublicStory[]; hasMore: boolean }
  | { ok: false };

/** One bounded page. A failure is not an empty list of invented quotes. */
export async function loadPublicStories(limit: number, offset = 0): Promise<PublicStoryLoad> {
  noStore();
  const bounded = Math.min(Math.max(limit, 1), PUBLIC_STORIES_PAGE_SIZE);
  const start = Math.max(0, Math.min(offset, (PUBLIC_STORIES_MAX_PAGE - 1) * PUBLIC_STORIES_PAGE_SIZE));
  const { data, error } = await supabaseServer
    .from("testimonials")
    .select(PUBLIC_COLUMNS)
    .eq("approved", true)
    .eq("website_permission", true)
    .is("withdrawn_at", null)
    .not("consented_at", "is", null)
    .not("consent_version", "is", null)
    .order("created_at", { ascending: false })
    .order("id", { ascending: true })
    .range(start, start + bounded);
  if (error || !data) return { ok: false };
  const hasMore = data.length > bounded;
  const stories: PublicStory[] = [];
  for (const row of data.slice(0, bounded)) {
    const story = publicStoryFromRow({
      id: String(row.id),
      quote: typeof row.quote === "string" ? row.quote : "",
      displayName: typeof row.display_name === "string" ? row.display_name : null,
      anonymousAttribution: row.anonymous_attribution === true,
      approved: row.approved === true,
      websitePermission: row.website_permission === true,
      consentedAt: typeof row.consented_at === "string" ? row.consented_at : null,
      consentVersion: typeof row.consent_version === "string" ? row.consent_version : null,
      withdrawnAt: typeof row.withdrawn_at === "string" ? row.withdrawn_at : null,
    });
    if (story) stories.push(story);
  }
  return { ok: true, stories, hasMore };
}
