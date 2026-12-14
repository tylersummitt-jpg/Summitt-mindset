import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

/**
 * ======================================================
 * List Testimonials (Tyler Only)
 * ======================================================
 */

export const runtime = "nodejs";

export async function GET() {
  await requireTylerAdmin();

  // ✅ Pending
  const { data: pending, error: pendingError } = await supabaseServer
    .from("testimonials")
    .select(
      "id, quote, display_name, anonymous_attribution, created_at, website_permission, marketing_permission, consented_at, consent_version, approved, withdrawn_at"
    )
    .eq("approved", false)
    .order("created_at", { ascending: false });

  // ✅ Approved
  const { data: approved, error: approvedError } = await supabaseServer
    .from("testimonials")
    .select(
      "id, quote, display_name, anonymous_attribution, created_at, website_permission, marketing_permission, consented_at, consent_version, approved, withdrawn_at"
    )
    .eq("approved", true)
    .order("approved_at", { ascending: false });

  if (pendingError || approvedError) {
    return NextResponse.json({ ok: false, reason: "unavailable" }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    pending: pending ?? [],
    approved: approved ?? [],
  });
}
