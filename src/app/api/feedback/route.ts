import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { pauseFeedbackAfterText } from "@/lib/feedback-state";
import { parsePrivateFeedbackSubmission } from "@/lib/customer-voice/feedback-contract";
import { submitPrivateFeedback } from "@/lib/customer-voice/submit.server";

/**
 * Private feedback intake.
 * Identity comes from Clerk. This route cannot create a testimonial.
 * Ask Pat requests without an idempotency key remain separate rows.
 */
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

  const parsed = parsePrivateFeedbackSubmission(body);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, reason: parsed.reason }, { status: 400 });
  }

  const result = await submitPrivateFeedback({
    clerkUserId: userId,
    submission: parsed.value,
  });
  if (!result.ok) {
    return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });
  }

  if (parsed.value.legacyAskPat && parsed.value.message) {
    await pauseFeedbackAfterText(userId);
  }

  return NextResponse.json({
    ok: true,
    outcome: result.outcome,
    id: result.id,
    disposition: "private",
    acceptedQuote: result.acceptedQuote,
    acceptedRating: result.acceptedRating,
  });
}
