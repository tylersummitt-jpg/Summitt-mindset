import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { parseInvitationId, parseWithdrawalScope } from "@/lib/customer-voice/feedback-contract";
import { withdrawCustomerVoicePermission } from "@/lib/customer-voice/submit.server";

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
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const testimonialId = parseInvitationId(record.testimonialId);
  const scope = parseWithdrawalScope(record.scope);
  if (!testimonialId || !scope) {
    return NextResponse.json({ ok: false, reason: "invalid_body" }, { status: 400 });
  }
  const result = await withdrawCustomerVoicePermission({
    clerkUserId: userId,
    testimonialId,
    scope,
  });
  if (!result.ok) {
    return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });
  }
  return NextResponse.json({ ok: true, outcome: result.outcome, id: result.id });
}
