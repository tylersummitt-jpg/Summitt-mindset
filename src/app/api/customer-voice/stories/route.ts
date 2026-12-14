import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { supabaseServer } from "@/lib/supabase-server";

/** The signed-in member's own permissioned stories. No other member's rows. */
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  const { data, error } = await supabaseServer
    .from("testimonials")
    .select(
      "id, quote, display_name, anonymous_attribution, website_permission, marketing_permission, withdrawn_at, clerk_user_id"
    )
    .eq("clerk_user_id", userId)
    .or("website_permission.eq.true,marketing_permission.eq.true,withdrawn_at.not.is.null")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) {
    return NextResponse.json({ ok: false, reason: "unavailable" }, { status: 500 });
  }
  const stories = (data ?? [])
    .filter((row) => row.clerk_user_id === userId)
    .map((row) => ({
      id: String(row.id),
      quote: typeof row.quote === "string" ? row.quote : "",
      displayName: typeof row.display_name === "string" ? row.display_name : null,
      anonymousAttribution: row.anonymous_attribution === true,
      websitePermission: row.website_permission === true,
      marketingPermission: row.marketing_permission === true,
      withdrawn: row.withdrawn_at != null,
    }))
    .filter(
      (story) => story.websitePermission || story.marketingPermission || story.withdrawn
    );
  return NextResponse.json({ ok: true, stories });
}
