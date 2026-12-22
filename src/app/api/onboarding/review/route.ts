import { auth } from "@clerk/nextjs/server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { recordOnboardingApiEvent } from "@/lib/onboarding-journey-diagnostics.server";
import { parseOnboardingReviewDisplayFacts } from "@/lib/onboarding-review-revision";
import { runSobAcknowledgeOnboardingReview } from "@/lib/onboarding-save-identity";

const REFRESH_OLD_CLIENT = "This page is out of date. Reload Review your setup and try again.";

/**
 * PUT /api/onboarding/review
 * Acknowledges Review for the exact displayed identity and proposal.
 */
export async function POST() {
  return Response.json({ error: REFRESH_OLD_CLIENT }, { status: 409 });
}

export async function PUT(req: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    recordOnboardingApiEvent({
      request: req,
      clerkUserId: userId,
      step: "review",
      outcome: "request_received",
    });

    const md = await getClerkPublicMetadata(userId);
    if (md?.onboardingCompleted === true) {
      recordOnboardingApiEvent({
        request: req,
        clerkUserId: userId,
        step: "review",
        outcome: "acknowledgment_succeeded",
      });
      return Response.json({ ok: true });
    }

    const body = await req.json().catch(() => ({}));
    const parsed = parseOnboardingReviewDisplayFacts(body);
    if (!parsed.ok || parsed.facts.clerkUserId !== userId) {
      recordOnboardingApiEvent({
        request: req,
        clerkUserId: userId,
        step: "review",
        outcome: "validation_blocked",
        errorCode: "invalid_input",
      });
      return Response.json(
        { error: "Reload Review your setup and try again." },
        { status: 400 }
      );
    }

    const saved = await runSobAcknowledgeOnboardingReview({
      clerkUserId: userId,
      facts: parsed.facts,
    });

    if (!saved.ok) {
      const status =
        saved.code === "stale" ||
        saved.code === "unsafe" ||
        saved.code === "active_goal" ||
        saved.code === "account_deletion_blocked"
          ? 409
          : saved.code === "no_identity" || saved.code === "invalid"
            ? 400
            : 500;
      recordOnboardingApiEvent({
        request: req,
        clerkUserId: userId,
        step: "review",
        outcome: "acknowledgment_failed",
        errorCode: status === 400 ? "invalid_input" : status === 409 ? "conflict" : "server",
      });
      return Response.json({ error: saved.message }, { status });
    }

    recordOnboardingApiEvent({
      request: req,
      clerkUserId: userId,
      step: "review",
      outcome: "acknowledgment_succeeded",
    });
    return Response.json({ ok: true, commitmentId: saved.commitmentId });
  } catch (err) {
    console.error("[onboarding/review]", err);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}
