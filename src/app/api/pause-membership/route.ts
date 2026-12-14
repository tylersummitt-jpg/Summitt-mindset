import { NextResponse } from "next/server";
import Stripe from "stripe";
import { auth, currentUser } from "@clerk/nextjs/server";
import { recordPrivateExitFeedback } from "@/lib/customer-voice/exit-feedback.server";
import {
  ACCOUNT_DELETION_IN_PROGRESS_BODY,
  assertEntitlementMutationAllowedForAccountDeletion,
} from "@/lib/account-deletion/deletion-guards";
import {
  EXIT_SURVEY_VERSION,
  emptyExitSurvey,
  parseExitSurveyBody,
} from "@/lib/exit-survey";
import {
  isRetryableMembershipSourceOrClerkFailure,
  isSmsReplicaFailureAfterClerkSuccess,
  membershipProjectionClerkSucceeded,
  recomputeMembershipFromAuthoritativeStripeSubscription,
} from "@/lib/summitt-membership-entitlement.server";

export const runtime = "nodejs";

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!stripeSecretKey) {
  throw new Error("Missing STRIPE_SECRET_KEY");
}

const stripe = new Stripe(stripeSecretKey);

export async function POST(req: Request) {
  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const deletionGate =
    await assertEntitlementMutationAllowedForAccountDeletion(userId);
  if (!deletionGate.ok) {
    if (deletionGate.code === "lookup_failed") {
      console.error(
        "[pause-membership] account deletion lookup failed; fail closed"
      );
      return NextResponse.json(
        { error: "Internal Server Error" },
        { status: 500 }
      );
    }
    return NextResponse.json(ACCOUNT_DELETION_IN_PROGRESS_BODY, {
      status: 409,
    });
  }

  const user = await currentUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const metadata = user.publicMetadata as any;
  const subscriptionId = metadata?.stripeSubscriptionId;

  if (!subscriptionId) {
    return NextResponse.json(
      { error: "Subscription not found." },
      { status: 400 }
    );
  }

  let survey = emptyExitSurvey();
  try {
    const text = await req.text();
    if (text.trim()) survey = parseExitSurveyBody(JSON.parse(text));
  } catch {
    survey = emptyExitSurvey();
  }

  const feedback = await recordPrivateExitFeedback({
    clerkUserId: userId,
    moment: "pause_offer_accepted",
    reasonCode: "pause_instead",
    message: survey.message,
    metadata: {
      canonical: true,
      survey_version: EXIT_SURVEY_VERSION,
      exit_reason_code: survey.reasonCode,
      skipped_reason: survey.skippedReason,
      skipped_comment: survey.skippedComment,
    },
  });
  if (!feedback.saved) {
    console.error("[pause-membership] feedback was not saved", { outcome: feedback.outcome });
  }

  // ======================================================
  // ✅ 2. PAUSE STRIPE SUBSCRIPTION (No billing)
  // ======================================================
  const updatedSubscription = await stripe.subscriptions.update(subscriptionId, {
    pause_collection: {
      behavior: "mark_uncollectible",
    },
  });

  // ======================================================
  // ✅ 3. PROJECT MEMBERSHIP FROM THIS PAUSED SUBSCRIPTION
  // ======================================================
  const projection = await recomputeMembershipFromAuthoritativeStripeSubscription(
    userId,
    updatedSubscription
  );
  if (isRetryableMembershipSourceOrClerkFailure(projection)) {
    console.error(
      "[pause-membership] membership projection retryable failure",
      projection.reason
    );
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
  if (!membershipProjectionClerkSucceeded(projection)) {
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
  if (isSmsReplicaFailureAfterClerkSuccess(projection)) {
    console.error(
      "[pause-membership] SMS replica failed after Clerk projection"
    );
  }

  return NextResponse.json({ ok: true });
}
