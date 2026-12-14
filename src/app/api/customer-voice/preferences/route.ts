import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { setCustomerVoiceProactiveOptOut } from "@/lib/customer-voice/submit.server";
import { supabaseServer } from "@/lib/supabase-server";

/** Proactive invitation preference only. Does not change SMS consent. */
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  const { data, error } = await supabaseServer
    .from("customer_voice_preferences")
    .select("proactive_opt_out_at")
    .eq("clerk_user_id", userId)
    .maybeSingle();
  if (error) {
    return NextResponse.json({ ok: false, reason: "unavailable" }, { status: 500 });
  }
  return NextResponse.json({
    ok: true,
    proactiveOptOut: data?.proactive_opt_out_at != null,
  });
}

/** Proactive invitation preference only. Does not change SMS consent. */
export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, reason: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || typeof (body as { proactiveOptOut?: unknown }).proactiveOptOut !== "boolean") {
    return NextResponse.json({ ok: false, reason: "invalid_body" }, { status: 400 });
  }
  const result = await setCustomerVoiceProactiveOptOut({
    clerkUserId: userId,
    optedOut: (body as { proactiveOptOut: boolean }).proactiveOptOut,
  });
  if (!result.ok) {
    return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });
  }
  return NextResponse.json({ ok: true });
}
