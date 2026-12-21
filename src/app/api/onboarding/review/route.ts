import { auth } from "@clerk/nextjs/server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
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

    const md = await getClerkPublicMetadata(userId);
    if (md?.onboardingCompleted === true) {
      return Response.json({ ok: true });
    }

    const body = await req.json().catch(() => ({}));
    const parsed = parseOnboardingReviewDisplayFacts(body);
    if (!parsed.ok || parsed.facts.clerkUserId !== userId) {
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
      return Response.json({ error: saved.message }, { status });
    }

    return Response.json({ ok: true, commitmentId: saved.commitmentId });
  } catch (err) {
    console.error("[onboarding/review]", err);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}
