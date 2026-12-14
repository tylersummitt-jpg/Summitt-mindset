import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

/**
 * ======================================================
 * Approve Testimonial (Tyler Only)
 * ======================================================
 */

export const runtime = "nodejs";

export async function POST(req: Request) {
  await requireTylerAdmin();

  const body = await req.json();
  const id = body?.id;

  if (!id) {
    return NextResponse.json(
      { ok: false, error: "Missing testimonial id" },
      { status: 400 }
    );
  }

  const { data: existing, error: readError } = await supabaseServer
    .from("testimonials")
    .select(
      "id, approved, website_permission, marketing_permission, consented_at, consent_version, withdrawn_at, anonymous_attribution, display_name"
    )
    .eq("id", id)
    .limit(1);

  if (readError) {
    return NextResponse.json({ ok: false, reason: "approval_rejected" }, { status: 409 });
  }
  const row = existing?.[0];
  if (!row) {
    return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });
  }
  const permissioned =
    row.website_permission === true || row.marketing_permission === true;
  const named = typeof row.display_name === "string" && row.display_name.length > 0;
  const attributable = row.anonymous_attribution === true || named;
  if (
    !permissioned ||
    !attributable ||
    !row.consented_at ||
    !row.consent_version ||
    row.withdrawn_at
  ) {
    return NextResponse.json({ ok: false, reason: "approval_rejected" }, { status: 409 });
  }
  if (row.approved === true) {
    return NextResponse.json({ ok: true, outcome: "already_approved" });
  }

  const { data: updated, error } = await supabaseServer
    .from("testimonials")
    .update({
      approved: true,
      approved_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("approved", false)
    .is("withdrawn_at", null)
    .select("id, approved");

  if (error || !updated?.length || updated[0].approved !== true) {
    return NextResponse.json({ ok: false, reason: "approval_rejected" }, { status: 409 });
  }

  return NextResponse.json({ ok: true, outcome: "approved" });
}
