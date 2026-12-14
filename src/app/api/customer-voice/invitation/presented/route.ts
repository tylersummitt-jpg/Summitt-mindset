import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { parseInvitationId } from "@/lib/customer-voice/feedback-contract";
import { acknowledgeCustomerVoicePresentation } from "@/lib/customer-voice/submit.server";

/** Records that this member's client actually showed one reserved invitation. */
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
  const invitationId = parseInvitationId(
    body && typeof body === "object" ? (body as { invitationId?: unknown }).invitationId : null
  );
  if (!invitationId) {
    return NextResponse.json({ ok: false, reason: "invalid_invitation" }, { status: 400 });
  }
  const result = await acknowledgeCustomerVoicePresentation({ clerkUserId: userId, invitationId });
  if (!result.ok) {
    return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });
  }
  return NextResponse.json({ ok: true, outcome: result.outcome, id: result.id });
}
