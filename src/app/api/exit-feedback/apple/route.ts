import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { EXIT_SURVEY_VERSION, parseExitSurveyBody } from "@/lib/exit-survey";
import { recordPrivateExitFeedback } from "@/lib/customer-voice/exit-feedback.server";

export const runtime = "nodejs";

/**
 * Optional Apple-only exit answers.
 * Opening Apple's subscription page is not a confirmed cancellation.
 * A failed or deletion-blocked write does not stop that navigation.
 */
export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  let survey = parseExitSurveyBody(null);
  try {
    survey = parseExitSurveyBody(await req.json());
  } catch {
    survey = parseExitSurveyBody(null);
  }
  if (survey.skippedReason && survey.skippedComment) {
    return NextResponse.json({ ok: true, saved: false });
  }
  const result = await recordPrivateExitFeedback({
    clerkUserId: userId,
    moment: "apple_exit_unconfirmed",
    reasonCode: survey.reasonCode,
    message: survey.message,
    metadata: {
      canonical: false,
      survey_version: EXIT_SURVEY_VERSION,
      confirmed_stripe_cancel: false,
      unconfirmed_exit: true,
      skipped_reason: survey.skippedReason,
      skipped_comment: survey.skippedComment,
    },
  });
  return NextResponse.json({ ok: true, saved: result.saved });
}
