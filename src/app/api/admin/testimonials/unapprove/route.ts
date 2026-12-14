import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

/**
 * ======================================================
 * Unapprove Testimonial (Tyler Only)
 * ======================================================
 */

export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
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
      .select("id, approved")
      .eq("id", id)
      .limit(1);

    if (readError) {
      return NextResponse.json({ ok: false, reason: "approval_rejected" }, { status: 409 });
    }
    if (!existing?.length) {
      return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });
    }
    if (existing[0].approved !== true) {
      return NextResponse.json({ ok: true, outcome: "already_unapproved" });
    }

    const { data: updated, error } = await supabaseServer
      .from("testimonials")
      .update({
        approved: false,
        approved_at: null,
      })
      .eq("id", id)
      .select("id, approved");

    if (error || !updated?.length || updated[0].approved !== false) {
      return NextResponse.json({ ok: false, reason: "approval_rejected" }, { status: 409 });
    }

    return NextResponse.json({ ok: true, outcome: "unapproved" });
  } catch (error: any) {
    const status = error?.status || 500;

    return NextResponse.json(
      { ok: false, error: error?.message || "Server error" },
      { status }
    );
  }
}
