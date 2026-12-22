import { auth } from "@clerk/nextjs/server";
import { handleGenerateGoalOptionsRequest } from "@/lib/generate-goal-options-handler";
import { recordOnboardingApiEvent } from "@/lib/onboarding-journey-diagnostics.server";
import { ONBOARDING_GENERATION_SERVER_DEADLINE_MS } from "@/lib/onboarding-generation";

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const areaId = typeof body.selected_area_id === "string" ? body.selected_area_id : "";
  const bounded = req.headers.get("x-onboarding-generation-deadline") === "1";
  if (bounded) {
    recordOnboardingApiEvent({
      request: req,
      clerkUserId: userId,
      step: "goal",
      outcome: "generation_attempted",
    });
  }

  const result = await handleGenerateGoalOptionsRequest(userId, areaId, {
    signal: req.signal,
    deadlineMs: bounded ? ONBOARDING_GENERATION_SERVER_DEADLINE_MS : undefined,
  });
  if (!result.ok) {
    recordOnboardingApiEvent({
      request: req,
      clerkUserId: userId,
      step: "goal",
      outcome: "generation_failed",
      errorCode: "generation_failed",
    });
    return Response.json({ error: result.error }, { status: result.status });
  }

  if (result.deadlineExceeded) {
    recordOnboardingApiEvent({
      request: req,
      clerkUserId: userId,
      step: "goal",
      outcome: "generation_timed_out",
      errorCode: "timed_out",
    });
  }
  recordOnboardingApiEvent({
    request: req,
    clerkUserId: userId,
    step: "goal",
    outcome: result.source === "model" ? "generation_succeeded" : "generation_fallback_used",
  });
  return Response.json({ options: result.options, source: result.source });
}
